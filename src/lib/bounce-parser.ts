// Extracts bounced recipient addresses from raw bounce / NDR messages
// (.eml files or pasted text). Pure: no I/O, safe to unit test.
//
// Order of trust, per message:
//   1. Auto-reply signals (out of office, "email ID has changed", ...) mark
//      every address in the message as "auto_reply" — not a bounce.
//   2. Structured fields: DSN Final-/Original-Recipient, qmail/Postfix
//      "<addr>:" lines, Exchange "Your message to addr couldn't be delivered",
//      Gmail "wasn't delivered to addr", and Amazon SES's "An error occurred
//      while trying to deliver the mail to the following recipients:" (trusted
//      only from MAILER-DAEMON@*.amazonses.com). Permanent failures are
//      "hard_bounce"; delays, 4.x.x statuses and other DSN actions are "unknown".
//   3. Fallback: any address in the message body, as "unknown".
// System senders and the organization's own sending domains are dropped.

import { suppressionEmailSchema } from "@/schemas/suppression";

export type BounceKind = "hard_bounce" | "auto_reply" | "unknown";

export type BounceCandidate = { email: string; kind: BounceKind };

export type BounceMessageResult = {
  candidates: BounceCandidate[];
  // Addresses found but dropped (own domain, mailer-daemon@, no-reply@, ...).
  excluded: number;
};

export type BounceExclusions = {
  // The organization's own sender/reply-to addresses. Their domains are
  // excluded, except public mailbox domains, where only the exact address is.
  ownAddresses: string[];
};

const SYSTEM_LOCAL_PARTS = new Set(["mailer-daemon", "postmaster", "noreply", "no-reply"]);

// Never treat these as the organization's own domain: excluding all of
// gmail.com because the sender is a Gmail address would hide real bounces.
const PUBLIC_MAILBOX_DOMAINS = new Set([
  "gmail.com",
  "googlemail.com",
  "yahoo.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
]);

// Sending infrastructure: SES message ids look like addresses.
const INFRASTRUCTURE_DOMAINS = ["amazonses.com"];

// Header lines whose addresses are message ids, routing, or the sender — never
// the failed recipient. Dropped (with folded continuation lines) in fallback.
const NOISE_HEADER =
  /^(message-id|in-reply-to|references|received|received-spf|dkim-signature|arc-[\w-]+|authentication-results|x-[\w-]+|return-path|feedback-id|list-unsubscribe|list-unsubscribe-post|from|sender|reply-to|reporting-mta|remote-mta|arrival-date|diagnostic-code|thread-index|thread-topic):/i;

const EMAIL_PATTERN = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const ADDR = "([A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,})";

const AUTO_REPLY_SUBJECT = /^\s*(automatic reply|auto(matic)?[ -]?reply|auto:|out of (the )?office|autoresponse|away from)/i;
const AUTO_REPLY_BODY =
  /(email id has changed|e-?mail address has changed|out of (the )?office|away from (the )?office|this is an auto(matic|mated)?[ -]?(reply|response|generated reply)|auto[ -]?reply|i am currently (away|out|on leave)|on annual leave)/i;
const DELAY_SIGNAL =
  /(delivery status notification \(delay\)|delayed mail|still being retried|will (continue|keep) trying|has not yet been delivered|delivery (is|has been) delayed|temporary (failure|problem))/i;

// Amazon SES's own bounce message: sent from MAILER-DAEMON@<region>.amazonses.com,
// the failed addresses follow this phrase up to the next blank line.
const SES_SENDER = /mailer-daemon@(?:[\w-]+\.)*amazonses\.com/i;
const SES_FAILURE_PHRASE = /an error occurred while trying to deliver the mail to the following recipients:\s*\n((?:[^\n]*\S[^\n]*\n?){1,50})/gi;
// A temporary (4.x.x) enhanced status code in a Status: or Diagnostic-Code: line.
const TEMPORARY_STATUS = /^(?:status:\s*4\.\d{1,3}\.\d{1,3}|diagnostic-code:.*\b4\.\d{1,3}\.\d{1,3}\b)/im;

const MAX_DECODED_PART_BYTES = 2 * 1024 * 1024;

export function parseBounceMessage(raw: string, exclusions: BounceExclusions): BounceMessageResult {
  const text = raw.replace(/\r\n?/g, "\n");
  const headers = parseTopHeaders(text);
  const subject = decodeEncodedWords(headers.get("subject") ?? "");
  const searchable = buildSearchableText(text);
  const isExcluded = buildExclusionCheck(exclusions);

  const autoReply = looksLikeAutoReply(subject, headers, searchable);
  const structured = autoReply
    ? []
    : extractStructured(searchable, {
        delayed: DELAY_SIGNAL.test(`${subject}\n${searchable}`),
        fromSes: SES_SENDER.test(headers.get("from") ?? ""),
      });
  const found: BounceCandidate[] =
    structured.length > 0
      ? structured
      : extractFallback(searchable).map((email) => ({ email, kind: autoReply ? "auto_reply" : "unknown" }));

  const merged = new Map<string, BounceKind>();
  let excluded = 0;
  const seenExcluded = new Set<string>();
  for (const candidate of found) {
    const email = normalizeEmail(candidate.email);
    if (!email) continue;
    if (isExcluded(email)) {
      if (!seenExcluded.has(email)) excluded++;
      seenExcluded.add(email);
      continue;
    }
    merged.set(email, strongerKind(merged.get(email), candidate.kind));
  }
  return { candidates: [...merged].map(([email, kind]) => ({ email, kind })), excluded };
}

// Merges results of many messages: one row per address, strongest kind wins.
export function mergeBounceCandidates(results: BounceMessageResult[]): BounceCandidate[] {
  const merged = new Map<string, BounceKind>();
  for (const result of results) {
    for (const { email, kind } of result.candidates) merged.set(email, strongerKind(merged.get(email), kind));
  }
  return [...merged].map(([email, kind]) => ({ email, kind })).sort((a, b) => a.email.localeCompare(b.email));
}

// Also used when saving, so a tampered request can't add excluded addresses.
export function buildExclusionCheck({ ownAddresses }: BounceExclusions): (email: string) => boolean {
  const exactAddresses = new Set<string>();
  const domains = new Set<string>(INFRASTRUCTURE_DOMAINS);
  for (const address of ownAddresses) {
    const normalized = address.trim().toLowerCase();
    const domain = normalized.split("@")[1];
    if (!domain) continue;
    exactAddresses.add(normalized);
    if (!PUBLIC_MAILBOX_DOMAINS.has(domain)) domains.add(domain);
  }
  return (email) => {
    const [local = "", domain = ""] = email.toLowerCase().split("@");
    if (SYSTEM_LOCAL_PARTS.has(local) || exactAddresses.has(email.toLowerCase())) return true;
    for (const own of domains) if (domain === own || domain.endsWith(`.${own}`)) return true;
    return false;
  };
}

const KIND_RANK: Record<BounceKind, number> = { hard_bounce: 3, unknown: 2, auto_reply: 1 };

function strongerKind(current: BounceKind | undefined, next: BounceKind): BounceKind {
  return current && KIND_RANK[current] >= KIND_RANK[next] ? current : next;
}

function normalizeEmail(value: string): string | null {
  const parsed = suppressionEmailSchema.safeParse(value.replace(/^[.'_-]+|[.'-]+$/g, ""));
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Detection
// ---------------------------------------------------------------------------

function looksLikeAutoReply(subject: string, headers: Map<string, string>, body: string): boolean {
  if (AUTO_REPLY_SUBJECT.test(subject)) return true;
  if (headers.has("x-autoreply") || headers.has("x-autorespond")) return true;
  // Postfix DSNs also carry "Auto-Submitted: auto-replied", so only trust it
  // for messages that aren't delivery-status reports.
  const isDsn = /report-type="?delivery-status/i.test(headers.get("content-type") ?? "") || /^final-recipient:/im.test(body);
  if (!isDsn && /auto-replied/i.test(headers.get("auto-submitted") ?? "")) return true;
  return AUTO_REPLY_BODY.test(body);
}

function extractStructured(text: string, { delayed, fromSes }: { delayed: boolean; fromSes: boolean }): BounceCandidate[] {
  const results: BounceCandidate[] = [...extractDsnRecipients(text)];
  // SES's failure text: a hard bounce only when it really came from SES and
  // nothing in the message reports a temporary (4.x.x) status.
  const sesKind: BounceKind = fromSes && !TEMPORARY_STATUS.test(text) ? "hard_bounce" : "unknown";
  for (const match of text.matchAll(SES_FAILURE_PHRASE)) {
    for (const email of match[1].match(EMAIL_PATTERN) ?? []) results.push({ email, kind: sesKind });
  }
  const permanent: BounceKind = delayed ? "unknown" : "hard_bounce";
  const patterns = [
    // qmail "<addr>:" and Postfix "<addr>: host ... said:" lines.
    new RegExp(`^\\s*<${ADDR}>:`, "gm"),
    // Exchange / Outlook.
    new RegExp(`your message to:?\\s*<?${ADDR}>?\\s+couldn'?t be delivered`, "gi"),
    // Gmail.
    new RegExp(`(?:message|email) wasn'?t delivered to\\s*<?${ADDR}>?`, "gi"),
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) results.push({ email: match[1], kind: permanent });
  }
  // Older Exchange: "Delivery has failed to these recipients or groups:"
  // followed by the addresses, up to the next blank line.
  for (const match of text.matchAll(/delivery has failed to these recipients or groups:\s*\n((?:[^\n]*\S[^\n]*\n?){1,20})/gi)) {
    for (const email of match[1].match(EMAIL_PATTERN) ?? []) results.push({ email, kind: permanent });
  }
  return results;
}

// One DSN per-recipient block per paragraph: Final-/Original-Recipient plus
// Action and Status decide whether the failure is permanent. A 4.x.x status
// is temporary even when Action says failed.
function extractDsnRecipients(text: string): BounceCandidate[] {
  const results: BounceCandidate[] = [];
  for (const block of text.split(/\n\s*\n/)) {
    const recipients = [...block.matchAll(new RegExp(`^(?:final|original)-recipient:\\s*rfc822\\s*;\\s*<?${ADDR}>?`, "gim"))];
    if (recipients.length === 0) continue;
    const action = /^action:\s*(\w+)/im.exec(block)?.[1]?.toLowerCase();
    const status = /^status:\s*(\d)/im.exec(block)?.[1];
    const failed = status !== "4" && (action === "failed" || status === "5" || (!action && !status));
    for (const match of recipients) results.push({ email: match[1], kind: failed ? "hard_bounce" : "unknown" });
  }
  return results;
}

function extractFallback(text: string): string[] {
  const kept: string[] = [];
  let skippingHeader = false;
  for (const line of text.split("\n")) {
    if (NOISE_HEADER.test(line)) {
      skippingHeader = true;
      continue;
    }
    if (skippingHeader && /^[ \t]/.test(line)) continue;
    skippingHeader = false;
    kept.push(line);
  }
  return kept.join("\n").match(EMAIL_PATTERN) ?? [];
}

// ---------------------------------------------------------------------------
// Light MIME decoding — enough to read addresses, not a full MIME parser.
// ---------------------------------------------------------------------------

function parseTopHeaders(text: string): Map<string, string> {
  const headers = new Map<string, string>();
  const lines = text.split("\n");
  if (!/^[A-Za-z][\w-]*:/.test(lines[0] ?? "")) return headers;
  let current: string | null = null;
  for (const line of lines) {
    if (line.trim() === "") break;
    if (/^[ \t]/.test(line) && current) {
      headers.set(current, `${headers.get(current)} ${line.trim()}`);
      continue;
    }
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!match) continue;
    current = match[1].toLowerCase();
    if (!headers.has(current)) headers.set(current, match[2]);
  }
  return headers;
}

// Raw text (quoted-printable decoded) plus every base64 text part, with HTML
// tags and entities reduced to plain text.
function buildSearchableText(text: string): string {
  const parts = [decodeQuotedPrintable(text), ...decodeBase64Parts(text)];
  return parts.map((part) => htmlToText(part).replace(/\u2019/g, "'")).join("\n");
}

function decodeQuotedPrintable(text: string): string {
  return text.replace(/=\n/g, "").replace(/=([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

function decodeBase64Parts(text: string): string[] {
  const lines = text.split("\n");
  const decoded: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^content-transfer-encoding:\s*base64/i.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== "") j++; // rest of the part headers
    j++;
    const chunk: string[] = [];
    let size = 0;
    while (j < lines.length && /^[A-Za-z0-9+/=]+$/.test(lines[j].trim()) && size < MAX_DECODED_PART_BYTES) {
      chunk.push(lines[j].trim());
      size += lines[j].length;
      j++;
    }
    i = j - 1;
    if (chunk.length === 0) continue;
    const value = Buffer.from(chunk.join(""), "base64").toString("utf8");
    if (isMostlyText(value)) decoded.push(value.replace(/\r\n?/g, "\n"));
  }
  return decoded;
}

function isMostlyText(value: string): boolean {
  if (value.length === 0) return false;
  const sample = value.slice(0, 4096);
  const control = sample.match(/[\u0000-\u0008\u000E-\u001F�]/g)?.length ?? 0;
  return control / sample.length < 0.05;
}

function htmlToText(text: string): string {
  if (!/<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^>]*)?\/?>/.test(text)) return text;
  return text
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, "\n")
    // Only real tags: "<user@example.com>" has no tag-name boundary, so it survives.
    .replace(/<\/?[a-zA-Z][a-zA-Z0-9]*(?:\s[^>]*)?\/?>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#39;|&apos;|&rsquo;|&#8217;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/’/g, "'");
}

// RFC 2047 encoded words in headers, e.g. =?UTF-8?Q?Undeliverable:_Hi?=.
function decodeEncodedWords(value: string): string {
  return value.replace(/=\?[^?]+\?([QqBb])\?([^?]*)\?=/g, (_, encoding: string, data: string) => {
    if (encoding.toUpperCase() === "B") return Buffer.from(data, "base64").toString("utf8");
    return data.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (__, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  });
}
