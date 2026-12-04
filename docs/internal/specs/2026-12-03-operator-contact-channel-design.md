# Operator contact channel — design

**Date:** 2026-12-03
**Status:** approved

## Purpose

Agent sessions need a way to contact the human behind them — a status
update, or a question whose answer arrives later — and the human's reply
must route back to the exact session (identity) that asked. v1 ships the
email channel only, built entirely on infrastructure the deployment
already runs: SES outbound from the verified mail domain, the existing
SES-inbound → ingest → DynamoDB mailbox pipeline for replies, and the
per-session identity claim for correlation.

Channel choice and recipient policy were decided with the operator:
email first (SMS/WhatsApp deferred); recipients restricted to an
admin-managed contact registry — for the initial deployment a single
contact, the operator's own address.

## Decisions

- **Send as the identity.** Outbound mail is sent From
  `<agentId>@<MAIL_DOMAIN>` (the SES domain identity covers any local
  part). The From address identifies the contacting session at a glance,
  and a plain reply routes back through the existing inbound pipeline
  with no new receiving code.
- **Non-blocking.** `mode: "ask"` does not hold the session. The agent
  sends, keeps working, and picks the reply up at a natural pause via the
  existing mailbox tools.
- **No raw addresses, ever.** Agents address registered contact slugs
  (`"operator"`). Only the admin key can create, change, or remove
  contacts. A compromised or prompt-injected session cannot introduce a
  new destination, so the channel cannot be turned into an exfiltration
  or spam path from the operator's domain.
- **Per-session contact selection, not registration.** A session may be
  pinned to a different *registered* contact via MCP env
  (`AGENT_IDENTITY_CONTACT=<slug>`); it can never register an address.

## Data model (existing single table)

### Contact

```
PK: CONTACT#<slug>   SK: CONTACT
{ slug, email, channels: ["email"], createdAt }
```

Slugs are lowercase `[a-z0-9-]{1,32}`. Managed only via admin routes
(below). v1 registers one contact: `operator`.

### Outbound record

```
PK: MAILBOX#<agentId>   SK: OUTBOUND#<ulid>
{ to: <slug>, toEmail, subject, bodyPreview (first 1000 chars),
  mode: "notify"|"ask", channel: "email", sesMessageId, sentAt, expiresAt }
```

Lives under the sender's mailbox PK. The mailbox email listing's
`since` query is explicitly upper-bounded to the `EMAIL#` prefix
(`SK BETWEEN EMAIL#<t> AND EMAIL$`) so these records can never surface
through `/emails` reads (red-team finding: an unbounded `>=` returned
them to every `wait_for_email` poll). Only a 1000-char `bodyPreview` is
stored — audit context, never re-sent. `expiresAt` follows the existing
`RETENTION_DAYS` TTL convention.

### Message-ID mapping

```
PK: OUTMSG#<sesMessageId>   SK: OUTMSG
{ agentId, outboundId, toEmail, expiresAt }
```

SES v2 assigns its own `Message-ID` on simple sends, so the design does
not rely on custom header preservation: the send response's message id
is written here, and ingest resolves replies against it. `toEmail` is
the contact's address at send time, denormalized so correlation can bind
the reply's sender without a registry read. Same TTL as the outbound
record.

### Rate-limit counters

```
PK: OUTCOUNT#<agentId|FLEET>   SK: WINDOW#<h|d><bucket>
{ n, expiresAt }
```

Atomic conditional ADD (`attribute_not_exists(n) OR n < :limit`) in
fixed hour/day buckets: exactly `limit` slots exist per window whatever
the request parallelism (red-team finding: a read-then-send count races
past the cap). A fleet-wide daily counter bounds the TOTAL across
identities, since per-identity caps multiply by minted identities.

## API (packages/api)

### `POST /outbound` — agent-signature auth

Request: `{ to?: string, subject: string, body: string,
mode?: "notify" | "ask", channel?: "email", sessionName?: string }`

`sessionName` is an optional caller-supplied label naming the session the
send came from (e.g. the Claude Code session name or current task) — the
MCP process cannot see its host session's name, so the calling agent
passes it. Sanitized and capped server-side (60 chars, single line,
square brackets stripped so it cannot spoof the subject tag).

- `to` defaults to `"operator"`; must match a registered contact slug or
  the request fails 404 (no address echo in the error).
- `channel` defaults to `"email"`; any other value fails 400 in v1. The
  field exists so later channels are new server-side senders, not a new
  API shape.
- Rate limits enforced by atomic window counters (above): per identity
  **10/hour and 50/day**, plus **200/day fleet-wide** (env overrides
  `OUTBOUND_HOURLY_LIMIT` / `OUTBOUND_DAILY_LIMIT` /
  `OUTBOUND_FLEET_DAILY_LIMIT`; malformed values fall back to the
  defaults — never NaN, which would fail open). Exceeding any fails 429
  with `retryAfterSeconds` and a `Retry-After` header naming the
  bucket's reset.
- Sends via SES v2 `SendEmail` (simple content):
  - From: `Agent <agentId> <<agentId>@<MAIL_DOMAIN>>`
  - To: the contact's registered address
  - Subject: `[agent <agentId>] <subject>`, or with a session name
    `[agent <agentId> · <sessionName>] <subject>`
  - Body: plain text; a short footer notes mode and outbound id.
- Writes the outbound record, the `OUTMSG#` mapping, and an activity-log
  entry (`outbound.sent`) so sends are attributable fleet events.

Response: `{ id: <outboundId>, to: <slug>, mode }`. The contact's email
address is never returned to agents.

### Admin contact routes — `x-admin-key` auth (existing middleware)

- `PUT /admin/contacts/:slug` — body `{ email }`; upsert.
- `GET /admin/contacts` — list slugs + addresses.
- `DELETE /admin/contacts/:slug`.

Matching `mailctl contacts set|list|rm` subcommands in packages/admin.

## Reply correlation (packages/ingest)

Unchanged pipeline, one addition: after resolving the destination
mailbox, the stored email gains `replyToOutboundId` (and delivers
unflagged) only when ALL of these hold:

- the mail carries `In-Reply-To`/`References` matching an `OUTMSG#` item
  (only the first 5 candidate tokens are looked up — `References` is
  attacker-writable and unbounded, and each token costs a read);
- DMARC passed **and** the hardened `senderAddress(from)` equals the
  mapping's `toEmail` — Message-ID possession is NOT identity (red-team
  finding: Message-IDs travel in `References` through every forward, and
  DMARC alone binds only the sender's own domain, so without this check
  any third party holding a leaked id could forge an unflagged
  "operator reply");
- the mapping's `agentId` equals the destination mailbox, so one agent's
  outbound never tags another's mail.

A correlation-lookup storage failure stores the mail uncorrelated under
the normal rules — it never drops mail. Named operator mailboxes get the
same correlation as a path through their fail-closed gate (sender ==
contact + DMARC PASS is as strong as an allowlist hit), so a mailbox
identity's operator reply is delivered rather than quarantined. No
match → stored exactly as today.

## MCP tool surface (packages/mcp)

- **New tool `contact_operator`**: `{ subject, body, mode?, sessionName?, to? }` →
  calls `POST /outbound`; `to` defaults to the `AGENT_IDENTITY_CONTACT`
  env var when set, else `"operator"`. Returns `{ outboundId }` and, for
  `mode: "ask"`, instructs the agent to continue working and check for
  the reply at natural pauses rather than block.
- **`list_emails` / `get_email`**: summaries include
  `replyToOutboundId` when present.
- **`wait_for_email`**: new optional `replyTo: <outboundId>` filter;
  retains its existing clean-timeout behavior, so a short-timeout call
  is the non-blocking "any answer yet?" check. With `replyTo` set the
  lookback widens from 15 minutes to 7 days — the session checks back at
  natural pauses, which can be hours after the operator replied.

## Infra (infra/)

- Grant the API Lambda `ses:SendEmail` scoped to the domain identity.
- New env on the API Lambda: none required beyond existing
  `MAIL_DOMAIN`; optional `OUTBOUND_HOURLY_LIMIT`/`OUTBOUND_DAILY_LIMIT`.
- **Deliverability task (operator runbook, not CDK):** the domain was
  configured inbound-only. Verify DKIM signing is enabled on the domain
  identity and configure a custom MAIL FROM subdomain (e.g.
  `mail.agents.critical-development.org`) so SPF and DKIM align —
  otherwise Gmail may junk the very messages meant to reach the
  operator. Documented in docs/ops-mailboxes.md.

## Security summary

- Destination addresses exist only server-side, admin-key-gated.
- Agents cannot pick a channel other than email, a recipient outside the
  registry, or a From other than their own identity (From is derived
  server-side from the authenticated agentId).
- Per-identity rate limits bound spam/cost; sends are activity-logged.
- Reply correlation is scoped to the destination mailbox's own outbound
  messages.

## Testing

Follows the repo's established patterns:

- `app.outbound.test.ts` — happy paths (default contact, explicit `to`
  slug, notify vs ask), 404 unknown slug, 400 bad
  channel, 429 at both limits, no address leak in any response/error.
- `app.outbound.attack.test.ts` — raw address injection attempts in
  `to`/`subject`/`body` headers, From spoofing, rate-limit evasion via
  alternating mode/channel, cross-agent reply-correlation forgery.
- Ingest test — reply with matching `In-Reply-To` gains
  `replyToOutboundId`; mismatched agentId does not; no header stores
  normally.
- MCP tools tests against the sandbox — `contact_operator` defaulting,
  `AGENT_IDENTITY_CONTACT` pin, `wait_for_email` `replyTo` filter.

## Out of scope (future work)

- SMS / WhatsApp senders behind the same `channel` field.
- Multiple simultaneous channels per contact, HTML bodies, attachments.
- Push-style delivery of replies into a session (replies remain
  poll-on-pause).
