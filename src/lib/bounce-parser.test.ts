import { describe, expect, it } from "vitest";
import { buildExclusionCheck, mergeBounceCandidates, parseBounceMessage, type BounceExclusions } from "@/lib/bounce-parser";

const OWN: BounceExclusions = { ownAddresses: ["news@sender.example"] };

const crlf = (s: string) => s.replace(/\n/g, "\r\n");

const POSTFIX_DSN = crlf(`Return-Path: <>
Received: from mail.recipient.example by inbound-smtp.amazonaws.com
Message-ID: <0100018c-abcd@email.amazonses.com>
From: MAILER-DAEMON@mail.recipient.example (Mail Delivery System)
Subject: Undelivered Mail Returned to Sender
To: news@sender.example
Auto-Submitted: auto-replied
MIME-Version: 1.0
Content-Type: multipart/report; report-type=delivery-status;
	boundary="ABC123"

--ABC123
Content-Type: text/plain; charset=us-ascii

This is the mail system at host mail.recipient.example.

I'm sorry to have to inform you that your message could not
be delivered to one or more recipients.

<Gone.User@Recipient.example>: host mx.recipient.example[192.0.2.1] said: 550
    5.1.1 <gone.user@recipient.example>: Recipient address rejected: User unknown

--ABC123
Content-Type: message/delivery-status

Reporting-MTA: dns; mail.recipient.example
Arrival-Date: Tue, 10 Dec 2026 10:00:00 +0000

Final-Recipient: rfc822; gone.user@recipient.example
Original-Recipient: rfc822;gone.user@recipient.example
Action: failed
Status: 5.1.1
Diagnostic-Code: smtp; 550 5.1.1 <gone.user@recipient.example>: User unknown

--ABC123
Content-Type: message/rfc822

From: BoilerTech <news@sender.example>
To: gone.user@recipient.example
Subject: Winter boiler checks
Message-ID: <0100018c-efgh@email.amazonses.com>

Hello, reply to support@sender.example with questions.
--ABC123--
`);

const QMAIL = `From: MAILER-DAEMON@mx.qmail.example
Subject: failure notice

Hi. This is the qmail-send program at mx.qmail.example.
I'm afraid I wasn't able to deliver your message to the following addresses.
This is a permanent error; I've given up. Sorry it didn't work out.

<nobody@qmail.example>:
Sorry, no mailbox here by that name. (#5.1.1)

--- Below this line is a copy of the message.

Return-Path: <0100018c@amazonses.com>
From: news@sender.example
To: nobody@qmail.example
`;

const exchangeHtml = `<html><body><p>Your message to <a href="mailto:j.smith@corp.example">j.smith@corp.example</a> couldn&#39;t be delivered.</p>
<p>j.smith wasn't found at corp.example.</p></body></html>`;

const EXCHANGE = crlf(`From: postmaster@corp.example
To: news@sender.example
Subject: =?utf-8?Q?Undeliverable:_Winter_boiler_checks?=
Content-Type: multipart/report; report-type=delivery-status; boundary="b1"

--b1
Content-Type: text/html; charset="utf-8"
Content-Transfer-Encoding: base64

${Buffer.from(exchangeHtml).toString("base64").replace(/(.{76})/g, "$1\n")}

--b1--
`);

const OLD_EXCHANGE = `Subject: Undeliverable: Winter boiler checks

Delivery has failed to these recipients or groups:

old.user@legacy.example
The e-mail address you entered couldn't be found.
`;

const OUT_OF_OFFICE = `From: Priya <priya@client.example>
To: news@sender.example
Subject: Automatic reply: Winter boiler checks

I am out of office until Monday. For urgent matters contact deputy@client.example.
`;

const EMAIL_ID_CHANGED = `Dear Sender,
My Email ID has changed. Please write to new.address@client.example instead of old.address@client.example.
`;


const sesBounce = ({ dsn, status }: { dsn: boolean; status: string }) =>
  crlf(`From: MAILER-DAEMON@ap-south-1.amazonses.com
To: news@sender.example
Subject: Delivery Status Notification (Failure)
Message-ID: <0109018c-1234@ap-south-1.amazonses.com>
Content-Type: multipart/report; report-type=delivery-status; boundary="SES1"

--SES1
Content-Type: text/plain; charset=UTF-8
Content-Transfer-Encoding: 7bit

An error occurred while trying to deliver the mail to the following recipients:
missing@client.example
${
    dsn
      ? `
--SES1
Content-Type: message/delivery-status

Reporting-MTA: dns; a27-12.smtp-out.ap-south-1.amazonses.com

Final-Recipient: rfc822; missing@client.example
Action: failed
Status: ${status}
Remote-MTA: dns; mx.client.example
Diagnostic-Code: smtp; ${status.startsWith("4") ? "451" : "550"} ${status} Mailbox problem
`
      : ""
  }
--SES1
Content-Type: message/rfc822

From: BoilerTech <news@sender.example>
To: missing@client.example
Subject: Winter boiler checks

Hello from sender.example.
--SES1--
`);

describe("parseBounceMessage", () => {
  it("reads a Postfix DSN .eml (CRLF, multipart/report) as a hard bounce", () => {
    const result = parseBounceMessage(POSTFIX_DSN, OWN);
    expect(result.candidates).toEqual([{ email: "gone.user@recipient.example", kind: "hard_bounce" }]);
  });

  it("does not treat a DSN's Auto-Submitted header as an auto-reply", () => {
    expect(parseBounceMessage(POSTFIX_DSN, OWN).candidates[0].kind).toBe("hard_bounce");
  });

  it("reads qmail '<addr>:' failure notices", () => {
    expect(parseBounceMessage(QMAIL, OWN).candidates).toEqual([{ email: "nobody@qmail.example", kind: "hard_bounce" }]);
  });

  it("reads Exchange 'Undeliverable' HTML inside a base64 part", () => {
    expect(parseBounceMessage(EXCHANGE, OWN).candidates).toEqual([{ email: "j.smith@corp.example", kind: "hard_bounce" }]);
  });

  it("reads plain-text pasted Exchange messages with a curly apostrophe", () => {
    const pasted = "Your message to sam@corp.example couldn’t be delivered.\nsam wasn't found at corp.example.";
    expect(parseBounceMessage(pasted, OWN).candidates).toEqual([{ email: "sam@corp.example", kind: "hard_bounce" }]);
  });

  it("reads older Exchange 'Delivery has failed to these recipients' text", () => {
    expect(parseBounceMessage(OLD_EXCHANGE, OWN).candidates).toEqual([{ email: "old.user@legacy.example", kind: "hard_bounce" }]);
  });

  it("reads Gmail 'wasn't delivered to' notices", () => {
    const gmail = "Subject: Delivery Status Notification (Failure)\n\nYour message wasn't delivered to ghost@gmail.com because the address couldn't be found.";
    expect(parseBounceMessage(gmail, OWN).candidates).toEqual([{ email: "ghost@gmail.com", kind: "hard_bounce" }]);
  });

  it("marks every address in an out-of-office reply as auto-reply", () => {
    const { candidates } = parseBounceMessage(OUT_OF_OFFICE, OWN);
    expect(candidates).toEqual([{ email: "deputy@client.example", kind: "auto_reply" }]);
  });

  it("marks 'Email ID has changed' messages as auto-reply", () => {
    const { candidates } = parseBounceMessage(EMAIL_ID_CHANGED, OWN);
    expect(candidates.map((c) => c.kind)).toEqual(["auto_reply", "auto_reply"]);
    expect(candidates.map((c) => c.email).sort()).toEqual(["new.address@client.example", "old.address@client.example"]);
  });

  it("treats delayed DSNs as unknown, not hard bounces", () => {
    const delayed = `Subject: Delivery Status Notification (Delay)

Final-Recipient: rfc822; slow@recipient.example
Action: delayed
Status: 4.4.7
`;
    expect(parseBounceMessage(delayed, OWN).candidates).toEqual([{ email: "slow@recipient.example", kind: "unknown" }]);
  });

  it("falls back to body addresses as unknown, skipping message-id and routing headers", () => {
    const loose = `Subject: Returned mail

Message-ID: <abc123@mx.other.example>
Received: from relay.other.example by x@relay.other.example
We could not reach Someone@Other.Example. Contact MAILER-DAEMON@other.example or no-reply@other.example.
`;
    const result = parseBounceMessage(loose, OWN);
    expect(result.candidates).toEqual([{ email: "someone@other.example", kind: "unknown" }]);
    expect(result.excluded).toBe(2);
  });

  it("excludes the organization's own sending domain and subdomains", () => {
    const text = "Final-Recipient: rfc822; news@sender.example\nAction: failed\n\nFinal-Recipient: rfc822; a@mail.sender.example\nAction: failed";
    expect(parseBounceMessage(text, OWN)).toEqual({ candidates: [], excluded: 2 });
  });

  it("reads an Amazon SES failure with Status 5.1.1 as a hard bounce", () => {
    expect(parseBounceMessage(sesBounce({ dsn: true, status: "5.1.1" }), OWN).candidates).toEqual([
      { email: "missing@client.example", kind: "hard_bounce" },
    ]);
  });

  it("reads an Amazon SES failure without a delivery-status part as a hard bounce", () => {
    expect(parseBounceMessage(sesBounce({ dsn: false, status: "" }), OWN).candidates).toEqual([
      { email: "missing@client.example", kind: "hard_bounce" },
    ]);
  });

  it("keeps an Amazon SES 4.x.x temporary failure as unknown", () => {
    expect(parseBounceMessage(sesBounce({ dsn: true, status: "4.4.7" }), OWN).candidates).toEqual([
      { email: "missing@client.example", kind: "unknown" },
    ]);
  });

  it("does not trust the SES failure phrase without the SES MAILER-DAEMON sender", () => {
    const pasted = "An error occurred while trying to deliver the mail to the following recipients:\nsomeone@client.example\n";
    expect(parseBounceMessage(pasted, OWN).candidates).toEqual([{ email: "someone@client.example", kind: "unknown" }]);
  });

  it("treats a DSN with Action: failed but Status 4.x.x as unknown", () => {
    const text = "Final-Recipient: rfc822; temp@client.example\nAction: failed\nStatus: 4.2.2\n";
    expect(parseBounceMessage(text, OWN).candidates).toEqual([{ email: "temp@client.example", kind: "unknown" }]);
  });

  it("returns nothing for text without addresses", () => {
    expect(parseBounceMessage("hello there", OWN)).toEqual({ candidates: [], excluded: 0 });
  });
});

describe("buildExclusionCheck", () => {
  it("excludes only the exact address for public mailbox senders", () => {
    const isExcluded = buildExclusionCheck({ ownAddresses: ["owner@gmail.com"] });
    expect(isExcluded("owner@gmail.com")).toBe(true);
    expect(isExcluded("customer@gmail.com")).toBe(false);
    expect(isExcluded("postmaster@anything.example")).toBe(true);
    expect(isExcluded("id@eu-west-1.amazonses.com")).toBe(true);
  });
});

describe("mergeBounceCandidates", () => {
  it("dedupes across messages and keeps the strongest kind", () => {
    const merged = mergeBounceCandidates([
      { candidates: [{ email: "b@x.example", kind: "auto_reply" }], excluded: 0 },
      { candidates: [{ email: "b@x.example", kind: "hard_bounce" }, { email: "a@x.example", kind: "unknown" }], excluded: 0 },
    ]);
    expect(merged).toEqual([
      { email: "a@x.example", kind: "unknown" },
      { email: "b@x.example", kind: "hard_bounce" },
    ]);
  });
});
