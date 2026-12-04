// Attack tests for the operator contact channel: each test pins a property
// that keeps POST /outbound from becoming a spam, exfiltration, or spoofing
// primitive. A failure here is a route bug — fix the route, never the test.
import { canonicalString, generateKeypair, sign } from "@agent-identity/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp, type Deps } from "./app.js";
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

const agent = {
  agentId: "482913", address: "482913@agents.example.com",
  status: "active" as const, publicKey: kp.publicKeySpkiBase64, createdAt: "t",
};
const operator = { slug: "operator", email: "op@example.com", createdAt: "t" };

function makeDeps(overrides: Record<string, unknown> = {}): Deps {
  return {
    agents: {
      getByFingerprint: vi.fn(async () => agent),
      verifyFleetKey: vi.fn(async () => true),
      verifyAdminKey: vi.fn(async () => false),
      verifyViewerKey: vi.fn(async () => false),
      register: vi.fn(), addCapability: vi.fn(), removeCapability: vi.fn(),
    } as never,
    emails: {
      listEmails: vi.fn(async () => ({ emails: [] })),
      getEmail: vi.fn(async () => undefined),
    } as never,
    activity: {
      putEvent: vi.fn(async () => "id"),
      listEvents: vi.fn(async () => ({ events: [] })),
      setStatus: vi.fn(), getStatus: vi.fn(async () => undefined),
      listFleetEvents: vi.fn(async () => ({ events: [] })),
      fleetRoster: vi.fn(async () => []),
    } as never,
    nonces: { recordOnce: async () => true } as never as NoncesRepo,
    contacts: {
      get: vi.fn(async (s: string) => (s === "operator" ? operator : undefined)),
      put: vi.fn(async () => {}),
      list: vi.fn(async () => [operator]),
      remove: vi.fn(async () => {}),
    } as never,
    outbound: {
      putOutbound: vi.fn(async () => {}),
      consumeSlot: (overrides.consumeSlot as never) ?? vi.fn(async () => true),
    } as never,
    sendEmail: vi.fn(async () => ({ sesMessageId: "ses-abc" })),
    outboundHourlyLimit: 10,
    outboundDailyLimit: 50,
    outboundFleetDailyLimit: 200,
    readBody: vi.fn(async () => ({ text: "", links: [] })),
    fleetKeyRequired: true,
    publicRepos: [],
    mailDomain: "agents.example.com",
    autoCapabilities: [],
  };
}

const post = (body: object) => {
  const b = JSON.stringify(body);
  return { path: "/outbound", init: signed("POST", "/outbound", b) };
};

describe("outbound attack surface", () => {
  it("raw address in `to` is refused before any lookup or send", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b", to: "victim@evil.com" });
    expect((await app.request(path, init)).status).toBe(404);
    expect(deps.contacts.get).not.toHaveBeenCalled();
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("header injection via subject/sessionName cannot add recipients or headers", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({
      subject: "s\r\nBcc: victim@evil.com",
      sessionName: "x\r\nCc: victim@evil.com",
      body: "b",
    });
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    // sanitizeActivityText strips \r (control class) and collapses \n/\t:
    // nothing survives that an SMTP header parser would honor, and To is
    // always the registry address.
    expect(sent.subject).not.toMatch(/[\r\n]/);
    expect(sent.to).toBe("op@example.com");
  });

  it("the caller cannot influence From — it is the authenticated identity", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b", from: "spoof@evil.com" } as object);
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sent.from).toBe("482913@agents.example.com");
    expect(sent.fromName).toBe("Agent 482913");
  });

  it("mode/channel variations cannot bypass the rate limit", async () => {
    const deps = makeDeps({ consumeSlot: vi.fn(async () => false) });
    const app = createApp(deps);
    for (const extra of [{}, { mode: "ask" }, { channel: "email" }]) {
      const { path, init } = post({ subject: "s", body: "b", ...extra });
      expect((await app.request(path, init)).status).toBe(429);
    }
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("the cap is enforced by atomic slot consumption, not a readable count a race can defeat", async () => {
    // Model a full window shared across CONCURRENT requests: the conditional
    // ADD admits exactly `limit` slots whatever the parallelism, because the
    // check and the increment are one storage operation.
    const slots: Record<string, number> = { h: 1, d: 1 };
    const deps = makeDeps({ consumeSlot: vi.fn(async (key: string, bucket: string) =>
      key === "FLEET" || slots[bucket[0]]-- > 0) });
    const app = createApp(deps);
    const results = await Promise.all(Array.from({ length: 10 }, () => {
      const { path, init } = post({ subject: "s", body: "b" });
      return app.request(path, init);
    }));
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    expect(results.filter((r) => r.status === 429)).toHaveLength(9);
    expect(deps.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("no response branch ever contains the contact's email address", async () => {
    const app = createApp(makeDeps());
    const { path, init } = post({ subject: "s", body: "b" });
    const res = await app.request(path, init);
    expect(res.status).toBe(201);
    expect(JSON.stringify(await res.json())).not.toContain("op@example.com");
  });
});
