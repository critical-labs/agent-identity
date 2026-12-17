import { describe, expect, it, vi } from "vitest";
import type { ClaimManager } from "./claim-manager.js";
import { makeTools, type ForgeEnv } from "./tools.js";

// #158: a delivery that touches workflow paths asks the proxy's read-only
// preflight BEFORE any blob upload, and refuses when the proxy says no or
// predates the preflight. Ordinary deliveries never ask.

const managerWith = (client: Record<string, unknown>): ClaimManager => ({ client: () => client }) as never;
const env = (git: ForgeEnv["git"]): ForgeEnv => ({
  cwd: () => "/work",
  readInside: vi.fn(async () => Buffer.from("bytes")),
  resolvePath: vi.fn((root: string, target: string) => `${root}/${target}`),
  git,
});
const raw = (...rows: [string, string, string, string][]) => rows.map(([st, from, to, path]) =>
  `:${from} ${to} ${"a".repeat(40)} ${"b".repeat(40)} ${st}\0${path}\0`).join("");
const gitWith = (diff: string) => vi.fn(async (args: string[]) => (args[0] === "rev-parse" ? "true\n" : diff));
const deliver = { owner: "fork", repo: "r", dir: ".", base: "main", branch: "agent/x", message: "m" };
const refusal = new Error('API 403: {"error":"workflow_paths_refused","reason":"refused: .github/workflows/ci.yml",'
  + '"paths":[".github/workflows/ci.yml"]}');

function client(over: Record<string, unknown> = {}) {
  return {
    forgePutBlob: vi.fn(async () => ({ sha: "blob" })),
    forgeCommitChanges: vi.fn(async () => ({ sha: "c1", url: "u", modeChanges: [] })),
    forgeCommit: vi.fn(async () => ({ sha: "c1", url: "u", modeChanges: [] })),
    forgeCommitPaths: vi.fn(async () => ({ workflowPaths: [] })),
    ...over,
  };
}

describe("forge_deliver and workflow paths (#158)", () => {
  const diff = raw(["M", "100644", "100644", "src/a.ts"], ["A", "000000", "100644", ".github/workflows/ci.yml"]);

  it("asks the preflight with every path before any upload, and stops on a refusal", async () => {
    const c = client({ forgeCommitPaths: vi.fn(async () => { throw refusal; }) });
    const res = await makeTools(managerWith(c), env(gitWith(diff))).forgeDeliver(deliver) as { error?: string };
    expect(c.forgeCommitPaths).toHaveBeenCalledWith("github", { owner: "fork", name: "r" },
      { branch: "agent/x", paths: ["src/a.ts", ".github/workflows/ci.yml"] });
    expect(res.error).toMatch(/workflow_paths_refused/);
    expect(c.forgePutBlob).not.toHaveBeenCalled();
    expect(c.forgeCommitChanges).not.toHaveBeenCalled();
  });

  it("refuses before any upload when the proxy predates the preflight", async () => {
    const c = client({ forgeCommitPaths: vi.fn(async () => undefined) });
    const res = await makeTools(managerWith(c), env(gitWith(diff))).forgeDeliver(deliver) as { error?: string };
    expect(res.error).toMatch(/predates workflow gating \(#158\)/);
    expect(res.error).toMatch(/\.github\/workflows\/ci\.yml/);
    expect(res.error).toMatch(/Nothing was written/);
    expect(c.forgePutBlob).not.toHaveBeenCalled();
    expect(c.forgeCommitChanges).not.toHaveBeenCalled();
  });

  it("a deleted or case-variant workflow path asks too", async () => {
    for (const row of [
      ["D", "100644", "000000", ".github/workflows/old.yml"],
      ["A", "000000", "100644", ".GitHub/Workflows/x.yml"],
    ] as [string, string, string, string][]) {
      const c = client({ forgeCommitPaths: vi.fn(async () => { throw refusal; }) });
      const res = await makeTools(managerWith(c), env(gitWith(raw(row)))).forgeDeliver(deliver) as { error?: string };
      expect(c.forgeCommitPaths, row[3]).toHaveBeenCalled();
      expect(res.error).toBeDefined();
      expect(c.forgeCommitChanges).not.toHaveBeenCalled();
    }
  });

  it("an ordinary delivery never asks", async () => {
    const c = client();
    await makeTools(managerWith(c), env(gitWith(raw(["M", "100644", "100644", "src/a.ts"])))).forgeDeliver(deliver);
    expect(c.forgeCommitPaths).not.toHaveBeenCalled();
    expect(c.forgeCommitChanges).toHaveBeenCalled();
  });

  it("goes ahead when the proxy allows it", async () => {
    const c = client({ forgeCommitPaths: vi.fn(async () => ({ workflowPaths: [".github/workflows/ci.yml"] })) });
    const res = await makeTools(managerWith(c), env(gitWith(diff))).forgeDeliver(deliver);
    expect(c.forgeCommitChanges).toHaveBeenCalled();
    expect(res).toMatchObject({ sha: "c1" });
  });
});

describe("forge_commit and workflow paths (#158)", () => {
  const args = { owner: "fork", repo: "r", branch: "agent/x", message: "m" };

  it("asks before writing, for inline, disk and deleted files alike", async () => {
    for (const files of [
      [{ path: ".github/workflows/ci.yml", content: "on: push" }],
      [{ path: ".github/workflows/ci.yml", contentPath: "ci.yml" }],
      [{ path: ".github/workflows/ci.yml", deleted: true }],
    ]) {
      const c = client({ forgeCommitPaths: vi.fn(async () => { throw refusal; }) });
      const res = await makeTools(managerWith(c), env(gitWith(""))).forgeCommit({ ...args, files }) as { error?: string };
      expect(res.error).toMatch(/workflow_paths_refused/);
      expect(c.forgePutBlob).not.toHaveBeenCalled();
      expect(c.forgeCommit).not.toHaveBeenCalled();
      expect(c.forgeCommitChanges).not.toHaveBeenCalled();
    }
  });

  it("refuses a non-canonical path before asking or uploading anything", async () => {
    for (const path of ["./.github/workflows/ci.yml", ".github//workflows/ci.yml", "/x", "a/../b"]) {
      const c = client();
      const res = await makeTools(managerWith(c), env(gitWith(""))).forgeCommit({
        ...args, files: [{ path, contentPath: "f" }],
      }) as { error?: string };
      expect(res.error, path).toMatch(/plain relative path/);
      for (const fn of Object.values(c)) expect(fn).not.toHaveBeenCalled();
    }
  });

  it("deleting .github itself asks too, and stops on the refusal", async () => {
    const c = client({ forgeCommitPaths: vi.fn(async () => { throw refusal; }) });
    const res = await makeTools(managerWith(c), env(gitWith(""))).forgeCommit({
      ...args, files: [{ path: ".github", deleted: true }],
    }) as { error?: string };
    expect(c.forgeCommitPaths).toHaveBeenCalled();
    expect(res.error).toBeDefined();
    expect(c.forgeCommitChanges).not.toHaveBeenCalled();
  });

  it("an ordinary commit never asks", async () => {
    const c = client();
    await makeTools(managerWith(c), env(gitWith(""))).forgeCommit({ ...args, files: [{ path: "a", content: "x" }] });
    expect(c.forgeCommitPaths).not.toHaveBeenCalled();
    expect(c.forgeCommit).toHaveBeenCalled();
  });
});

describe("forge_merge_base and workflow paths (#158 x #156)", () => {
  const BASE = "b".repeat(40);
  const HEAD = "a".repeat(40);
  const plan = { parents: [HEAD, BASE], base: "o/r:main", pullRequest: 7, partialCheck: false };
  const result = { ...plan, sha: "m1", url: "u", treeSha: "tree1" };
  const mergeGit = (diff: string) => vi.fn(async (args: string[]) => {
    if (args[0] === "rev-parse" && args[1] === "--is-inside-work-tree") return "true\n";
    if (args[0] === "status") return "";
    if (args[0] === "rev-parse" && args[1] === "--verify") return `${BASE}\n`;
    if (args[0] === "rev-parse" && args[1] === "HEAD^{tree}") return "tree1\n";
    if (args[0] === "merge-base") return "";
    if (args[0] === "diff") return diff;
    throw new Error(`unexpected git ${args.join(" ")}`);
  });
  const mergeClient = (over: Record<string, unknown> = {}) => ({
    ...client(),
    forgeMergeBaseCheck: vi.fn(async () => plan),
    forgeMergeBase: vi.fn(async () => result),
    ...over,
  });
  const args = { owner: "fork", repo: "r", dir: ".", base: "upstream/main", branch: "agent/x" };
  const diff = raw(["M", "100644", "100644", "src/a.ts"], ["M", "100644", "100644", ".github/workflows/ci.yml"]);

  it("asks the gate with the merge's paths before the dry run and any upload, and stops on a refusal", async () => {
    const c = mergeClient({ forgeCommitPaths: vi.fn(async () => { throw refusal; }) });
    const res = await makeTools(managerWith(c), env(mergeGit(diff))).forgeMergeBase(args) as { error?: string };
    expect(c.forgeCommitPaths).toHaveBeenCalledWith("github", { owner: "fork", name: "r" },
      { branch: "agent/x", paths: ["src/a.ts", ".github/workflows/ci.yml"] });
    expect(res.error).toMatch(/workflow_paths_refused/);
    expect(c.forgeMergeBaseCheck).not.toHaveBeenCalled();
    expect(c.forgePutBlob).not.toHaveBeenCalled();
    expect(c.forgeMergeBase).not.toHaveBeenCalled();
  });

  it("refuses before the dry run when the proxy predates the gate", async () => {
    const c = mergeClient({ forgeCommitPaths: vi.fn(async () => undefined) });
    const res = await makeTools(managerWith(c), env(mergeGit(diff))).forgeMergeBase(args) as { error?: string };
    expect(res.error).toMatch(/predates workflow gating \(#158\)/);
    expect(c.forgeMergeBaseCheck).not.toHaveBeenCalled();
    expect(c.forgePutBlob).not.toHaveBeenCalled();
    expect(c.forgeMergeBase).not.toHaveBeenCalled();
  });

  it("a merge that sends no workflow path never asks, even when `resolved` names one", async () => {
    const c = mergeClient();
    const res = await makeTools(managerWith(c), env(mergeGit(raw(["M", "100644", "100644", "src/a.ts"]))))
      .forgeMergeBase({ ...args, resolved: [".github/workflows/ci.yml"] });
    expect(c.forgeCommitPaths).not.toHaveBeenCalled();
    expect(c.forgeMergeBase).toHaveBeenCalled();
    expect(res).toMatchObject({ sha: "m1" });
  });
});
