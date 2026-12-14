import { prisma } from "@/db/client";
import {
  buildExclusionCheck,
  mergeBounceCandidates,
  parseBounceMessage,
  type BounceExclusions,
  type BounceKind,
} from "@/lib/bounce-parser";
import { MAX_BOUNCE_ADDRESSES } from "@/schemas/suppression";
import { findSuppressedEmails, importSuppressions } from "@/services/suppression-service";

export type BouncePreviewRow = { email: string; kind: BounceKind; alreadySuppressed: boolean };

export type BouncePreview = {
  rows: BouncePreviewRow[];
  messagesRead: number;
  messagesWithoutAddresses: number;
  excluded: number;
  truncated: boolean;
};

// The organization's own sender and reply-to addresses (env + Settings), so
// they are never mistaken for bounced recipients.
async function getBounceExclusions(organizationId: string): Promise<BounceExclusions> {
  const settings = await prisma.settings.findUnique({
    where: { organizationId },
    select: { fromEmail: true, replyTo: true },
  });
  const ownAddresses = [process.env.EMAIL_FROM_ADDRESS, settings?.fromEmail, settings?.replyTo].filter(
    (value): value is string => Boolean(value)
  );
  return { ownAddresses };
}

// Parses messages and marks which addresses are already suppressed. Read-only.
export async function previewBounceImport(organizationId: string, messages: string[]): Promise<BouncePreview> {
  const exclusions = await getBounceExclusions(organizationId);
  const results = messages.map((message) => parseBounceMessage(message, exclusions));
  const all = mergeBounceCandidates(results);
  const candidates = all.slice(0, MAX_BOUNCE_ADDRESSES);
  const suppressed = await findSuppressedEmails(
    organizationId,
    candidates.map((c) => c.email)
  );
  return {
    rows: candidates.map((c) => ({ ...c, alreadySuppressed: suppressed.has(c.email) })),
    messagesRead: messages.length,
    messagesWithoutAddresses: results.filter((r) => r.candidates.length === 0).length,
    excluded: results.reduce((sum, r) => sum + r.excluded, 0),
    truncated: all.length > candidates.length,
  };
}

// Adds addresses as BOUNCED. Own/system addresses are re-filtered here so a
// tampered request can't suppress them; duplicates are skipped by the DB.
export async function addBouncedSuppressions(
  organizationId: string,
  emails: string[]
): Promise<{ added: number; skippedDuplicates: number; excluded: number }> {
  const isExcluded = buildExclusionCheck(await getBounceExclusions(organizationId));
  const unique = [...new Set(emails.map((e) => e.trim().toLowerCase()))];
  const allowed = unique.filter((email) => !isExcluded(email));
  if (allowed.length === 0) return { added: 0, skippedDuplicates: 0, excluded: unique.length };
  const { added, alreadySuppressed } = await importSuppressions(organizationId, allowed, {
    reason: "BOUNCED",
    source: "bounce-import",
  });
  return {
    added,
    skippedDuplicates: alreadySuppressed + (emails.length - unique.length),
    excluded: unique.length - allowed.length,
  };
}
