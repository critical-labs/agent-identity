import { canonicalString, generateKeypair, sign } from "@agent-identity/shared";
import { GetCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "./app.js";
import { AgentsRepo } from "./db/agents.js";
import { InvalidCursorError } from "./db/emails.js";
import type { NoncesRepo } from "./db/nonces.js";

const kp = generateKeypair();

function signed(method: string, path: string, body = "") {
  const timestamp = new Date().toISOString();
  return {
    method,
    body: body || undefined,
    headers: {
      "x-agent-key": kp.publicKeySpkiBase64,
      "x-agent-timestamp": timestamp,
      "x-agent-signature": sign(canonicalString(method, path, timestamp, body), kp.privateKeyPem),
      ...(body ? { "content-type": "application/json" } : {}),
    },
  };
}

const agent = { agentId: "482913", address: "482913@d", status: "active" as const, publicKey: kp.publicKeySpkiBase64, createdAt: "t" };

const permissiveNonces: NoncesRepo = { recordOnce: async () => true } as never;

function makeDeps(overrides: Record<string, unknown> = {}): Deps {
  return {
    agents: {
      getByFingerprint: vi.fn(async () => agent),
      register: vi.fn(async () => ({ agentId: "482913", address: "482913@d" })),
      verifyFleetKey: vi.fn(async () => true),
      verifyAdminKey: vi.fn(async (k: string) => k === "adm-good"),
      addCapability: vi.fn(async () => ["github"]),
      removeCapability: vi.fn(async () => []),

      verifyViewerKey: vi.fn(async (k: string) => k === "vk"),
      ...overrides,
    } as never,
    emails: {
      listEmails: vi.fn(async () => ({ emails: [] })),
      getEmail: vi.fn(async () => undefined),
      ...overrides,
    } as never,
    activity: {
      putEvent: vi.fn(async () => "id"),
      listEvents: vi.fn(async () => ({ events: [] })),
      setStatus: vi.fn(async () => {}),
      getStatus: vi.fn(async () => undefined),
      listFleetEvents: vi.fn(async () => ({ events: [] })),
      fleetRoster: vi.fn(async () => []),
      ...overrides,
    } as never,
    nonces: permissiveNonces,
    contacts: {
      get: vi.fn(async () => undefined),
      put: vi.fn(async () => {}),
      list: vi.fn(async () => []),
      remove: vi.fn(async () => {}),
      ...overrides,
    } as never,
    outbound: {
      putOutbound: vi.fn(async () => {}),
      consumeSlot: vi.fn(async () => true),
      ...overrides,
    } as never,
    sendEmail: (overrides.sendEmail as Deps["sendEmail"])
      ?? vi.fn(async () => ({ sesMessageId: "ses-test" })),
    outboundHourlyLimit: (overrides.outboundHourlyLimit as number) ?? 10,
    outboundDailyLimit: (overrides.outboundDailyLimit as number) ?? 50,
    outboundFleetDailyLimit: (overrides.outboundFleetDailyLimit as number) ?? 200,
    readBody: vi.fn(async () => ({ text: "overflow", html: undefined, links: [] })),
    fleetKeyRequired: true,
    publicRepos: [],
    mailDomain: "agents.example.com",
    autoCapabilities: (overrides.autoCapabilities as string[]) ?? [],
  };
}

describe("app", () => {
  it("POST /register verifies fleet key and registers", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const req = signed("POST", "/register");
    const res = await app.request("/register", {
      ...req, headers: { ...req.headers, "x-fleet-key": "fk" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agentId: "482913", address: "482913@d" });
  });

  it("POST /register without fleet key is 403", async () => {
    const deps = makeDeps({ verifyFleetKey: vi.fn(async () => false) as never });
    const app = createApp(deps);
    const res = await app.request("/register", signed("POST", "/register"));
    expect(res.status).toBe(403);
  });

  it("POST /register with a granting policy mints the capability at birth and returns it", async () => {
    const register = vi.fn(async () => ({
      agentId: "482913", address: "482913@d", capabilities: ["github"], created: true,
    }));
    const deps = makeDeps({ autoCapabilities: ["github"], register: register as never });
    const app = createApp(deps);
    const body = JSON.stringify({ requestedCapabilities: ["github"] });
    const req = signed("POST", "/register", body);
    const res = await app.request("/register", {
      ...req, headers: { ...req.headers, "x-fleet-key": "fk" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      agentId: "482913", address: "482913@d", capabilities: ["github"],
    });
    expect(register).toHaveBeenCalledWith(kp.publicKeySpkiBase64, expect.any(String), ["github"]);
  });

  it("POST /register auto-grant writes an attested capability_granted event with policy detail", async () => {
    const register = vi.fn(async () => ({
      agentId: "482913", address: "482913@d", capabilities: ["github"], created: true,
    }));
    const deps = makeDeps({ autoCapabilities: ["github"], register: register as never });
    const app = createApp(deps);
    const body = JSON.stringify({ requestedCapabilities: ["github"] });
    const req = signed("POST", "/register", body);
    await app.request("/register", {
      ...req, headers: { ...req.headers, "x-fleet-key": "fk" },
    });
    expect(deps.activity.putEvent).toHaveBeenCalledTimes(1);
    expect(deps.activity.putEvent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "482913", class: "attested", type: "capability_granted",
      detail: expect.objectContaining({ policy: "auto", capability: "github" }),
    }));
  });

  it("POST /register ignores requested capabilities outside the policy — success, no grant, no error oracle", async () => {
    const register = vi.fn(async () => ({
      agentId: "482913", address: "482913@d", capabilities: ["github"], created: true,
    }));
    const deps = makeDeps({ autoCapabilities: ["github"], register: register as never });
    const app = createApp(deps);
    const body = JSON.stringify({ requestedCapabilities: ["github", "aws-admin"] });
    const req = signed("POST", "/register", body);
    const res = await app.request("/register", {
      ...req, headers: { ...req.headers, "x-fleet-key": "fk" },
    });
    expect(res.status).toBe(200);
    expect(register).toHaveBeenCalledWith(kp.publicKeySpkiBase64, expect.any(String), ["github"]);
  });

  it("POST /register with an EMPTY policy grants nothing regardless of the body", async () => {
    const register = vi.fn(async () => ({
      agentId: "482913", address: "482913@d", capabilities: [], created: true,
    }));
    const deps = makeDeps({ register: register as never }); // autoCapabilities defaults to []
    const app = createApp(deps);
    const body = JSON.stringify({ requestedCapabilities: ["github"] });
    const req = signed("POST", "/register", body);
    const res = await app.request("/register", {
      ...req, headers: { ...req.headers, "x-fleet-key": "fk" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agentId: "482913", address: "482913@d", capabilities: [] });
    expect(register).toHaveBeenCalledWith(kp.publicKeySpkiBase64, expect.any(String), []);
    expect(deps.activity.putEvent).not.toHaveBeenCalled();
  });

  it("POST /register applies the admin route's capability shape bound to policy grants", async () => {
    const register = vi.fn(async () => ({
      agentId: "482913", address: "482913@d", capabilities: [], created: true,
    }));
    // Even a policy entry that violates the slug bound can never be granted.
    const deps = makeDeps({ autoCapabilities: ["BAD!cap", "github"], register: register as never });
    const app = createApp(deps);
    const body = JSON.stringify({ requestedCapabilities: ["BAD!cap"] });
    const req = signed("POST", "/register", body);
    const res = await app.request("/register", {
      ...req, headers: { ...req.headers, "x-fleet-key": "fk" },
    });
    expect(res.status).toBe(200);
    expect(register).toHaveBeenCalledWith(kp.publicKeySpkiBase64, expect.any(String), []);
    expect(deps.activity.putEvent).not.toHaveBeenCalled();
  });

  it("POST /register re-register cannot self-escalate: existing record, no retro-grant, no event", async () => {
    // The repo reports created:false — this key already has a record whose
    // capabilities are empty. Asking again with the policy ON must not grant.
    const register = vi.fn(async () => ({
      agentId: "482913", address: "482913@d", capabilities: [], created: false,
    }));
    const deps = makeDeps({ autoCapabilities: ["github"], register: register as never });
    const app = createApp(deps);
    const body = JSON.stringify({ requestedCapabilities: ["github"] });
    const req = signed("POST", "/register", body);
    const res = await app.request("/register", {
      ...req, headers: { ...req.headers, "x-fleet-key": "fk" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agentId: "482913", address: "482913@d", capabilities: [] });
    expect(deps.activity.putEvent).not.toHaveBeenCalled();
  });

  describe("POST /register is idempotent over HTTP (#7)", () => {
    // The real AgentsRepo over an in-memory table that keeps DynamoDB's
    // all-or-nothing attribute_not_exists rule, so these pin the route AND the
    // repo path it relies on: a second call with the same key must come back
    // 200 with the same identity, never 4xx/5xx and never a second identity.
    function realRepoDeps() {
      const items = new Map<string, Record<string, unknown>>();
      const key = (k: { PK: unknown; SK: unknown }) => `${String(k.PK)}|${String(k.SK)}`;
      items.set(key({ PK: `FLEET#${createHash("sha256").update("fk").digest("hex")}`, SK: "FLEET" }),
        { PK: "FLEET", SK: "FLEET" });
      let transactions = 0;
      // Set to make the next transaction find its ADDR# key already taken by
      // another identity, as when two keys draw the same random id.
      let collide = false;
      const ddb = {
        async send(cmd: unknown) {
          await Promise.resolve(); // yield, so concurrent requests interleave
          if (cmd instanceof GetCommand) {
            const k = cmd.input.Key as { PK: unknown; SK: unknown };
            return { Item: items.get(key(k)) };
          }
          if (cmd instanceof TransactWriteCommand) {
            transactions++;
            const puts = (cmd.input.TransactItems ?? []).map((t) => {
              if (!t.Put) throw new Error("unsupported transaction item");
              return t.Put;
            });
            // As DynamoDB: a Put is refused only when it carries a condition
            // that fails, and one refusal cancels the whole transaction. A
            // Put without a condition overwrites. Any other condition is
            // unsupported, so the fake cannot drift from the repo silently.
            if (collide) {
              collide = false;
              const addr = puts.find((put) => String(put.Item?.PK).startsWith("ADDR#"))!.Item!;
              items.set(key(addr as { PK: unknown; SK: unknown }), { ...addr, fingerprint: "someone-else" });
            }
            const refused = puts.some((put) => {
              const item = put.Item as { PK: unknown; SK: unknown };
              if (put.ConditionExpression === undefined) return false;
              if (put.ConditionExpression !== "attribute_not_exists(PK)") {
                throw new Error(`unsupported condition ${put.ConditionExpression}`);
              }
              return items.has(key(item));
            });
            if (refused) {
              throw Object.assign(new Error("conditional check failed"),
                { name: "TransactionCanceledException" });
            }
            for (const put of puts) items.set(key(put.Item as { PK: unknown; SK: unknown }), put.Item!);
            return {};
          }
          throw new Error(`unexpected command ${(cmd as object).constructor.name}`);
        },
      };
      const deps = makeDeps({ autoCapabilities: ["github"] });
      deps.agents = new AgentsRepo(ddb as never, "tbl", "agents.example.com");
      return {
        deps, transactions: () => transactions, items,
        collideNextAddress: () => { collide = true; },
      };
    }

    async function registerOnce(app: ReturnType<typeof createApp>) {
      const req = signed("POST", "/register", JSON.stringify({ requestedCapabilities: ["github"] }));
      const res = await app.request("/register", { ...req, headers: { ...req.headers, "x-fleet-key": "fk" } });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    }

    it("two signed calls in turn both return 200 with identical bodies", async () => {
      const { deps, transactions } = realRepoDeps();
      const app = createApp(deps);
      const first = await registerOnce(app);
      const second = await registerOnce(app);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      expect(first.body).toMatchObject({ address: `${String(first.body.agentId)}@agents.example.com` });
      expect(second.body).toEqual(first.body);
      expect(transactions()).toBe(1);
      expect(deps.activity.putEvent).toHaveBeenCalledTimes(1);
    });

    it("two concurrent calls both return 200 with identical bodies (the loser reads the winner)", async () => {
      const { deps, transactions } = realRepoDeps();
      const app = createApp(deps);
      const [a, b] = await Promise.all([registerOnce(app), registerOnce(app)]);
      expect(a.status).toBe(200);
      expect(b.status).toBe(200);
      expect(b.body).toEqual(a.body);
      // Both passed the pre-check, so both tried to write; one transaction lost.
      expect(transactions()).toBe(2);
      expect(deps.activity.putEvent).toHaveBeenCalledTimes(1);
    });

    it("never takes over an address another identity holds: it retries with a new id", async () => {
      const { deps, transactions, items, collideNextAddress } = realRepoDeps();
      const app = createApp(deps);
      collideNextAddress();
      const first = await registerOnce(app);
      const second = await registerOnce(app);
      expect(first.status).toBe(200);
      expect(second.body).toEqual(first.body);
      expect(transactions()).toBe(2);
      // The other identity keeps its address; ours points at our key.
      const taken = [...items.values()].filter((it) => it.fingerprint === "someone-else");
      expect(taken).toHaveLength(1);
      expect(taken[0]!.PK).not.toBe(`ADDR#${String(first.body.agentId)}`);
      const ours = items.get(`ADDR#${String(first.body.agentId)}|ADDR`)?.fingerprint;
      expect(items.get(`AGENT#${String(ours)}|AGENT`)?.agentId).toBe(first.body.agentId);
    });
  });

  it("GET /me returns caller identity", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/me", signed("GET", "/me"));
    expect(await res.json()).toEqual({ agentId: "482913", address: "482913@d", capabilities: [] });
  });

  it("GET /me returns capabilities (empty when untagged)", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/me", signed("GET", "/me"));
    expect(await res.json()).toEqual({ agentId: "482913", address: "482913@d", capabilities: [] });
  });

  it("GET /me returns capabilities when the record is tagged", async () => {
    const deps = makeDeps({
      getByFingerprint: vi.fn(async () => ({ ...agent, capabilities: ["github"] })) as never,
    });
    const app = createApp(deps);
    const res = await app.request("/me", signed("GET", "/me"));
    expect(await res.json()).toEqual(
      expect.objectContaining({ capabilities: ["github"] }),
    );
  });

  it("GET /emails passes since/limit and scopes to caller", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const path = "/emails?since=2026-07-01T00%3A00%3A00Z&limit=5";
    const res = await app.request(path, signed("GET", path));
    expect(res.status).toBe(200);
    expect(deps.emails.listEmails).toHaveBeenCalledWith("482913", {
      since: "2026-07-01T00:00:00Z", limit: 5, cursor: undefined,
      includeUnsolicited: false, includeUnauthenticated: false,
    });
  });

  it("GET /emails opts into unsolicited and unauthenticated mail via query params", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const path = "/emails?includeUnsolicited=true&includeUnauthenticated=true";
    const res = await app.request(path, signed("GET", path));
    expect(res.status).toBe(200);
    expect(deps.emails.listEmails).toHaveBeenCalledWith("482913",
      expect.objectContaining({ includeUnsolicited: true, includeUnauthenticated: true }));
  });

  it("GET /emails returns 400 for a malformed cursor", async () => {
    const deps = makeDeps({
      listEmails: vi.fn(async () => { throw new InvalidCursorError("malformed cursor"); }) as never,
    });
    const app = createApp(deps);
    const path = "/emails?cursor=notacursor";
    const res = await app.request(path, signed("GET", path));
    expect(res.status).toBe(400);
  });

  it("GET /emails/:id 404s on missing/foreign email", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/emails/01ABC", signed("GET", "/emails/01ABC"));
    expect(res.status).toBe(404);
  });

  it("GET /emails/:id surfaces auth verdicts read-only", async () => {
    const deps = makeDeps({
      getEmail: vi.fn(async () => ({
        id: "01ABC", from: "a", subject: "s", receivedAt: "t",
        text: "hi", links: [], auth: { spf: "FAIL", dkim: "PASS", dmarc: "GRAY" },
      })) as never,
    });
    const app = createApp(deps);
    const res = await app.request("/emails/01ABC", signed("GET", "/emails/01ABC"));
    const body = await res.json();
    expect(body.auth).toEqual({ spf: "FAIL", dkim: "PASS", dmarc: "GRAY" });
  });

  it("GET /emails/:id omits auth for records stored before verdict capture", async () => {
    const deps = makeDeps({
      getEmail: vi.fn(async () => ({
        id: "01ABC", from: "a", subject: "s", receivedAt: "t", text: "hi", links: [],
      })) as never,
    });
    const app = createApp(deps);
    const res = await app.request("/emails/01ABC", signed("GET", "/emails/01ABC"));
    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty("auth");
  });

  it("GET /emails/:id reads through bodyS3Key overflow", async () => {
    const deps = makeDeps({
      getEmail: vi.fn(async () => ({
        id: "01ABC", from: "a", subject: "s", receivedAt: "t",
        text: "", links: [], bodyS3Key: "bodies/482913/01ABC.json",
      })) as never,
    });
    const app = createApp(deps);
    const res = await app.request("/emails/01ABC", signed("GET", "/emails/01ABC"));
    const body = await res.json();
    expect(body.text).toBe("overflow");
    expect(deps.readBody).toHaveBeenCalledWith("bodies/482913/01ABC.json");
  });
});

describe("admin capability routes", () => {
  const grantPath = "/admin/agents/482913/capabilities";
  const grant = (headers: Record<string, string>, body = JSON.stringify({ capability: "github" })) => ({
    method: "POST", body, headers: { "content-type": "application/json", ...headers },
  });

  it("POST grants a capability with a valid admin key", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request(grantPath, grant({ "x-admin-key": "adm-good" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agentId: "482913", capabilities: ["github"] });
    expect((deps.agents as never as { addCapability: unknown }).addCapability)
      .toHaveBeenCalledWith("482913", "github");
  });

  it("DELETE removes a capability with a valid admin key", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request(`${grantPath}/github`, {
      method: "DELETE", headers: { "x-admin-key": "adm-good" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ agentId: "482913", capabilities: [] });
    expect((deps.agents as never as { removeCapability: unknown }).removeCapability)
      .toHaveBeenCalledWith("482913", "github");
  });

  it("missing admin key is 403 without consulting key verification", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request(grantPath, grant({}));
    expect(res.status).toBe(403);
    const a = deps.agents as never as { verifyAdminKey: ReturnType<typeof vi.fn>; addCapability: ReturnType<typeof vi.fn> };
    expect(a.verifyAdminKey).not.toHaveBeenCalled();
    expect(a.addCapability).not.toHaveBeenCalled();
  });

  it("invalid admin key is 403 with a body identical to the missing-key case", async () => {
    const app = createApp(makeDeps());
    const missing = await app.request(grantPath, grant({}));
    const invalid = await app.request(grantPath, grant({ "x-admin-key": "adm-wrong" }));
    expect(invalid.status).toBe(403);
    expect(await invalid.text()).toBe(await missing.text());
  });

  it("the fleet key is not accepted via x-fleet-key", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request(grantPath, grant({ "x-fleet-key": "fk" }));
    expect(res.status).toBe(403);
    const a = deps.agents as never as { verifyFleetKey: ReturnType<typeof vi.fn>; addCapability: ReturnType<typeof vi.fn> };
    expect(a.verifyFleetKey).not.toHaveBeenCalled();
    expect(a.addCapability).not.toHaveBeenCalled();
  });

  it("a fleet key pasted into x-admin-key fails the admin lookup", async () => {
    // verifyAdminKey only matches ADMINKEY# records; the mock mirrors that by
    // rejecting anything but the minted admin key.
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request(grantPath, grant({ "x-admin-key": "fleet-key-value" }));
    expect(res.status).toBe(403);
  });

  it("a valid agent signature is not accepted in place of the admin key", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const body = JSON.stringify({ capability: "github" });
    const req = signed("POST", grantPath, body);
    const res = await app.request(grantPath, req);
    expect(res.status).toBe(403);
    const a = deps.agents as never as { getByFingerprint: ReturnType<typeof vi.fn>; addCapability: ReturnType<typeof vi.fn> };
    expect(a.getByFingerprint).not.toHaveBeenCalled();
    expect(a.addCapability).not.toHaveBeenCalled();
  });

  it("an oversized admin key is rejected before any verification", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request(grantPath, grant({ "x-admin-key": "a".repeat(10_000) }));
    expect(res.status).toBe(403);
    expect((deps.agents as never as { verifyAdminKey: ReturnType<typeof vi.fn> }).verifyAdminKey)
      .not.toHaveBeenCalled();
  });

  it("rejects a malformed capability with 400", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    for (const body of ["{nope", JSON.stringify({}), JSON.stringify({ capability: "../ADMIN" })]) {
      const res = await app.request(grantPath, grant({ "x-admin-key": "adm-good" }, body));
      expect(res.status).toBe(400);
    }
    expect((deps.agents as never as { addCapability: ReturnType<typeof vi.fn> }).addCapability)
      .not.toHaveBeenCalled();
  });

  it("404s for an unknown agentId", async () => {
    const deps = makeDeps({ addCapability: vi.fn(async () => undefined) as never });
    const app = createApp(deps);
    const res = await app.request(grantPath, grant({ "x-admin-key": "adm-good" }));
    expect(res.status).toBe(404);
  });

  it("the admin key does not authorize agent routes", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/me", { headers: { "x-admin-key": "adm-good" } });
    expect(res.status).toBe(401);
  });
});

const cp = (...codes: number[]) => String.fromCodePoint(...codes);

const postActivity = (app: ReturnType<typeof createApp>, body: unknown) => {
  const payload = JSON.stringify(body);
  return app.request("/activity", signed("POST", "/activity", payload));
};

describe("POST /activity (claimed self-reports)", () => {
  it("stores a status event as claimed and overwrites the STATUS row", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await postActivity(app, { type: "status", state: "working", label: "shipping" });
    expect(res.status).toBe(201);
    const putEvent = (deps.activity as never as { putEvent: ReturnType<typeof vi.fn> }).putEvent;
    expect(putEvent).toHaveBeenCalledWith(expect.objectContaining({
      agentId: "482913", class: "claimed", type: "status",
      detail: expect.objectContaining({ state: "working", label: "shipping" }),
    }));
    const setStatus = (deps.activity as never as { setStatus: ReturnType<typeof vi.fn> }).setStatus;
    expect(setStatus).toHaveBeenCalledWith("482913", expect.objectContaining({
      state: "working", label: "shipping",
    }));
  });

  it("stores a task_note as claimed without touching the STATUS row", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await postActivity(app, { type: "task_note", note: "wrote tests" });
    expect(res.status).toBe(201);
    const putEvent = (deps.activity as never as { putEvent: ReturnType<typeof vi.fn> }).putEvent;
    expect(putEvent).toHaveBeenCalledWith(expect.objectContaining({
      class: "claimed", type: "task_note", summary: "wrote tests",
    }));
    const setStatus = (deps.activity as never as { setStatus: ReturnType<typeof vi.fn> }).setStatus;
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("400s every laundering attempt: attested class or attested type from a client", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    for (const body of [
      { type: "forge_commit", summary: "I totally committed" },
      { class: "attested", type: "status", state: "working" },
      { class: "attested", type: "forge_pr" },
      { type: "email_received" },
      { type: "capability_granted" },
    ]) {
      const res = await postActivity(app, body);
      expect(res.status).toBe(400);
    }
    const putEvent = (deps.activity as never as { putEvent: ReturnType<typeof vi.fn> }).putEvent;
    expect(putEvent).not.toHaveBeenCalled();
  });

  it("accepts an explicit claimed class (it is what the server sets anyway)", async () => {
    const app = createApp(makeDeps());
    const res = await postActivity(app, { class: "claimed", type: "task_note", note: "n" });
    expect(res.status).toBe(201);
  });

  it("validates status state and note presence", async () => {
    const app = createApp(makeDeps());
    expect((await postActivity(app, { type: "status", state: "napping" })).status).toBe(400);
    expect((await postActivity(app, { type: "status" })).status).toBe(400);
    expect((await postActivity(app, { type: "task_note" })).status).toBe(400);
    expect((await postActivity(app, { type: "task_note", note: "" })).status).toBe(400);
    expect((await postActivity(app, { type: "task_note", note: 42 })).status).toBe(400);
  });

  it("sanitizes and caps agent-supplied strings at write time", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const label = `evil${cp(0x1b)}[31m` + "x".repeat(200);
    await postActivity(app, { type: "status", state: "blocked", label });
    const putEvent = (deps.activity as never as { putEvent: ReturnType<typeof vi.fn> }).putEvent;
    const stored = putEvent.mock.calls[0][0] as { detail: { label: string } };
    expect(stored.detail.label).not.toContain(cp(0x1b));
    expect(stored.detail.label.length).toBe(120);

    await postActivity(app, { type: "task_note", note: `n${cp(0x202e)}` + "y".repeat(600) });
    const note = (putEvent.mock.calls[1][0] as { summary: string }).summary;
    expect(note).not.toContain(cp(0x202e));
    expect(note.length).toBe(500);
  });
});

describe("GET /agents/me/activity", () => {
  it("returns the caller's own feed with cursor pagination", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const path = "/agents/me/activity?limit=5&cursor=abc";
    const res = await app.request(path, signed("GET", path));
    expect(res.status).toBe(200);
    const listEvents = (deps.activity as never as { listEvents: ReturnType<typeof vi.fn> }).listEvents;
    expect(listEvents).toHaveBeenCalledWith("482913", { limit: 5, cursor: "abc" });
  });

  it("400s a malformed cursor", async () => {
    const deps = makeDeps({
      listEvents: vi.fn(async () => { throw new InvalidCursorError("malformed cursor"); }) as never,
    });
    const app = createApp(deps);
    const path = "/agents/me/activity?cursor=nope";
    const res = await app.request(path, signed("GET", path));
    expect(res.status).toBe(400);
  });
});

describe("GET /me recorded status", () => {
  it("carries the server-recorded status with freshness", async () => {
    const deps = makeDeps({
      getStatus: vi.fn(async () => ({
        state: "working", label: "l", updatedAt: "t", stale: false,
      })) as never,
    });
    const app = createApp(deps);
    const res = await app.request("/me", signed("GET", "/me"));
    expect(await res.json()).toEqual(expect.objectContaining({
      status: { state: "working", label: "l", updatedAt: "t", stale: false },
    }));
  });
});

describe("fleet routes auth matrix", () => {
  it("viewer key grants GET /fleet/activity and GET /fleet/agents", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    for (const path of ["/fleet/activity", "/fleet/agents"]) {
      const res = await app.request(path, { headers: { "x-viewer-key": "vk" } });
      expect(res.status).toBe(200);
    }
  });

  it("missing viewer key is 401; wrong viewer key is 403", async () => {
    const app = createApp(makeDeps());
    expect((await app.request("/fleet/activity")).status).toBe(401);
    expect((await app.request("/fleet/activity", { headers: { "x-viewer-key": "wrong" } })).status).toBe(403);
  });

  it("a valid agent signature does NOT open fleet routes", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/fleet/activity", signed("GET", "/fleet/activity"));
    expect(res.status).toBe(401);
  });

  it("the fleet (registration) key does NOT open fleet routes", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    expect((await app.request("/fleet/activity", { headers: { "x-fleet-key": "fk" } })).status).toBe(401);
    // Presenting the fleet key VALUE as a viewer key must also fail: viewer
    // keys live in their own credential partition.
    expect((await app.request("/fleet/activity", { headers: { "x-viewer-key": "fk" } })).status).toBe(403);
  });

  it("the viewer key is rejected on every non-fleet route", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const attempts: [string, string, unknown][] = [
      ["POST", "/activity", { type: "task_note", note: "n" }],
      ["GET", "/emails", undefined],
      ["GET", "/me", undefined],
      ["GET", "/agents/me/activity", undefined],
      ["POST", "/register", undefined],
    ];
    for (const [method, path, body] of attempts) {
      const res = await app.request(path, {
        method,
        body: body ? JSON.stringify(body) : undefined,
        headers: { "x-viewer-key": "vk" },
      });
      expect(res.status).toBe(401);
    }
    const putEvent = (deps.activity as never as { putEvent: ReturnType<typeof vi.fn> }).putEvent;
    expect(putEvent).not.toHaveBeenCalled();
  });

  it("GET /fleet/activity serves the fleet feed", async () => {
    const deps = makeDeps({
      listFleetEvents: vi.fn(async () => ({
        events: [{ agentId: "1", ts: "t", class: "attested", type: "email_received", summary: "email received from github.com", detail: { senderDomain: "github.com" } }],
      })) as never,
    });
    const app = createApp(deps);
    const res = await app.request("/fleet/activity?limit=10", { headers: { "x-viewer-key": "vk" } });
    const body = await res.json();
    expect(body.events).toHaveLength(1);
    const listFleetEvents = (deps.activity as never as { listFleetEvents: ReturnType<typeof vi.fn> }).listFleetEvents;
    expect(listFleetEvents).toHaveBeenCalledWith({ limit: 10 });
  });

  it("GET /fleet/agents serves the roster", async () => {
    const deps = makeDeps({
      fleetRoster: vi.fn(async () => [
        { agentId: "1", capabilities: ["github"], counts: { attested: 2, claimed: 1 } },
      ]) as never,
    });
    const app = createApp(deps);
    const res = await app.request("/fleet/agents", { headers: { "x-viewer-key": "vk" } });
    expect(await res.json()).toEqual({
      agents: [{ agentId: "1", capabilities: ["github"], counts: { attested: 2, claimed: 1 } }],
    });
  });
});

describe("CORS preflight (the $default route swallows OPTIONS before API GW CORS)", () => {
  it("answers OPTIONS on fleet routes with 204 + CORS headers, no auth required", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/fleet/agents", { method: "OPTIONS", headers: { origin: "http://x" } });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("access-control-allow-headers")).toContain("x-viewer-key");
    expect(res.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("OPTIONS never leaks data and real methods stay gated", async () => {
    const app = createApp(makeDeps());
    const pre = await app.request("/me", { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(await pre.text()).toBe("");
    const real = await app.request("/me");
    expect(real.status).toBe(401);
  });
});

describe("public tier response cache", () => {
  it("serves repeat public reads within the TTL from memory (one storage read)", async () => {
    const deps = makeDeps();
    let now = 1_000_000;
    const app = createApp(deps, () => now);
    await app.request("/fleet/public/activity");
    now += 5_000;
    await app.request("/fleet/public/activity");
    expect((deps.activity.listFleetEvents as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
    now += 6_000;
    await app.request("/fleet/public/activity");
    expect((deps.activity.listFleetEvents as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
  });

  it("keyed and agent routes are never cached", async () => {
    const deps = makeDeps();
    let now = 2_000_000;
    const app = createApp(deps, () => now);
    await app.request("/fleet/agents", { headers: { "x-viewer-key": "vk" } });
    await app.request("/fleet/agents", { headers: { "x-viewer-key": "vk" } });
    expect((deps.activity.fleetRoster as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(2);
  });
});
