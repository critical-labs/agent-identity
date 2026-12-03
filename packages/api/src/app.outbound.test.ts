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
      countSince: vi.fn(async () => 0),
      ...overrides,
    } as never,
    sendEmail: (overrides.sendEmail as Deps["sendEmail"])
      ?? vi.fn(async () => ({ sesMessageId: "ses-abc" })),
    outboundHourlyLimit: (overrides.outboundHourlyLimit as number) ?? 10,
    outboundDailyLimit: (overrides.outboundDailyLimit as number) ?? 50,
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
      to: "operator", mode: "ask", sesMessageId: "ses-abc",
    }));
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

  it("429s past the hourly limit and does not send", async () => {
    const deps = makeDeps({ countSince: vi.fn(async () => 10) as never });
    const app = createApp(deps);
    const { path, init } = post({ subject: "s", body: "b" });
    const res = await app.request(path, init);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ window: "hour" });
    expect(deps.sendEmail).not.toHaveBeenCalled();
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
