import type { MergeBaseSpec } from "@agent-identity/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

/** How the fake answers a recursive tree read (#164): built from the
 *  per-directory routes ("auto"), or truncated to force the fallback walk. */
let recursiveMode: "auto" | "truncated" = "auto";
type Listing = { truncated?: boolean; tree: { path: string; mode: string; type: string; sha: string }[] };
function recursiveListing(routes: Record<string, FakeRoute>, prefix: string, sha: string): FakeRoute | undefined {
  const root = routes[`GET ${prefix}${sha}`];
  if (!root || root.status) return root;
  let truncated = recursiveMode === "truncated" || (root.json as Listing).truncated === true;
  const tree: Listing["tree"] = [];
  const walk = (listing: Listing, dir: string) => {
    for (const e of listing.tree) {
      tree.push({ ...e, path: `${dir}${e.path}` });
      if (e.type !== "tree") continue;
      const sub = routes[`GET ${prefix}${e.sha}`];
      if (!sub || sub.status) { truncated = true; continue; }
      walk(sub.json as Listing, `${dir}${e.path}/`);
    }
  };
  walk(root.json as Listing, "");
  return { json: { sha, truncated, tree: truncated ? tree.slice(0, 1) : tree } };
}

function makeFetch(routes: Record<string, FakeRoute>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const key = `${init.method ?? "GET"} ${url}`;
    const rec = /^GET (.*\/git\/trees\/)([^/?]+)\?recursive=1$/.exec(key);
    const route = routes[key] ?? (rec ? recursiveListing(routes, rec[1]!, rec[2]!) : undefined);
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
// The base made the same change to both.ts as the PR, so it is not dropped.
const BOTH = { filename: "both.ts", status: "modified", sha: "same" };
const PULLS = `GET ${PARENT}/pulls?head=critical-agent-zero%3Afeat&state=open&per_page=100`;
const PULLS_INTO = (base: string) => `${PULLS}&base=${base}`;
const USER = "GET https://api.github.com/user";
// An open PR as GitHub lists it: authored by the fork owner, head on the fork.
const pr = (
  number: number, base: string, login = "critical-agent-zero", headRepo = "critical-agent-zero/r", headRef = "feat",
) => ({ number, base: { ref: base }, user: { login }, head: { ref: headRef, repo: { full_name: headRepo } } });

function routes(over: Record<string, FakeRoute> = {}): Record<string, FakeRoute> {
  return {
    [`GET ${FORK}`]: { json: { parent: { owner: { login: "o" }, name: "r" } } },
    [PULLS]: { json: [pr(7, "main")] },
    [`GET ${PARENT}/git/ref/heads/main`]: { json: { object: { sha: BASE } } },
    [`GET ${FORK}/git/ref/heads/feat`]: { json: { object: { sha: HEAD } } },
    // PRs count only when authored by the credential's own account.
    [USER]: { json: { login: "critical-agent-zero" } },
    [`GET ${FORK}/git/commits/${BASE}`]: { json: { tree: { sha: "basetree" } } },
    [`GET ${FORK}/git/commits/${HEAD}`]: { json: { tree: { sha: "headtree" } } },
    [`GET ${FORK}/git/trees/headtree`]: {
      json: { tree: [{ path: "both.ts", mode: "100644", type: "blob", sha: "same" }] },
    },
    // #157: each written path's current mode is read from the base tree.
    [`GET ${FORK}/git/trees/basetree`]: {
      json: { tree: [
        { path: "pr.ts", mode: "100644", type: "blob", sha: "x" },
        { path: "run.sh", mode: "100755", type: "blob", sha: "y" },
        { path: "both.ts", mode: "100644", type: "blob", sha: "same" },
        { path: "link", mode: "120000", type: "blob", sha: "l" },
      ] },
    },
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
      parents: [HEAD, BASE], treeSha: "tree1", base: "o/r:main", pullRequest: 7, partialCheck: false,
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

  it("never peeks at or auto-creates the branch: the plan's one read of its head is the only one", async () => {
    // A merge names its parents and base tree, so commitTree must not read
    // the branch again (a second read could see a newer head than the one
    // the checks ran on) or create it, as an ordinary commit would.
    const { fn, calls } = makeFetch(routes({
      // Answered, so a mutant that peeks or creates is seen, not crashed.
      [`POST ${FORK}/git/refs`]: { json: {} },
      [`GET ${FORK}/git/ref/heads/main`]: { json: { object: { sha: "d".repeat(40) } } },
    }));
    await new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor);
    const seen = calls.map((c) => `${c.init.method ?? "GET"} ${c.url}`);
    expect(seen.filter((k) => k === `GET ${FORK}/git/ref/heads/feat`)).toHaveLength(1);
    expect(seen.filter((k) => k === `GET ${FORK}`)).toHaveLength(1);
    expect(seen).not.toContain(`GET ${FORK}/git/ref/heads/main`);
    expect(seen).not.toContain(`POST ${FORK}/git/refs`);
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
    const two = { json: [pr(7, "main"), pr(8, "next")] };
    const { fn, calls } = makeFetch(routes({
      [PULLS]: two, [PULLS_INTO("main")]: { json: [pr(7, "main")] }, [PULLS_INTO("other")]: { json: [] },
    }));
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("main, next") });
    expect(writes(calls)).toHaveLength(0);
    expect((await forge.mergeBase(fork, spec({ base: "main" }), actor)).pullRequest).toBe(7);
    expect(calls.map((c) => c.url)).toContain(PULLS_INTO("main").slice(4));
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

  it("refuses (409), with ZERO writes, when the merge would drop PR changes, naming them", async () => {
    const { fn, calls } = makeFetch(routes({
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
    const err = await new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "merge_incomplete" });
    expect((err as Error).message).toContain("lost.ts, clash.ts, gone.ts, new-name.ts, old-name.ts");
    expect((err as Error).message).toContain("resolved");
    expect(writes(calls)).toHaveLength(0);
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
    expect(r.partialCheck).toBe(false);
    expect(r.warning).toBeUndefined();
  });

  it("refuses (409), with ZERO writes, a check cut short by GitHub's 300-file compare cap", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: "modified", sha: `s${i}` }));
    const { fn, calls } = makeFetch(routes({
      [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: { files: [...files, BOTH] } },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "merge_incomplete", message: expect.stringContaining("allowPartialCheck") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("writes a partially checked merge only on allowPartialCheck, and says so in partialCheck", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: "modified", sha: `s${i}` }));
    const { fn } = makeFetch(routes({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: { ahead_by: 2, behind_by: 3, merge_base_commit: { sha: MB }, files: [
          { filename: "pr.ts", status: "modified", sha: "pr1" }, ...files.slice(1),
        ] },
      },
    }));
    const r = await new GithubForge({ credentials, fetch: fn }).mergeBase(fork,
      spec({ allowPartialCheck: true, resolved: files.slice(1).map((f) => f.filename) }), actor);
    expect(r.partialCheck).toBe(true);
    expect(r.warning).toMatch(/partial/);
  });

  it("still refuses dropped paths it did see when allowPartialCheck is set", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: "modified", sha: `s${i}` }));
    const { fn, calls } = makeFetch(routes({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: { ahead_by: 2, behind_by: 3, merge_base_commit: { sha: MB }, files },
      },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork,
      spec({ allowPartialCheck: true }), actor)).rejects.toMatchObject({ kind: "merge_incomplete" });
    expect(writes(calls)).toHaveLength(0);
  });

  it("explains a refused write when the base side touched .github/workflows/", async () => {
    const { fn } = makeFetch(routes({
      [`GET ${FORK}/compare/${MB}...${BASE}`]: {
        json: { files: [{ filename: ".github/workflows/ci.yml", status: "modified", sha: "w1" }, BOTH] },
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

  it("refuses a caller message that already carries Resolved-by-hand trailers, with ZERO writes", async () => {
    const { fn, calls } = makeFetch(routes());
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork,
      spec({ message: "merge main\n\nResolved-by-hand: src/other.ts" }), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("Resolved-by-hand") });
    expect(writes(calls)).toHaveLength(0);
  });
});

describe.each(["auto", "truncated"] as const)("GithubForge.mergeBase file modes (#157 on a merge), recursive read: %s", (mode) => {
  beforeEach(() => { recursiveMode = mode; });
  afterEach(() => { recursiveMode = "auto"; });
  it("writes a sent 100755 file as 100755", async () => {
    const { fn, calls } = makeFetch(routes());
    await new GithubForge({ credentials, fetch: fn }).mergeBase(fork,
      spec({ changes: [{ path: "pr.ts", blobSha: "pr1", mode: "100755" }] }), actor);
    expect(bodyOf(calls, "/git/trees").tree).toEqual([{ path: "pr.ts", mode: "100755", type: "blob", sha: "pr1" }]);
  });

  it("keeps a base file's 100755 when the caller sends it without a mode", async () => {
    const { fn, calls } = makeFetch(routes({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: { ahead_by: 1, behind_by: 1, merge_base_commit: { sha: MB }, files: [
          { filename: "run.sh", status: "modified", sha: "r2" },
        ] },
      },
    }));
    await new GithubForge({ credentials, fetch: fn }).mergeBase(fork,
      spec({ changes: [{ path: "run.sh", blobSha: "r2" }] }), actor);
    const t = bodyOf(calls, "/git/trees");
    // Untouched base files keep their modes through base_tree; only sent paths are listed.
    expect(t).toEqual({ base_tree: "basetree", tree: [{ path: "run.sh", mode: "100755", type: "blob", sha: "r2" }] });
  });
});

describe("GithubForge.mergeBase PR lookup trusts only the fork owner's own PRs", () => {
  it("ignores an open PR from the branch opened by someone else", async () => {
    const { fn, calls } = makeFetch(routes({ [PULLS]: { json: [pr(9, "old", "outsider"), pr(7, "main")] } }));
    const r = await new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor);
    expect(r.pullRequest).toBe(7);
    expect(writes(calls)).toHaveLength(3);
  });

  it("ignores a PR whose head repo is not the fork, matching owner and repo case-insensitively", async () => {
    const { fn } = makeFetch(routes({ [PULLS]: { json: [
      pr(9, "old", "critical-agent-zero", "someone/r"),
      pr(7, "main", "Critical-Agent-Zero", "Critical-Agent-Zero/R"),
    ] } }));
    expect((await new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor)).pullRequest).toBe(7);
  });

  it("treats a branch whose only open PRs are foreign as having none, with ZERO writes", async () => {
    const { fn, calls } = makeFetch(routes({ [PULLS]: { json: [
      pr(9, "main", "outsider"),
      { number: 10, base: { ref: "main" }, user: { login: "critical-agent-zero" }, head: { repo: null } },
    ] } }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("no open pull request") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses, naming every number, when several own PRs share the chosen base", async () => {
    const { fn, calls } = makeFetch(routes({ [PULLS]: { json: [pr(7, "main"), pr(8, "main")] } }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("#7, #8") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("names the fork-of-a-fork case when no PR into the immediate parent exists", async () => {
    const { fn } = makeFetch(routes({
      [`GET ${FORK}`]: { json: {
        parent: { owner: { login: "o" }, name: "r" },
        source: { owner: { login: "root" }, name: "r" },
      } },
      [PULLS]: { json: [] },
    }));
    await expect(new GithubForge({ credentials, fetch: fn }).mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ message: expect.stringContaining("root/r") });
  });
});

describe("GithubForge.mergeBaseCheck: the read-only dry run before any upload", () => {
  const check = (over: Record<string, unknown> = {}) => ({ branch: "feat", baseSha: BASE, paths: ["pr.ts"], ...over });

  it("answers the planned parents, PR and base with NO write at all", async () => {
    const { fn, calls } = makeFetch(routes());
    const r = await new GithubForge({ credentials, fetch: fn }).mergeBaseCheck(fork, check(), actor);
    expect(r).toEqual({ parents: [HEAD, BASE], base: "o/r:main", pullRequest: 7, partialCheck: false });
    expect(writes(calls)).toHaveLength(0);
    // Paths only: no blob content is read, only tree entries (for modes).
    expect(calls.some((c) => c.url.includes("/git/blobs"))).toBe(false);
  });

  it("raises the same refusals as the write: moved base, dropped paths, partial check, fake trailers", async () => {
    const forge = (over: Record<string, FakeRoute> = {}) =>
      new GithubForge({ credentials, fetch: makeFetch(routes(over)).fn });
    await expect(forge().mergeBaseCheck(fork, check({ baseSha: "d".repeat(40) }), actor))
      .rejects.toMatchObject({ kind: "non_fast_forward" });
    await expect(forge().mergeBaseCheck(fork, check({ paths: [] }), actor))
      .rejects.toMatchObject({ kind: "merge_incomplete", message: expect.stringContaining("pr.ts") });
    const files = Array.from({ length: 300 }, (_, i) => ({ filename: `f${i}`, status: "modified", sha: `s${i}` }));
    await expect(forge({ [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: { files: [...files, BOTH] } } })
      .mergeBaseCheck(fork, check(), actor)).rejects.toMatchObject({ kind: "merge_incomplete" });
    expect(await forge({ [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: { files: [...files, BOTH] } } })
      .mergeBaseCheck(fork, check({ allowPartialCheck: true }), actor))
      .toMatchObject({ partialCheck: true });
    await expect(forge().mergeBaseCheck(fork, check({ message: "x\nResolved-by-hand: y" }), actor))
      .rejects.toMatchObject({ kind: "invalid" });
  });

  it("does not resolve the commit signer: it writes nothing to sign", async () => {
    const { fn } = makeFetch(routes());
    const signer = vi.fn(async () => undefined);
    await new GithubForge({ credentials: { ...credentials, resolveCommitSigner: signer }, fetch: fn })
      .mergeBaseCheck(fork, check(), actor);
    expect(signer).not.toHaveBeenCalled();
  });
});

describe("forge_merge_base pre-review follow-ups", () => {
  const forge = (over: Record<string, FakeRoute> = {}) => {
    const f = makeFetch(routes(over));
    return { forge: new GithubForge({ credentials, fetch: f.fn }), calls: f.calls };
  };
  const ownNoFiles = {
    [`GET ${FORK}/compare/${BASE}...${HEAD}`]: { json: { ahead_by: 2, behind_by: 3, merge_base_commit: { sha: MB } } },
  };

  it("a compare without a files list is a partial check: refused unless allowed (both sides)", async () => {
    for (const over of [ownNoFiles, { [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: {} } }]) {
      const { forge: f, calls } = forge(over);
      await expect(f.mergeBase(fork, spec(), actor)).rejects.toMatchObject({ kind: "merge_incomplete" });
      expect(writes(calls)).toHaveLength(0);
      await expect(f.mergeBaseCheck(fork, { branch: "feat", baseSha: BASE, paths: ["pr.ts"] }, actor))
        .rejects.toMatchObject({ kind: "merge_incomplete" });
    }
    const { forge: f } = forge(ownNoFiles);
    expect((await f.mergeBaseCheck(fork,
      { branch: "feat", baseSha: BASE, paths: ["pr.ts"], allowPartialCheck: true }, actor)).partialCheck).toBe(true);
  });

  it("refuses, asking for base, when the unfiltered PR lookup fills a whole page", async () => {
    const many = Array.from({ length: 100 }, (_, i) => pr(100 + i, `b${i}`, "outsider"));
    const { forge: f, calls } = forge({ [PULLS]: { json: many } });
    await expect(f.mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("pass base") });
    expect(writes(calls)).toHaveLength(0);
  });

  it.each(["auto", "truncated"] as const)("the dry run refuses a written path that is a symlink in the base tree; deleting it is fine (%s)", async (mode) => {
    recursiveMode = mode;
    const { forge: f, calls } = forge({
      [`GET ${FORK}/compare/${BASE}...${HEAD}`]: { json: { ahead_by: 1, behind_by: 1, merge_base_commit: { sha: MB },
        files: [{ filename: "link", status: "modified", sha: "l2" }] } },
    });
    await expect(f.mergeBaseCheck(fork, { branch: "feat", baseSha: BASE, paths: ["link"] }, actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("symlink") });
    expect(writes(calls)).toHaveLength(0);
    expect(await f.mergeBaseCheck(fork, { branch: "feat", baseSha: BASE, paths: ["link"], deleted: ["link"] }, actor))
      .toMatchObject({ pullRequest: 7 });
    recursiveMode = "auto";
  });

  it("the dry run names the reason when a file would replace a directory it empties (#164)", async () => {
    const { forge: f, calls } = forge({
      [`GET ${FORK}/git/trees/basetree`]: { json: { tree: [
        { path: "a", mode: "040000", type: "tree", sha: "ta" },
        { path: "both.ts", mode: "100644", type: "blob", sha: "same" },
      ] } },
      [`GET ${FORK}/git/trees/ta`]: { json: { tree: [{ path: "x", mode: "100644", type: "blob", sha: "x1" }] } },
    });
    await expect(f.mergeBaseCheck(fork, {
      branch: "feat", baseSha: BASE, paths: ["pr.ts", "a/x", "a"], deleted: ["a/x"],
    }, actor)).rejects.toMatchObject({ message: expect.stringContaining("replacing the directory a") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a path both sides changed to the same blob but with different modes, when not sent", async () => {
    const { forge: f, calls } = forge({
      [`GET ${FORK}/git/trees/headtree`]: {
        json: { tree: [{ path: "both.ts", mode: "100755", type: "blob", sha: "same" }] },
      },
    });
    const err = await f.mergeBase(fork, spec(), actor).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "merge_incomplete" });
    expect((err as Error).message).toMatch(/both\.ts.*mode|mode.*both\.ts/);
    expect(writes(calls)).toHaveLength(0);
    // Sent (with its mode) or listed in resolved, it merges.
    const ok = forge({ [`GET ${FORK}/git/trees/headtree`]: {
      json: { tree: [{ path: "both.ts", mode: "100755", type: "blob", sha: "same" }] } } });
    expect((await ok.forge.mergeBase(fork, spec({ resolved: ["both.ts"] }), actor)).parents).toEqual([HEAD, BASE]);
  });

  it("an unrelated 422 keeps its own meaning even with workflow files on the base side", async () => {
    const { forge: f } = forge({
      [`GET ${FORK}/compare/${MB}...${BASE}`]: {
        json: { files: [{ filename: ".github/workflows/ci.yml", status: "modified", sha: "w1" }, BOTH] },
      },
      [`POST ${FORK}/git/trees`]: { status: 422, json: { message: "tree.sha is not a valid blob" } },
    });
    const err = await f.mergeBase(fork, spec(), actor).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "invalid" });
    expect((err as Error).message).toContain("not a valid blob");
  });

  it("a 403 on the write with workflow files on the base side names the workflow permission", async () => {
    const { forge: f } = forge({
      [`GET ${FORK}/compare/${MB}...${BASE}`]: {
        json: { files: [{ filename: ".github/workflows/ci.yml", status: "modified", sha: "w1" }, BOTH] },
      },
      [`PATCH ${FORK}/git/refs/heads/feat`]: { status: 403, json: { message: "Resource not accessible" } },
    });
    await expect(f.mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "forbidden", message: expect.stringContaining("workflow permission") });
  });

  it("a fork owned by an organisation: PRs authored by the credential's account count, outsiders' do not", async () => {
    const ORG = "https://api.github.com/repos/some-org/r";
    const orgPulls = `GET ${PARENT}/pulls?head=some-org%3Afeat&state=open&per_page=100`;
    const base = routes();
    const moved: Record<string, FakeRoute> = {};
    for (const [k, v] of Object.entries(base)) moved[k.replace(FORK, ORG)] = v;
    moved[orgPulls] = { json: [pr(9, "old", "outsider", "some-org/r"), pr(7, "main", "critical-agent-zero", "some-org/r")] };
    const { fn } = makeFetch(moved);
    const r = await new GithubForge({ credentials, fetch: fn }).mergeBase({ owner: "some-org", name: "r" }, spec(), actor);
    expect(r.pullRequest).toBe(7);
  });
});

describe("forge_merge_base second review", () => {
  const forge = (over: Record<string, FakeRoute> = {}) => {
    const f = makeFetch(routes(over));
    return { forge: new GithubForge({ credentials, fetch: f.fn }), calls: f.calls };
  };
  const check = (over: Partial<{ paths: string[]; resolved: string[] }> = {}) =>
    ({ branch: "feat", baseSha: BASE, paths: ["pr.ts"], ...over });

  it("a compare whose files is null (either side) is a partial check, not a clean one", async () => {
    for (const over of [
      { [`GET ${FORK}/compare/${BASE}...${HEAD}`]: {
        json: { ahead_by: 2, behind_by: 3, merge_base_commit: { sha: MB }, files: null } } },
      { [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: { files: null } } },
      { [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: { files: { "0": BOTH } } } },
    ]) {
      const { forge: f, calls } = forge(over);
      await expect(f.mergeBase(fork, spec(), actor)).rejects.toMatchObject({ kind: "merge_incomplete" });
      expect(writes(calls)).toHaveLength(0);
      await expect(f.mergeBaseCheck(fork, check(), actor)).rejects.toMatchObject({ kind: "merge_incomplete" });
      // With the base side unlisted, both.ts cannot be shown to match, so it
      // must be resolved as well as the partial check allowed.
      expect((await f.mergeBaseCheck(fork,
        { ...check({ resolved: ["both.ts"] }), allowPartialCheck: true }, actor)).partialCheck).toBe(true);
    }
  });

  // A compare entry that is not removed but carries no sha says nothing about
  // the content, so it must never compare equal to anything.
  for (const [name, prEntry, baseEntry] of [
    ["PR modified z (no sha), base removed z",
      { filename: "z.ts", status: "modified" }, { filename: "z.ts", status: "removed" }],
    ["both modified z, no sha on either side",
      { filename: "z.ts", status: "modified", sha: null }, { filename: "z.ts", status: "modified" }],
    ["both modified z, sha only on the PR side",
      { filename: "z.ts", status: "modified", sha: "z1" }, { filename: "z.ts", status: "modified" }],
  ] as const) {
    it(`fails closed on an unknown blob: ${name}`, async () => {
      const over = {
        [`GET ${FORK}/compare/${BASE}...${HEAD}`]: { json: {
          ahead_by: 2, behind_by: 3, merge_base_commit: { sha: MB },
          files: [{ filename: "pr.ts", status: "modified", sha: "pr1" }, prEntry],
        } },
        [`GET ${FORK}/compare/${MB}...${BASE}`]: { json: { files: [baseEntry] } },
      };
      const { forge: f, calls } = forge(over);
      const err = await f.mergeBase(fork, spec(), actor).catch((e: unknown) => e);
      expect(err).toMatchObject({ kind: "merge_incomplete", message: expect.stringContaining("(z.ts)") });
      expect(writes(calls)).toHaveLength(0);
      await expect(f.mergeBaseCheck(fork, check(), actor)).rejects.toMatchObject({ kind: "merge_incomplete" });
      // Only `resolved` lets it through.
      const ok = forge(over);
      await expect(ok.forge.mergeBase(fork, spec({ resolved: ["z.ts"] }), actor)).resolves.toBeDefined();
    });
  }

  it("counts only PRs whose head branch is the branch itself", async () => {
    const { forge: f, calls } = forge({
      [PULLS]: { json: [pr(7, "main", "critical-agent-zero", "critical-agent-zero/r", "feat-other")] },
    });
    await expect(f.mergeBase(fork, spec(), actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("no open pull request") });
    expect(writes(calls)).toHaveLength(0);
  });

  it("refuses a full page of 100 even when base is given, instead of answering none", async () => {
    const many = Array.from({ length: 100 }, (_, i) => pr(100 + i, "main", "outsider"));
    const { forge: f, calls } = forge({ [PULLS_INTO("main")]: { json: many } });
    const err = await f.mergeBase(fork, spec({ base: "main" }), actor).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "invalid", message: expect.stringContaining("at least 100") });
    expect((err as Error).message).not.toContain("no open pull request");
    expect(writes(calls)).toHaveLength(0);
  });
});
