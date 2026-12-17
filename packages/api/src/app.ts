import {
  fingerprint, isValidContactSlug, OUTBOUND_BODY_MAX, OUTBOUND_SESSION_NAME_MAX,
  OUTBOUND_SUBJECT_MAX, projectPublicEvent, publicView, redactAddress, sanitizeActivityText,
  sanitizeAttestedEvent, sanitizeMailText, STATUS_LABEL_MAX, STATUS_STATES, TASK_NOTE_MAX, ulid,
  type ActivityEvent, type AgentStatusState,
} from "@agent-identity/shared";
import { Hono } from "hono";
import { adminKeyAuth, signatureAuth } from "./auth.js";
import type { ActivityRepo } from "./db/activity.js";
import { AgentRevokedError, type AgentsRepo } from "./db/agents.js";
import type { ContactsRepo } from "./db/contacts.js";
import { InvalidCursorError, type EmailsRepo } from "./db/emails.js";
import type { NoncesRepo } from "./db/nonces.js";
import type { OutboundRepo } from "./db/outbound.js";

export interface Deps {
  agents: AgentsRepo;
  emails: EmailsRepo;
  activity: ActivityRepo;
  nonces: NoncesRepo;
  contacts: Pick<ContactsRepo, "get" | "put" | "list" | "remove">;
  outbound: Pick<OutboundRepo, "putOutbound" | "consumeSlot">;
  /** SES v2 send, injected like readBody so the dev server can stub it.
   *  From is derived SERVER-SIDE from the authenticated agentId — no caller
   *  input reaches the From line. */
  sendEmail: (args: {
    from: string; fromName: string; to: string; subject: string; body: string;
  }) => Promise<{ sesMessageId: string }>;
  /** Per-identity outbound email caps (OUTBOUND_HOURLY_LIMIT /
   *  OUTBOUND_DAILY_LIMIT): they bound a runaway or hijacked session's blast
   *  radius at the operator's inbox. The fleet cap (OUTBOUND_FLEET_DAILY_LIMIT)
   *  bounds the TOTAL across identities — per-identity caps alone multiply by
   *  however many identities a fleet-key holder can mint. */
  outboundHourlyLimit: number;
  outboundDailyLimit: number;
  outboundFleetDailyLimit: number;
  readBody: (s3Key: string) => Promise<{ text: string; html?: string; links: string[] }>;
  fleetKeyRequired: boolean;
  /** Normalized repo allowlist for the UNAUTHENTICATED public fleet tier
   *  (parseRepoAllowlist of PUBLIC_REPOS). Empty — the default — means the
   *  public tier shows no forge events at all: fail closed. */
  publicRepos: string[];
  /** The fleet's mail domain (MAIL_DOMAIN). The viewer tier knows every
   *  agentId from the roster, so this domain alone reconstructs every
   *  mailbox address — fleet mail responses therefore redact ANY address at
   *  it (another agent's From-line, an echoed mailbox in a body) and every
   *  bare mention of it, not just the path agent's own address. */
  mailDomain: string;
  /** OPERATOR DEPLOYMENT POLICY (AUTO_CAPABILITIES), never an ambient agent
   *  power: capability slugs POST /register may grant at identity BIRTH when
   *  the fleet-key-gated registration asks for them. Empty — the default —
   *  turns the feature off: the admin-key route stays the only grant path
   *  and the request body changes nothing. */
  autoCapabilities: string[];
}

const isFleetPath = (pathname: string): boolean =>
  pathname === "/fleet" || pathname.startsWith("/fleet/");

// Capability tags are operator-defined slugs; the shape bound keeps
// attacker-shaped strings out of the data layer.
const CAPABILITY_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function createApp(deps: Deps, now: () => number = Date.now): Hono {
  const app = new Hono();

  // The $default catch-all route forwards OPTIONS to this lambda before API
  // Gateway's CORS handling can answer it, so preflights must be answered
  // here — before any auth, with no body. Mirrors the stack's corsPreflight.
  app.options("*", (c) =>
    c.body(null, 204, {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET",
      "access-control-allow-headers": "content-type, x-viewer-key",
      "access-control-max-age": "3600",
    }));

  // Mounted BEFORE signatureAuth: admin routes are gated only by the admin
  // key, and signature-auth'd agents never reach them. Nothing here is
  // exposed through the MCP surface — the agent-facing client has no admin
  // methods.
  const admin = new Hono();
  admin.use("*", adminKeyAuth(deps.agents));

  admin.post("/agents/:agentId/capabilities", async (c) => {
    let capability: unknown;
    try {
      capability = ((await c.req.json()) as { capability?: unknown }).capability;
    } catch {
      return c.json({ error: "invalid body" }, 400);
    }
    if (typeof capability !== "string" || !CAPABILITY_RE.test(capability))
      return c.json({ error: "invalid capability" }, 400);
    const agentId = c.req.param("agentId");
    const capabilities = await deps.agents.addCapability(agentId, capability);
    if (!capabilities) return c.json({ error: "not found" }, 404);
    return c.json({ agentId, capabilities });
  });

  admin.delete("/agents/:agentId/capabilities/:capability", async (c) => {
    const capability = c.req.param("capability");
    if (!CAPABILITY_RE.test(capability)) return c.json({ error: "invalid capability" }, 400);
    const agentId = c.req.param("agentId");
    const capabilities = await deps.agents.removeCapability(agentId, capability);
    if (!capabilities) return c.json({ error: "not found" }, 404);
    return c.json({ agentId, capabilities });
  });

  // Operator contact registry: the ONLY write path for destination addresses
  // (plus mailctl, which talks to the table directly). Agents never reach
  // these routes — adminKeyAuth above refuses everything but the admin key.
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  admin.put("/contacts/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (!isValidContactSlug(slug)) return c.json({ error: "invalid slug" }, 400);
    let email: unknown;
    try {
      email = ((await c.req.json()) as { email?: unknown }).email;
    } catch {
      return c.json({ error: "invalid body" }, 400);
    }
    if (typeof email !== "string" || email.length > 254 || !EMAIL_RE.test(email))
      return c.json({ error: "invalid email" }, 400);
    await deps.contacts.put(slug, email);
    return c.json({ slug, email });
  });

  admin.get("/contacts", async (c) => c.json({ contacts: await deps.contacts.list() }));

  admin.delete("/contacts/:slug", async (c) => {
    const slug = c.req.param("slug");
    if (!isValidContactSlug(slug)) return c.json({ error: "invalid slug" }, 400);
    await deps.contacts.remove(slug);
    return c.json({ deleted: slug });
  });

  app.route("/admin", admin);

  // Public fleet tier — UNAUTHENTICATED BY DESIGN. Mounted, like /admin,
  // BEFORE the credential middleware: these two GETs deliberately bypass all
  // three credential domains (the API-gateway stage throttle is the rate
  // bound), and any other /fleet/public path or method falls through to the
  // viewer-key wall below. Everything served here passes through the shared
  // publicView() projection, which is fail-closed: forge events only for
  // repos on the deps.publicRepos allowlist (default empty = none), status
  // without labels, task notes never, refs re-validated. Excluded events are
  // absent — no placeholder, no count. No request parameter can widen the
  // output: limit is clamped and nothing else is honored.
  //
  // The storage read is PROJECTION-AWARE: the repo applies isPublicEvent
  // over the whole log before its limit, so it collects public events until
  // `limit` or exhaustion. Reading a fixed RAW window and projecting
  // afterwards would let private events displace public ones — emptying the
  // feed of publishable events and letting an unauthenticated observer read
  // private-event volume out of the deltas (the tempo side channel).
  const PUBLIC_FEED_DEFAULT = 50;
  const PUBLIC_FEED_MAX = 100;
  // Post-projection bound for the roster's per-agent counts (the repo's own
  // fleet-feed max). Counts saturate there as a function of PUBLIC activity
  // only — private volume cannot displace public events or move the numbers.
  const PUBLIC_COUNT_WINDOW = 200;

  const publicFleet = new Hono();

  // Identical for every caller, so repeat reads within a short TTL are
  // served from memory: the whole-log scan happens at most once per 10s per
  // warm container, which converts a launch-spike hammer at the throttle
  // ceiling from O(requests) storage scans into O(1). Never applied to
  // keyed or signed routes.
  const PUBLIC_CACHE_MS = 10_000;
  const publicCache = new Map<string, { t: number; body: string }>();
  const cached = async (key: string, build: () => Promise<unknown>): Promise<Response> => {
    const hit = publicCache.get(key);
    if (hit && now() - hit.t < PUBLIC_CACHE_MS) {
      return new Response(hit.body, { headers: { "content-type": "application/json" } });
    }
    const body = JSON.stringify(await build());
    publicCache.set(key, { t: now(), body });
    return new Response(body, { headers: { "content-type": "application/json" } });
  };

  const isPublicEvent = (e: ActivityEvent): boolean =>
    projectPublicEvent(e, deps.publicRepos) !== undefined;

  publicFleet.get("/agents", (c) =>
    cached("agents", async () => {
      const [roster, feed] = await Promise.all([
        deps.activity.fleetRoster(),
        deps.activity.listFleetEvents({ limit: PUBLIC_COUNT_WINDOW, filter: isPublicEvent }),
      ]);
      // Roster counts are recomputed over PUBLIC events only — the stored
      // per-class totals would otherwise leak private-work tempo.
      const { agents } = publicView(feed.events, roster, deps.publicRepos);
      return { publicView: true, agents };
    }));

  publicFleet.get("/activity", async (c) => {
    const n = Number(c.req.query("limit"));
    const limit = Number.isFinite(n)
      ? Math.min(Math.max(Math.trunc(n), 1), PUBLIC_FEED_MAX)
      : PUBLIC_FEED_DEFAULT;
    return cached(`activity:${limit}`, async () => {
      const feed = await deps.activity.listFleetEvents({ limit, filter: isPublicEvent });
      // publicView re-projects what the filter admitted: the projection stays
      // the single authority on what is public, and a storage fake that
      // ignores `filter` still cannot leak. The slice is the same
      // belt-and-suspenders bound against an over-returning repo.
      const { events } = publicView(feed.events, [], deps.publicRepos);
      return { publicView: true, events: events.slice(0, limit) };
    });
  });

  app.route("/fleet/public", publicFleet);

  const sigAuth = signatureAuth(deps.agents, deps.nonces);
  // Three disjoint credential domains, chosen by path:
  //  - /admin/* (mounted above, so requests never reach this middleware) is
  //    admin-key territory.
  //  - /fleet/* is viewer-key territory: read-only dashboard credential. A
  //    valid agent signature (or the fleet registration key) is deliberately
  //    NOT accepted here. (The two GET /fleet/public routes mounted above
  //    answer first and never reach this wall; any other /fleet/public path
  //    or method still lands here and demands the viewer key.)
  //  - everything else is signature territory: a viewer key presented there
  //    hits the signature check and fails, making the viewer key read-only
  //    by construction.
  app.use("*", async (c, next) => {
    if (!isFleetPath(new URL(c.req.url).pathname)) return sigAuth(c, next);
    const viewerKey = c.req.header("x-viewer-key");
    if (!viewerKey) return c.json({ error: "missing viewer key" }, 401);
    if (!(await deps.agents.verifyViewerKey(viewerKey)))
      return c.json({ error: "invalid viewer key" }, 403);
    return next();
  });

  app.post("/register", async (c) => {
    if (deps.fleetKeyRequired) {
      const fleetKey = c.req.header("x-fleet-key");
      if (!fleetKey || !(await deps.agents.verifyFleetKey(fleetKey)))
        return c.json({ error: "invalid fleet key" }, 403);
    }
    const publicKey = c.get("verifiedPublicKey");
    // requestedCapabilities is honored ONLY where the operator's
    // AUTO_CAPABILITIES policy lists the slug AND it passes the same shape
    // bound as the admin grant route. Everything else is silently dropped —
    // registration still succeeds, so probing the request body yields no
    // error oracle on what the policy contains.
    const body = await c.req.json().catch(() => undefined) as
      { requestedCapabilities?: unknown } | undefined;
    const requested = Array.isArray(body?.requestedCapabilities)
      ? body.requestedCapabilities
      : [];
    const granted = requested.filter((cap): cap is string =>
      typeof cap === "string" && CAPABILITY_RE.test(cap)
      && deps.autoCapabilities.includes(cap));
    let registration: Awaited<ReturnType<typeof deps.agents.register>>;
    try {
      registration = await deps.agents.register(publicKey, fingerprint(publicKey), granted);
    } catch (err) {
      // #4: the middleware cannot check status here (a first registration has
      // no record yet), so the repo refuses a revoked key and this answers
      // exactly as every other route does for one: no identity, no grant.
      if (err instanceof AgentRevokedError) return c.json({ error: "revoked" }, 403);
      throw err;
    }
    const { created, ...identity } = registration;
    // Birth-only, by construction: the repo grants only when it CREATES the
    // record (created:false returns the existing record untouched), and the
    // ledger event is written only on that same birth. An already-registered
    // agent re-posting /register can never self-escalate or mint spurious
    // grant events.
    if (created) {
      for (const capability of identity.capabilities ?? []) {
        try {
          // The API observed itself apply the deployment policy, so this —
          // like the proxy's provision event — is infrastructure attestation,
          // marked distinct from operator grants by detail.policy = "auto".
          await deps.activity.putEvent(sanitizeAttestedEvent({
            agentId: identity.agentId, ts: new Date().toISOString(),
            class: "attested", type: "capability_granted",
            summary: `capability ${capability} granted at registration by deployment policy`,
            detail: { capability, policy: "auto" },
          }));
        } catch {
          // The grant is already durable in the agent record; a ledger
          // outage must not turn a successful registration into a failure.
        }
      }
    }
    return c.json(identity);
  });

  app.get("/me", async (c) => {
    const { agentId, address, capabilities } = c.get("agent");
    const status = await deps.activity.getStatus(agentId);
    return c.json({
      agentId, address, capabilities: capabilities ?? [],
      ...(status ? { status } : {}),
    });
  });

  app.get("/emails", async (c) => {
    const limitRaw = c.req.query("limit");
    try {
      const result = await deps.emails.listEmails(c.get("agent").agentId, {
        since: c.req.query("since"),
        limit: limitRaw ? Number(limitRaw) : undefined,
        cursor: c.req.query("cursor"),
        // Explicit opt-ins; anything but the literal "true" keeps the default
        // exclusion of flagged mail.
        includeUnsolicited: c.req.query("includeUnsolicited") === "true",
        includeUnauthenticated: c.req.query("includeUnauthenticated") === "true",
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof InvalidCursorError) return c.json({ error: "invalid cursor" }, 400);
      throw err;
    }
  });

  app.get("/emails/:id", async (c) => {
    const email = await deps.emails.getEmail(c.get("agent").agentId, c.req.param("id"));
    if (!email) return c.json({ error: "not found" }, 404);
    const { bodyS3Key, ...rest } = email;
    if (bodyS3Key) {
      const body = await deps.readBody(bodyS3Key);
      return c.json({ ...rest, ...body });
    }
    return c.json(rest);
  });

  // Operator contact channel (docs/internal/specs/2026-12-03-operator-contact-
  // channel-design.md). Recipients are REGISTERED CONTACT SLUGS only: the
  // registry is written solely through admin-key paths, so no agent input can
  // introduce a new destination address, and no response or error ever echoes
  // one. From is derived from the authenticated agentId — the identity's own
  // mailbox address — so a plain reply routes back through the inbound
  // pipeline and correlates via the OUTMSG mapping written here.
  app.post("/outbound", async (c) => {
    const { agentId, address } = c.get("agent");
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b) return c.json({ error: "invalid_request" }, 400);
    if (b.channel !== undefined && b.channel !== "email")
      return c.json({ error: "only the email channel is supported" }, 400);
    const mode = b.mode === undefined ? "notify" : b.mode;
    if (mode !== "notify" && mode !== "ask")
      return c.json({ error: "mode must be notify or ask" }, 400);
    if (typeof b.subject !== "string" || b.subject.trim().length === 0)
      return c.json({ error: "subject must be a non-empty string" }, 400);
    if (typeof b.body !== "string" || b.body.trim().length === 0)
      return c.json({ error: "body must be a non-empty string" }, 400);
    if (b.sessionName !== undefined && typeof b.sessionName !== "string")
      return c.json({ error: "sessionName must be a string" }, 400);
    const to = b.to === undefined ? "operator" : b.to;
    // Invalid shape and unregistered slug answer identically: no shape oracle.
    if (typeof to !== "string" || !isValidContactSlug(to))
      return c.json({ error: "unknown contact" }, 404);
    const contact = await deps.contacts.get(to);
    if (!contact) return c.json({ error: "unknown contact" }, 404);

    // Atomic window counters (conditional ADD), not read-then-send counts: N
    // concurrent requests cannot all observe "under the cap" — exactly `limit`
    // slots exist per window, whatever the parallelism. Fixed buckets, not
    // sliding windows; a slot consumed by a request a LATER check rejects is
    // deliberately not refunded (fail closed, and refund logic would reopen a
    // race). 429s carry the bucket's reset so callers can back off honestly.
    const nowMs = now();
    const DAY_S = 86_400;
    const tooMany = (window: string, bucketMs: number) => {
      const retryAfterSeconds = Math.max(1, Math.ceil(
        ((Math.floor(nowMs / bucketMs) + 1) * bucketMs - nowMs) / 1000));
      return c.json({ error: "rate limited", window, retryAfterSeconds }, 429, {
        "retry-after": String(retryAfterSeconds),
      });
    };
    const hourBucket = `h${Math.floor(nowMs / 3_600_000)}`;
    const dayBucket = `d${Math.floor(nowMs / 86_400_000)}`;
    if (!(await deps.outbound.consumeSlot(
      agentId, hourBucket, deps.outboundHourlyLimit, nowMs, 2 * 3_600)))
      return tooMany("hour", 3_600_000);
    if (!(await deps.outbound.consumeSlot(
      agentId, dayBucket, deps.outboundDailyLimit, nowMs, 2 * DAY_S)))
      return tooMany("day", 86_400_000);
    if (!(await deps.outbound.consumeSlot(
      "FLEET", dayBucket, deps.outboundFleetDailyLimit, nowMs, 2 * DAY_S)))
      return tooMany("fleet-day", 86_400_000);

    // Subject hardening beyond the shared sanitizer: square brackets are
    // stripped (from the SUBJECT too, not just sessionName) so no agent can
    // forge another agent's "[agent N]" tag ahead of the real one, and "=?"
    // is broken so an RFC 2047 encoded-word cannot smuggle the stripped
    // bidi/zero-width class back in via the operator's decoding mail client.
    const hardenHeader = (s: string) => s.replace(/[[\]]/g, "").replace(/=\?/g, "= ?").trim();
    const subject = hardenHeader(sanitizeActivityText(b.subject, OUTBOUND_SUBJECT_MAX));
    const body = sanitizeMailText(b.body).slice(0, OUTBOUND_BODY_MAX);
    const sessionName = b.sessionName
      ? hardenHeader(sanitizeActivityText(b.sessionName, OUTBOUND_SESSION_NAME_MAX))
      : undefined;
    const tag = sessionName ? `[agent ${agentId} · ${sessionName}]` : `[agent ${agentId}]`;
    const id = ulid(nowMs);
    const sentAt = new Date(nowMs).toISOString();

    const { sesMessageId } = await deps.sendEmail({
      from: address,
      fromName: `Agent ${agentId}`,
      to: contact.email,
      subject: `${tag} ${subject}`,
      body: `${body}\n\n--\nagent ${agentId} · ${mode}`
        + `${sessionName ? ` · ${sessionName}` : ""} · outbound ${id}\n`
        + "Reply to this email to reach the agent.",
    });
    // Post-send persistence must not turn a DELIVERED email into an error:
    // a thrown 500 here invites a caller retry that re-sends real mail. The
    // slot is already consumed, so the failure cannot under-count the caps.
    let warning: string | undefined;
    try {
      await deps.outbound.putOutbound(agentId, {
        id, to, toEmail: contact.email, subject,
        bodyPreview: body.slice(0, 1000), mode, channel: "email", sesMessageId,
        ...(sessionName ? { sessionName } : {}), sentAt,
      });
    } catch (error) {
      console.error("outbound: record write failed after send", { agentId, id, error });
      warning = "email delivered, but the outbound record write failed — reply correlation is unavailable for this send";
    }
    try {
      await deps.activity.putEvent(sanitizeAttestedEvent({
        agentId, ts: sentAt, class: "attested", type: "email_sent",
        summary: `email sent to contact ${to}`,
        detail: { contact: to, mode, outboundId: id },
      }));
    } catch (error) {
      // The email is already sent and recorded; a ledger outage must not turn
      // a delivered send into an error — but it must be OBSERVABLE: this is
      // the hijack-detection audit trail, so the failure is logged loudly.
      console.error("outbound: email_sent ledger write failed", { agentId, id, error });
    }
    return c.json({ id, to, mode, ...(warning ? { warning } : {}) }, 201);
  });

  // Claimed self-reports ONLY. The class is set server-side, unconditionally:
  // no API path may ever store an agent-authored event as attested. Attested
  // events enter through the data layer (proxy/ingest), never through HTTP.
  app.post("/activity", async (c) => {
    const agentId = c.get("agent").agentId;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b) return c.json({ error: "invalid_request" }, 400);
    if (b.class !== undefined && b.class !== "claimed")
      return c.json({ error: "class is assigned by the server; self-reports are always claimed" }, 400);

    const ts = new Date().toISOString();
    let event: ActivityEvent;
    if (b.type === "status") {
      if (!STATUS_STATES.includes(b.state as AgentStatusState))
        return c.json({ error: `state must be one of ${STATUS_STATES.join("|")}` }, 400);
      if (b.label !== undefined && typeof b.label !== "string")
        return c.json({ error: "label must be a string" }, 400);
      const state = b.state as AgentStatusState;
      const label = b.label === undefined
        ? undefined
        : sanitizeActivityText(b.label, STATUS_LABEL_MAX);
      event = {
        agentId, ts, class: "claimed", type: "status",
        summary: `status: ${state}${label ? ` — ${label}` : ""}`,
        detail: { state, ...(label !== undefined ? { label } : {}) },
      };
      await deps.activity.putEvent(event);
      await deps.activity.setStatus(agentId, {
        state, ...(label !== undefined ? { label } : {}), updatedAt: ts,
      });
    } else if (b.type === "task_note") {
      if (typeof b.note !== "string" || b.note.length === 0)
        return c.json({ error: "note must be a non-empty string" }, 400);
      const note = sanitizeActivityText(b.note, TASK_NOTE_MAX);
      event = { agentId, ts, class: "claimed", type: "task_note", summary: note };
      await deps.activity.putEvent(event);
    } else {
      return c.json({
        error: "only claimed event types (status, task_note) may be self-reported; attested events are written by infrastructure only",
      }, 400);
    }
    return c.json({ event }, 201);
  });

  app.get("/agents/me/activity", async (c) => {
    const limitRaw = c.req.query("limit");
    try {
      const result = await deps.activity.listEvents(c.get("agent").agentId, {
        limit: limitRaw ? Number(limitRaw) : undefined,
        cursor: c.req.query("cursor"),
      });
      return c.json(result);
    } catch (err) {
      if (err instanceof InvalidCursorError) return c.json({ error: "invalid cursor" }, 400);
      throw err;
    }
  });

  // Viewer-key routes. Events were redacted and sanitized at write time:
  // email events carry authenticated sender domains only, claimed text is
  // sanitized+capped here, and attested summaries/details/refs get the same
  // character-strip and length cap at their central writers (proxy run(),
  // ingest). The repo maps an explicit field allowlist, so no addresses,
  // keys, or capability grants beyond the roster's own capability list can
  // appear here.
  app.get("/fleet/activity", async (c) => {
    const limitRaw = c.req.query("limit");
    const result = await deps.activity.listFleetEvents({
      limit: limitRaw ? Number(limitRaw) : undefined,
    });
    return c.json(result);
  });

  app.get("/fleet/agents", async (c) => {
    return c.json({ agents: await deps.activity.fleetRoster() });
  });

  // Operator mail reading (#107) — inside the viewer-key wall above (these
  // live under /fleet/, so the middleware already gates them; /fleet/public
  // mounts no mail route, so no unauthenticated mail surface exists). The
  // invariant of this surface: the agent's mailbox ADDRESS never travels.
  // Every serialized field is re-sanitized (records stored before the
  // strip set covered soft hyphen/zero-width characters would otherwise
  // carry an invisibly-interposed address the redaction regex cannot see)
  // and then passes through redactAddress with the agentId from the path
  // AND the fleet mail domain; a stored address field is consumed for its
  // domain and dropped, never emitted. This IS the operator's forensic
  // view, so unsolicited and auth-failed mail are included, flags visible.
  const redactMailField = (agentId: string, storedDomain?: string) => (s: string) => {
    let out = redactAddress(sanitizeMailText(s), agentId, deps.mailDomain);
    if (storedDomain && storedDomain.toLowerCase() !== deps.mailDomain.toLowerCase())
      out = redactAddress(out, agentId, storedDomain);
    return out;
  };

  app.get("/fleet/emails/:agentId", async (c) => {
    const agentId = c.req.param("agentId");
    const limitRaw = c.req.query("limit");
    try {
      const { emails, cursor } = await deps.emails.listEmails(agentId, {
        limit: limitRaw ? Number(limitRaw) : undefined,
        cursor: c.req.query("cursor"),
        includeUnsolicited: true,
        includeUnauthenticated: true,
      });
      const r = redactMailField(agentId);
      // Explicit field allowlist — the mailbox address field can never ride
      // along, and from/subject are redacted against recipient echoes.
      return c.json({
        emails: emails.map((e) => ({
          id: e.id, from: r(e.from), subject: r(e.subject), receivedAt: e.receivedAt,
          ...(e.auth !== undefined ? { auth: e.auth } : {}),
          ...(e.unsolicited !== undefined ? { unsolicited: e.unsolicited } : {}),
        })),
        ...(cursor !== undefined ? { cursor } : {}),
      });
    } catch (err) {
      if (err instanceof InvalidCursorError) return c.json({ error: "invalid cursor" }, 400);
      throw err;
    }
  });

  app.get("/fleet/emails/:agentId/:emailId", async (c) => {
    const agentId = c.req.param("agentId");
    const email = await deps.emails.getEmail(agentId, c.req.param("emailId"));
    // Unknown agent and unknown email are indistinguishable by construction:
    // both are the same storage miss, answered with one body.
    if (!email) return c.json({ error: "not found" }, 404);
    // A stored address field (if the storage shape ever carries one) adds a
    // second redaction domain and is dropped — never emitted.
    const { bodyS3Key, address, ...rest } =
      email as typeof email & { address?: string };
    const storedDomain = typeof address === "string" ? address.split("@")[1] : undefined;
    const full = bodyS3Key ? { ...rest, ...(await deps.readBody(bodyS3Key)) } : rest;
    const r = redactMailField(agentId, storedDomain);
    return c.json({
      id: full.id, from: r(full.from), subject: r(full.subject),
      receivedAt: full.receivedAt,
      text: r(full.text ?? ""),
      ...(full.html !== undefined ? { html: r(full.html) } : {}),
      links: (full.links ?? []).map(r),
      ...(full.auth !== undefined ? { auth: full.auth } : {}),
      ...(full.unsolicited !== undefined ? { unsolicited: full.unsolicited } : {}),
    });
  });

  return app;
}
