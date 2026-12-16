import type { MergeBaseSpec } from "@agent-identity/shared";
import { describe, expect, it, vi } from "vitest";
import { type CommitSigner, type CredentialStore, ForgeError } from "./forge.js";
import { GithubForge } from "./github.js";
import { FIX_KEY } from "./sshsig.fixture.js";
import { sshSign } from "./sshsig.js";

// forge_merge_base (#156): a two-parent merge commit on a fork PR branch.

const credentials: CredentialStore = {
  resolve: async () => "pat",
  resolveCommitToken: async () => "commit-tok",
  resolveCommitSigner: async () => undefined,
};
const actor = { name: "482913", email: "482913@agents.example" };

type FakeRoute = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

function makeFetch(routes: Record<string, FakeRoute>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const key = `${init.method ?? "GET"} ${url}`;
    const route = routes[key];
    if (!route) throw new Error(`unexpected fetch: ${key}`);
    const body = route.text ?? JSON.stringify(route.json ?? {});
    return new Response(body, { status: route.status ?? 200, headers: route.headers });
  });
  return { fn: fn as unknown as typeof globalThis.fetch, calls };
}

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const MB = "c".repeat(40);
const FORK = "https://api.github.com/repos/critical-agent-zero/r";
const PARENT = "https://api.github.com/repos/o/r";
const fork = { owner: "critical-agent-zero", name: "r" };
const PULLS = `GET ${PARENT}/pulls?head=critical-agent-zero%3Afeat&state=open&per_page=100`;

function routes(over: Record<string, FakeRoute> = {}): Record<string, FakeRoute> {
  return {
    [`GET ${FORK}`]: { json: { parent: { owner: { login: "o" }, name: "r" } } },
    [PULLS]: { json: [{ number: 7, base: { ref: "main" } }] },
    [`GET ${PARENT}/git/ref/heads/main`]: { json: { object: { sha: BASE } } },
    [`GET ${FORK}/git/ref/heads/feat`]: { json: { object: { sha: HEAD } } },
    [`GET ${FORK}/git/commits/${BASE}`]: { json: { tree: { sha: "basetree" } } },
    [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
      json: {
        ahead_by: 2, behind_by: 3, merge_base_commit: { sha: MB },
        files: [
          { filename: "pr.ts", status: "modified", sha: "pr1" },
          { filename: "both.ts", status: "modified", sha: "same" },
        ],
      },
    },
    [`GET ${FORK}/compare/${MB}...${BASE}`]: {
      json: {
        files: [
          { filename: "base.ts", status: "modified", sha: "b1" },
          { filename: "both.ts", status: "modified", sha: "same" },
        ],
      },
    },
    [`POST ${FORK}/git/trees`]: { json: { sha: "tree1" } },
    [`POST ${FORK}/git/commits`]: { json: { sha: "m1", html_url: "https://github.com/critical-agent-zero/r/commit/m1" } },
    [`PATCH ${FORK}/git/refs/heads/feat`]: { json: {} },
    [`GET ${FORK}/git/commits/m1`]: {
      json: { tree: { sha: "tree1" }, parents: [{ sha: HEAD }, { sha: BASE }] },
    },
    ...over,
  };
}

const spec = (over: Partial<MergeBaseSpec> = {}): MergeBaseSpec => ({
  branch: "feat", baseSha: BASE, changes: [{ path: "pr.ts", blobSha: "pr1" }], ...over,
});
const writes = (calls: { init: RequestInit }[]) =>
  calls.filter((c) => c.init.method === "POST" || c.init.method === "PATCH");
const bodyOf = (calls: { url: string; init: RequestInit }[], suffix: string, method = "POST") =>
  JSON.parse(calls.find((c) => c.url.endsWith(suffix) && c.init.method === method)!.init.body as string);

describe("GithubForge.mergeBase (#156)", () => {
  it("writes ONE commit with parents [branch head, base head] on the base tree plus the changes", async () => {
    const { fn, calls } = makeFetch(routes());
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.mergeBase(fork, spec(), actor);
    expect(r).toEqual({
      sha: "m1", url: "https://github.com/critical-agent-zero/r/commit/m1",
      parents: [HEAD, BASE], treeSha: "tree1", base: "o/r:main", pullRequest: 7, droppedPaths: [],
    });
    expect(bodyOf(calls, "/git/trees")).toEqual({
      base_tree: "basetree",
      tree: [{ path: "pr.ts", mode: "100644", type: "blob", sha: "pr1" }],
    });
    expect(bodyOf(calls, "/git/commits")).toEqual({
      message: "Merge o/r@main into feat", tree: "tree1", parents: [HEAD, BASE],
      author: { name: actor.name, email: actor.email },
    });
    // Never a force: a push that lands meanwhile fails the update.
    expect(bodyOf(calls, "/git/refs/heads/feat", "PATCH")).toEqual({ sha: "m1", force: false });
    expect(writes(calls)).toHaveLength(3);
  });

  it("finds the parent repo and the PR server-side; the git-data writes use the commit token", async () => {
    const { fn, calls } = makeFetch(routes());
    await new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor);
    const auth = (c: { init: RequestInit }) => new Headers(c.init.headers).get("authorization");
    for (const c of writes(calls)) expect(auth(c)).toBe("Bearer commit-tok");
    // The PR lookup and the base head come from the PARENT repo.
    expect(calls.map((c) => c.url)).toContain(`${PARENT}/git/ref/heads/main`);
  });

  it("records hand-resolved files as trailers, one per path", async () => {
    const { fn, calls } = makeFetch(routes());
    await new GithubForge({ credentials, fetch: fn }).mergeBase(fork,
      spec({ message: "merge main", resolved: ["pr.ts", "src/x.ts"] }), actor);
    expect(bodyOf(calls, "/git/commits").message).toBe(
      "merge main\n\nResolved-by-hand: pr.ts\nResolved-by-hand: src/x.ts");
  });

  it("refuses, with ZERO writes, when the base moved since the caller merged", async () => {
    const { fn, calls } = makeFetch(routes());
    await expect(new GithubForge({ credentials, fetch: fn })
      .mergeBase(fork, spec({ baseSha: "d".repeat(40) }), actor))
      .rejects.toMatchObject({ kind: "non_fast_forward", message: expect.stringContaining(BASE) });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses, with ZERO writes, when the pinned branch head moved", async () => {
    const { fn, calls } = makeFetch(routes());
    await expect(new GithubForge({ credentials, fetch: fn })
      .mergeBase(fork, spec({ headSha: "e".repeat(40) }), actor))
      .rejects.toMatchObject({ kind: "non_fast_forward", message: expect.stringContaining(HEAD) });
    expect(writes(calls)).toHaveLength(0);
  });

  it("accepts a matching pinned head", async () => {
    const { fn } = makeFetch(routes());
    const r = await new GithubForge({ credentials, fetch: fn })
      .mergeBase(fork, spec({ headSha: HEAD }), actor);
    expect(r.parents).toEqual([HEAD, BASE]);
  });

  it("refuses a repo that is not a fork", async () => {
    const { fn, calls } = makeFetch(routes({ [`GET ${FORK}`]: { json: {} } }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("not a fork") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses when no open PR leaves the branch", async () => {
    const { fn, calls } = makeFetch(routes({ [PULLS]: { json: [] } }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("no open pull request") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses an ambiguous PR set unless `base` picks one", async () => {
    const two = { json: [{ number: 7, base: { ref: "main" } }, { number: 8, base: { ref: "next" } }] };
    const { fn, calls } = makeFetch(routes({ [PULLS]: two }));
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("main, next") });
    expect(writes(calls)).toHaveLength(0);
    expect((await forge.mergeBase(fork, spec({ base: "main" }), actor)).pullRequest).toBe(7);
    await expect(forge.mergeBase(fork, spec({ base: "other" }), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("no open pull request") });
  });

  it("refuses a branch missing on the fork and never auto-creates it", async () => {
    const { fn, calls } = makeFetch(routes({
      [`GET ${FORK}/git/ref/heads/feat`]: { status: 404, json: { message: "Not Found" } },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("does not exist") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses, naming forge_sync, when the base head is not readable from the fork", async () => {
    const { fn, calls } = makeFetch(routes({
      [`GET ${FORK}/git/commits/${BASE}`]: { status: 404, json: { message: "Not Found" } },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("forge_sync") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a branch already up to date with the base", async () => {
    const { fn, calls } = makeFetch(routes({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: { ahead_by: 2, behind_by: 0, merge_base_commit: { sha: BASE }, files: [] },
      },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("already up to date") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a branch with no commits of its own", async () => {
    const { fn, calls } = makeFetch(routes({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: { ahead_by: 0, behind_by: 4, merge_base_commit: { sha: HEAD }, files: [] },
      },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("no commits of its own") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("reports PR changes the merged tree drops (not sent, base version differs)", async () => {
    const { fn } = makeFetch(routes({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: {
          ahead_by: 2, behind_by: 3, merge_base_commit: { sha: MB },
          files: [
            { filename: "pr.ts", status: "modified", sha: "pr1" },
            // not sent, base never touched it: the PR's change is lost
            { filename: "lost.ts", status: "modified", sha: "l1" },
            // not sent, base made the very same change: nothing lost
            { filename: "both.ts", status: "modified", sha: "same" },
            // not sent, base changed it differently: lost
            { filename: "clash.ts", status: "modified", sha: "c-pr" },
            // PR deleted it, base kept it as it was: lost (the file comes back)
            { filename: "gone.ts", status: "removed", sha: "g0" },
            // renamed: the new path is the PR's, the old one was removed by it
            { filename: "new-name.ts", previous_filename: "old-name.ts", status: "renamed", sha: "r1" },
          ],
        },
      },
      [`GET ${FORK}/compare/${MB}...${BASE}`]: {
        json: {
          files: [
            { filename: "both.ts", status: "modified", sha: "same" },
            { filename: "clash.ts", status: "modified", sha: "c-base" },
          ],
        },
      },
    }));
    const r = await new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor);
    expect(r.droppedPaths).toEqual(["lost.ts", "clash.ts", "gone.ts", "new-name.ts", "old-name.ts"]);
    expect(r.warning).toMatch(/5 path\(s\) the pull request changed/);
  });

  it("counts a deletion the caller sent as kept, and a path listed as resolved as intended", async () => {
    const { fn } = makeFetch(routes({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: {
          ahead_by: 1, behind_by: 1, merge_base_commit: { sha: MB },
          files: [
            { filename: "gone.ts", status: "removed", sha: "g0" },
            { filename: "theirs.ts", status: "modified", sha: "t1" },
          ],
        },
      },
    }));
    const r = await new GithubForge({ credentials, fetch: fn }).mergeBase(fork,
      spec({ changes: [{ path: "gone.ts", deleted: true }], resolved: ["theirs.ts"] }), actor);
    expect(r.droppedPaths).toEqual([]);
    expect(r.warning).toBeUndefined();
  });

  it("warns that the loss check is partial when a compare hits GitHub's 300-file cap", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: "modified", sha: `s${i}` }));
    const { fn } = makeFetch(routes({
      [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: { files } },
    }));
    const r = await new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor);
    expect(r.warning).toMatch(/partial/);
  });

  it("explains a refused write when the base side touched .github/workflows/", async () => {
    const { fn } = makeFetch(routes({
      [`GET ${FORK}/compare/${MB}...${BASE}`]: {
        json: { files: [{ filename: ".github/workflows/ci.yml", status: "modified", sha: "w1" }] },
      },
      [`PATCH ${FORK}/git/refs/heads/feat`]: {
        status: 422, json: { message: "refusing to allow a GitHub App to create or update workflow" },
      },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "forbidden", message: expect.stringContaining(".github/workflows/ci.yml") });
  });

  it("keeps a plain non-fast-forward as non_fast_forward when no workflow file is involved", async () => {
    const { fn } = makeFetch(routes({
      [`PATCH ${FORK}/git/refs/heads/feat`]: { status: 422, json: { message: "Update is not a fast forward" } },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "non_fast_forward" });
  });

  it("fails closed on a partial signer config BEFORE any upstream call", async () => {
    const { fn, calls } = makeFetch(routes());
    const failing: CredentialStore = {
      ...credentials,
      resolveCommitSigner: async () => { throw new ForgeError("upstream_auth", "partial signer"); },
    };
    await expect(new GithubForge({ credentials: failing, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "upstream_auth" });
    expect(calls).toHaveLength(0);
  });

  it("signs the canonical object with BOTH parent lines, in order (GOLD)", async () => {
    const NOW_MS = 1_758_709_800_000;
    const signer: CommitSigner = {
      committer: { name: "bot", email: "bot@users.noreply.github.com" },
      sign: (buf) => sshSign(buf, FIX_KEY),
    };
    const { fn, calls } = makeFetch(routes());
    await new GithubForge({
      credentials: { ...credentials, resolveCommitSigner: async () => signer }, fetch: fn, now: () => NOW_MS,
    }).mergeBase(fork, spec({ resolved: ["pr.ts"] }), actor);
    const body = bodyOf(calls, "/git/commits");
    expect(body.parents).toEqual([HEAD, BASE]);
    const unixSec = Math.floor(Date.parse(body.author.date) / 1000);
    const reconstructed = Buffer.from(
      `tree ${body.tree}\nparent ${HEAD}\nparent ${BASE}\n`
      + `author ${body.author.name} <${body.author.email}> ${unixSec} +0000\n`
      + `committer ${body.committer.name} <${body.committer.email}> ${unixSec} +0000\n`
      + `\n${body.message}`, "utf8");
    expect(body.signature).toBe(sshSign(reconstructed, FIX_KEY));
  });

  it("keeps owner/repo single path segments", async () => {
    const { fn, calls } = makeFetch(routes());
    await expect(new GithubForge({ credentials, fetch: fn })
      .mergeBase({ owner: "critical-agent-zero", name: "r/../../o/src" }, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid" });
    expect(calls).toHaveLength(0);
  });
});
