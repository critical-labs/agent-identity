import {
  DynamoDBDocumentClient, GetCommand, TransactWriteCommand, UpdateCommand,
} from "@aws-sdk/lib-dynamodb";
import {
  canonicalString, fingerprint, generateKeypair, sign, type ActivityEvent, type Keypair,
} from "@agent-identity/shared";
import { mockClient } from "aws-sdk-client-mock";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "./app.js";
import { AgentsRepo } from "./db/agents.js";

// #4: revocation is terminal. A revoked key that still holds a valid fleet
// key must never get its identity back from POST /register, never gain or
// refresh capabilities there, and never mint a second identity. Driven
// through the real AgentsRepo over an in-memory table, so the whole
// register path (middleware, route, repo, both lookups) is exercised.

const FLEET = "fleet-key";
const table = new Map<string, Record<string, unknown>>();
const k = (key: Record<string, unknown>) => `${key.PK as string}|${key.SK as string}`;
const ddb = mockClient(DynamoDBDocumentClient);

beforeEach(() => {
  table.clear();
  ddb.reset();
  table.set(k({ PK: `FLEET#${createHash("sha256").update(FLEET).digest("hex")}`, SK: "FLEET" }),
    { PK: "x", SK: "FLEET" });
  ddb.on(GetCommand).callsFake((input) => ({ Item: table.get(k(input.Key)) }));
  ddb.on(TransactWriteCommand).callsFake((input) => {
    const puts = (input.TransactItems as { Put: { Item: Record<string, unknown> } }[]).map((t) => t.Put.Item);
    if (puts.some((item) => table.has(k(item)))) {
      throw Object.assign(new Error("cancelled"), { name: "TransactionCanceledException" });
    }
    for (const item of puts) table.set(k(item), { ...item });
    return {};
  });
  ddb.on(UpdateCommand).callsFake((input) => {
    const item = table.get(k(input.Key));
    if (item && input.UpdateExpression === "SET #s = :r") item.status = input.ExpressionAttributeValues[":r"];
    return {};
  });
});

const agentItems = () => [...table.values()].filter((i) => i.SK === "AGENT");

function makeApp(autoCapabilities: string[] = []) {
  const events: ActivityEvent[] = [];
  const agents = new AgentsRepo(ddb as never, "tbl", "agents.example.com");
  const deps = {
    agents,
    emails: { listEmails: vi.fn(async () => ({ emails: [] })), getEmail: vi.fn() },
    activity: {
      putEvent: vi.fn(async (e: ActivityEvent) => { events.push(e); return "id"; }),
      getStatus: vi.fn(async () => undefined),
    },
    nonces: { recordOnce: async () => true },
    contacts: {}, outbound: {}, sendEmail: vi.fn(), readBody: vi.fn(),
    outboundHourlyLimit: 10, outboundDailyLimit: 50, outboundFleetDailyLimit: 200,
    fleetKeyRequired: true, publicRepos: [], mailDomain: "agents.example.com", autoCapabilities,
  } as unknown as Deps;
  return { app: createApp(deps), agents, events };
}

function request(kp: Keypair, method: string, path: string, body = "", fleetKey: string | null = FLEET) {
  const timestamp = new Date().toISOString();
  return {
    method,
    body: body || undefined,
    headers: {
      "x-agent-key": kp.publicKeySpkiBase64,
      "x-agent-timestamp": timestamp,
      "x-agent-signature": sign(canonicalString(method, path, timestamp, body), kp.privateKeyPem),
      ...(fleetKey !== null ? { "x-fleet-key": fleetKey } : {}),
      ...(body ? { "content-type": "application/json" } : {}),
    },
  };
}

describe("POST /register for a revoked key (#4)", () => {
  it("register → revoke → register again is 403 revoked, with no identity in the body", async () => {
    const { app, agents } = makeApp();
    const kp = generateKeypair();
    const first = await app.request("/register", request(kp, "POST", "/register"));
    expect(first.status).toBe(200);
    const born = await first.json() as { agentId: string; address: string };

    await agents.revoke(fingerprint(kp.publicKeySpkiBase64));

    const again = await app.request("/register", request(kp, "POST", "/register"));
    expect(again.status).toBe(403);
    const text = await again.text();
    expect(JSON.parse(text)).toEqual({ error: "revoked" });
    expect(text).not.toContain(born.agentId);
    // Every other route already refused it; that does not change.
    const me = await app.request("/me", request(kp, "GET", "/me"));
    expect(me.status).toBe(403);
  });

  it("never grants or refreshes capabilities, never writes, never mints a second identity", async () => {
    const { app, agents, events } = makeApp(["github"]);
    const kp = generateKeypair();
    const body = JSON.stringify({ requestedCapabilities: ["github"] });
    await app.request("/register", request(kp, "POST", "/register"));
    await agents.revoke(fingerprint(kp.publicKeySpkiBase64));
    const before = JSON.stringify([...table.entries()]);
    events.length = 0;

    const res = await app.request("/register", request(kp, "POST", "/register", body));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "revoked" });
    // The table is byte-for-byte unchanged: no grant on the old record, no new record.
    expect(JSON.stringify([...table.entries()])).toBe(before);
    expect(agentItems()).toHaveLength(1);
    expect(agentItems()[0]!.status).toBe("revoked");
    expect(agentItems()[0]).not.toHaveProperty("capabilities");
    expect(events).toEqual([]);
  });

  it("refuses a revoked operator mailbox the same way", async () => {
    const { app } = makeApp();
    const kp = generateKeypair();
    const fp = fingerprint(kp.publicKeySpkiBase64);
    table.set(k({ PK: "ADDR#ops", SK: "ADDR" }), { PK: "ADDR#ops", SK: "ADDR", fingerprint: fp });
    table.set(k({ PK: `AGENT#${fp}`, SK: "AGENT" }), {
      PK: `AGENT#${fp}`, SK: "AGENT", agentId: "ops", address: "ops@agents.example.com",
      publicKey: kp.publicKeySpkiBase64, status: "revoked", createdAt: "t", mailbox: true,
    });
    const res = await app.request("/register", request(kp, "POST", "/register"));
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "revoked" });
  });

  it("checks the fleet key first: without it, revocation is not disclosed", async () => {
    const { app, agents } = makeApp();
    const kp = generateKeypair();
    await app.request("/register", request(kp, "POST", "/register"));
    await agents.revoke(fingerprint(kp.publicKeySpkiBase64));
    for (const fleet of [null, "wrong"]) {
      const res = await app.request("/register", request(kp, "POST", "/register", "", fleet));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: "invalid fleet key" });
    }
  });

  it("an active key still re-registers idempotently", async () => {
    const { app } = makeApp();
    const kp = generateKeypair();
    const a = await (await app.request("/register", request(kp, "POST", "/register"))).json();
    const b = await app.request("/register", request(kp, "POST", "/register"));
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual(a);
    expect(agentItems()).toHaveLength(1);
  });
});
