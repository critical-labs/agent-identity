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
const permissiveNonces: NoncesRepo = { recordOnce: async () => true } as never;
const operator = { slug: "operator", email: "op@example.com", createdAt: "t" };

export function makeDeps(overrides: Record<string, unknown> = {}): Deps {
  return {
    agents: {
      getByFingerprint: vi.fn(async () => agent),
      register: vi.fn(),
      verifyFleetKey: vi.fn(async () => true),
      verifyAdminKey: vi.fn(async (k: string) => k === "adm-good"),
      verifyViewerKey: vi.fn(async () => false),
      addCapability: vi.fn(),
      removeCapability: vi.fn(),
      ...overrides,
    } as never,
    emails: {
      listEmails: vi.fn(async () => ({ emails: [] })),
      getEmail: vi.fn(async () => undefined),
    } as never,
    activity: {
      putEvent: vi.fn(async () => "id"),
      listEvents: vi.fn(async () => ({ events: [] })),
      setStatus: vi.fn(),
      getStatus: vi.fn(async () => undefined),
      listFleetEvents: vi.fn(async () => ({ events: [] })),
      fleetRoster: vi.fn(async () => []),
      ...overrides,
    } as never,
    nonces: permissiveNonces,
    contacts: {
      get: vi.fn(async (s: string) => (s === "operator" ? operator : undefined)),
      put: vi.fn(async () => {}),
      list: vi.fn(async () => [operator]),
      remove: vi.fn(async () => {}),
      ...overrides,
    } as never,
    outbound: {
      putOutbound: vi.fn(async () => {}),
      consumeSlot: vi.fn(async () => true),
      ...overrides,
    } as never,
    sendEmail: (overrides.sendEmail as Deps["sendEmail"])
      ?? vi.fn(async () => ({ sesMessageId: "ses-abc" })),
    outboundHourlyLimit: (overrides.outboundHourlyLimit as number) ?? 10,
    outboundDailyLimit: (overrides.outboundDailyLimit as number) ?? 50,
    outboundFleetDailyLimit: (overrides.outboundFleetDailyLimit as number) ?? 200,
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

describe("POST /outbound", () => {
  it("sends as the identity to the default contact and records everything", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "Need a decision", body: "A or B?", mode: "ask" });
    const res = await app.request(path, init);
    expect(res.status).toBe(201);
    const out = await res.json();
    expect(out).toMatchObject({ to: "operator", mode: "ask" });
    expect(out.id).toBeTruthy();
    expect(deps.sendEmail).toHaveBeenCalledWith(expect.objectContaining({
      from: "482913@agents.example.com",
      fromName: "Agent 482913",
      to: "op@example.com",
      subject: "[agent 482913] Need a decision",
    }));
    expect(deps.outbound.putOutbound).toHaveBeenCalledWith("482913", expect.objectContaining({
      to: "operator", toEmail: "op@example.com", mode: "ask", sesMessageId: "ses-abc",
    }));
    // Slots consumed atomically: identity hour + identity day + fleet day.
    expect(deps.outbound.consumeSlot).toHaveBeenCalledTimes(3);
    expect((deps.outbound.consumeSlot as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]))
      .toEqual(["482913", "482913", "FLEET"]);
    expect(deps.activity.putEvent).toHaveBeenCalledWith(expect.objectContaining({
      class: "attested", type: "email_sent",
      detail: expect.objectContaining({ contact: "operator", mode: "ask" }),
    }));
  });

  it("includes a sanitized sessionName in the subject tag", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({
      subject: "hi", body: "x", sessionName: "sentry[]-triage\n2",
    });
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sent.subject).toBe("[agent 482913 · sentry-triage 2] hi");
  });

  it("404s an unknown or invalid contact slug without echoing addresses", async () => {
    const app = createApp(makeDeps());
    for (const to of ["boss", "Not A Slug", "a@b.com"]) {
      const { path, init } = post({ subject: "s", body: "b", to });
      const res = await app.request(path, init);
      expect(res.status).toBe(404);
      expect(JSON.stringify(await res.json())).not.toContain("@");
    }
  });

  it("400s a non-email channel and a bad mode", async () => {
    const app = createApp(makeDeps());
    for (const body of [
      { subject: "s", body: "b", channel: "sms" },
      { subject: "s", body: "b", mode: "block" },
    ]) {
      const { path, init } = post(body);
      expect((await app.request(path, init)).status).toBe(400);
    }
  });

  it("429s when the hourly window is full, with an honest reset, and does not send", async () => {
    const deps = makeDeps({ consumeSlot: vi.fn(async () => false) as never });
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    const res = await app.request(path, init);
    expect(res.status).toBe(429);
    const body = await res.json();
    expect(body).toMatchObject({ window: "hour" });
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(3600);
    expect(Number(res.headers.get("retry-after"))).toBe(body.retryAfterSeconds);
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("429s on the fleet-wide daily cap even when the identity's own windows are open", async () => {
    const consumeSlot = vi.fn(async (key: string) => key !== "FLEET");
    const deps = makeDeps({ consumeSlot: consumeSlot as never });
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    const res = await app.request(path, init);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ window: "fleet-day" });
    expect(deps.sendEmail).not.toHaveBeenCalled();
  });

  it("a post-send record failure still 201s (never re-sendable as an error) with a warning", async () => {
    const deps = makeDeps({ putOutbound: vi.fn(async () => { throw new Error("ddb down"); }) as never });
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    const res = await app.request(path, init);
    expect(res.status).toBe(201);
    const out = await res.json();
    expect(out.warning).toContain("correlation");
    expect(deps.sendEmail).toHaveBeenCalledTimes(1);
  });

  it("strips bracket tags from the SUBJECT too, so an agent cannot forge another agent's tag", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "[agent 999999 · ops] urgent", body: "x" });
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sent.subject).toBe("[agent 482913] agent 999999 · ops urgent");
  });

  it("neutralizes RFC 2047 encoded-words so stripped characters cannot be re-injected by the mail client", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const { path, init } = post({ subject: "=?utf-8?B?4oCu?= hi", body: "x", sessionName: "=?q?x?=" });
    expect((await app.request(path, init)).status).toBe(201);
    const sent = (deps.sendEmail as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(sent.subject).not.toContain("=?");
  });

  it("still 201s when the activity ledger write fails (email already sent)", async () => {
    const deps = makeDeps({ putEvent: vi.fn(async () => { throw new Error("ddb down"); }) as never });
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    expect((await app.request(path, init)).status).toBe(201);
  });
});

describe("admin contact routes", () => {
  const adm = { headers: { "x-admin-key": "adm-good" } };

  it("PUT upserts a contact after validating slug and email", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const res = await app.request("/admin/contacts/operator", {
      method: "PUT",
      headers: { ...adm.headers, "content-type": "application/json" },
      body: JSON.stringify({ email: "mc@example.com" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slug: "operator", email: "mc@example.com" });
    expect(deps.contacts.put).toHaveBeenCalledWith("operator", "mc@example.com");
  });

  it("PUT rejects bad slugs and bad emails", async () => {
    const app = createApp(makeDeps());
    const put = (slug: string, email: unknown) => app.request(`/admin/contacts/${slug}`, {
      method: "PUT",
      headers: { "x-admin-key": "adm-good", "content-type": "application/json" },
      body: JSON.stringify({ email }),
    });
    expect((await put("BadSlug", "a@b.co")).status).toBe(400);
    expect((await put("ok", "not-an-email")).status).toBe(400);
    expect((await put("ok", 7)).status).toBe(400);
  });

  it("GET lists contacts; DELETE removes", async () => {
    const deps = makeDeps();
    const app = createApp(deps);
    const list = await app.request("/admin/contacts", adm);
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual({ contacts: [operator] });
    const del = await app.request("/admin/contacts/operator", { method: "DELETE", ...adm });
    expect(del.status).toBe(200);
    expect(deps.contacts.remove).toHaveBeenCalledWith("operator");
  });

  it("agent signatures never reach admin contact routes", async () => {
    const app = createApp(makeDeps());
    const res = await app.request("/admin/contacts", signed("GET", "/admin/contacts"));
    expect([401, 403]).toContain(res.status);
  });
});
