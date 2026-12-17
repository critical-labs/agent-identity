import type { AgentRecord } from "@agent-identity/api";
import { canonicalString, generateKeypair, sign } from "@agent-identity/shared";
import { describe, expect, it, vi } from "vitest";
import { createProxyApp, type ProxyDeps } from "./app.js";
import type { CredentialStore } from "./forge.js";
import { GithubForge } from "./github.js";
import { forkNamespacePolicy } from "./policy.js";

// #137: a pinned commit base is interpolated into upstream URL paths
// (/compare/<base>...<head>, /git/commits/<base>) and into the ref the
// adapter creates. Real fetch normalizes dot segments before the request
// leaves the process, so a crafted "base" could re-target a read or the
// auto-created ref at the SOURCE repo while the policy sees the fork owner.
// The app layer must refuse anything but a full hex SHA, before any request.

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

const agent: AgentRecord = {
  agentId: "482913", address: "482913@agents.example", publicKey: kp.publicKeySpkiBase64,
  status: "active", createdAt: "t", capabilities: ["github"],
};

const credentials: CredentialStore = {
  resolve: async () => "tok123",
  resolveCommitToken: async () => "tok123",
  resolveCommitSigner: async () => undefined,
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/** GitHub simulator routed by the NORMALIZED URL, as real fetch sends it. */
function githubNet() {
  const calls: string[] = [];
  const fn = vi.fn(async (rawUrl: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const url = new URL(rawUrl);
    calls.push(`${method} ${url.toString()}`);
    const path = url.pathname;
    if (method === "GET" && path.includes("/git/ref/heads/")) return json({ message: "Not Found" }, 404);
    if (method === "GET" && path.includes("/git/commits/")) return json({ tree: { sha: "t0" } });
    if (method === "GET" && path.includes("/git/trees/")) return json({ tree: [] });
    if (method === "POST" && path.endsWith("/git/refs")) return json({ ref: "r" }, 201);
    if (method === "POST" && path.endsWith("/git/trees")) return json({ sha: "t1" });
    if (method === "POST" && path.endsWith("/git/commits")) return json({ sha: "c1", html_url: "u" });
    if (method === "PATCH") return json({});
    return json({ message: "Not Found" }, 404);
  });
  return { fn: fn as unknown as typeof globalThis.fetch, calls };
}

function makeApp(fetchFn: typeof globalThis.fetch) {
  const deps: ProxyDeps = {
    agents: { getByFingerprint: vi.fn(async () => agent) } as never,
    nonces: { recordOnce: async () => true } as never,
    forges: { github: new GithubForge({ credentials, fetch: fetchFn }) },
    policy: forkNamespacePolicy({ githubForkOwner: "fork-acct" }),
    audit: vi.fn(),
  };
  return createProxyApp(deps);
}

const ESCAPES = [
  "../../../critical-labs/agent-identity/git/refs",
  "%2e%2e%2f%2e%2e%2fcritical-labs",
  "0000000000000000000000000000000000000000/../../../../critical-labs/agent-identity",
  "0000000000000000000000000000000000000000?x=",
  "0000000000000000000000000000000000000000#",
  "refs/heads/main",
  "HEAD~1",
];

describe("pinned base vs path traversal (#137)", () => {
  for (const route of ["commit", "commit-changes", "commit-base"]) {
    it(`400s a crafted baseSha on /${route} with ZERO upstream requests`, async () => {
      const net = githubNet();
      const app = makeApp(net.fn);
      const path = `/forge/github/${route}`;
      for (const baseSha of ESCAPES) {
        const body = JSON.stringify({
          owner: "fork-acct", repo: "r", branch: "feat-x", message: "m", baseSha,
          files: [{ path: "f", content: "x" }], changes: [{ path: "f", content: "x" }],
        });
        const res = await app.request(path, { ...signed("POST", path, body), body });
        expect(res.status, baseSha).toBe(400);
      }
      expect(net.calls).toEqual([]);
    });
  }

  it("a valid base keeps every request inside the fork repo", async () => {
    const net = githubNet();
    const app = makeApp(net.fn);
    const path = "/forge/github/commit";
    const baseSha = "ba5e00000000000000000000000000000000beef";
    const body = JSON.stringify({
      owner: "fork-acct", repo: "r", branch: "feat-x", message: "m", baseSha,
      files: [{ path: "f", content: "x" }],
    });
    const res = await app.request(path, { ...signed("POST", path, body), body });
    expect(res.status).toBe(200);
    expect(net.calls.length).toBeGreaterThan(0);
    for (const c of net.calls) expect(c).toMatch(/^[A-Z]+ https:\/\/api\.github\.com\/repos\/fork-acct\/r\//);
    expect(net.calls).toContain(`POST https://api.github.com/repos/fork-acct/r/git/refs`);
  });
});
