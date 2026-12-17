import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClaimManager } from "./claim-manager.js";
import { defaultForgeEnv, makeTools, type ForgeEnv } from "./tools.js";

// File modes through forge_commit and forge_deliver (#157).

// The #137 preflight: a proxy that pins bases answers it. Here it always
// plans the commit on the base itself.
function managerWith(client: Record<string, unknown>): ClaimManager {
  const forgeCommitBase = async (_s: string, _r: unknown, spec: { baseSha: string }) =>
    ({ parentSha: spec.baseSha, branchExists: false });
  return { client: () => ({ forgeCommitBase, ...client }) } as never;
}
// A commit result that confirms the parent it was pinned to (#137).
const committed = (result: Record<string, unknown>) =>
  vi.fn(async (_s: string, _r: unknown, spec: { baseSha?: string }) =>
    ({ ...result, ...(spec.baseSha ? { parentSha: spec.baseSha } : {}) }));
function env(over: Partial<ForgeEnv> = {}): ForgeEnv {
  return {
    cwd: () => "/work",
    readInside: vi.fn(async (root: string, target: string) => Buffer.from(`BYTES(${root}/${target})`)),
    resolvePath: vi.fn((root: string, target: string) => `${root}/${target}`),
    git: vi.fn(async () => ""),
    ...over,
  };
}
const raw = (...rows: [string, string, string, string][]) => rows.map(([st, from, to, path]) =>
  `:${from} ${to} ${"a".repeat(40)} ${"b".repeat(40)} ${st}\0${path}\0`).join("");
// `base` resolves to SHA (#137); HEAD^{tree} is not compared, since the fakes
// report no treeSha.
const SHA = "ba5e000000000000000000000000000000000000";
const gitWith = (diff: string) =>
  vi.fn(async (args: string[]) => {
    if (args[0] === "rev-parse" && args[1] === "--verify") return `${SHA}\n`;
    if (args[0] === "rev-parse" && args[1] === "HEAD^{tree}") return "t\n";
    return args[0] === "rev-parse" ? "true\n" : diff;
  });
const deliver = { owner: "fork", repo: "r", dir: ".", base: "main", branch: "b", message: "m" };

describe("forge_deliver file modes (#157)", () => {
  it("sends each added/modified file's mode, including a mode-only change", async () => {
    const forgePutBlob = vi.fn(async () => ({ sha: "blob" }));
    const forgeCommitChanges = committed({ sha: "c1", url: "u", modeChanges: [] });
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges }), env({
      git: gitWith(raw(
        ["A", "000000", "100755", "bin/new.sh"],
        ["M", "100644", "100755", "chmod-only.sh"],
        ["M", "100755", "100755", "edited.sh"],
        ["M", "100755", "100644", "demoted.sh"],
      )),
    }));
    await tools.forgeDeliver(deliver);
    const [, , spec] = forgeCommitChanges.mock.calls[0] as unknown as [string, unknown, { changes: unknown[] }];
    expect(spec.changes).toEqual([
      { path: "bin/new.sh", blobSha: "blob", mode: "100755" },
      { path: "chmod-only.sh", blobSha: "blob", mode: "100755" },
      { path: "edited.sh", blobSha: "blob", mode: "100755" },
      { path: "demoted.sh", blobSha: "blob", mode: "100644" },
    ]);
  });

  it("keeps a path with tabs, quotes or newlines intact (-z, no quoting)", async () => {
    const forgePutBlob = vi.fn(async () => ({ sha: "blob" }));
    const forgeCommitChanges = committed({ sha: "c1", url: "u", modeChanges: [] });
    const odd = "dir/we\tird \"name\"\nx.txt";
    const e = env({ git: gitWith(raw(["A", "000000", "100644", odd])) });
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges }), e);
    await tools.forgeDeliver(deliver);
    expect(e.readInside).toHaveBeenCalledWith("/work/.", odd);
  });

  it.each([
    ["a symlink", "120000"],
    ["a submodule", "160000"],
  ])("refuses %s before any blob is uploaded", async (what, mode) => {
    const forgePutBlob = vi.fn(async () => ({ sha: "blob" }));
    const forgeCommitChanges = vi.fn();
    const e = env({ git: gitWith(raw(
      ["A", "000000", "100644", "ok.txt"], ["A", "000000", mode, "weird"])) });
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges }), e);
    const res = await tools.forgeDeliver(deliver);
    expect(res).toEqual({ error: expect.stringContaining(`weird is ${what}`) });
    expect(e.readInside).not.toHaveBeenCalled();
    expect(forgePutBlob).not.toHaveBeenCalled();
    expect(forgeCommitChanges).not.toHaveBeenCalled();
  });

  it("still deletes a path that was a symlink", async () => {
    const forgeCommitChanges = committed({ sha: "c1", url: "u", modeChanges: [] });
    const tools = makeTools(managerWith({ forgeCommitChanges }), env({
      git: gitWith(raw(["D", "120000", "000000", "old-link"])),
    }));
    const res = await tools.forgeDeliver(deliver);
    expect(res).toEqual({ sha: "c1", url: "u", modeChanges: [], parentSha: SHA });
    expect(forgeCommitChanges).toHaveBeenCalledWith("github", { owner: "fork", name: "r" },
      { branch: "b", message: "m", changes: [{ path: "old-link", deleted: true }], baseSha: SHA });
  });

  it("warns when a proxy that predates modes may have dropped an executable bit", async () => {
    const forgePutBlob = vi.fn(async () => ({ sha: "blob" }));
    const old = committed({ sha: "c1", url: "u" });
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges: old }), env({
      git: gitWith(raw(["A", "000000", "100755", "run.sh"])),
    }));
    const res = await tools.forgeDeliver(deliver) as Record<string, unknown>;
    expect(res.sha).toBe("c1");
    expect(res.warning).toMatch(/did not confirm file modes.*run\.sh.*100644/s);
  });

  it("joins a base-pinning warning and a mode warning, never dropping either", async () => {
    const forgePutBlob = vi.fn(async () => ({ sha: "blob" }));
    const neither = vi.fn(async () => ({ sha: "c1", url: "u" }));
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges: neither }), env({
      git: gitWith(raw(["A", "000000", "100755", "run.sh"])),
    }));
    const res = await tools.forgeDeliver(deliver) as Record<string, string>;
    expect(res.warning).toMatch(/did not confirm the commit's parent/);
    expect(res.warning).toMatch(/did not confirm file modes.*run\.sh/s);
    const viaCommit = await tools.forgeCommit({
      owner: "fork", repo: "r", branch: "b", message: "m", baseSha: SHA,
      files: [{ path: "go.sh", contentPath: "go.sh", mode: "100755" }],
    }) as Record<string, string>;
    expect(viaCommit.warning).toMatch(/did not confirm the commit's parent/);
    expect(viaCommit.warning).toMatch(/did not confirm file modes.*go\.sh/s);
  });

  it("does not warn an old proxy for an all-100644 delivery", async () => {
    const forgePutBlob = vi.fn(async () => ({ sha: "blob" }));
    const old = committed({ sha: "c1", url: "u" });
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges: old }), env({
      git: gitWith(raw(["M", "100755", "100644", "demoted.sh"])),
    }));
    expect(await tools.forgeDeliver(deliver)).toEqual({ sha: "c1", url: "u", parentSha: SHA });
  });
});

describe("forge_commit file modes (#157)", () => {
  it("passes a mode through on the inline /commit route", async () => {
    const forgeCommit = vi.fn(async () => ({ sha: "c1", url: "u", modeChanges: [] }));
    const tools = makeTools(managerWith({ forgeCommit }), env());
    await tools.forgeCommit({
      owner: "fork", repo: "r", branch: "b", message: "m",
      files: [{ path: "go.sh", content: "#!/bin/sh\n", mode: "100755" }, { path: "a", content: "x" }],
    });
    expect(forgeCommit).toHaveBeenCalledWith("github", { owner: "fork", name: "r" }, {
      branch: "b", message: "m",
      files: [{ path: "go.sh", content: "#!/bin/sh\n", mode: "100755" }, { path: "a", content: "x" }],
    });
  });

  it("passes a mode through on the streamed route (github blob, gitlab inline)", async () => {
    for (const service of ["github", "gitlab"]) {
      const forgePutBlob = vi.fn(async () => ({ sha: "blob" }));
      const forgeCommitChanges = vi.fn(async () => ({ sha: "c1", url: "u", modeChanges: [] }));
      const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges }), env());
      await tools.forgeCommit({
        service, owner: "fork", repo: "r", branch: "b", message: "m",
        files: [{ path: "bin/x", contentPath: "build/x", mode: "100755" }, { path: "y", content: "y", mode: "100644" }],
      });
      const [, , spec] = forgeCommitChanges.mock.calls[0] as unknown as [string, unknown, { changes: Record<string, unknown>[] }];
      expect(spec.changes.map((c) => [c.path, c.mode])).toEqual([["bin/x", "100755"], ["y", "100644"]]);
    }
  });

  it("refuses an unsupported mode before reading or uploading anything", async () => {
    const forgePutBlob = vi.fn();
    const forgeCommitChanges = vi.fn();
    const forgeCommit = vi.fn();
    const e = env();
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges, forgeCommit }), e);
    const res = await tools.forgeCommit({
      owner: "fork", repo: "r", branch: "b", message: "m",
      files: [{ path: "ok", contentPath: "ok" }, { path: "l", content: "t", mode: "120000" as never }],
    });
    expect(res).toEqual({ error: expect.stringContaining("100644 or 100755") });
    expect(e.readInside).not.toHaveBeenCalled();
    expect(forgePutBlob).not.toHaveBeenCalled();
    expect(forgeCommitChanges).not.toHaveBeenCalled();
    expect(forgeCommit).not.toHaveBeenCalled();
  });

  it("warns when an old proxy ignored a requested 100755", async () => {
    const forgeCommit = vi.fn(async () => ({ sha: "c1", url: "u" }));
    const tools = makeTools(managerWith({ forgeCommit }), env());
    const res = await tools.forgeCommit({
      owner: "fork", repo: "r", branch: "b", message: "m",
      files: [{ path: "go.sh", content: "x", mode: "100755" }],
    }) as Record<string, unknown>;
    expect(res.warning).toMatch(/did not confirm file modes/);
  });
});

describe("forge_deliver against a real git repository (#157)", () => {
  let dir: string | undefined;
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "core.fileMode=true", ...args], { cwd, encoding: "utf8" });

  it("delivers a new 100755 script, a mode-only change and an edited executable", async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-modes-")));
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "tool.sh"), "#!/bin/sh\necho 1\n");
    chmodSync(join(dir, "tool.sh"), 0o755);
    writeFileSync(join(dir, "plain.sh"), "#!/bin/sh\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    git(dir, "update-index", "--chmod=+x", "plain.sh");          // mode-only change
    writeFileSync(join(dir, "tool.sh"), "#!/bin/sh\necho 2\n");   // edit, stays 100755
    writeFileSync(join(dir, "new.sh"), "#!/bin/sh\n");
    chmodSync(join(dir, "new.sh"), 0o755);
    git(dir, "add", "tool.sh", "new.sh");
    git(dir, "commit", "-q", "-m", "change");
    chmodSync(join(dir, "plain.sh"), 0o755);                     // keep the tree clean

    const forgePutBlob = vi.fn(async (_s: string, _r: unknown, b64: string) => ({ sha: `blob:${b64}` }));
    const forgeCommitChanges = committed({ sha: "c1", url: "u", modeChanges: [] });
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges }),
      { ...defaultForgeEnv, cwd: () => dir! });
    const res = await tools.forgeDeliver({ ...deliver, base: "HEAD~1" });
    expect(res).toEqual({
      sha: "c1", url: "u", modeChanges: [], parentSha: expect.stringMatching(/^[0-9a-f]{40}$/),
    });
    const [, , spec] = forgeCommitChanges.mock.calls[0] as unknown as [string, unknown, { changes: Record<string, unknown>[] }];
    const b64 = (s: string) => `blob:${Buffer.from(s).toString("base64")}`;
    expect(spec.changes).toEqual([
      { path: "new.sh", blobSha: b64("#!/bin/sh\n"), mode: "100755" },
      { path: "plain.sh", blobSha: b64("#!/bin/sh\n"), mode: "100755" },
      { path: "tool.sh", blobSha: b64("#!/bin/sh\necho 2\n"), mode: "100755" },
    ]);
  });

  it("refuses a committed symlink without uploading anything", async () => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "forge-modes-")));
    git(dir, "init", "-q", "-b", "main");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base");
    symlinkSync("a.txt", join(dir, "link"));
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "link");
    const forgePutBlob = vi.fn();
    const forgeCommitChanges = vi.fn();
    const tools = makeTools(managerWith({ forgePutBlob, forgeCommitChanges }),
      { ...defaultForgeEnv, cwd: () => dir! });
    const res = await tools.forgeDeliver({ ...deliver, base: "HEAD~1" });
    expect(res).toEqual({ error: expect.stringContaining("link is a symlink") });
    expect(forgePutBlob).not.toHaveBeenCalled();
    expect(forgeCommitChanges).not.toHaveBeenCalled();
  });
});
