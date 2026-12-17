import { describe, expect, it, vi } from "vitest";
import type { CredentialStore } from "./forge.js";
import { GitlabForge } from "./gitlab.js";

const credentials: CredentialStore = {
  resolve: async () => "glpat-x",
  resolveCommitToken: async () => "glpat-x",
  resolveCommitSigner: async () => undefined,
};
const actor = { name: "482913", email: "482913@agents.example" };

function makeFetch(routes: Record<string, { status?: number; json?: unknown }>) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fn = vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    const key = `${init.method ?? "GET"} ${url}`;
    const route = routes[key];
    if (!route) throw new Error(`unexpected fetch: ${key}`);
    return new Response(JSON.stringify(route.json ?? {}), { status: route.status ?? 200 });
  });
  return { fn: fn as unknown as typeof globalThis.fetch, calls };
}

const P = "https://gitlab.com/api/v4/projects/o%2Fr";

describe("GitlabForge.getRepo", () => {
  it("returns default branch and head sha, using PRIVATE-TOKEN auth for the actor", async () => {
    const resolve = vi.fn(async () => "glpat-x");
    const { fn, calls } = makeFetch({
      [`GET ${P}`]: { json: { default_branch: "main" } },
      [`GET ${P}/repository/branches/main`]: { json: { commit: { id: "abc123" } } },
    });
    const forge = new GitlabForge({
      credentials: { resolve, resolveCommitToken: resolve, resolveCommitSigner: async () => undefined },
      fetch: fn,
    });
    const info = await forge.getRepo({ owner: "o", name: "r" }, actor);
    expect(info).toEqual({ defaultBranch: "main", headSha: "abc123" });
    expect(resolve).toHaveBeenCalledWith("gitlab", "482913");
    const h = new Headers(calls[0]!.init.headers);
    expect(h.get("PRIVATE-TOKEN")).toBe("glpat-x");
  });

  it("maps 401 to upstream_auth and 403 to forbidden", async () => {
    const a = makeFetch({ [`GET ${P}`]: { status: 401, json: { message: "401" } } });
    await expect(new GitlabForge({ credentials, fetch: a.fn }).getRepo({ owner: "o", name: "r" }, actor))
      .rejects.toMatchObject({ kind: "upstream_auth" });
    const b = makeFetch({ [`GET ${P}`]: { status: 403, json: { message: "403" } } });
    await expect(new GitlabForge({ credentials, fetch: b.fn }).getRepo({ owner: "o", name: "r" }, actor))
      .rejects.toMatchObject({ kind: "forbidden" });
  });
});

describe("GitlabForge.createCommit", () => {
  it("probes file existence to choose create vs update and forces the author", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/main`]: { json: { name: "main" } },
      [`GET ${P}/repository/tree?ref=main&per_page=100&page=1`]: { json: [
        { name: "exists.txt", path: "exists.txt", type: "blob", mode: "100644" },
      ] },
      [`POST ${P}/repository/commits`]: {
        json: { id: "sha1", web_url: "https://gitlab.com/o/r/-/commit/sha1" },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const result = await forge.createCommit({ owner: "o", name: "r" }, {
      branch: "main", message: "m",
      files: [{ path: "exists.txt", content: "A" }, { path: "new.txt", content: "B" }],
    }, actor);
    expect(result).toEqual({ sha: "sha1", url: "https://gitlab.com/o/r/-/commit/sha1", modeChanges: [] });
    const commitCall = calls.find((c) => c.url === `${P}/repository/commits`)!;
    expect(JSON.parse(commitCall.init.body as string)).toEqual({
      branch: "main", commit_message: "m",
      author_name: "482913", author_email: "482913@agents.example",
      actions: [
        { action: "update", file_path: "exists.txt", content: "A" },
        { action: "create", file_path: "new.txt", content: "B" },
      ],
    });
  });
});

describe("GitlabForge.createCommit branch auto-create", () => {
  const spec = { branch: "feat-x", message: "m", files: [{ path: "a.txt", content: "A" }] };

  it("creates a missing branch from the project's OWN default branch, then commits", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { status: 404, json: { message: "404 Branch Not Found" } },
      [`GET ${P}`]: { json: { default_branch: "main" } },
      [`POST ${P}/repository/branches`]: { status: 201, json: { name: "feat-x" } },
      [`GET ${P}/repository/tree?ref=main&per_page=100&page=1`]: { json: [] },
      [`POST ${P}/repository/commits`]: {
        json: { id: "sha1", web_url: "https://gitlab.com/o/r/-/commit/sha1" },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const result = await forge.createCommit({ owner: "o", name: "r" }, spec, actor);
    expect(result).toEqual({ sha: "sha1", url: "https://gitlab.com/o/r/-/commit/sha1", modeChanges: [] });

    const branchCreate = calls.findIndex((c) => c.url === `${P}/repository/branches` && c.init.method === "POST");
    expect(branchCreate).toBeGreaterThan(-1);
    expect(JSON.parse(calls[branchCreate]!.init.body as string)).toEqual({
      branch: "feat-x", ref: "main",
    });
    const commitPost = calls.findIndex((c) => c.url === `${P}/repository/commits`);
    expect(branchCreate).toBeLessThan(commitPost);
    expect(JSON.parse(calls[commitPost]!.init.body as string).branch).toBe("feat-x");
  });

  it("falls through to committing when the branch appears between check and create", async () => {
    const { fn } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { status: 404, json: { message: "404 Branch Not Found" } },
      [`GET ${P}`]: { json: { default_branch: "main" } },
      [`POST ${P}/repository/branches`]: { status: 400, json: { message: "Branch already exists" } },
      [`GET ${P}/repository/tree?ref=main&per_page=100&page=1`]: { json: [] },
      [`GET ${P}/repository/tree?ref=feat-x&per_page=100&page=1`]: { json: [
        { name: "a.txt", path: "a.txt", type: "blob", mode: "100644" },
      ] },
      [`POST ${P}/repository/commits`]: {
        json: { id: "sha1", web_url: "https://gitlab.com/o/r/-/commit/sha1" },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const result = await forge.createCommit({ owner: "o", name: "r" }, spec, actor);
    expect(result).toEqual({ sha: "sha1", url: "https://gitlab.com/o/r/-/commit/sha1", modeChanges: [] });
  });

  it("surfaces retryable not_found for an empty project (fresh fork still importing), writing nothing", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { status: 404, json: { message: "404 Branch Not Found" } },
      [`GET ${P}`]: { json: { default_branch: null } },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    await expect(forge.createCommit({ owner: "o", name: "r" }, spec, actor))
      .rejects.toMatchObject({ kind: "not_found" });
    expect(calls.every((c) => (c.init.method ?? "GET") === "GET")).toBe(true);
  });
});

describe("GitlabForge.putBlob", () => {
  it("is unsupported — content is carried inline via commitChanges", async () => {
    const { fn, calls } = makeFetch({});
    const forge = new GitlabForge({ credentials, fetch: fn });
    await expect(forge.putBlob({ owner: "o", name: "r" }, { contentBase64: "QQ==" }, actor))
      .rejects.toMatchObject({ kind: "invalid" });
    expect(calls).toHaveLength(0);
  });
});

describe("GitlabForge.commitChanges", () => {
  it("builds create/update/delete actions with base64 content and forces the author", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/main`]: { json: { name: "main" } },
      [`GET ${P}/repository/tree?ref=main&per_page=100&page=1`]: { json: [
        { name: "exists.txt", path: "exists.txt", type: "blob", mode: "100644" },
      ] },
      [`POST ${P}/repository/commits`]: {
        json: { id: "sha1", web_url: "https://gitlab.com/o/r/-/commit/sha1" },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const result = await forge.commitChanges({ owner: "o", name: "r" }, {
      branch: "main", message: "m",
      changes: [
        { path: "exists.txt", content: "QUJD" },
        { path: "new.bin", content: "REVG" },
        { path: "gone.txt", deleted: true },
      ],
    }, actor);
    expect(result).toEqual({ sha: "sha1", url: "https://gitlab.com/o/r/-/commit/sha1", modeChanges: [] });
    const commitCall = calls.find((c) => c.url === `${P}/repository/commits`)!;
    expect(JSON.parse(commitCall.init.body as string)).toEqual({
      branch: "main", commit_message: "m",
      author_name: "482913", author_email: "482913@agents.example",
      actions: [
        { action: "update", file_path: "exists.txt", content: "QUJD", encoding: "base64" },
        { action: "create", file_path: "new.bin", content: "REVG", encoding: "base64" },
        { action: "delete", file_path: "gone.txt" },
      ],
    });
  });

  it("rejects a github-style blobSha change (gitlab has no blob object)", async () => {
    const { fn } = makeFetch({
      [`GET ${P}/repository/branches/main`]: { json: { name: "main" } },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    await expect(forge.commitChanges({ owner: "o", name: "r" }, {
      branch: "main", message: "m",
      changes: [{ path: "a", blobSha: "b1" } as never],
    }, actor)).rejects.toMatchObject({ kind: "invalid" });
  });
});

describe("GitlabForge pinned base (#137)", () => {
  const BASE = "ba5e000000000000000000000000000000000000";
  const HEAD = "4ead000000000000000000000000000000000000";
  const ref = { owner: "o", name: "r" };
  const writes = (calls: { init: RequestInit }[]) =>
    calls.filter((c) => (c.init.method ?? "GET") !== "GET");
  const mergeBase = `GET ${P}/repository/merge_base?refs%5B%5D=${BASE}&refs%5B%5D=${HEAD}`;
  const spec = {
    branch: "feat-x", message: "m", baseSha: BASE,
    changes: [{ path: "new.bin", content: "REVG" }],
  };
  const commitOk = {
    [`POST ${P}/repository/commits`]: {
      json: { id: "sha1", web_url: "https://gitlab.com/o/r/-/commit/sha1", parent_ids: [BASE] },
    },
  };

  it("creates a missing branch at exactly baseSha via start_sha, probing files at the base", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { status: 404, json: { message: "404" } },
      [`GET ${P}/repository/commits/${BASE}`]: { json: { id: BASE } },
      // #157: modes and create-vs-update come from a tree listing.
      [`GET ${P}/repository/tree?ref=${BASE}&per_page=100&page=1`]: { json: [] },
      ...commitOk,
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const r = await forge.commitChanges(ref, spec, actor);
    expect(r).toEqual({
      sha: "sha1", url: "https://gitlab.com/o/r/-/commit/sha1", parentSha: BASE, modeChanges: [],
    });
    const body = JSON.parse(calls.find((c) => c.url === `${P}/repository/commits`)!.init.body as string);
    expect(body.branch).toBe("feat-x");
    expect(body.start_sha).toBe(BASE);
    expect(body.force).toBeUndefined();
    // Never branched from the default branch when a base is pinned.
    expect(calls.some((c) => c.url === P || c.url.endsWith("/repository/branches"))).toBe(false);
  });

  // #137 with #157: a new branch's modes come from the base's tree.
  it("keeps a base file's 100755 on a new branch created at the base", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { status: 404, json: { message: "404" } },
      [`GET ${P}/repository/commits/${BASE}`]: { json: { id: BASE } },
      [`GET ${P}/repository/tree?ref=${BASE}&per_page=100&page=1`]: {
        json: [{ name: "run.sh", path: "run.sh", type: "blob", mode: "100755" }],
      },
      ...commitOk,
    });
    const r = await new GitlabForge({ credentials, fetch: fn }).commitChanges(ref,
      { ...spec, changes: [{ path: "run.sh", content: "QQ==" }] }, actor);
    expect(r).toMatchObject({ parentSha: BASE, modeChanges: [] });
    const body = JSON.parse(calls.find((c) => c.url === `${P}/repository/commits`)!.init.body as string);
    expect(body.start_sha).toBe(BASE);
    expect(body.actions).toEqual([{ action: "update", file_path: "run.sh", content: "QQ==", encoding: "base64" }]);
  });

  it("refuses a base the project cannot see as base_not_found naming forge_sync, writing NOTHING", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { status: 404, json: { message: "404" } },
      [`GET ${P}/repository/commits/${BASE}`]: { status: 404, json: { message: "404" } },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const err = await forge.commitChanges(ref, spec, actor).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "base_not_found" });
    expect((err as Error).message).toContain(BASE);
    expect(writes(calls)).toEqual([]);
  });

  it("commits on the head (no start_sha) when the base is an ancestor of the branch", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { json: { commit: { id: HEAD } } },
      [`GET ${P}/repository/commits/${BASE}`]: { json: { id: BASE } },
      [mergeBase]: { json: { id: BASE } },
      // #157: modes and create-vs-update come from a tree listing, read at
      // the head the base check saw, not at the branch name, which may have
      // moved since.
      [`GET ${P}/repository/tree?ref=${HEAD}&per_page=100&page=1`]: { json: [] },
      [`POST ${P}/repository/commits`]: {
        json: { id: "sha1", web_url: "u", parent_ids: [HEAD] },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const r = await forge.commitChanges(ref, spec, actor);
    expect(r.parentSha).toBe(HEAD);
    expect(calls.some((c) => c.url.includes("repository/tree?ref=feat-x"))).toBe(false);
    const body = JSON.parse(calls.find((c) => c.url === `${P}/repository/commits`)!.init.body as string);
    expect(body.start_sha).toBeUndefined();
  });

  it("refuses a branch BEHIND the base (no atomic fast-forward on GitLab), writing NOTHING", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { json: { commit: { id: HEAD } } },
      [`GET ${P}/repository/commits/${BASE}`]: { json: { id: BASE } },
      [mergeBase]: { json: { id: HEAD } },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const err = await forge.commitChanges(ref, spec, actor).catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: "base_conflict" });
    expect((err as Error).message).toMatch(/behind/);
    expect(writes(calls)).toEqual([]);
  });

  it("refuses a diverged base as base_conflict, writing NOTHING", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { json: { commit: { id: HEAD } } },
      [`GET ${P}/repository/commits/${BASE}`]: { json: { id: BASE } },
      [mergeBase]: { json: { id: "0ther00000000000000000000000000000000000" } },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    await expect(forge.createCommit(ref, {
      branch: "feat-x", message: "m", files: [{ path: "a", content: "A" }], baseSha: BASE,
    }, actor)).rejects.toMatchObject({ kind: "base_conflict" });
    expect(writes(calls)).toEqual([]);
  });

  it("commitBase answers the parent with reads only", async () => {
    const { fn, calls } = makeFetch({
      [`GET ${P}/repository/branches/feat-x`]: { json: { commit: { id: BASE } } },
    });
    await expect(new GitlabForge({ credentials, fetch: fn })
      .commitBase(ref, { branch: "feat-x", baseSha: BASE }, actor))
      .resolves.toEqual({ parentSha: BASE, branchExists: true });
    expect(writes(calls)).toEqual([]);
  });
});

describe("GitlabForge.openPullRequest and comment", () => {
  it("opens an MR (iid becomes number)", async () => {
    const { fn, calls } = makeFetch({
      [`POST ${P}/merge_requests`]: {
        json: { iid: 4, web_url: "https://gitlab.com/o/r/-/merge_requests/4" },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const pr = await forge.openPullRequest({ owner: "o", name: "r" },
      { head: "feat/x", base: "main", title: "t", body: "d" }, actor);
    expect(pr).toEqual({ number: 4, url: "https://gitlab.com/o/r/-/merge_requests/4" });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      source_branch: "feat/x", target_branch: "main", title: "t", description: "d",
    });
  });

  it("opens a cross-project MR from a fork (head owner:branch) to the source", async () => {
    const FORK = "https://gitlab.com/api/v4/projects/agent-482913%2Fr";
    const { fn, calls } = makeFetch({
      [`GET ${P}`]: { json: { id: 100 } },
      [`POST ${FORK}/merge_requests`]: {
        json: { iid: 9, web_url: "https://gitlab.com/o/r/-/merge_requests/9" },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const pr = await forge.openPullRequest({ owner: "o", name: "r" },
      { head: "agent-482913:feat/x", base: "main", title: "t", body: "d" }, actor);
    expect(pr).toEqual({ number: 9, url: "https://gitlab.com/o/r/-/merge_requests/9" });
    const mrCall = calls.find((c) => c.url === `${FORK}/merge_requests`)!;
    expect(JSON.parse(mrCall.init.body as string)).toEqual({
      source_branch: "feat/x", target_branch: "main", title: "t", description: "d",
      target_project_id: 100,
    });
  });

  it("updates an MR the identity's own service account opened, carrying footers forward", async () => {
    const ATTR = "_description updated by agent 482913 via agent-identity proxy_";
    const mr = {
      iid: 4, web_url: "https://gitlab.com/o/r/-/merge_requests/4", title: "old",
      description: "old\n\n_opened by agent 482913 via agent-identity proxy_",
      author: { username: "agent-482913" },
    };
    const { fn, calls } = makeFetch({
      [`GET ${P}/merge_requests/4`]: { json: mr },
      [`PUT ${P}/merge_requests/4`]: { json: mr },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const r = await forge.updatePullRequest({ owner: "o", name: "r" }, 4,
      { body: "new" }, ATTR, actor);
    expect(r).toEqual({ number: 4, url: "https://gitlab.com/o/r/-/merge_requests/4" });
    const put = calls.find((c) => c.init.method === "PUT")!;
    expect(JSON.parse(put.init.body as string)).toEqual({
      description: `new\n\n_opened by agent 482913 via agent-identity proxy_\n${ATTR}`,
    });
  });

  it("refuses an MR another account opened, before any write", async () => {
    const mr = { iid: 4, web_url: "u", title: "t", description: "", author: { username: "agent-999" } };
    const { fn, calls } = makeFetch({
      [`GET ${P}/merge_requests/4`]: { json: mr },
      [`PUT ${P}/merge_requests/4`]: { json: mr },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    await expect(forge.updatePullRequest({ owner: "o", name: "r" }, 4, { title: "x" }, "_a by agent 1 via agent-identity proxy_", actor))
      .rejects.toMatchObject({ kind: "forbidden" });
    expect(calls.some((c) => c.init.method === "PUT")).toBe(false);
  });

  describe("issues (#144)", () => {
    const LABELS = `GET ${P}/labels?per_page=100&page=1`;
    const issue = (over: Record<string, unknown> = {}) => ({
      iid: 21, web_url: "https://gitlab.com/o/r/-/issues/21", state: "opened", labels: [],
      description: "old\n\n_opened by agent 482913 via agent-identity proxy_",
      author: { username: "agent-482913" }, ...over,
    });

    it("opens an issue, resolving labels, assignee usernames, and the milestone iid", async () => {
      const { fn, calls } = makeFetch({
        [LABELS]: { json: [{ name: "Bug" }, { name: "follow-up" }] },
        "GET https://gitlab.com/api/v4/users?username=mc": { json: [{ id: 5, username: "mc" }] },
        [`GET ${P}/milestones?iids[]=3`]: { json: [{ id: 77, iid: 3 }] },
        [`POST ${P}/issues`]: {
          json: issue({ labels: ["Bug", "follow-up"], assignees: [{ username: "mc" }], milestone: { iid: 3 } }),
        },
      });
      const forge = new GitlabForge({ credentials, fetch: fn });
      const r = await forge.openIssue({ owner: "o", name: "r" }, {
        title: "t", body: "b", labels: ["bug", "follow-up"], assignees: ["mc"], milestone: 3,
      }, actor);
      expect(r).toEqual({
        number: 21, url: "https://gitlab.com/o/r/-/issues/21", state: "open", labels: ["Bug", "follow-up"],
      });
      const post = calls.find((c) => c.init.method === "POST")!;
      expect(JSON.parse(post.init.body as string)).toEqual({
        title: "t", description: "b", labels: "Bug,follow-up", assignee_ids: [5], milestone_id: 77,
      });
    });

    it("refuses an unknown label, assignee, or milestone before any write", async () => {
      const { fn, calls } = makeFetch({
        [LABELS]: { json: [{ name: "bug" }] },
        "GET https://gitlab.com/api/v4/users?username=ghost": { json: [] },
        [`GET ${P}/milestones?iids[]=9`]: { json: [] },
        [`POST ${P}/issues`]: { json: issue() },
      });
      const forge = new GitlabForge({ credentials, fetch: fn });
      const ref = { owner: "o", name: "r" };
      await expect(forge.openIssue(ref, { title: "t", body: "b", labels: ["nope"] }, actor))
        .rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(/"nope".*never creates/) });
      await expect(forge.openIssue(ref, { title: "t", body: "b", assignees: ["ghost"] }, actor))
        .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("ghost") });
      await expect(forge.openIssue(ref, { title: "t", body: "b", milestone: 9 }, actor))
        .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("9") });
      expect(calls.some((c) => c.init.method === "POST")).toBe(false);
    });

    it("updates an issue its own service account opened: footers carried, state as state_event", async () => {
      const ATTR = "_description updated by agent 482913 via agent-identity proxy_";
      const { fn, calls } = makeFetch({
        [`GET ${P}/issues/21`]: { json: issue() },
        [`PUT ${P}/issues/21`]: { json: issue({ state: "closed" }) },
      });
      const forge = new GitlabForge({ credentials, fetch: fn });
      const r = await forge.updateIssue({ owner: "o", name: "r" }, 21,
        { body: "new", labels: [], state: "closed" }, ATTR, actor);
      expect(r).toEqual({
        number: 21, url: "https://gitlab.com/o/r/-/issues/21", state: "closed", labels: [],
      });
      const put = calls.find((c) => c.init.method === "PUT")!;
      expect(JSON.parse(put.init.body as string)).toEqual({
        description: `new\n\n_opened by agent 482913 via agent-identity proxy_\n${ATTR}`,
        labels: "",
        state_event: "close",
      });
    });

    it("warns when gitlab silently drops labels, assignees, or the milestone (role below Planner/Reporter)", async () => {
      const { fn } = makeFetch({
        [LABELS]: { json: [{ name: "bug" }] },
        "GET https://gitlab.com/api/v4/users?username=mc": { json: [{ id: 5, username: "mc" }] },
        [`GET ${P}/milestones?iids[]=3`]: { json: [{ id: 77, iid: 3 }] },
        [`POST ${P}/issues`]: { json: issue({ labels: [], assignees: [], milestone: null }) },
      });
      const forge = new GitlabForge({ credentials, fetch: fn });
      const r = await forge.openIssue({ owner: "o", name: "r" },
        { title: "t", body: "b", labels: ["bug"], assignees: ["mc"], milestone: 3 }, actor);
      expect(r.warning).toMatch(/gitlab accepted the write but did not apply/);
      expect(r.warning).toMatch(/labels bug/);
      expect(r.warning).toMatch(/assignees mc/);
      expect(r.warning).toMatch(/milestone 3/);
    });

    it("gives no warning when gitlab applied everything, and warns when a label clear did not take", async () => {
      const { fn } = makeFetch({
        [LABELS]: { json: [{ name: "bug" }] },
        "GET https://gitlab.com/api/v4/users?username=mc": { json: [{ id: 5, username: "mc" }] },
        [`POST ${P}/issues`]: { json: issue({ labels: ["bug"], assignees: [{ username: "MC" }] }) },
        [`GET ${P}/issues/21`]: { json: issue({ labels: ["bug"] }) },
        [`PUT ${P}/issues/21`]: { json: issue({ labels: ["bug"] }) },
      });
      const forge = new GitlabForge({ credentials, fetch: fn });
      const ok = await forge.openIssue({ owner: "o", name: "r" },
        { title: "t", body: "b", labels: ["bug"], assignees: ["mc"] }, actor);
      expect(ok.warning).toBeUndefined();
      const r = await forge.updateIssue({ owner: "o", name: "r" }, 21, { labels: [] },
        "_a by agent 1 via agent-identity proxy_", actor);
      expect(r.warning).toMatch(/did not remove labels bug/);
    });

    it("refuses an issue another account opened, before any write", async () => {
      const { fn, calls } = makeFetch({
        [`GET ${P}/issues/21`]: { json: issue({ author: { username: "agent-999" } }) },
        [`PUT ${P}/issues/21`]: { json: issue() },
      });
      const forge = new GitlabForge({ credentials, fetch: fn });
      await expect(forge.updateIssue({ owner: "o", name: "r" }, 21, { state: "open" },
        "_a by agent 1 via agent-identity proxy_", actor))
        .rejects.toMatchObject({ kind: "forbidden" });
      expect(calls.some((c) => c.init.method === "PUT")).toBe(false);
    });
  });

  it("comments as an issue note with a constructed url", async () => {
    const { fn } = makeFetch({
      [`POST ${P}/issues/12/notes`]: { json: { id: 55 } },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const c = await forge.comment({ owner: "o", name: "r" }, 12, "hi", actor);
    expect(c).toEqual({ id: 55, url: "https://gitlab.com/o/r/-/issues/12#note_55" });
  });
});

describe("GitlabForge.fork", () => {
  it("forks into the service-account namespace and returns fork coordinates", async () => {
    const { fn, calls } = makeFetch({
      [`POST ${P}/fork`]: {
        json: { path: "r", default_branch: "main", namespace: { full_path: "agent-482913" } },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const fork = await forge.fork({ owner: "o", name: "r" }, actor);
    expect(fork).toEqual({ owner: "agent-482913", repo: "r", defaultBranch: "main" });
    expect(calls[0]!.init.method).toBe("POST");
  });

  it("is idempotent: a 409 (already forked) returns the existing fork", async () => {
    const FORK = "https://gitlab.com/api/v4/projects/agent-482913%2Fr";
    const { fn } = makeFetch({
      [`POST ${P}/fork`]: { status: 409, json: { message: "already forked" } },
      [`GET ${FORK}`]: {
        json: { path: "r", default_branch: "main", namespace: { full_path: "agent-482913" } },
      },
    });
    const forge = new GitlabForge({ credentials, fetch: fn });
    const fork = await forge.fork({ owner: "o", name: "r" }, actor);
    expect(fork).toEqual({ owner: "agent-482913", repo: "r", defaultBranch: "main" });
  });
});

describe("GitlabForge.syncFork", () => {
  it("is unsupported: GitLab has no merge-upstream, and per-identity forks are re-created instead", async () => {
    const { fn, calls } = makeFetch({});
    const forge = new GitlabForge({ credentials, fetch: fn });
    await expect(forge.syncFork({ owner: "agent-482913", name: "r" }, "main", actor))
      .rejects.toMatchObject({ kind: "invalid", upstream: 400, message: expect.stringContaining("re-fork") });
    expect(calls).toHaveLength(0);
  });
});

describe("GitlabForge.mergeBase (#156)", () => {
  it("is refused clearly before any call", async () => {
    const { fn, calls } = makeFetch({});
    const forge = new GitlabForge({ credentials, fetch: fn });
    await expect(forge.mergeBase({ owner: "agent-482913", name: "r" },
      { branch: "feat", baseSha: "b".repeat(40), changes: [{ path: "a", deleted: true }] }, actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("forge_merge_base") });
    await expect(forge.mergeBaseCheck({ owner: "agent-482913", name: "r" },
      { branch: "feat", baseSha: "b".repeat(40), paths: ["a"] }, actor))
      .rejects.toMatchObject({ kind: "invalid", message: expect.stringContaining("forge_merge_base") });
    expect(calls).toHaveLength(0);
  });
});

describe("GitlabForge.repoVisibility", () => {
  const vis = async (json: unknown) => {
    const { fn } = makeFetch({ [`GET ${P}`]: { json } });
    return new GitlabForge({ credentials, fetch: fn })
      .repoVisibility({ owner: "o", name: "r" }, actor);
  };

  it("maps only visibility 'public' to 'public'", async () => {
    expect(await vis({ visibility: "public" })).toBe("public");
  });

  it("maps 'internal', 'private', and missing visibility to 'private' (fail closed)", async () => {
    expect(await vis({ visibility: "internal" })).toBe("private");
    expect(await vis({ visibility: "private" })).toBe("private");
    expect(await vis({})).toBe("private");
  });
});

describe("GitlabForge file modes (#157)", () => {
  const ref = { owner: "o", name: "r" };
  const tree = (r: string, dir: string | undefined, entries: unknown[], page = 1) => ({
    [`GET ${P}/repository/tree?ref=${r}${dir ? `&path=${encodeURIComponent(dir)}` : ""}&per_page=100&page=${page}`]:
      { json: entries },
  });
  const routes = {
    [`GET ${P}/repository/branches/main`]: { json: { name: "main" } },
    ...tree("main", undefined, [
      { name: "run.sh", path: "run.sh", type: "blob", mode: "100755" },
      { name: "plain.txt", path: "plain.txt", type: "blob", mode: "100644" },
      { name: "link", path: "link", type: "blob", mode: "120000" },
      { name: "bin", path: "bin", type: "tree", mode: "040000" },
    ]),
    ...tree("main", "bin", [{ name: "tool", path: "bin/tool", type: "blob", mode: "100755" }]),
    ...tree("main", "vendor", [{ name: "lib", path: "vendor/lib", type: "commit", mode: "160000" }]),
    [`POST ${P}/repository/commits`]: { json: { id: "sha1", web_url: "u" } },
  };
  const actions = (calls: { url: string; init: RequestInit }[]) =>
    JSON.parse(calls.find((c) => c.url === `${P}/repository/commits`)!.init.body as string).actions;
  const writes = (calls: { url: string; init: RequestInit }[]) =>
    calls.filter((c) => (c.init.method ?? "GET") !== "GET");

  it("creates a new 100755 file with execute_filemode and reports it", async () => {
    const { fn, calls } = makeFetch(routes);
    const result = await new GitlabForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path: "bin/new.sh", content: "QQ==", mode: "100755" }],
    }, actor);
    expect(actions(calls)).toEqual([
      { action: "create", file_path: "bin/new.sh", content: "QQ==", encoding: "base64", execute_filemode: true },
    ]);
    expect(result.modeChanges).toEqual([{ path: "bin/new.sh", from: null, to: "100755" }]);
  });

  it("updates an existing 100755 file without a chmod when no mode is given", async () => {
    const { fn, calls } = makeFetch(routes);
    const result = await new GitlabForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "main", message: "m",
      changes: [{ path: "run.sh", content: "QQ==" }, { path: "bin/tool", content: "Qg==" }],
    }, actor);
    expect(actions(calls)).toEqual([
      { action: "update", file_path: "run.sh", content: "QQ==", encoding: "base64" },
      { action: "update", file_path: "bin/tool", content: "Qg==", encoding: "base64" },
    ]);
    expect(result.modeChanges).toEqual([]);
  });

  it("adds a chmod action when the mode given differs from the current one", async () => {
    const { fn, calls } = makeFetch(routes);
    const result = await new GitlabForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "main", message: "m",
      changes: [
        { path: "run.sh", content: "QQ==", mode: "100644" },
        { path: "plain.txt", content: "Qg==", mode: "100755" },
      ],
    }, actor);
    expect(actions(calls)).toEqual([
      { action: "update", file_path: "run.sh", content: "QQ==", encoding: "base64" },
      { action: "chmod", file_path: "run.sh", execute_filemode: false },
      { action: "update", file_path: "plain.txt", content: "Qg==", encoding: "base64" },
      { action: "chmod", file_path: "plain.txt", execute_filemode: true },
    ]);
    expect(result.modeChanges).toEqual([
      { path: "run.sh", from: "100755", to: "100644" },
      { path: "plain.txt", from: "100644", to: "100755" },
    ]);
  });

  it("honours a mode on the inline createCommit path", async () => {
    const { fn, calls } = makeFetch(routes);
    await new GitlabForge({ credentials, fetch: fn }).createCommit(ref, {
      branch: "main", message: "m", files: [{ path: "go.sh", content: "x", mode: "100755" }],
    }, actor);
    expect(actions(calls)).toEqual([
      { action: "create", file_path: "go.sh", content: "x", execute_filemode: true },
    ]);
  });

  it.each([
    ["link", /symlink/],
    ["vendor/lib", /submodule/],
    ["bin", /directory/],
  ])("refuses to write over %s before any write", async (path, msg) => {
    const { fn, calls } = makeFetch(routes);
    await expect(new GitlabForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path, content: "QQ==" }],
    }, actor)).rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(msg) });
    expect(writes(calls)).toEqual([]);
  });

  it("creates no branch when it refuses on a missing branch", async () => {
    const { fn, calls } = makeFetch({
      ...routes,
      [`GET ${P}/repository/branches/feat-x`]: { status: 404, json: { message: "404" } },
      [`GET ${P}`]: { json: { default_branch: "main" } },
    });
    await expect(new GitlabForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "feat-x", message: "m", changes: [{ path: "link", content: "QQ==" }],
    }, actor)).rejects.toMatchObject({ kind: "invalid" });
    expect(writes(calls)).toEqual([]);
  });

  it("reads a directory that does not exist as empty (all paths new)", async () => {
    const { fn, calls } = makeFetch({
      ...routes,
      [`GET ${P}/repository/tree?ref=main&path=new&per_page=100&page=1`]: { status: 404, json: { message: "404 Tree Not Found" } },
    });
    await new GitlabForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path: "new/a.txt", content: "QQ==" }],
    }, actor);
    expect(actions(calls)).toEqual([
      { action: "create", file_path: "new/a.txt", content: "QQ==", encoding: "base64" },
    ]);
  });

  it("pages through a large directory and refuses past the page cap", async () => {
    const full = (n: number) => Array.from({ length: 100 }, (_, i) => (
      { name: `f${n}-${i}`, path: `f${n}-${i}`, type: "blob", mode: "100644" }));
    const paged: Record<string, { json: unknown }> = {};
    for (let n = 1; n <= 60; n++) Object.assign(paged, tree("main", undefined, full(n), n));
    const { fn, calls } = makeFetch({ ...routes, ...paged });
    // Found on page 2: an ordinary paged read.
    await new GitlabForge({ credentials, fetch: fn }).commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path: "f2-5", content: "QQ==" }],
    }, actor);
    expect(actions(calls)[0]).toMatchObject({ action: "update", file_path: "f2-5" });
    // Never found and every page full: the cap is reached and nothing is written.
    const second = makeFetch({ ...routes, ...paged });
    await expect(new GitlabForge({ credentials, fetch: second.fn }).commitChanges(ref, {
      branch: "main", message: "m", changes: [{ path: "absent", content: "QQ==" }],
    }, actor)).rejects.toMatchObject({ kind: "invalid", message: expect.stringMatching(/too large/) });
    expect(writes(second.calls)).toEqual([]);
  });
});
