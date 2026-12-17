import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CommitSigner, type CredentialStore, ForgeError } from "./forge.js";
import { GithubForge } from "./github.js";
import { FIX_KEY } from "./sshsig.fixture.js";
import { sshSign } from "./sshsig.js";

const credentials: CredentialStore = {
  resolve: async () => "tok123",
  resolveCommitToken: async () => "commit-tok",
  resolveCommitSigner: async () => undefined,
};
const actor = { name: "482913", email: "482913@agents.example" };

type FakeRoute = { status?: number; json?: unknown; text?: string; headers?: Record<string, string> };

/** How the fake answers a recursive tree read (#164): "auto" builds it from
 *  the per-directory routes, as GitHub would; "truncated" answers with
 *  `truncated: true`, forcing the per-directory fallback. */
let recursiveMode: "auto" | "truncated" = "auto";

type Listing = { truncated?: boolean; tree: { path: string; mode: string; type: string; sha: string }[] };

/** The recursive listing GitHub would give for `sha`, from the fixture's
 *  per-directory routes. A sub-tree the fixture does not route makes the
 *  answer `truncated`, so the fake never invents "new file". */
function recursiveListing(
  routes: Record<string, FakeRoute | FakeRoute[]>, prefix: string, sha: string,
): FakeRoute | undefined {
  const root = routes[`GET ${prefix}${sha}`];
  if (!root || Array.isArray(root) || root.status) return root as FakeRoute | undefined;
  let truncated = recursiveMode === "truncated" || (root.json as Listing).truncated === true;
  const tree: Listing["tree"] = [];
  const walk = (listing: Listing, dir: string) => {
    for (const e of listing.tree) {
      const path = `${dir}${e.path}`;
      tree.push({ ...e, path });
      if (e.type !== "tree") continue;
      const sub = routes[`GET ${prefix}${e.sha}`] as FakeRoute | undefined;
      if (!sub || sub.status) { truncated = true; continue; }
      if ((sub.json as Listing).truncated) truncated = true;
      walk(sub.json as Listing, `${path}/`);
    }
  };
  walk(root.json as Listing, "");
  return { json: { sha, truncated, tree: truncated ? tree.slice(0, 1) : tree } };
}

/** fetch fake: responds per "METHOD url" from a routing table; records calls.
 *  An array value answers in sequence (last entry repeats) — for endpoints
 *  whose response changes between calls, e.g. a ref that appears mid-flow. */
function makeFetch(routes: Record<string, FakeRoute | FakeRoute[]>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const key = `${init.method ?? "GET"} ${url}`;
    const rec = /^GET (.*\/git\/trees\/)([^/?]+)\?recursive=1$/.exec(key);
    const entry = routes[key] ?? (rec ? recursiveListing(routes, rec[1]!, rec[2]!) : undefined);
    const route = Array.isArray(entry)
      ? (entry.length > 1 ? entry.shift() : entry[0])
      : entry;
    if (!route) throw new Error(`unexpected fetch: ${key}`);
    const body = route.text ?? JSON.stringify(route.json ?? {});
    return new Response(body, { status: route.status ?? 200, headers: route.headers });
  });
  return { fn: fn as unknown as typeof globalThis.fetch, calls };
}

const B = "https://api.github.com/repos/o/r";

describe("GithubForge.getRepo", () => {
  it("returns default branch and its head sha, resolving the actor's credential", async () => {
    const resolve = vi.fn(async () => "tok123");
    const { fn, calls } = makeFetch({
      [`GET ${B}`]: { json: { default_branch: "main" } },
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "abc123" } } },
    });
    const forge = new GithubForge({
      credentials: { resolve, resolveCommitToken: resolve, resolveCommitSigner: async () => undefined },
      fetch: fn,
    });
    const info = await forge.getRepo({ owner: "o", name: "r" }, actor);
    expect(info).toEqual({ defaultBranch: "main", headSha: "abc123" });
    expect(resolve).toHaveBeenCalledWith("github", "482913");
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get("authorization")).toBe("Bearer tok123");
  });

  it("maps 404 to not_found", async () => {
    const { fn } = makeFetch({ [`GET ${B}`]: { status: 404, json: { message: "Not Found" } } });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.getRepo({ owner: "o", name: "r" }, actor))
      .rejects.toMatchObject({ kind: "not_found" });
  });

  it("maps 401 to upstream_auth", async () => {
    const { fn } = makeFetch({ [`GET ${B}`]: { status: 401, json: { message: "Bad credentials" } } });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.getRepo({ owner: "o", name: "r" }, actor))
      .rejects.toMatchObject({ kind: "upstream_auth", upstream: 401 });
  });

  it("maps exhausted rate limit to rate_limited", async () => {
    const { fn } = makeFetch({
      [`GET ${B}`]: {
        status: 403, json: { message: "API rate limit exceeded" },
        headers: { "x-ratelimit-remaining": "0" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.getRepo({ owner: "o", name: "r" }, actor))
      .rejects.toMatchObject({ kind: "rate_limited" });
  });

  it("maps a non-rate-limit 403 to forbidden (not invalid)", async () => {
    const { fn } = makeFetch({
      [`GET ${B}`]: {
        status: 403, json: { message: "Resource not accessible by personal access token" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.getRepo({ owner: "o", name: "r" }, actor))
      .rejects.toMatchObject({ kind: "forbidden" });
  });
});

describe("GithubForge.createCommit", () => {
  const routes = {
    [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
    [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
    [`GET ${B}/git/trees/tree0`]: { json: { tree: [] } },
    [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
    [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "https://github.com/o/r/commit/commit1" } },
    [`PATCH ${B}/git/refs/heads/main`]: { json: { object: { sha: "commit1" } } },
  };
  const spec = {
    branch: "main", message: "feat: x",
    files: [{ path: "a.txt", content: "A" }],
  };

  it("runs ref → base commit → tree → commit → fast-forward ref update", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.createCommit({ owner: "o", name: "r" }, spec, actor);
    expect(result).toEqual({ sha: "commit1", url: "https://github.com/o/r/commit/commit1", modeChanges: [] });

    const treeCall = calls.find((c) => c.url.endsWith("/git/trees"))!;
    expect(JSON.parse(treeCall.init.body as string)).toEqual({
      base_tree: "tree0",
      tree: [{ path: "a.txt", mode: "100644", type: "blob", content: "A" }],
    });

    const commitCall = calls.find((c) => c.url.endsWith("/git/commits") && c.init.method === "POST")!;
    expect(JSON.parse(commitCall.init.body as string)).toEqual({
      message: "feat: x", tree: "tree1", parents: ["head1"],
      author: { name: "482913", email: "482913@agents.example" },
    });

    const refCall = calls.find((c) => c.init.method === "PATCH")!;
    expect(JSON.parse(refCall.init.body as string)).toEqual({ sha: "commit1", force: false });
  });

  it("maps a non-fast-forward 422 to non_fast_forward", async () => {
    const { fn } = makeFetch({
      ...routes,
      [`PATCH ${B}/git/refs/heads/main`]: {
        status: 422, json: { message: "Update is not a fast forward" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.createCommit({ owner: "o", name: "r" }, spec, actor))
      .rejects.toMatchObject({ kind: "non_fast_forward" });
  });
});

describe("GithubForge.createCommit branch auto-create", () => {
  const spec = {
    branch: "feat-x", message: "feat: x",
    files: [{ path: "a.txt", content: "A" }],
  };

  it("creates a missing branch from the repo's OWN default-branch head, then commits", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/git/ref/heads/feat-x`]: { status: 404, json: { message: "Not Found" } },
      [`GET ${B}`]: { json: { default_branch: "main" } },
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "defhead" } } },
      [`POST ${B}/git/refs`]: { status: 201, json: { ref: "refs/heads/feat-x", object: { sha: "defhead" } } },
      [`GET ${B}/git/commits/defhead`]: { json: { tree: { sha: "tree0" } } },
      [`GET ${B}/git/trees/tree0`]: { json: { tree: [] } },
      [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
      [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "https://github.com/o/r/commit/commit1" } },
      [`PATCH ${B}/git/refs/heads/feat-x`]: { json: { object: { sha: "commit1" } } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.createCommit({ owner: "o", name: "r" }, spec, actor);
    expect(result).toEqual({ sha: "commit1", url: "https://github.com/o/r/commit/commit1", modeChanges: [] });

    const refCreate = calls.findIndex((c) => c.url.endsWith("/git/refs") && c.init.method === "POST");
    expect(refCreate).toBeGreaterThan(-1);
    expect(JSON.parse(calls[refCreate]!.init.body as string)).toEqual({
      ref: "refs/heads/feat-x", sha: "defhead",
    });
    const commitPost = calls.findIndex((c) => c.url.endsWith("/git/commits") && c.init.method === "POST");
    expect(refCreate).toBeLessThan(commitPost);
    expect(JSON.parse(calls[commitPost]!.init.body as string).parents).toEqual(["defhead"]);
  });

  it("falls through to committing when the ref appears between check and create", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/git/ref/heads/feat-x`]: [
        { status: 404, json: { message: "Not Found" } },
        { json: { object: { sha: "racedhead" } } },
      ],
      [`GET ${B}`]: { json: { default_branch: "main" } },
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "defhead" } } },
      [`POST ${B}/git/refs`]: { status: 422, json: { message: "Reference already exists" } },
      [`GET ${B}/git/commits/defhead`]: { json: { tree: { sha: "tree0" } } },
      [`GET ${B}/git/commits/racedhead`]: { json: { tree: { sha: "tree0" } } },
      [`GET ${B}/git/trees/tree0`]: { json: { tree: [] } },
      [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
      [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "https://github.com/o/r/commit/commit1" } },
      [`PATCH ${B}/git/refs/heads/feat-x`]: { json: { object: { sha: "commit1" } } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.createCommit({ owner: "o", name: "r" }, spec, actor);
    expect(result).toEqual({ sha: "commit1", url: "https://github.com/o/r/commit/commit1", modeChanges: [] });
    const commitPost = calls.find((c) => c.url.endsWith("/git/commits") && c.init.method === "POST")!;
    expect(JSON.parse(commitPost.init.body as string).parents).toEqual(["racedhead"]);
  });

  it("surfaces retryable not_found for an empty repo (fresh fork still importing), writing nothing", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/git/ref/heads/feat-x`]: { status: 404, json: { message: "Not Found" } },
      [`GET ${B}`]: { json: { default_branch: "main" } },
      [`GET ${B}/git/ref/heads/main`]: { status: 404, json: { message: "Git Repository is empty." } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.createCommit({ owner: "o", name: "r" }, spec, actor))
      .rejects.toMatchObject({ kind: "not_found" });
    expect(calls.every((c) => (c.init.method ?? "GET") === "GET")).toBe(true);
  });
});

describe("GithubForge.putBlob", () => {
  it("POSTs a base64 blob and returns its sha", async () => {
    const { fn, calls } = makeFetch({
      [`POST ${B}/git/blobs`]: { json: { sha: "blobsha1" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const res = await forge.putBlob({ owner: "o", name: "r" }, { contentBase64: "QUJD" }, actor);
    expect(res).toEqual({ sha: "blobsha1" });
    const call = calls.find((c) => c.url.endsWith("/git/blobs"))!;
    expect(call.init.method).toBe("POST");
    expect(JSON.parse(call.init.body as string)).toEqual({ content: "QUJD", encoding: "base64" });
  });

  it("rejects a multi-segment repo before any request (path pinning)", async () => {
    const { fn, calls } = makeFetch({});
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.putBlob(
      { owner: "fork-acct", name: "proxy/../../src/agent-identity" },
      { contentBase64: "QQ==" }, actor,
    )).rejects.toMatchObject({ kind: "invalid" });
    expect(calls).toHaveLength(0);
  });
});

describe("GithubForge.commitChanges", () => {
  const baseRoutes = {
    [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
    [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
    [`GET ${B}/git/trees/tree0`]: { json: { tree: [] } },
    [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
    [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "https://github.com/o/r/commit/commit1" } },
    [`PATCH ${B}/git/refs/heads/main`]: { json: { object: { sha: "commit1" } } },
  };

  it("builds base_tree + blob-sha entries + deletion (sha:null) and forces the author", async () => {
    const { fn, calls } = makeFetch(baseRoutes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.commitChanges({ owner: "o", name: "r" }, {
      branch: "main", message: "feat: big",
      changes: [
        { path: "add.bin", blobSha: "b-add" },
        { path: "keep.txt", content: "inline" },
        { path: "gone.txt", deleted: true },
      ],
    }, actor);
    expect(result).toEqual({ sha: "commit1", url: "https://github.com/o/r/commit/commit1", modeChanges: [] });

    const treeCall = calls.find((c) => c.url.endsWith("/git/trees"))!;
    expect(JSON.parse(treeCall.init.body as string)).toEqual({
      base_tree: "tree0",
      tree: [
        { path: "add.bin", mode: "100644", type: "blob", sha: "b-add" },
        { path: "keep.txt", mode: "100644", type: "blob", content: "inline" },
        { path: "gone.txt", mode: "100644", type: "blob", sha: null },
      ],
    });

    const commitCall = calls.find((c) => c.url.endsWith("/git/commits") && c.init.method === "POST")!;
    expect(JSON.parse(commitCall.init.body as string)).toEqual({
      message: "feat: big", tree: "tree1", parents: ["head1"],
      author: { name: "482913", email: "482913@agents.example" },
    });
    const refCall = calls.find((c) => c.init.method === "PATCH")!;
    expect(JSON.parse(refCall.init.body as string)).toEqual({ sha: "commit1", force: false });
  });

  it("auto-creates a missing branch from the repo's own default head, then commits", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/git/ref/heads/feat-x`]: { status: 404, json: { message: "Not Found" } },
      [`GET ${B}`]: { json: { default_branch: "main" } },
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "defhead" } } },
      [`POST ${B}/git/refs`]: { status: 201, json: { object: { sha: "defhead" } } },
      [`GET ${B}/git/commits/defhead`]: { json: { tree: { sha: "tree0" } } },
      [`GET ${B}/git/trees/tree0`]: { json: { tree: [] } },
      [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
      [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "u" } },
      [`PATCH ${B}/git/refs/heads/feat-x`]: { json: {} },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await forge.commitChanges({ owner: "o", name: "r" }, {
      branch: "feat-x", message: "m", changes: [{ path: "a", blobSha: "b1" }],
    }, actor);
    const refCreate = calls.findIndex((c) => c.url.endsWith("/git/refs") && c.init.method === "POST");
    const commitPost = calls.findIndex((c) => c.url.endsWith("/git/commits") && c.init.method === "POST");
    expect(refCreate).toBeGreaterThan(-1);
    expect(refCreate).toBeLessThan(commitPost);
    expect(JSON.parse(calls[commitPost]!.init.body as string).parents).toEqual(["defhead"]);
  });

  it("streams many files as one commit (each already a blob sha)", async () => {
    const { fn, calls } = makeFetch(baseRoutes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const changes = Array.from({ length: 40 }, (_, i) => ({ path: `f${i}`, blobSha: `b${i}` }));
    await forge.commitChanges({ owner: "o", name: "r" }, { branch: "main", message: "m", changes }, actor);
    // one tree, one commit, one ref update — no per-file upstream write here
    expect(calls.filter((c) => c.url.endsWith("/git/trees")).length).toBe(1);
    expect(calls.filter((c) => c.url.endsWith("/git/commits") && c.init.method === "POST").length).toBe(1);
    const treeBody = JSON.parse(calls.find((c) => c.url.endsWith("/git/trees"))!.init.body as string);
    expect(treeBody.tree).toHaveLength(40);
  });
});

describe("GithubForge.openPullRequest and comment", () => {
  it("opens a PR", async () => {
    const { fn, calls } = makeFetch({
      [`POST ${B}/pulls`]: { json: { number: 5, html_url: "https://github.com/o/r/pull/5" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const pr = await forge.openPullRequest({ owner: "o", name: "r" },
      { head: "f", base: "main", title: "t", body: "b" }, actor);
    expect(pr).toEqual({ number: 5, url: "https://github.com/o/r/pull/5" });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      title: "t", head: "f", base: "main", body: "b",
    });
  });

  it("comments on an issue", async () => {
    const { fn } = makeFetch({
      [`POST ${B}/issues/12/comments`]: { json: { id: 33, html_url: "https://github.com/o/r/issues/12#c33" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const c = await forge.comment({ owner: "o", name: "r" }, 12, "hello", actor);
    expect(c).toEqual({ id: 33, url: "https://github.com/o/r/issues/12#c33" });
  });
});

describe("GithubForge.updatePullRequest", () => {
  const ATTR = "_description updated by agent 482913 via agent-identity proxy_";
  const prJson = (over: Record<string, unknown> = {}) => ({
    number: 5, html_url: "https://github.com/o/r/pull/5", title: "old title",
    body: "old body\n\n_opened by agent 1 via agent-identity proxy_",
    user: { login: "Critical-Agent-Zero" }, ...over,
  });

  it("edits title and body of a PR the credential account opened, carrying footers forward", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/pulls/5`]: { json: prJson() },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${B}/pulls/5`]: { json: prJson({ title: "new title" }) },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.updatePullRequest({ owner: "o", name: "r" }, 5,
      { title: "new title", body: "new body" }, ATTR, actor);
    expect(r).toEqual({ number: 5, url: "https://github.com/o/r/pull/5" });
    const patch = calls.find((c) => c.init.method === "PATCH")!;
    expect(JSON.parse(patch.init.body as string)).toEqual({
      title: "new title",
      body: `new body\n\n_opened by agent 1 via agent-identity proxy_\n${ATTR}`,
    });
  });

  it("a title-only edit never touches the body", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/pulls/5`]: { json: prJson() },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${B}/pulls/5`]: { json: prJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await forge.updatePullRequest({ owner: "o", name: "r" }, 5, { title: "t2" }, ATTR, actor);
    const patch = calls.find((c) => c.init.method === "PATCH")!;
    expect(JSON.parse(patch.init.body as string)).toEqual({ title: "t2" });
  });

  it("refuses a PR another account opened, before any write", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/pulls/5`]: { json: prJson({ user: { login: "someone-else" } }) },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${B}/pulls/5`]: { json: prJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.updatePullRequest({ owner: "o", name: "r" }, 5, { body: "x" }, ATTR, actor))
      .rejects.toMatchObject({ kind: "forbidden" });
    expect(calls.some((c) => c.init.method === "PATCH")).toBe(false);
  });

  it("learns the credential's login once per token", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/pulls/5`]: { json: prJson() },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${B}/pulls/5`]: { json: prJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await forge.updatePullRequest({ owner: "o", name: "r" }, 5, { title: "a" }, ATTR, actor);
    await forge.updatePullRequest({ owner: "o", name: "r" }, 5, { title: "b" }, ATTR, actor);
    expect(calls.filter((c) => c.url === "https://api.github.com/user")).toHaveLength(1);
  });

  it("maps a missing PR to not_found", async () => {
    const { fn } = makeFetch({
      [`GET ${B}/pulls/5`]: { status: 404, json: { message: "Not Found" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.updatePullRequest({ owner: "o", name: "r" }, 5, { title: "a" }, ATTR, actor))
      .rejects.toMatchObject({ kind: "not_found" });
  });
});

describe("GithubForge.openIssue (#144)", () => {
  const LABELS = `GET ${B}/labels?per_page=100&page=1`;
  const issueJson = (over: Record<string, unknown> = {}) => ({
    number: 21, html_url: "https://github.com/o/r/issues/21", state: "open",
    labels: [], assignees: [], ...over,
  });

  it("opens an issue with no labels without reading the label list", async () => {
    const { fn, calls } = makeFetch({
      [`POST ${B}/issues`]: { json: issueJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.openIssue({ owner: "o", name: "r" }, { title: "t", body: "b" }, actor);
    expect(r).toEqual({ number: 21, url: "https://github.com/o/r/issues/21", state: "open", labels: [] });
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ title: "t", body: "b" });
  });

  it("validates labels against the repo's existing labels and sends the repo's spelling", async () => {
    const { fn, calls } = makeFetch({
      [LABELS]: { json: [{ name: "Bug" }, { name: "follow-up" }] },
      [`POST ${B}/issues`]: {
        json: issueJson({
          labels: [{ name: "Bug" }, { name: "follow-up" }], assignees: [{ login: "mc" }],
          milestone: { number: 2 },
        }),
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.openIssue({ owner: "o", name: "r" }, {
      title: "t", body: "b", labels: ["bug", "follow-up"], assignees: ["mc"], milestone: 2,
    }, actor);
    // Everything requested was applied, so no warning.
    expect(r).toEqual({
      number: 21, url: "https://github.com/o/r/issues/21", state: "open", labels: ["Bug", "follow-up"],
    });
    const post = calls.find((c) => c.init.method === "POST")!;
    expect(JSON.parse(post.init.body as string)).toEqual({
      title: "t", body: "b", labels: ["Bug", "follow-up"], assignees: ["mc"], milestone: 2,
    });
  });

  it("refuses an unknown label with a clear invalid error and writes NOTHING", async () => {
    const { fn, calls } = makeFetch({
      [LABELS]: { json: [{ name: "bug" }] },
      [`POST ${B}/issues`]: { json: issueJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const err = await forge.openIssue({ owner: "o", name: "r" },
      { title: "t", body: "b", labels: ["bug", "brand-new", "other"] }, actor).catch((e) => e);
    expect(err).toBeInstanceOf(ForgeError);
    expect(err).toMatchObject({ kind: "invalid" });
    expect(err.message).toMatch(/"brand-new", "other"/);
    expect(err.message).toMatch(/never creates/);
    expect(calls.some((c) => c.init.method === "POST")).toBe(false);
  });

  it("pages through the label list until a short page", async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => ({ name: `l${i}` }));
    const { fn, calls } = makeFetch({
      [LABELS]: { json: page1 },
      [`GET ${B}/labels?per_page=100&page=2`]: { json: [{ name: "late" }] },
      [`POST ${B}/issues`]: { json: issueJson({ labels: [{ name: "late" }] }) },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.openIssue({ owner: "o", name: "r" }, { title: "t", body: "b", labels: ["late"] }, actor);
    expect(r.labels).toEqual(["late"]);
    expect(calls.filter((c) => c.url.includes("/labels?"))).toHaveLength(2);
  });

  it("warns when github silently drops labels or assignees (no triage access on the repo)", async () => {
    const { fn } = makeFetch({
      [LABELS]: { json: [{ name: "bug" }] },
      [`POST ${B}/issues`]: { json: issueJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.openIssue({ owner: "o", name: "r" },
      { title: "t", body: "b", labels: ["bug"], assignees: ["mc"] }, actor);
    expect(r.labels).toEqual([]);
    expect(r.warning).toMatch(/bug/);
    expect(r.warning).toMatch(/mc/);
    expect(r.warning).toMatch(/triage|push/);
  });
});

describe("GithubForge.updateIssue (#144)", () => {
  const ATTR = "_description updated by agent 482913 via agent-identity proxy_";
  const I = `${B}/issues/21`;
  const issueJson = (over: Record<string, unknown> = {}) => ({
    number: 21, html_url: "https://github.com/o/r/issues/21", state: "open",
    body: "old\n\n_opened by agent 1 via agent-identity proxy_",
    user: { login: "Critical-Agent-Zero" }, labels: [], ...over,
  });

  it("edits an issue the credential account opened, carrying footers forward", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${I}`]: { json: issueJson() },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`GET ${B}/labels?per_page=100&page=1`]: { json: [{ name: "Done" }] },
      [`PATCH ${I}`]: { json: issueJson({ state: "closed", labels: [{ name: "Done" }] }) },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.updateIssue({ owner: "o", name: "r" }, 21,
      { title: "t2", body: "new", labels: ["done"], state: "closed" }, ATTR, actor);
    expect(r).toEqual({
      number: 21, url: "https://github.com/o/r/issues/21", state: "closed", labels: ["Done"],
    });
    const patch = calls.find((c) => c.init.method === "PATCH")!;
    expect(JSON.parse(patch.init.body as string)).toEqual({
      title: "t2",
      body: `new\n\n_opened by agent 1 via agent-identity proxy_\n${ATTR}`,
      labels: ["Done"],
      state: "closed",
    });
  });

  it("a state-only edit sends only the state, and an empty label list clears without a lookup", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${I}`]: { json: issueJson() },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${I}`]: { json: issueJson({ state: "open" }) },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await forge.updateIssue({ owner: "o", name: "r" }, 21, { state: "open", labels: [] }, ATTR, actor);
    const patch = calls.find((c) => c.init.method === "PATCH")!;
    expect(JSON.parse(patch.init.body as string)).toEqual({ state: "open", labels: [] });
    expect(calls.some((c) => c.url.includes("/labels"))).toBe(false);
  });

  it("warns when a label replace or clear did not take (github ignored it silently)", async () => {
    const { fn } = makeFetch({
      [`GET ${I}`]: { json: issueJson({ labels: [{ name: "bug" }] }) },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${I}`]: { json: issueJson({ labels: [{ name: "bug" }] }) },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.updateIssue({ owner: "o", name: "r" }, 21, { labels: [] }, ATTR, actor);
    expect(r.labels).toEqual(["bug"]);
    expect(r.warning).toMatch(/did not remove labels bug/);
    expect(r.warning).toMatch(/triage/);
  });

  it("gives no warning when an update leaves labels exactly as requested", async () => {
    const { fn } = makeFetch({
      [`GET ${I}`]: { json: issueJson() },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${I}`]: { json: issueJson({ labels: [] }) },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.updateIssue({ owner: "o", name: "r" }, 21, { labels: [], state: "closed" }, ATTR, actor);
    expect(r.warning).toBeUndefined();
  });

  it("refuses an issue another account opened, before any write", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${I}`]: { json: issueJson({ user: { login: "a-human" } }) },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${I}`]: { json: issueJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.updateIssue({ owner: "o", name: "r" }, 21, { state: "closed" }, ATTR, actor))
      .rejects.toMatchObject({ kind: "forbidden" });
    expect(calls.some((c) => c.init.method === "PATCH")).toBe(false);
  });

  it("refuses a pull request number and points at forge_update_pr", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${I}`]: { json: issueJson({ pull_request: { url: "x" } }) },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`PATCH ${I}`]: { json: issueJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const err = await forge.updateIssue({ owner: "o", name: "r" }, 21, { title: "x" }, ATTR, actor)
      .catch((e) => e);
    expect(err).toMatchObject({ kind: "invalid" });
    expect(err.message).toMatch(/forge_update_pr/);
    expect(calls.some((c) => c.init.method === "PATCH")).toBe(false);
  });

  it("refuses an unknown label on update before any write", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${I}`]: { json: issueJson() },
      "GET https://api.github.com/user": { json: { login: "critical-agent-zero" } },
      [`GET ${B}/labels?per_page=100&page=1`]: { json: [] },
      [`PATCH ${I}`]: { json: issueJson() },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.updateIssue({ owner: "o", name: "r" }, 21, { labels: ["x"] }, ATTR, actor))
      .rejects.toMatchObject({ kind: "invalid" });
    expect(calls.some((c) => c.init.method === "PATCH")).toBe(false);
  });
});

describe("GithubForge.fork", () => {
  it("forks under the credential account and returns the fork coordinates", async () => {
    const { fn, calls } = makeFetch({
      [`POST ${B}/forks`]: {
        json: { name: "r", owner: { login: "critical-agent-zero" }, default_branch: "main" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const fork = await forge.fork({ owner: "o", name: "r" }, actor);
    expect(fork).toEqual({ owner: "critical-agent-zero", repo: "r", defaultBranch: "main" });
    expect(calls[0]!.init.method).toBe("POST");
  });
});

describe("GithubForge.syncFork", () => {
  const FORK = "https://api.github.com/repos/critical-agent-zero/r";
  const fork = { owner: "critical-agent-zero", name: "r" };
  // The fork's parent, as GET /repos/{fork} reports it.
  const forkRepo = { json: { parent: { owner: { login: "o" } }, default_branch: "main" } };
  // basehead is "<parent-owner>:<branch>...<branch>", owner and branch each URL-encoded.
  const compare = (branch: string) => `GET ${FORK}/compare/o:${branch}...${branch}`;
  const posts = (calls: { init: RequestInit }[]) => calls.filter((c) => c.init.method === "POST");

  it("compares the fork branch to upstream, then POSTs merge-upstream on the FORK and maps the result", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("main")]: { json: { status: "behind", ahead_by: 0, behind_by: 3 } },
      [`POST ${FORK}/merge-upstream`]: {
        json: {
          message: "Successfully fetched and fast-forwarded from upstream o:main",
          merge_type: "fast-forward", base_branch: "o:main",
        },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    const r = await forge.syncFork(fork, "main", actor);
    expect(r).toEqual({
      mergeType: "fast-forward", baseBranch: "o:main",
      message: "Successfully fetched and fast-forwarded from upstream o:main",
    });
    expect(calls.map((c) => `${c.init.method ?? "GET"} ${c.url}`)).toEqual([
      `GET ${FORK}`, compare("main"), `POST ${FORK}/merge-upstream`,
    ]);
    expect(JSON.parse(calls[2]!.init.body as string)).toEqual({ branch: "main" });
    // The sync is a server-side ref move on the PAT, not a commit-path write.
    for (const c of calls) expect(new Headers(c.init.headers).get("authorization")).toBe("Bearer tok123");
  });

  it("still POSTs when the branch is already level (ahead_by 0, identical)", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("main")]: { json: { status: "identical", ahead_by: 0, behind_by: 0 } },
      [`POST ${FORK}/merge-upstream`]: {
        json: { message: "This branch is not behind the upstream o:main.", merge_type: "none", base_branch: "o:main" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    expect((await forge.syncFork(fork, "main", actor)).mergeType).toBe("none");
    expect(posts(calls)).toHaveLength(1);
  });

  // The merge-upstream endpoint MERGES a fork branch whose own commits apply
  // cleanly (a bot-authored, unsigned merge commit) and refuses only a
  // conflicting one — so the proxy must refuse any ahead branch itself,
  // before the write, or the by-construction authorship property is lost.
  it("refuses a branch that is ahead of upstream as fork_diverged, with ZERO POSTs", async () => {
    for (const status of ["ahead", "diverged"]) {
      const { fn, calls } = makeFetch({
        [`GET ${FORK}`]: forkRepo,
        [compare("feat")]: { json: { status, ahead_by: 2, behind_by: status === "diverged" ? 5 : 0 } },
        [`POST ${FORK}/merge-upstream`]: { json: { merge_type: "merge", base_branch: "o:feat", message: "merged" } },
      });
      const forge = new GithubForge({ credentials, fetch: fn });
      await expect(forge.syncFork(fork, "feat", actor), status).rejects.toMatchObject({
        kind: "fork_diverged", upstream: 409,
        message: expect.stringContaining("critical-agent-zero/r@feat"),
      });
      expect(posts(calls), status).toHaveLength(0);
    }
  });

  it("refuses a repo with no parent (not a fork) as a clear invalid 422, with ZERO POSTs", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${FORK}`]: { json: { default_branch: "main" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork(fork, "main", actor)).rejects.toMatchObject({
      kind: "invalid", upstream: 422, message: expect.stringMatching(/not a fork/),
    });
    expect(calls).toHaveLength(1);
  });

  it("refuses a merge_type it does not know, as an upstream error, instead of repeating it", async () => {
    const { fn } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("main")]: { json: { status: "behind", ahead_by: 0, behind_by: 1 } },
      [`POST ${FORK}/merge-upstream`]: {
        json: { message: "ok", merge_type: "rebase<script>", base_branch: "o:main" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork(fork, "main", actor)).rejects.toMatchObject({
      kind: "invalid", upstream: 502, message: expect.stringMatching(/unrecognised merge_type/),
    });
  });

  it("maps a compare 404 (branch missing on fork or upstream) to a clear invalid 422", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("nope")]: { status: 404, json: { message: "Not Found" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork(fork, "nope", actor)).rejects.toMatchObject({
      kind: "invalid", upstream: 422, message: expect.stringMatching(/does not exist/),
    });
    expect(posts(calls)).toHaveLength(0);
  });

  it("encodes the branch and parent owner into one compare path unit", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [`GET ${FORK}/compare/o:feat%2Fx...feat%2Fx`]: { json: { status: "behind", ahead_by: 0, behind_by: 1 } },
      [`POST ${FORK}/merge-upstream`]: {
        json: { message: "ok", merge_type: "fast-forward", base_branch: "o:feat/x" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await forge.syncFork(fork, "feat/x", actor);
    expect(calls[1]!.url).toBe(`${FORK}/compare/o:feat%2Fx...feat%2Fx`);
  });

  // The pre-check can race a commit that lands on the fork branch between
  // the compare and the merge; the mapping stays as the backstop.
  it("maps a merge-upstream 409 (conflicting commits, pre-check raced) to fork_diverged", async () => {
    const { fn } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("feat")]: { json: { status: "behind", ahead_by: 0, behind_by: 1 } },
      [`POST ${FORK}/merge-upstream`]: { status: 409, json: { message: "There are merge conflicts" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork(fork, "feat", actor)).rejects.toMatchObject({
      kind: "fork_diverged", upstream: 409,
      message: expect.stringContaining("critical-agent-zero/r@feat"),
    });
  });

  it("passes a merge_type 'merge' (pre-check raced a clean divergence) through so the ledger records it", async () => {
    const { fn } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("feat")]: { json: { status: "behind", ahead_by: 0, behind_by: 1 } },
      [`POST ${FORK}/merge-upstream`]: {
        json: { message: "Successfully fetched and merged from upstream o:feat", merge_type: "merge", base_branch: "o:feat" },
      },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    expect((await forge.syncFork(fork, "feat", actor)).mergeType).toBe("merge");
  });

  it("maps a merge-upstream 422 (branch missing / not a fork) to a clear invalid", async () => {
    const { fn } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("nope")]: { json: { status: "behind", ahead_by: 0, behind_by: 1 } },
      [`POST ${FORK}/merge-upstream`]: { status: 422, json: { message: "Validation Failed" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork(fork, "nope", actor)).rejects.toMatchObject({
      kind: "invalid", upstream: 422,
      message: expect.stringMatching(/not a fork/),
    });
  });

  it("keeps a 422 that mapError read as non_fast_forward on that kind (not relabelled invalid)", async () => {
    const { fn } = makeFetch({
      [`GET ${FORK}`]: forkRepo,
      [compare("main")]: { json: { status: "behind", ahead_by: 0, behind_by: 1 } },
      [`POST ${FORK}/merge-upstream`]: { status: 422, json: { message: "Update is not a fast forward" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork(fork, "main", actor)).rejects.toMatchObject({
      kind: "non_fast_forward", upstream: 422,
    });
  });

  it("leaves other upstream failures on the generic mapping", async () => {
    const { fn } = makeFetch({
      [`GET ${FORK}`]: { status: 404, json: { message: "Not Found" } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork(fork, "main", actor)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("refuses a multi-segment owner/repo before any request", async () => {
    const { fn, calls } = makeFetch({});
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.syncFork({ owner: "critical-agent-zero", name: "r/../../o/src" }, "main", actor))
      .rejects.toMatchObject({ kind: "invalid" });
    expect(calls).toHaveLength(0);
  });
});

describe("GithubForge commit-path vs PAT-path token selection (issue #120)", () => {
  // A store that hands a DIFFERENT token to the commit write-path (App
  // installation token) than to every other call (PAT), so we can assert
  // per-call which credential authenticated the request. Fresh per test so
  // the spies don't accumulate calls across cases.
  const makeSplit = (): CredentialStore => ({
    resolve: vi.fn(async () => "PAT"),
    resolveCommitToken: vi.fn(async () => "INSTALL"),
    resolveCommitSigner: vi.fn(async () => undefined),
  });

  const auth = (call: { init: RequestInit }) =>
    new Headers(call.init.headers).get("authorization");

  it("signs the commit write-path (blob/tree/commit/ref) with the installation token", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
      [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
      [`GET ${B}/git/trees/tree0`]: { json: { tree: [] } },
      [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
      [`POST ${B}/git/commits`]: { json: { sha: "c1", html_url: "u" } },
      [`PATCH ${B}/git/refs/heads/main`]: { json: {} },
      [`POST ${B}/git/blobs`]: { json: { sha: "b1" } },
    });
    const split = makeSplit();
    const forge = new GithubForge({ credentials: split, fetch: fn });
    await forge.putBlob({ owner: "o", name: "r" }, { contentBase64: "QQ==" }, actor);
    await forge.createCommit({ owner: "o", name: "r" },
      { branch: "main", message: "m", files: [{ path: "a", content: "A" }] }, actor);
    // Every git-data write/read in the commit flow used the installation token.
    for (const c of calls) expect(auth(c)).toBe("Bearer INSTALL");
    expect((split.resolve as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it("keeps fork, sync, PR-open, comment, and repo reads on the PAT", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}`]: { json: { default_branch: "main", parent: { owner: { login: "up" } } } },
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "abc" } } },
      [`GET ${B}/compare/up:main...main`]: { json: { status: "behind", ahead_by: 0, behind_by: 1 } },
      [`POST ${B}/merge-upstream`]: { json: { merge_type: "fast-forward", base_branch: "up:main", message: "ok" } },
      [`POST ${B}/forks`]: { json: { name: "r", owner: { login: "x" }, default_branch: "main" } },
      [`POST ${B}/pulls`]: { json: { number: 1, html_url: "u" } },
      [`POST ${B}/issues/7/comments`]: { json: { id: 1, html_url: "u" } },
    });
    const split = makeSplit();
    const forge = new GithubForge({ credentials: split, fetch: fn });
    await forge.getRepo({ owner: "o", name: "r" }, actor);
    await forge.fork({ owner: "o", name: "r" }, actor);
    await forge.syncFork({ owner: "o", name: "r" }, "main", actor);
    await forge.openPullRequest({ owner: "o", name: "r" },
      { head: "f", base: "main", title: "t", body: "b" }, actor);
    await forge.comment({ owner: "o", name: "r" }, 7, "hi", actor);
    for (const c of calls) expect(auth(c)).toBe("Bearer PAT");
    expect((split.resolveCommitToken as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });
});

describe("GithubForge commit signing (issue #120)", () => {
  const NOW_MS = 1_758_709_800_000; // fixed instant → unixSec 1758709800 = 2025-09-24T10:30:00Z
  const UNIX = Math.floor(NOW_MS / 1000);
  const botCommitter = {
    name: "critical-agent-zero",
    email: "299802836+critical-agent-zero@users.noreply.github.com",
  };
  const signer: CommitSigner = {
    committer: botCommitter,
    sign: (buf) => sshSign(buf, FIX_KEY),
  };
  const signingCreds: CredentialStore = {
    resolve: async () => "tok",
    resolveCommitToken: async () => "commit-tok",
    resolveCommitSigner: async () => signer,
  };
  const routes = {
    [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
    [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
    [`GET ${B}/git/trees/tree0`]: { json: { tree: [] } },
    [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
    [`POST ${B}/git/commits`]: { json: { sha: "c1", html_url: "u" } },
    [`PATCH ${B}/git/refs/heads/main`]: { json: {} },
  };
  const commitBody = (calls: { url: string; init: RequestInit }[]) =>
    JSON.parse(calls.find((c) => c.url.endsWith("/git/commits") && c.init.method === "POST")!
      .init.body as string);

  it("sets committer=bot, keeps author=agent, and both dates to one UTC instant", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials: signingCreds, fetch: fn, now: () => NOW_MS });
    await forge.createCommit({ owner: "o", name: "r" },
      { branch: "main", message: "feat: signed", files: [{ path: "a", content: "A" }] }, actor);
    const body = commitBody(calls);
    expect(body.author).toEqual({ name: actor.name, email: actor.email, date: "2025-09-24T10:30:00Z" });
    expect(body.committer).toEqual({ ...botCommitter, date: "2025-09-24T10:30:00Z" });
    // one captured instant → author.date === committer.date, both integer-second UTC 'Z'
    expect(body.author.date).toBe(body.committer.date);
    expect(Math.floor(Date.parse(body.author.date) / 1000)).toBe(UNIX);
  });

  it("attaches an SSH signature over EXACTLY the bytes GitHub reconstructs from the body (GOLD)", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials: signingCreds, fetch: fn, now: () => NOW_MS });
    await forge.createCommit({ owner: "o", name: "r" },
      { branch: "main", message: "feat: signed", files: [{ path: "a", content: "A" }] }, actor);
    const body = commitBody(calls);
    expect(body.signature).toMatch(/^-----BEGIN SSH SIGNATURE-----\n/);
    // The message the proxy SENDS must end in a newline, so GitHub's verbatim
    // reconstruction equals git's object convention (and the signed bytes).
    expect(body.message.endsWith("\n")).toBe(true);
    // Rebuild the commit object exactly as GitHub does from the request fields
    // (author.date → unixSec + "+0000"; verbatim message) and assert the proxy
    // signed those very bytes — the end-to-end verified=true guarantee.
    const unixSec = Math.floor(Date.parse(body.author.date) / 1000);
    const reconstructed = Buffer.from(
      `tree ${body.tree}\n`
      + `parent ${body.parents[0]}\n`
      + `author ${body.author.name} <${body.author.email}> ${unixSec} +0000\n`
      + `committer ${body.committer.name} <${body.committer.email}> ${unixSec} +0000\n`
      + "\n"
      + body.message,
      "utf8",
    );
    expect(body.signature).toBe(sshSign(reconstructed, FIX_KEY));
  });

  it("uses the commit-path auth token AND signs (auth and signing are independent)", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials: signingCreds, fetch: fn, now: () => NOW_MS });
    await forge.createCommit({ owner: "o", name: "r" },
      { branch: "main", message: "m", files: [{ path: "a", content: "A" }] }, actor);
    for (const c of calls) {
      expect(new Headers(c.init.headers).get("authorization")).toBe("Bearer commit-tok");
    }
  });

  it("fails closed on a partial signing config BEFORE any upstream write (creates nothing)", async () => {
    const { fn, calls } = makeFetch(routes);
    const failing: CredentialStore = {
      resolve: async () => "tok",
      resolveCommitToken: async () => "commit-tok",
      resolveCommitSigner: async () => {
        throw new ForgeError("upstream_auth", "github commit signing is partially configured");
      },
    };
    const forge = new GithubForge({ credentials: failing, fetch: fn, now: () => NOW_MS });
    await expect(forge.createCommit({ owner: "o", name: "r" },
      { branch: "main", message: "m", files: [{ path: "a", content: "A" }] }, actor))
      .rejects.toMatchObject({ kind: "upstream_auth" });
    expect(calls).toHaveLength(0); // no ref read, no tree, no commit, no ref move
  });

  it("omits committer, dates, and signature when no signer is configured (unsigned path unchanged)", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn, now: () => NOW_MS }); // resolveCommitSigner → undefined
    await forge.createCommit({ owner: "o", name: "r" },
      { branch: "main", message: "feat: x", files: [{ path: "a", content: "A" }] }, actor);
    const body = commitBody(calls);
    expect(body).toEqual({
      message: "feat: x", tree: "tree1", parents: ["head1"],
      author: { name: actor.name, email: actor.email },
    });
    expect(body.signature).toBeUndefined();
    expect(body.committer).toBeUndefined();
  });
});

describe("GithubForge.repoVisibility", () => {
  const vis = async (json: unknown) => {
    const { fn } = makeFetch({ [`GET ${B}`]: { json } });
    return new GithubForge({ credentials, fetch: fn })
      .repoVisibility({ owner: "o", name: "r" }, actor);
  };

  it("maps a world-readable repo to 'public'", async () => {
    expect(await vis({ private: false, visibility: "public" })).toBe("public");
    // older GHES payloads may omit `visibility`; `private: false` suffices
    expect(await vis({ private: false })).toBe("public");
  });

  it("maps private and GHES-internal repos to 'private' (fail closed)", async () => {
    expect(await vis({ private: true, visibility: "private" })).toBe("private");
    expect(await vis({ private: false, visibility: "internal" })).toBe("private");
    // a malformed payload proves nothing: not public
    expect(await vis({})).toBe("private");
  });

  it("propagates upstream errors as ForgeErrors (callers decide the fail-closed handling)", async () => {
    const { fn } = makeFetch({ [`GET ${B}`]: { status: 404, json: { message: "Not Found" } } });
    await expect(new GithubForge({ credentials, fetch: fn })
      .repoVisibility({ owner: "o", name: "r" }, actor))
      .rejects.toMatchObject({ kind: "not_found" });
  });
});

describe.each(["auto", "truncated"] as const)("GithubForge file modes (#157), recursive read: %s", (mode) => {
  beforeEach(() => { recursiveMode = mode; });
  afterEach(() => { recursiveMode = "auto"; });
  // tree0 is the branch head's root tree: bin/ (a tree), run.sh (100755),
  // plain.txt (100644), link (a symlink), vendor/lib (a submodule).
  const trees = {
    [`GET ${B}/git/trees/tree0`]: { json: { sha: "tree0", truncated: false, tree: [
      { path: "bin", mode: "040000", type: "tree", sha: "t-bin" },
      { path: "run.sh", mode: "100755", type: "blob", sha: "b-run" },
      { path: "plain.txt", mode: "100644", type: "blob", sha: "b-plain" },
      { path: "link", mode: "120000", type: "blob", sha: "b-link" },
      { path: "vendor", mode: "040000", type: "tree", sha: "t-vendor" },
    ] } },
    [`GET ${B}/git/trees/t-bin`]: { json: { sha: "t-bin", truncated: false, tree: [
      { path: "tool", mode: "100755", type: "blob", sha: "b-tool" },
    ] } },
    [`GET ${B}/git/trees/t-vendor`]: { json: { sha: "t-vendor", truncated: false, tree: [
      { path: "lib", mode: "160000", type: "commit", sha: "c-lib" },
    ] } },
  };
  const routes = {
    [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
    [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
    ...trees,
    [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
    [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "u" } },
    [`PATCH ${B}/git/refs/heads/main`]: { json: {} },
  };
  const ref = { owner: "o", name: "r" };
  const treeEntries = (calls: { url: string; init: RequestInit }[]) =>
    JSON.parse(calls.find((c) => c.url.endsWith("/git/trees") && c.init.method === "POST")!
      .init.body as string).tree;
  const writes = (calls: { url: string; init: RequestInit }[]) =>
    calls.filter((c) => (c.init.method ?? "GET") !== "GET");

  it("writes a new path with the mode given and reports it", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.commitChanges(ref, {
      branch: "main", message: "m",
      changes: [{ path: "bin/new.sh", blobSha: "b-new", mode: "100755" }],
    }, actor);
    expect(treeEntries(calls)).toEqual([
      { path: "bin/new.sh", mode: "100755", type: "blob", sha: "b-new" },
    ]);
    expect(result.modeChanges).toEqual([{ path: "bin/new.sh", from: null, to: "100755" }]);
  });

  it("keeps an existing 100755 file executable when no mode is given", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.commitChanges(ref, {
      branch: "main", message: "m",
      changes: [
        { path: "run.sh", blobSha: "b2" },
        { path: "bin/tool", content: "x" },
        { path: "plain.txt", blobSha: "b3" },
        { path: "fresh.txt", blobSha: "b4" },
      ],
    }, actor);
    expect(treeEntries(calls)).toEqual([
      { path: "run.sh", mode: "100755", type: "blob", sha: "b2" },
      { path: "bin/tool", mode: "100755", type: "blob", content: "x" },
      { path: "plain.txt", mode: "100644", type: "blob", sha: "b3" },
      { path: "fresh.txt", mode: "100644", type: "blob", sha: "b4" },
    ]);
    expect(result.modeChanges).toEqual([]);
  });

  it("applies an explicit mode over the current one and reports both directions", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.commitChanges(ref, {
      branch: "main", message: "m",
      changes: [
        { path: "run.sh", blobSha: "b-run", mode: "100644" },
        { path: "plain.txt", blobSha: "b-plain", mode: "100755" },
      ],
    }, actor);
    expect(treeEntries(calls)).toEqual([
      { path: "run.sh", mode: "100644", type: "blob", sha: "b-run" },
      { path: "plain.txt", mode: "100755", type: "blob", sha: "b-plain" },
    ]);
    expect(result.modeChanges).toEqual([
      { path: "run.sh", from: "100755", to: "100644" },
      { path: "plain.txt", from: "100644", to: "100755" },
    ]);
  });

  it("honours a mode on the inline createCommit path too", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.createCommit(ref, {
      branch: "main", message: "m",
      files: [{ path: "go.sh", content: "#!/bin/sh\n", mode: "100755" }, { path: "run.sh", content: "y" }],
    }, actor);
    expect(treeEntries(calls)).toEqual([
      { path: "go.sh", mode: "100755", type: "blob", content: "#!/bin/sh\n" },
      { path: "run.sh", mode: "100755", type: "blob", content: "y" },
    ]);
    expect(result.modeChanges).toEqual([{ path: "go.sh", from: null, to: "100755" }]);
  });

  it("reads no tree for a deletion-only commit", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    const result = await forge.commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path: "link", deleted: true }],
    }, actor);
    expect(calls.some((c) => /\/git\/trees\/tree0(\?|$)/.test(c.url))).toBe(false);
    expect(result.modeChanges).toEqual([]);
  });

  it.each([
    ["link", /symlink/],
    ["vendor/lib", /submodule/],
    ["bin", /directory/],
  ])("refuses to write over %s before any write", async (path, msg) => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path, blobSha: "b" }],
    }, actor)).rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(msg) });
    expect(writes(calls)).toEqual([]);
  });

  it("refuses when a truncated listing cannot say what the path is", async () => {
    const { fn, calls } = makeFetch({
      ...routes,
      [`GET ${B}/git/trees/tree0`]: { json: { sha: "tree0", truncated: true, tree: [] } },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path: "x.sh", blobSha: "b", mode: "100755" }],
    }, actor)).rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(/truncated/) });
    expect(writes(calls)).toEqual([]);
  });

  it("checks modes against the default head and creates no branch when it refuses", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/git/ref/heads/feat-x`]: { status: 404, json: { message: "Not Found" } },
      [`GET ${B}`]: { json: { default_branch: "main" } },
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
      [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
      ...trees,
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.commitChanges(ref, {
      branch: "feat-x", message: "m", changes: [{ path: "link", blobSha: "b" }],
    }, actor)).rejects.toMatchObject({ kind: "invalid" });
    expect(writes(calls)).toEqual([]);
  });

  it("keeps a missing branch's default-head mode when it creates the branch", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${B}/git/ref/heads/feat-x`]: { status: 404, json: { message: "Not Found" } },
      [`GET ${B}`]: { json: { default_branch: "main" } },
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
      [`POST ${B}/git/refs`]: { status: 201, json: {} },
      [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
      ...trees,
      [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
      [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "u" } },
      [`PATCH ${B}/git/refs/heads/feat-x`]: { json: {} },
    });
    const forge = new GithubForge({ credentials, fetch: fn });
    await forge.commitChanges(ref, {
      branch: "feat-x", message: "m", changes: [{ path: "run.sh", blobSha: "b" }],
    }, actor);
    expect(treeEntries(calls)).toEqual([{ path: "run.sh", mode: "100755", type: "blob", sha: "b" }]);
  });

  it("refuses a file replacing a directory in one delivery, naming the reason, before any write (#164)", async () => {
    const { fn, calls } = makeFetch(routes);
    const forge = new GithubForge({ credentials, fetch: fn });
    await expect(forge.commitChanges(ref, {
      branch: "main", message: "m",
      changes: [{ path: "bin/tool", deleted: true }, { path: "bin", blobSha: "b" }],
    }, actor)).rejects.toMatchObject({
      kind: "invalid",
      message: expect.stringMatching(/replac.*directory bin.*one commit.*then/i),
    });
    expect(writes(calls)).toEqual([]);
  });
});

describe("GithubForge mode lookup trusts only a listing marked complete (#164)", () => {
  const ref = { owner: "o", name: "r" };
  const base = {
    [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
    [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "tree0" } } },
    [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
    [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "u" } },
    [`PATCH ${B}/git/refs/heads/main`]: { json: {} },
  };
  const RUN = { path: "run.sh", mode: "100755", type: "blob", sha: "b-run" };
  const send = (routes: Record<string, FakeRoute>) => {
    const { fn, calls } = makeFetch(routes);
    const result = new GithubForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path: "run.sh", blobSha: "b-new" }],
    }, actor);
    return { result, calls };
  };
  const writes = (calls: { init: RequestInit }[]) => calls.filter((c) => (c.init.method ?? "GET") !== "GET");
  const posted = (calls: { url: string; init: RequestInit }[]) =>
    JSON.parse(calls.find((c) => c.url.endsWith("/git/trees") && c.init.method === "POST")!
      .init.body as string).tree;
  // Each odd `truncated`: left out, null, the string "true", the number 1.
  const odd: [string, Record<string, unknown>][] = [
    ["missing", {}], ["null", { truncated: null }], ['"true"', { truncated: "true" }], ["1", { truncated: 1 }],
  ];

  it.each(odd)("recursive read with truncated %s and an empty tree: walks instead, keeping 100755",
    async (_label, flag) => {
      const { result, calls } = send({
        ...base,
        [`GET ${B}/git/trees/tree0?recursive=1`]: { json: { sha: "tree0", ...flag, tree: [] } },
        [`GET ${B}/git/trees/tree0`]: { json: { sha: "tree0", truncated: false, tree: [RUN] } },
      });
      const r = await result;
      expect(posted(calls)).toEqual([{ path: "run.sh", mode: "100755", type: "blob", sha: "b-new" }]);
      expect(r.modeChanges).toEqual([]);
    });

  it.each(odd)("walk with truncated %s and the name absent: refused, nothing written", async (_label, flag) => {
    const { result, calls } = send({
      ...base,
      [`GET ${B}/git/trees/tree0?recursive=1`]: { json: { sha: "tree0", truncated: true, tree: [] } },
      [`GET ${B}/git/trees/tree0`]: { json: { sha: "tree0", ...flag, tree: [] } },
    });
    await expect(result).rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(/run\.sh/) });
    expect(writes(calls)).toEqual([]);
  });

  it.each([["missing", {}], ["an object", { tree: { run: RUN } }], ["null", { tree: null }]] as const)(
    "a tree list that is %s: the recursive read walks instead, and the walk refuses clearly",
    async (_label, body) => {
      const { result, calls } = send({
        ...base,
        [`GET ${B}/git/trees/tree0?recursive=1`]: { json: { sha: "tree0", truncated: false, ...body } },
        [`GET ${B}/git/trees/tree0`]: { json: { sha: "tree0", truncated: false, ...body } },
      });
      await expect(result).rejects.toMatchObject({
        kind: "invalid", message: expect.stringMatching(/no tree entry list/),
      });
      expect(writes(calls)).toEqual([]);
    });

  it("a walk level not marked complete still answers a name it lists", async () => {
    const { result, calls } = send({
      ...base,
      [`GET ${B}/git/trees/tree0?recursive=1`]: { json: { sha: "tree0", tree: [] } },
      [`GET ${B}/git/trees/tree0`]: { json: { sha: "tree0", tree: [RUN] } },
    });
    await result;
    expect(posted(calls)[0].mode).toBe("100755");
  });
});

describe("GithubForge mode lookup request count (#164)", () => {
  afterEach(() => { recursiveMode = "auto"; });
  // A root tree with n directories d0..d(n-1), each holding one 100755 file.
  const wide = (n: number) => {
    const r: Record<string, FakeRoute> = {
      [`GET ${B}/git/ref/heads/main`]: { json: { object: { sha: "head1" } } },
      [`GET ${B}/git/commits/head1`]: { json: { tree: { sha: "root" } } },
      [`GET ${B}/git/trees/root`]: { json: { sha: "root", truncated: false, tree:
        Array.from({ length: n }, (_, i) => ({ path: `d${i}`, mode: "040000", type: "tree", sha: `t${i}` })) } },
      [`POST ${B}/git/trees`]: { json: { sha: "tree1" } },
      [`POST ${B}/git/commits`]: { json: { sha: "commit1", html_url: "u" } },
      [`PATCH ${B}/git/refs/heads/main`]: { json: {} },
    };
    for (let i = 0; i < n; i++) {
      r[`GET ${B}/git/trees/t${i}`] = { json: { sha: `t${i}`, truncated: false, tree: [
        { path: "f", mode: "100755", type: "blob", sha: `b${i}` },
      ] } };
    }
    return r;
  };
  const treeReads = async (n: number) => {
    const { fn, calls } = makeFetch(wide(n));
    await new GithubForge({ credentials, fetch: fn }).commitChanges({ owner: "o", name: "r" }, {
      branch: "main", message: "m",
      changes: Array.from({ length: n }, (_, i) => ({ path: `d${i}/f`, blobSha: `n${i}` })),
    }, actor);
    const body = JSON.parse(calls.find((c) => c.init.method === "POST" && c.url.endsWith("/git/trees"))!
      .init.body as string) as { mode: string }[] & { tree: { mode: string }[] };
    expect(body.tree.every((e) => e.mode === "100755")).toBe(true);
    return calls.filter((c) => (c.init.method ?? "GET") === "GET" && c.url.includes("/git/trees/")).length;
  };

  it.each([1, 50, 300])("%i directories: one tree read in the normal case", async (n) => {
    expect(await treeReads(n)).toBe(1);
  });

  it.each([[1, 3], [50, 52], [300, 302]])(
    "%i directories, recursive listing truncated: falls back to the walk (%i reads)", async (n, reads) => {
      recursiveMode = "truncated";
      expect(await treeReads(n)).toBe(reads);
    });

  it("a failed recursive read fails the commit; it is never read as new files", async () => {
    const { fn, calls } = makeFetch({
      ...wide(2),
      [`GET ${B}/git/trees/root?recursive=1`]: { status: 502, json: { message: "Server Error" } },
    });
    await expect(new GithubForge({ credentials, fetch: fn }).commitChanges({ owner: "o", name: "r" }, {
      branch: "main", message: "m", changes: [{ path: "d0/f", blobSha: "n" }],
    }, actor)).rejects.toBeInstanceOf(ForgeError);
    expect(calls.filter((c) => (c.init.method ?? "GET") !== "GET")).toEqual([]);
  });
});
