import { canonicalString, fingerprint, generateKeypair, sign } from "@agent-identity/shared";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { signatureAuth } from "./auth.js";
import type { AgentsRepo } from "./db/agents.js";
import type { NoncesRepo } from "./db/nonces.js";

const permissiveNonces: NoncesRepo = { recordOnce: async () => true } as never;

function makeApp(repo: Partial<AgentsRepo>, nonces: NoncesRepo = permissiveNonces) {
  const app = new Hono();
  app.use("*", signatureAuth(repo as AgentsRepo, nonces));
  app.get("/me", (c) => c.json(c.get("agent" as never)));
  return app;
}

function signedHeaders(kp: ReturnType<typeof generateKeypair>, path: string, ts?: string) {
  const timestamp = ts ?? new Date().toISOString();
  return {
    "x-agent-key": kp.publicKeySpkiBase64,
    "x-agent-timestamp": timestamp,
    "x-agent-signature": sign(canonicalString("GET", path, timestamp, ""), kp.privateKeyPem),
  };
}

describe("signatureAuth", () => {
  const kp = generateKeypair();
  const fp = fingerprint(kp.publicKeySpkiBase64);
  const agent = { agentId: "1", address: "1@d", status: "active", publicKey: kp.publicKeySpkiBase64 };

  it("accepts a valid signature for an active agent", async () => {
    const app = makeApp({ getByFingerprint: vi.fn(async (f) => (f === fp ? agent : undefined)) as never });
    const res = await app.request("/me", { headers: signedHeaders(kp, "/me") });
    expect(res.status).toBe(200);
  });

  it("rejects bad signature with 401", async () => {
    const app = makeApp({ getByFingerprint: vi.fn(async () => agent) as never });
    const h = signedHeaders(kp, "/other-path");
    const res = await app.request("/me", { headers: h });
    expect(res.status).toBe(401);
  });

  it("rejects stale timestamp with 401", async () => {
    const app = makeApp({ getByFingerprint: vi.fn(async () => agent) as never });
    const res = await app.request("/me", {
      headers: signedHeaders(kp, "/me", "2020-01-01T00:00:00.000Z"),
    });
    expect(res.status).toBe(401);
  });

  it("rejects malformed timestamp with 401 even when the signature over it is valid", async () => {
    const app = makeApp({ getByFingerprint: vi.fn(async () => agent) as never });
    const res = await app.request("/me", { headers: signedHeaders(kp, "/me", "garbage") });
    expect(res.status).toBe(401);
  });

  it("rejects revoked agent with 403", async () => {
    const app = makeApp({
      getByFingerprint: vi.fn(async () => ({ ...agent, status: "revoked" })) as never,
    });
    const res = await app.request("/me", { headers: signedHeaders(kp, "/me") });
    expect(res.status).toBe(403);
  });

  it("rejects unknown key with 401 (except /register, which passes through)", async () => {
    const app = makeApp({ getByFingerprint: vi.fn(async () => undefined) as never });
    const res = await app.request("/me", { headers: signedHeaders(kp, "/me") });
    expect(res.status).toBe(401);
  });

  it("rejects a replayed request with 401", async () => {
    const seen = new Set<string>();
    const trackingNonces: NoncesRepo = {
      recordOnce: async (fpArg: string, sig: string) => {
        const key = fpArg + sig;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      },
    } as never;
    const app = makeApp(
      { getByFingerprint: vi.fn(async (f) => (f === fp ? agent : undefined)) as never },
      trackingNonces,
    );
    const headers = signedHeaders(kp, "/me");
    const first = await app.request("/me", { headers });
    expect(first.status).toBe(200);
    const second = await app.request("/me", { headers });
    expect(second.status).toBe(401);
    expect(await second.json()).toEqual({ error: "replayed request" });
  });

  // #9: both headers are fixed-format (Ed25519 SPKI DER key: 44 bytes = 60
  // base64 chars; signature: 64 bytes = 88), refused before any crypto.
  describe("fixed-format x-agent-key and x-agent-signature (#9)", () => {
    const spied = () => {
      const getByFingerprint = vi.fn(async () => agent);
      const recordOnce = vi.fn(async () => true);
      const app = makeApp({ getByFingerprint } as never, { recordOnce } as never);
      return { app, getByFingerprint, recordOnce };
    };

    it("401s an oversized or undersized key before any lookup or nonce write", async () => {
      const k = kp.publicKeySpkiBase64;
      // Embedded whitespace decodes to the very same key bytes today.
      for (const key of [`${k.slice(0, 30)}${" ".repeat(4000)}${k.slice(30)}`, `${k}AAAA`, k.slice(0, 59), "x"]) {
        const { app, getByFingerprint, recordOnce } = spied();
        const res = await app.request("/me", { headers: { ...signedHeaders(kp, "/me"), "x-agent-key": key } });
        expect(res.status, key.length.toString()).toBe(401);
        expect(await res.json()).toEqual({ error: "invalid key" });
        expect(getByFingerprint).not.toHaveBeenCalled();
        expect(recordOnce).not.toHaveBeenCalled();
      }
    });

    it("401s an oversized or undersized signature before any lookup or nonce write", async () => {
      const h = signedHeaders(kp, "/me");
      const sig = h["x-agent-signature"];
      for (const bad of [`${sig.slice(0, 40)}${" ".repeat(4000)}${sig.slice(40)}`, `${sig}AAAA`, sig.slice(0, 87)]) {
        const { app, getByFingerprint, recordOnce } = spied();
        const res = await app.request("/me", { headers: { ...h, "x-agent-signature": bad } });
        expect(res.status, bad.length.toString()).toBe(401);
        expect(await res.json()).toEqual({ error: "invalid signature" });
        expect(getByFingerprint).not.toHaveBeenCalled();
        expect(recordOnce).not.toHaveBeenCalled();
      }
    });

    it("refuses a non-canonical encoding of the same signature, so a replay cannot dodge the nonce", async () => {
      const seen = new Set<string>();
      const nonces: NoncesRepo = {
        recordOnce: async (f: string, s: string) => (seen.has(f + s) ? false : (seen.add(f + s), true)),
      } as never;
      const app = makeApp({ getByFingerprint: vi.fn(async () => agent) as never }, nonces);
      const headers = signedHeaders(kp, "/me");
      expect((await app.request("/me", { headers })).status).toBe(200);
      // 64 bytes leave 4 unused bits in the last data character: flipping
      // them is the same signature to the decoder, but a new nonce string.
      const sig = headers["x-agent-signature"];
      const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const last = B64.indexOf(sig[85]!);
      const twin = `${sig.slice(0, 85)}${B64[last ^ 1]}==`;
      expect(Buffer.from(twin, "base64").equals(Buffer.from(sig, "base64"))).toBe(true);
      const res = await app.request("/me", { headers: { ...headers, "x-agent-signature": twin } });
      expect(res.status).toBe(401);
    });

    it("refuses a non-canonical encoding of the key", async () => {
      const { app, getByFingerprint } = spied();
      const k = kp.publicKeySpkiBase64;
      const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      // 44 bytes leave 2 unused bits in the last data character.
      const twin = `${k.slice(0, 58)}${B64[B64.indexOf(k[58]!) ^ 1]}=`;
      expect(Buffer.from(twin, "base64").equals(Buffer.from(k, "base64"))).toBe(true);
      const res = await app.request("/me", { headers: { ...signedHeaders(kp, "/me"), "x-agent-key": twin } });
      expect(res.status).toBe(401);
      expect(getByFingerprint).not.toHaveBeenCalled();
    });
  });
});
