import type { AgentRecord } from "@agent-identity/api";
import { canonicalString, generateKeypair, sign } from "@agent-identity/shared";
import { describe, expect, it, vi } from "vitest";
import { createProxyApp, type ProxyDeps } from "./app.js";
import type { CredentialStore } from "./forge.js";
import { GithubForge } from "./github.js";
import { GitlabForge } from "./gitlab.js";
import { workflowPaths } from "./merge-base.js";
import { forkNamespacePolicy } from "./policy.js";

// #158 x #156: forge_merge_base and its dry run run the same workflow gate as
// a commit, on the caller's own paths (what it sends), after the policy and
// before the adapter: no read and no write. What the merge takes from the
// base side unchanged, including `resolved` paths, is not gated here.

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
  status: "active", createdAt: "t", capabilities: ["github", "gitlab"],
};

const credentials: CredentialStore = {
  resolve: async () => "tok123",
  resolveCommitToken: async () => "tok123",
  resolveCommitSigner: async () => undefined,
};

/** Any call at all fails the "nothing was asked of the forge" assertions. */
function net() {
  const calls: string[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push(`${init.method ?? "GET"} ${url}`);
    return new Response(JSON.stringify({ message: "unexpected" }), { status: 500 });
  });
  return { fn: fn as unknown as typeof globalThis.fetch, calls };
}

function makeApp(fetchFn: typeof globalThis.fetch) {
  const audit = vi.fn();
  const deps: ProxyDeps = {
    agents: { getByFingerprint: vi.fn(async () => agent) } as never,
    nonces: { recordOnce: async () => true } as never,
    forges: {
      github: new GithubForge({ credentials, fetch: fetchFn }),
      gitlab: new GitlabForge({ credentials, fetch: fetchFn } as never),
    },
    policy: forkNamespacePolicy({ githubForkOwner: "fork-acct" }),
    audit,
  };
  return { app: createProxyApp(deps), audit };
}

async function post(app: ReturnType<typeof makeApp>["app"], path: string, body: unknown) {
  const text = JSON.stringify(body);
  const res = await app.request(path, { ...signed("POST", path, text), body: text });
  return { status: res.status, json: await res.json() as Record<string, unknown> };
}

const SHA = "b".repeat(40);
const merge = { owner: "fork-acct", repo: "r", branch: "agent/x", baseSha: SHA };
const wf = ".github/workflows/ci.yml";

describe("forge_merge_base: the caller's workflow paths are refused before anything (#158)", () => {
  const cases: [string, string, Record<string, unknown>][] = [
    ["an added workflow", wf, { blobSha: "b2", mode: "100644" }],
    ["a deleted workflow", wf, { deleted: true }],
    ["a mode-only change", wf, { blobSha: "b2", mode: "100755" }],
    ["a case variant", ".GitHub/Workflows/ci.yml", { content: "x" }],
    [".github itself", ".github", { deleted: true }],
  ];
  for (const [label, path, change] of cases) {
    it(`merge-base: ${label}`, async () => {
      const n = net();
      const { app, audit } = makeApp(n.fn);
      const r = await post(app, "/forge/github/merge-base", {
        ...merge, changes: [{ path: "src/a.ts", content: "x" }, { path, ...change }],
      });
      expect(r.status).toBe(403);
      expect(r.json).toMatchObject({ error: "workflow_paths_refused", paths: [path] });
      expect(n.calls).toEqual([]);
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({
        op: "merge_base", outcome: "denied", reason: "workflow_paths", branch: "agent/x", workflowPaths: [path],
      }));
    });

    it(`merge-base-check (dry run): ${label}`, async () => {
      const n = net();
      const { app, audit } = makeApp(n.fn);
      const r = await post(app, "/forge/github/merge-base-check", {
        ...merge, paths: ["src/a.ts", path], ...("deleted" in change ? { deleted: [path] } : {}),
      });
      expect(r.status).toBe(403);
      expect(r.json).toMatchObject({ error: "workflow_paths_refused", paths: [path] });
      expect(n.calls).toEqual([]);
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({
        op: "merge_base", outcome: "denied", reason: "workflow_paths", workflowPaths: [path],
      }));
    });
  }

  it("the merge, its dry run and a delivery refuse with the same wording", async () => {
    const reasons: unknown[] = [];
    for (const [route, body] of [
      ["commit-changes", { ...merge, message: "m", changes: [{ path: wf, content: "x" }] }],
      ["merge-base", { ...merge, changes: [{ path: wf, content: "x" }] }],
      ["merge-base-check", { ...merge, paths: [wf] }],
    ] as [string, unknown][]) {
      const { app } = makeApp(net().fn);
      const r = await post(app, `/forge/github/${route}`, body);
      expect(r.status, route).toBe(403);
      reasons.push(r.json.reason);
    }
    expect(reasons[1]).toBe(reasons[0]);
    expect(reasons[2]).toBe(reasons[0]);
    expect(reasons[0]).toMatch(/wrote nothing/);
  });

  it("a non-canonical path is a 400 before anything, on both routes", async () => {
    for (const path of ["./.github/workflows/ci.yml", ".github//workflows/ci.yml", "a/../b"]) {
      for (const [route, body] of [
        ["merge-base", { ...merge, changes: [{ path, content: "x" }] }],
        ["merge-base-check", { ...merge, paths: [path] }],
      ] as [string, unknown][]) {
        const n = net();
        const { app } = makeApp(n.fn);
        const r = await post(app, `/forge/github/${route}`, body);
        expect(r.status, `${route} ${path}`).toBe(400);
        expect(r.json.reason, `${route} ${path}`).toMatch(/plain relative paths/);
        expect(n.calls).toEqual([]);
      }
    }
  });

  it("GitLab: a root .gitlab-ci.yml is refused by the gate, before the adapter's own refusal", async () => {
    for (const [route, body] of [
      ["merge-base", { ...merge, owner: "agent-482913", changes: [{ path: ".gitlab-ci.yml", content: "x" }] }],
      ["merge-base-check", { ...merge, owner: "agent-482913", paths: [".gitlab-ci.yml"] }],
    ] as [string, unknown][]) {
      const n = net();
      const { app } = makeApp(n.fn);
      const r = await post(app, `/forge/gitlab/${route}`, body);
      expect(r.status, route).toBe(403);
      expect(r.json).toMatchObject({ error: "workflow_paths_refused", paths: [".gitlab-ci.yml"] });
      expect(n.calls).toEqual([]);
    }
  });

  it("the fork-namespace policy still refuses first, off the fork", async () => {
    const n = net();
    const { app, audit } = makeApp(n.fn);
    const r = await post(app, "/forge/github/merge-base", {
      ...merge, owner: "upstream-org", changes: [{ path: wf, content: "x" }],
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("denied");
    expect(n.calls).toEqual([]);
    expect(audit).not.toHaveBeenCalledWith(expect.objectContaining({ reason: "workflow_paths" }));
  });
});

describe("forge_merge_base: what the base side brings is not the caller's (#158)", () => {
  it("a workflow path in `resolved` alone (take the base's version) passes the gate", async () => {
    for (const [route, body] of [
      ["merge-base", { ...merge, changes: [{ path: "src/a.ts", content: "x" }], resolved: [wf] }],
      ["merge-base-check", { ...merge, paths: ["src/a.ts"], resolved: [wf] }],
    ] as [string, unknown][]) {
      const n = net();
      const { app, audit } = makeApp(n.fn);
      const r = await post(app, `/forge/github/${route}`, body);
      expect(r.json.error, route).not.toBe("workflow_paths_refused");
      expect(n.calls.length, route).toBeGreaterThan(0);
      expect(audit).not.toHaveBeenCalledWith(expect.objectContaining({ reason: "workflow_paths" }));
    }
  });

  it("a workflow path both sent and listed in `resolved` is still refused: sending is the caller's change", async () => {
    for (const [route, body] of [
      ["merge-base", { ...merge, changes: [{ path: wf, content: "x" }], resolved: [wf] }],
      ["merge-base-check", { ...merge, paths: ["src/a.ts", wf], resolved: [wf] }],
    ] as [string, unknown][]) {
      const n = net();
      const { app } = makeApp(n.fn);
      const r = await post(app, `/forge/github/${route}`, body);
      expect(r.status, route).toBe(403);
      expect(r.json, route).toMatchObject({ error: "workflow_paths_refused", paths: [wf] });
      expect(n.calls, route).toEqual([]);
    }
  });

  it("an ordinary merge reaches the adapter", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    await post(app, "/forge/github/merge-base-check", { ...merge, paths: ["src/a.ts"] });
    expect(n.calls.length).toBeGreaterThan(0);
  });

  it("the base side's workflow list (for the permission error) uses the shared classifier", () => {
    expect(workflowPaths([
      { filename: ".github/workflows/ci.yml", status: "modified" },
      { filename: ".GitHub/Workflows/x.yml", status: "added" },
      { filename: "new.yml", status: "renamed", previous_filename: ".github/workflows/old.yml" },
      { filename: ".github", status: "removed" },
      { filename: "docs/.github/workflows/x.yml", status: "added" },
      { filename: ".github/dependabot.yml", status: "modified" },
    ])).toEqual([".github/workflows/ci.yml", ".GitHub/Workflows/x.yml", ".github/workflows/old.yml", ".github"]);
  });
});
