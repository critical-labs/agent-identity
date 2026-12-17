import type { AgentRecord } from "@agent-identity/api";
import { canonicalString, generateKeypair, sign } from "@agent-identity/shared";
import { describe, expect, it, vi } from "vitest";
import { createProxyApp, type ProxyDeps } from "./app.js";
import type { CredentialStore } from "./forge.js";
import { GithubForge } from "./github.js";
import { GitlabForge } from "./gitlab.js";
import { forkNamespacePolicy } from "./policy.js";

// #158: a commit that touches workflow paths is refused BEFORE the adapter is
// reached: no read, no blob, tree, commit or ref. Real adapters and the real
// policy, wired as lambda.ts wires them, over a network that records calls.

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

const base = { owner: "fork-acct", repo: "r", branch: "agent/x", message: "m" };

describe("workflow paths are refused before anything is written (#158, setting off)", () => {
  const variants: [string, Record<string, unknown>[]][] = [
    ["an added workflow", [{ path: "src/a.ts", blobSha: "b1" }, { path: ".github/workflows/ci.yml", blobSha: "b2" }]],
    ["a deleted workflow", [{ path: ".github/workflows/ci.yml", deleted: true }]],
    ["a mode-only change", [{ path: ".github/workflows/ci.yml", blobSha: "b2", mode: "100755" }]],
    ["a case variant", [{ path: ".GitHub/Workflows/ci.yml", content: "x" }]],
    ["the workflows directory itself", [{ path: ".github/workflows", content: "x" }]],
  ];
  for (const [label, changes] of variants) {
    it(`commit-changes: ${label}`, async () => {
      const n = net();
      const { app, audit } = makeApp(n.fn);
      const r = await post(app, "/forge/github/commit-changes", { ...base, changes });
      expect(r.status).toBe(403);
      expect(r.json.error).toBe("workflow_paths_refused");
      const paths = changes.map((c) => c.path).filter((p) => /workflows/i.test(p as string));
      expect(r.json.paths).toEqual(paths);
      expect(r.json.reason).toMatch(/operator opt-in/);
      expect(r.json.reason).toMatch(/wrote nothing/);
      for (const p of paths) expect(r.json.reason).toContain(p);
      expect(n.calls).toEqual([]);
      expect(audit).toHaveBeenCalledWith(expect.objectContaining({
        agentId: "482913", outcome: "denied", reason: "workflow_paths",
        owner: "fork-acct", repo: "r", branch: "agent/x", workflowPaths: paths,
      }));
    });
  }

  it("commit (inline): refused the same way", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    const r = await post(app, "/forge/github/commit", {
      ...base, files: [{ path: ".github/workflows/ci.yml", content: "on: push" }],
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("workflow_paths_refused");
    expect(n.calls).toEqual([]);
  });

  it("outside the fork namespace: the namespace refusal comes first, still nothing asked", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    const r = await post(app, "/forge/github/commit-changes", {
      ...base, owner: "critical-labs", changes: [{ path: ".github/workflows/ci.yml", content: "x" }],
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("denied");
    expect(n.calls).toEqual([]);
  });

  it("gitlab: .gitlab-ci.yml is refused", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    const r = await post(app, "/forge/gitlab/commit-changes", {
      ...base, owner: "agent-482913", changes: [{ path: ".gitlab-ci.yml", content: "eA==" }],
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("workflow_paths_refused");
    expect(r.json.reason).toMatch(/not offered for GitLab/);
    expect(n.calls).toEqual([]);
  });

  it("an ordinary commit is not affected by the gate", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    const r = await post(app, "/forge/github/commit-changes", {
      ...base, changes: [{ path: ".github/dependabot.yml", content: "x" }],
    });
    // It reaches the adapter (the fake network then fails it), so the gate
    // let it through.
    expect(n.calls.length).toBeGreaterThan(0);
    expect(r.json.error).not.toBe("workflow_paths_refused");
  });
});

describe("an ancestor of the workflows directory is refused too (#158, B1)", () => {
  // `.github` itself: a deletion, a write or a mode change at that path
  // could make GitHub drop or replace the whole subtree, workflows included.
  const kinds: [string, Record<string, unknown>][] = [
    ["deleted", { deleted: true }],
    ["written inline", { content: "x" }],
    ["written from a blob", { blobSha: "b1" }],
    ["given a mode", { blobSha: "b1", mode: "100755" }],
  ];
  for (const path of [".github", ".GitHub"]) {
    for (const [label, change] of kinds) {
      it(`commit-changes: ${path} ${label}`, async () => {
        const n = net();
        const { app, audit } = makeApp(n.fn);
        const r = await post(app, "/forge/github/commit-changes", {
          ...base, changes: [{ path: "src/a.ts", content: "x" }, { path, ...change }],
        });
        expect(r.status).toBe(403);
        expect(r.json).toMatchObject({ error: "workflow_paths_refused", paths: [path] });
        expect(r.json.reason).toMatch(/wrote nothing/);
        expect(n.calls).toEqual([]);
        expect(audit).toHaveBeenCalledWith(expect.objectContaining({
          outcome: "denied", reason: "workflow_paths", workflowPaths: [path],
        }));
      });
    }

    it(`commit (inline): ${path} is refused`, async () => {
      const n = net();
      const { app } = makeApp(n.fn);
      const r = await post(app, "/forge/github/commit", { ...base, files: [{ path, content: "x" }] });
      expect(r.status).toBe(403);
      expect(r.json.error).toBe("workflow_paths_refused");
      expect(n.calls).toEqual([]);
    });

    it(`preflight: ${path} is refused`, async () => {
      const n = net();
      const { app } = makeApp(n.fn);
      const r = await post(app, "/forge/github/commit-paths", {
        owner: "fork-acct", repo: "r", branch: "agent/x", paths: ["a", path],
      });
      expect(r.status).toBe(403);
      expect(r.json).toMatchObject({ error: "workflow_paths_refused", paths: [path] });
      expect(n.calls).toEqual([]);
    });
  }

  it("neighbours still pass, through both commit routes and the preflight", async () => {
    for (const [service, owner, path] of [
      ["github", "fork-acct", ".github/ISSUE_TEMPLATE/bug.md"],
      ["github", "fork-acct", "docs/workflows.md"],
      ["github", "fork-acct", "docs/.github/workflows/ci.yml"],
      ["gitlab", "agent-482913", "sub/.gitlab-ci.yml"],
    ] as const) {
      for (const route of ["commit-changes", "commit"] as const) {
        const n = net();
        const { app } = makeApp(n.fn);
        const body = route === "commit"
          ? { ...base, owner, files: [{ path, content: "x" }] }
          : { ...base, owner, changes: [{ path, content: "eA==" }] };
        const r = await post(app, `/forge/${service}/${route}`, body);
        // It reaches the adapter (the fake network then fails it).
        expect(n.calls.length, `${route} ${path}`).toBeGreaterThan(0);
        expect(r.json.error, `${route} ${path}`).not.toBe("workflow_paths_refused");
      }
      const n = net();
      const { app } = makeApp(n.fn);
      const r = await post(app, `/forge/${service}/commit-paths`, {
        owner, repo: "r", branch: "agent/x", paths: [path],
      });
      expect(r.status, path).toBe(200);
      expect(r.json).toEqual({ workflowPaths: [] });
    }
  });
});

describe("non-canonical commit paths are refused before anything is asked (#158)", () => {
  for (const path of [
    "./.github/workflows/ci.yml", ".github//workflows/ci.yml", "/.github/workflows/ci.yml",
    "src/../.github/workflows/ci.yml", ".github/workflows/", "a\u0000b", "",
  ]) {
    it(JSON.stringify(path), async () => {
      const n = net();
      const { app } = makeApp(n.fn);
      for (const route of ["commit-changes", "commit"] as const) {
        const body = route === "commit"
          ? { ...base, files: [{ path, content: "x" }] }
          : { ...base, changes: [{ path, content: "x" }] };
        const r = await post(app, `/forge/github/${route}`, body);
        expect(r.status, route).toBe(400);
        expect(r.json.error).toBe("invalid_request");
      }
      expect(n.calls).toEqual([]);
    });
  }
});

describe("POST /forge/:service/commit-paths: the read-only preflight (#158)", () => {
  it("answers an ordinary change with no workflow paths, asking the forge nothing", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    const r = await post(app, "/forge/github/commit-paths", {
      owner: "fork-acct", repo: "r", branch: "agent/x", paths: ["src/a.ts", "README.md"],
    });
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ workflowPaths: [] });
    expect(n.calls).toEqual([]);
  });

  it("refuses exactly as the commit would", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    const r = await post(app, "/forge/github/commit-paths", {
      owner: "fork-acct", repo: "r", branch: "agent/x", paths: ["a", ".github/workflows/ci.yml"],
    });
    expect(r.status).toBe(403);
    expect(r.json).toMatchObject({ error: "workflow_paths_refused", paths: [".github/workflows/ci.yml"] });
    expect(n.calls).toEqual([]);
  });

  it("is pinned to the fork namespace like a commit", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    const r = await post(app, "/forge/github/commit-paths", {
      owner: "critical-labs", repo: "r", branch: "agent/x", paths: ["a"],
    });
    expect(r.status).toBe(403);
    expect(r.json.error).toBe("denied");
  });

  it("400s a malformed request and a non-canonical path", async () => {
    const n = net();
    const { app } = makeApp(n.fn);
    for (const body of [
      { owner: "fork-acct", repo: "r", branch: "agent/x" },
      { owner: "fork-acct", repo: "r", branch: "agent/x", paths: [] },
      { owner: "fork-acct", repo: "r", branch: "agent/x", paths: [1] },
      { owner: "fork-acct", repo: "r", branch: "../x", paths: ["a"] },
      { owner: "fork-acct", repo: "r", branch: "agent/x", paths: ["./a"] },
    ]) {
      const r = await post(app, "/forge/github/commit-paths", body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    expect(n.calls).toEqual([]);
  });
});
