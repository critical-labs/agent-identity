import type { ActivityRepo, AgentRecord, AgentsRepo, EmailsRepo, NewEmail } from "@agent-identity/api";
import {
  matchesMailboxAllowlist, matchesSenderDomain, sanitizeAttestedEvent, sanitizeMailText,
  senderAddress, senderDomain,
  type AuthVerdictStatus, type EmailAuthVerdicts, type MailboxRejectReason,
} from "@agent-identity/shared";
import type { SESEventRecord, SESReceipt } from "aws-lambda";
import { parseEmail } from "./parse.js";

export interface IngestDeps {
  getRaw: (s3Key: string) => Promise<Buffer>;
  putBodyOverflow: (agentId: string, emailId: string, body: object) => Promise<string>;
  quarantineRaw: (messageId: string) => Promise<void>;
  // getByLocalPart resolves an exact local-part; getCatchAllMailbox (optional
  // so a self-hoster mid-upgrade keeps working) resolves the domain catch-all
  // mailbox for unknown local-parts.
  agents: Pick<AgentsRepo, "getByLocalPart"> & Partial<Pick<AgentsRepo, "getCatchAllMailbox">>;
  emails: Pick<EmailsRepo, "putEmail">;
  /** Attested activity ledger. Optional so a self-hoster's ingest keeps
   *  working mid-upgrade before the ledger exists. */
  activity?: Pick<ActivityRepo, "putEvent">;
  /** Outbound reverse index (operator contact channel). Optional so a
   *  self-hoster's ingest keeps working mid-upgrade before the API ships it. */
  outbound?: {
    getByMessageId(sesMessageId: string):
      Promise<{ agentId: string; outboundId: string; toEmail?: string } | undefined>;
  };
  maxInlineBodyBytes: number;
  /** Sender domains whose mail delivers unflagged; anything else is stored
   *  with unsolicited: true and hidden from default reads. */
  senderAllowlist: string[];
}

// Missing verdicts (scanning disabled by a self-hoster) yield undefined, never a guess.
function captureAuth(receipt: SESReceipt): EmailAuthVerdicts | undefined {
  const auth: EmailAuthVerdicts = {};
  if (receipt.spfVerdict?.status) auth.spf = receipt.spfVerdict.status as AuthVerdictStatus;
  if (receipt.dkimVerdict?.status) auth.dkim = receipt.dkimVerdict.status as AuthVerdictStatus;
  if (receipt.dmarcVerdict?.status) auth.dmarc = receipt.dmarcVerdict.status as AuthVerdictStatus;
  if (receipt.spamVerdict?.status) auth.spam = receipt.spamVerdict.status as AuthVerdictStatus;
  if (receipt.virusVerdict?.status) auth.virus = receipt.virusVerdict.status as AuthVerdictStatus;
  return Object.keys(auth).length ? auth : undefined;
}

type ParsedEmail = Awaited<ReturnType<typeof parseEmail>>;

interface DeliveryContext {
  messageId: string;
  timestamp: string;
  rawS3Key: string;
  auth?: EmailAuthVerdicts;
}

// Persist a parsed email, offloading an oversized body to S3. Shared by the
// numeric-agent and mailbox delivery paths so the sanitize-at-write and
// overflow behavior stays identical for both.
async function storeEmail(
  deps: IngestDeps, agentId: string, parsed: ParsedEmail, base: NewEmail,
): Promise<void> {
  const bodySize = Buffer.byteLength(parsed.text) + Buffer.byteLength(parsed.html ?? "");
  if (bodySize > deps.maxInlineBodyBytes) {
    const bodyS3Key = await deps.putBodyOverflow(agentId, base.messageId, {
      text: parsed.text, html: parsed.html, links: parsed.links,
    });
    await deps.emails.putEmail(agentId, { ...base, bodyS3Key });
  } else {
    await deps.emails.putEmail(agentId, { ...base, text: parsed.text, html: parsed.html });
  }
}

async function writeAttested(
  deps: IngestDeps, event: Parameters<typeof sanitizeAttestedEvent>[0], messageId: string,
): Promise<void> {
  if (!deps.activity) return;
  try {
    await deps.activity.putEvent(sanitizeAttestedEvent(event));
  } catch (error) {
    // The mail's fate (stored or quarantined) is already sealed; a ledger
    // outage must never change the delivery decision.
    console.error("ingest: failed to write activity event", { messageId, error });
  }
}

// "<ses-abc@email.amazonses.com>" → "ses-abc": the OUTMSG key is the SES
// MessageId (the header's local part), so the domain SES appends is irrelevant.
const messageIdToken = (s: string): string =>
  s.trim().replace(/^</, "").replace(/>$/, "").split("@")[0];

// References is attacker-writable and unbounded; each candidate token costs a
// storage lookup, so only the first few are considered. A real reply carries
// the outbound Message-ID in In-Reply-To (checked first) or near the END of
// References, so the newest tokens are taken from the tail.
const MAX_CORRELATION_TOKENS = 5;

// Operator contact channel. Correlation requires ALL of:
//  - DMARC PASS (the only SES verdict binding the From header to an
//    authenticated domain — but it binds the SENDER's domain, so alone it
//    proves nothing about WHO replied);
//  - the From address equal to the contact address the outbound was SENT TO
//    (denormalized on the OUTMSG item), via the hardened senderAddress that
//    fails closed on multi-mailbox and lookalike From headers — this is what
//    stops a third party holding a leaked Message-ID (it travels in References
//    through every forward) from forging an "operator reply" out of their own
//    DMARC-aligned domain;
//  - the mapping belonging to the DESTINATION agent, so another agent's
//    outbound never tags this mailbox's mail.
// A storage failure here returns undefined: the mail then stores uncorrelated
// under the normal rules — a lookup outage must never drop mail entirely.
async function findReplyCorrelation(
  deps: IngestDeps, agentId: string, parsed: ParsedEmail, authenticated: boolean,
): Promise<string | undefined> {
  if (!deps.outbound || !authenticated) return undefined;
  const sender = senderAddress(parsed.from);
  if (!sender) return undefined;
  const tokens = [...new Set(
    [parsed.inReplyTo, ...[...parsed.references].reverse()]
      .filter((s): s is string => typeof s === "string")
      .map(messageIdToken).filter(Boolean),
  )].slice(0, MAX_CORRELATION_TOKENS);
  try {
    for (const token of tokens) {
      const hit = await deps.outbound.getByMessageId(token);
      if (hit && hit.agentId === agentId
        && hit.toEmail !== undefined && hit.toEmail.toLowerCase() === sender) {
        return hit.outboundId;
      }
    }
  } catch (error) {
    console.error("ingest: reply-correlation lookup failed; storing uncorrelated", { error });
  }
  return undefined;
}

// Existing #83-#86 numeric-agent behavior, untouched: fail-open delivery with
// an unsolicited FLAG for non-allowlisted senders, and an attested
// email_received event only for authenticated, allowlisted mail.
async function deliverToAgent(
  deps: IngestDeps, agent: AgentRecord, parsed: ParsedEmail, ctx: DeliveryContext,
): Promise<void> {
  // DMARC PASS is the ONLY SES verdict that binds the authenticated identifier
  // to the From domain; SES exposes no d= domain, so bare DKIM PASS cannot be
  // validated against From and must not mint attested provenance (issue #114).
  const senderAuthenticated = ctx.auth?.dmarc === "PASS";
  const replyToOutboundId =
    await findReplyCorrelation(deps, agent.agentId, parsed, senderAuthenticated);
  // A correlated reply is mail the agent ASKED FOR: solicited by construction,
  // whatever the sender domain — the operator's own mailbox is rarely on the
  // machine allowlist (github.com, gitlab.com).
  const unsolicited = replyToOutboundId === undefined
    && !deps.senderAllowlist.some((d) => matchesSenderDomain(parsed.from, d));
  await storeEmail(deps, agent.agentId, parsed, {
    messageId: ctx.messageId,
    from: parsed.from, subject: parsed.subject,
    receivedAt: ctx.timestamp, links: parsed.links, rawS3Key: ctx.rawS3Key,
    ...(ctx.auth ? { auth: ctx.auth } : {}),
    ...(unsolicited ? { unsolicited: true } : {}),
    ...(replyToOutboundId ? { replyToOutboundId } : {}),
  });
  if (!unsolicited && senderAuthenticated) {
    const domain = senderDomain(parsed.from);
    if (domain) {
      await writeAttested(deps, {
        agentId: agent.agentId, ts: ctx.timestamp, class: "attested",
        type: "email_received", summary: `email received from ${domain}`,
        detail: { senderDomain: domain },
      }, ctx.messageId);
    }
  }
}

// Named operator mailbox gate (issue #114) — the security boundary. An
// always-live orchestration agent ACTS on this mail, so delivery is
// FAIL-CLOSED: store the message only when BOTH the sender matches the
// mailbox allowlist (hardened address / *@domain matching, never the display
// name) AND authentication positively passed. Authentication here means DMARC
// PASS — the only SES verdict that binds the authenticated identifier to the
// From domain the allowlist is matched against. SPF PASS only authenticates the
// envelope (spoofable), and bare DKIM PASS only means SOME d= domain signed the
// message — SES exposes no d= value, so a DKIM PASS cannot be validated against
// the From header (an attacker signs with their own domain while forging an
// allowlisted From). Anything else is DROPPED to
// quarantine (never the mailbox) with an attested email_rejected event that
// carries the sender domain and a reason enum alone — never subject, body, or
// full address.
async function deliverToMailbox(
  deps: IngestDeps, mailbox: AgentRecord, parsed: ParsedEmail, ctx: DeliveryContext,
): Promise<void> {
  const allowlisted = matchesMailboxAllowlist(parsed.from, mailbox.allowlist ?? []);
  const authenticated = ctx.auth?.dmarc === "PASS";
  // Mailbox identities can SEND outbound too, so their operator's reply must
  // have a path through this fail-closed gate. Correlation is as strong as an
  // allowlist hit: it requires DMARC PASS and the From address equal to the
  // exact contact the outbound was sent to — the reply loop works without the
  // operator pre-allowlisting themselves, and nothing else gets through.
  const replyToOutboundId =
    await findReplyCorrelation(deps, mailbox.agentId, parsed, authenticated);
  if ((!allowlisted && replyToOutboundId === undefined) || !authenticated) {
    await deps.quarantineRaw(ctx.messageId);
    const reason: MailboxRejectReason =
      !allowlisted && replyToOutboundId === undefined ? "not_allowlisted" : "auth_failed";
    const domain = senderDomain(parsed.from);
    await writeAttested(deps, {
      agentId: mailbox.agentId, ts: ctx.timestamp, class: "attested",
      type: "email_rejected",
      summary: domain ? `email rejected (${reason}) from ${domain}` : `email rejected (${reason})`,
      detail: { reason, ...(domain ? { senderDomain: domain } : {}) },
    }, ctx.messageId);
    return;
  }

  await storeEmail(deps, mailbox.agentId, parsed, {
    messageId: ctx.messageId,
    from: parsed.from, subject: parsed.subject,
    receivedAt: ctx.timestamp, links: parsed.links, rawS3Key: ctx.rawS3Key,
    ...(ctx.auth ? { auth: ctx.auth } : {}),
    ...(replyToOutboundId ? { replyToOutboundId } : {}),
  });
  // Delivered mailbox mail is allowlisted AND authenticated by construction,
  // so the attested provenance requirement is already met.
  const domain = senderDomain(parsed.from);
  if (domain) {
    await writeAttested(deps, {
      agentId: mailbox.agentId, ts: ctx.timestamp, class: "attested",
      type: "email_received", summary: `email received from ${domain}`,
      detail: { senderDomain: domain },
    }, ctx.messageId);
  }
}

export async function processRecord(record: SESEventRecord, deps: IngestDeps): Promise<void> {
  const { mail, receipt } = record.ses;
  // Fail-open by design: only a positive FAIL verdict drops mail. Missing verdicts
  // (scanning disabled by a self-hoster) and GRAY/PROCESSING_FAILED are let through.
  if (receipt.spamVerdict?.status === "FAIL" || receipt.virusVerdict?.status === "FAIL") return;

  // Authentication hard-fail: quarantine to unmatched/ (7-day lifecycle), never
  // the mailbox — agents read mailboxes programmatically (prompt-injection vector).
  const auth = captureAuth(receipt);
  if (auth?.dmarc === "FAIL" || (auth?.spf === "FAIL" && auth?.dkim === "FAIL")) {
    await deps.quarantineRaw(mail.messageId);
    return;
  }

  const rawS3Key = `raw/${mail.messageId}`;
  // #2: putEmail refuses an unparseable timestamp, and a record that throws is
  // skipped, not retried. SES always sends ISO-8601, but if one ever fails to
  // parse, store the mail at its arrival time rather than lose it.
  let timestamp = mail.timestamp;
  if (!Number.isFinite(Date.parse(timestamp))) {
    timestamp = new Date().toISOString();
    console.error("ingest: unparseable SES timestamp; using the arrival time",
      { messageId: mail.messageId, timestamp: mail.timestamp });
  }
  const ctx: DeliveryContext = { messageId: mail.messageId, timestamp, rawS3Key, auth };
  let parsed: ParsedEmail | undefined;
  const ensureParsed = async (): Promise<ParsedEmail> => {
    if (!parsed) {
      const p = await parseEmail(await deps.getRaw(rawS3Key));
      // Storage-layer sanitization: subject, text, html, and links all reach
      // agents verbatim via get_email, so the ANSI-injection character class
      // is stripped from each before persisting (inline and overflow alike).
      parsed = {
        ...p,
        subject: sanitizeMailText(p.subject),
        text: sanitizeMailText(p.text),
        html: p.html === undefined ? undefined : sanitizeMailText(p.html),
        links: p.links.map((l) => sanitizeMailText(l)),
      };
    }
    return parsed;
  };

  for (const recipient of receipt.recipients) {
    const localPart = recipient.split("@")[0];
    // Exact local-part match wins. Otherwise an unknown local-part routes to
    // the domain catch-all mailbox when one opted in; with none, it is dropped
    // (existing behavior — unknown recipients are never quarantined).
    let target = await deps.agents.getByLocalPart(localPart);
    if (!target || target.status !== "active") {
      const catchAll = deps.agents.getCatchAllMailbox
        ? await deps.agents.getCatchAllMailbox()
        : undefined;
      if (!catchAll || catchAll.status !== "active") continue;
      target = catchAll;
    }

    const p = await ensureParsed();
    if (target.mailbox) {
      await deliverToMailbox(deps, target, p, ctx);
    } else {
      await deliverToAgent(deps, target, p, ctx);
    }
  }
}

// ---- Lambda wiring ----
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { CopyObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import {
  ActivityRepo as ActivityRepoImpl,
  AgentsRepo as AgentsRepoImpl,
  EmailsRepo as EmailsRepoImpl,
  OutboundRepo as OutboundRepoImpl,
} from "@agent-identity/api";
import type { SESEvent } from "aws-lambda";

export function makeLambdaDeps(): IngestDeps {
  const table = process.env.TABLE_NAME!;
  const bucket = process.env.BUCKET_NAME!;
  const domain = process.env.MAIL_DOMAIN!;
  const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const s3 = new S3Client({});
  return {
    getRaw: async (key) => {
      const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return Buffer.from(await res.Body!.transformToByteArray());
    },
    putBodyOverflow: async (agentId, emailId, body) => {
      const key = `bodies/${agentId}/${emailId}.json`;
      await s3.send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: JSON.stringify(body),
        ContentType: "application/json",
      }));
      return key;
    },
    quarantineRaw: async (messageId) => {
      // Copy, don't move: raw/ keeps the retention-lifecycle original for forensics.
      await s3.send(new CopyObjectCommand({
        Bucket: bucket,
        Key: `unmatched/${messageId}`,
        CopySource: `${bucket}/raw/${encodeURIComponent(messageId)}`,
      }));
    },
    agents: new AgentsRepoImpl(ddb, table, domain),
    emails: new EmailsRepoImpl(ddb, table, Number(process.env.RETENTION_DAYS ?? "90")),
    activity: new ActivityRepoImpl(ddb, table, Number(process.env.RETENTION_DAYS ?? "90")),
    outbound: new OutboundRepoImpl(ddb, table, Number(process.env.RETENTION_DAYS ?? "90")),
    maxInlineBodyBytes: 300_000,
    // Default mirrors the stack's senderAllowlist context default, so a
    // self-hoster running without the env var still gets the forge domains.
    senderAllowlist: (process.env.MAIL_SENDER_ALLOWLIST ?? "github.com,gitlab.com")
      .split(",").map((s) => s.trim()).filter(Boolean),
  };
}

export async function processEvent(event: SESEvent, deps: IngestDeps): Promise<void> {
  for (const record of event.Records) {
    const messageId = record.ses.mail.messageId;
    try {
      await processRecord(record, deps);
    } catch (error) {
      // Do not rethrow: rethrowing triggers an SES whole-event retry that would
      // duplicate already-stored mail. The raw message remains at raw/<messageId>
      // in S3 for manual recovery, so we prefer continuing over retry.
      console.error("ingest: failed to process record", { messageId, error });
    }
  }
}

export async function handler(event: SESEvent): Promise<void> {
  await processEvent(event, makeLambdaDeps());
}
