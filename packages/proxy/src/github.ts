import type {
  BlobResult, BlobSpec, CommentResult, CommitChangesSpec, CommitResult, CommitSpec,
  ForkResult, IssueResult, IssueSpec, IssueUpdateSpec, MergeBaseResult, MergeBaseSpec,
  PrResult, PrSpec, PrUpdateSpec, RepoInfo, RepoRef, RepoVisibility, SyncResult,
} from "@agent-identity/shared";
import { canonicalCommitObject } from "./commit-object.js";
import { appliedWarning, matchLabels } from "./issue-labels.js";
import {
  COMPARE_FILES_CAP, droppedPaths, mergeMessage, workflowPaths, type CompareFile,
} from "./merge-base.js";
import { withProxyFooters } from "./pr-footers.js";
import {
  ForgeError, type Author, type CredentialStore, type Forge,
} from "./forge.js";

// merge-upstream's verdicts, as the proxy will repeat them in attested events
// and the public fleet projection: anything else the forge says is an error.
const MERGE_TYPES: ReadonlySet<string> = new Set(["fast-forward", "merge", "none"]);
function isMergeType(value: unknown): value is SyncResult["mergeType"] {
  return typeof value === "string" && MERGE_TYPES.has(value);
}

/** Upper bound on label-list pages read per issue write (100 per page). */
const LABEL_PAGES = 10;

/** The parts of a GitHub issue payload the issue ops read. */
interface GithubIssue {
  number: number;
  html_url: string;
  state: string;
  labels?: ({ name?: string } | string)[];
  assignees?: { login: string }[];
  milestone?: { number: number } | null;
  pull_request?: unknown;
}

/** The IssueResult for an issue payload, with a warning for anything GitHub
 *  accepted but silently did not apply (see appliedWarning). */
function issueResult(
  issue: GithubIssue, requested: { labels?: string[]; assignees?: string[]; milestone?: number },
): IssueResult {
  const labels = (issue.labels ?? [])
    .map((l) => (typeof l === "string" ? l : l.name))
    .filter((l): l is string => typeof l === "string");
  const warning = appliedWarning("github", {
    requestedLabels: requested.labels, resultLabels: labels,
    requestedAssignees: requested.assignees,
    resultAssignees: (issue.assignees ?? []).map((a) => a.login),
    requestedMilestone: requested.milestone, resultMilestone: issue.milestone?.number ?? null,
  }, "the bot account likely lacks triage/push access on this repo (GitHub drops these silently)");
  return {
    number: issue.number,
    url: issue.html_url,
    state: issue.state === "closed" ? "closed" : "open",
    labels,
    ...(warning ? { warning } : {}),
  };
}

export interface GithubForgeOptions {
  credentials: CredentialStore;
  fetch?: typeof globalThis.fetch;
  apiBase?: string;
  /** Clock for the signed commit's author/committer dates (issue #120),
   *  injectable for deterministic tests. */
  now?: () => number;
}

export class GithubForge implements Forge {
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly base: string;
  private readonly now: () => number;
  /** The login behind each credential token, learned once from /user. */
  private readonly logins = new Map<string, string>();

  constructor(private readonly opts: GithubForgeOptions) {
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.base = opts.apiBase ?? "https://api.github.com";
    this.now = opts.now ?? Date.now;
  }

  /** `commit: true` selects the COMMIT write-path AUTH token (a GitHub App
   *  installation token when configured, #121; else the PAT); every other
   *  call uses the PAT via resolve(). This token only authorizes the write —
   *  the Verified signature is applied separately in commitTree via the
   *  SSH commit signer (#120). */
  private async gh<T>(
    method: string, path: string, agentId: string, body?: unknown, commit = false,
  ): Promise<T> {
    const token = commit
      ? await this.opts.credentials.resolveCommitToken("github", agentId)
      : await this.opts.credentials.resolve("github", agentId);
    const res = await this.fetchFn(`${this.base}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: "application/vnd.github+json",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw await this.mapError(res);
    return res.json() as Promise<T>;
  }

  private async mapError(res: Response): Promise<ForgeError> {
    const text = await res.text();
    if (res.status === 401) return new ForgeError("upstream_auth", "github rejected the credential", 401);
    if (res.status === 404) return new ForgeError("not_found", "not found on github", 404);
    if (res.status === 429 || (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0"))
      return new ForgeError("rate_limited", "github rate limit exhausted", res.status);
    // A non-rate-limit 403 is a permission problem (missing scope / no repo
    // access), not a malformed request — keep it distinct from `invalid`.
    if (res.status === 403)
      return new ForgeError("forbidden", "github forbade the operation for this credential", 403);
    if (res.status === 422 && /fast forward/i.test(text))
      return new ForgeError("non_fast_forward", "ref update is not a fast forward", 422);
    return new ForgeError("invalid", `github ${res.status}: ${text.slice(0, 200)}`, res.status);
  }

  /** GitHub has no nested namespaces: owner and repo are each ONE path
   *  segment. Enforced here because ref values are interpolated into request
   *  paths, where fetch's WHATWG URL normalization would let a separator,
   *  dot segment, or "%" escape the policy-pinned fork repo. */
  private repoPath(ref: RepoRef): string {
    const segment = /^[A-Za-z0-9_.-]+$/;
    if (!segment.test(ref.owner) || !segment.test(ref.name)
      || /^\.+$/.test(ref.owner) || /^\.+$/.test(ref.name)) {
      throw new ForgeError("invalid", "owner and repo must each be a single path segment", 400);
    }
    return `/repos/${ref.owner}/${ref.name}`;
  }

  async getRepo(ref: RepoRef, actor: Author): Promise<RepoInfo> {
    const r = this.repoPath(ref);
    const repo = await this.gh<{ default_branch: string }>("GET", r, actor.name);
    const head = await this.gh<{ object: { sha: string } }>(
      "GET", `${r}/git/ref/heads/${encodeURIComponent(repo.default_branch)}`, actor.name);
    return { defaultBranch: repo.default_branch, headSha: head.object.sha };
  }

  /** Head sha of the branch, auto-creating it when missing (issue #93):
   *  the ref is created from THIS repo's default-branch head — never the
   *  source repo's — so a fresh fork needs no raw-PAT branch setup. Runs
   *  only inside createCommit, which the proxy policy-gates before any call. */
  private async resolveBranchHead(r: string, branch: string, agentId: string): Promise<string> {
    // Encoded so the branch stays ONE path unit: an unencoded branch would
    // let dot segments re-target the ref URLs outside `r` (fetch normalizes
    // them before the request leaves the process).
    const ref = `${r}/git/ref/heads/${encodeURIComponent(branch)}`;
    try {
      const head = await this.gh<{ object: { sha: string } }>("GET", ref, agentId, undefined, true);
      return head.object.sha;
    } catch (err) {
      if (!(err instanceof ForgeError && err.kind === "not_found")) throw err;
    }
    // An empty repo (fresh fork still importing) 404s here — the existing
    // retryable not_found, not a new error class.
    const repo = await this.gh<{ default_branch: string }>("GET", r, agentId, undefined, true);
    const def = await this.gh<{ object: { sha: string } }>(
      "GET", `${r}/git/ref/heads/${encodeURIComponent(repo.default_branch)}`, agentId, undefined, true);
    try {
      await this.gh("POST", `${r}/git/refs`, agentId,
        { ref: `refs/heads/${branch}`, sha: def.object.sha }, true);
      return def.object.sha;
    } catch (err) {
      // The ref appeared between check and create — commit onto it as-is.
      if (err instanceof ForgeError && err.upstream === 422 && /already exists/i.test(err.message)) {
        const head = await this.gh<{ object: { sha: string } }>("GET", ref, agentId, undefined, true);
        return head.object.sha;
      }
      throw err;
    }
  }

  /** One tree entry as the git-data API expects it. An add/modify sets
   *  either `content` (inline UTF-8) or `sha` (a pre-uploaded blob); a
   *  deletion sets `sha: null`, which removes the path from the base tree. */
  private static entry(
    e: { path: string; content?: string; sha?: string | null },
  ): Record<string, unknown> {
    return { mode: "100644", type: "blob", ...e };
  }

  /** The single tree→commit→ref write path shared by createCommit (inline
   *  small path) and commitChanges (size-agnostic). CRITICAL: repoPath() has
   *  already validated owner/repo and the proxy has already run the
   *  fork-namespace policy + app-layer name/branch validation BEFORE this is
   *  reached — no blob/tree/commit/ref write happens for a rejected target. */
  private async commitTree(
    r: string, branch: string, message: string,
    entries: { path: string; content?: string; sha?: string | null }[],
    actor: Author,
    // A merge (#156) names its parents and base tree; the branch is not read
    // or auto-created, and the tree is built on the base, not the branch.
    merge?: { parents: string[]; baseTree: string },
  ): Promise<CommitResult> {
    // Resolve the signer FIRST: a partially-configured signer fails closed
    // (throws), and doing it before any upstream call guarantees a
    // misconfiguration creates NOTHING — no ref read, tree, commit, or ref
    // move. When signing is off this returns undefined (unsigned, as before).
    const signer = await this.opts.credentials.resolveCommitSigner("github", actor.name);

    const headSha = merge?.parents[0] ?? await this.resolveBranchHead(r, branch, actor.name);
    const baseTree = merge?.baseTree ?? (await this.gh<{ tree: { sha: string } }>(
      "GET", `${r}/git/commits/${headSha}`, actor.name, undefined, true)).tree.sha;
    const tree = await this.gh<{ sha: string }>("POST", `${r}/git/trees`, actor.name, {
      base_tree: baseTree,
      tree: entries.map((e) => GithubForge.entry(e)),
    }, true);
    const parents = merge?.parents ?? [headSha];
    const author: Author = { name: actor.name, email: actor.email };
    // Baseline (unsigned) body: author is the acting identity, committer is
    // left to the commit-path token's account. Unchanged when no signer is
    // configured.
    const body: Record<string, unknown> = { message, tree: tree.sha, parents, author };

    // When SSH commit signing is configured (issue #120), sign the canonical
    // commit object and stamp the committer (the signing bot, whose public key
    // is registered as a signing key on its account) so the forge reports the
    // commit verified. The author stays the acting identity — committer≠author
    // is the attribution model. One timestamp is captured for BOTH dates and
    // for the signed bytes, and the message is newline-terminated, so the
    // object the forge reconstructs from these fields is byte-identical to what
    // was signed (else the forge reports the signature invalid).
    if (signer) {
      const unixSec = Math.floor(this.now() / 1000);
      const dateUtc = `${new Date(unixSec * 1000).toISOString().slice(0, 19)}Z`;
      const message2 = message.endsWith("\n") ? message : `${message}\n`;
      const canonical = canonicalCommitObject({
        tree: tree.sha, parents, author, committer: signer.committer, message: message2, unixSec,
      });
      body.message = message2;
      body.author = { ...author, date: dateUtc };
      body.committer = { ...signer.committer, date: dateUtc };
      body.signature = signer.sign(canonical);
    }

    const commit = await this.gh<{ sha: string; html_url: string }>(
      "POST", `${r}/git/commits`, actor.name, body, true);
    await this.gh("PATCH", `${r}/git/refs/heads/${encodeURIComponent(branch)}`, actor.name,
      { sha: commit.sha, force: false }, true);
    return { sha: commit.sha, url: commit.html_url };
  }

  async createCommit(ref: RepoRef, spec: CommitSpec, actor: Author): Promise<CommitResult> {
    const r = this.repoPath(ref);
    return this.commitTree(r, spec.branch, spec.message,
      spec.files.map((f) => ({ path: f.path, content: f.content })), actor);
  }

  async putBlob(ref: RepoRef, spec: BlobSpec, actor: Author): Promise<BlobResult> {
    // repoPath() pins owner/repo to a single segment BEFORE the write — a
    // blob for an off-namespace target is refused by the proxy policy first,
    // and a malformed ref never leaves the process.
    const r = this.repoPath(ref);
    const blob = await this.gh<{ sha: string }>("POST", `${r}/git/blobs`, actor.name, {
      content: spec.contentBase64, encoding: "base64",
    }, true);
    return { sha: blob.sha };
  }

  async commitChanges(ref: RepoRef, spec: CommitChangesSpec, actor: Author): Promise<CommitResult> {
    const r = this.repoPath(ref);
    const entries = spec.changes.map((c) => {
      if ("deleted" in c) return { path: c.path, sha: null };
      if ("blobSha" in c) return { path: c.path, sha: c.blobSha };
      return { path: c.path, content: c.content };
    });
    return this.commitTree(r, spec.branch, spec.message, entries, actor);
  }

  async openPullRequest(ref: RepoRef, spec: PrSpec, actor: Author): Promise<PrResult> {
    const pr = await this.gh<{ number: number; html_url: string }>(
      "POST", `${this.repoPath(ref)}/pulls`, actor.name, {
        title: spec.title, head: spec.head, base: spec.base, body: spec.body,
      });
    return { number: pr.number, url: pr.html_url };
  }

  /** The account the PAT acts as — the shared bot account on GitHub. Read
   *  from /user once per distinct token so an author check costs one call. */
  private async credentialLogin(agentId: string): Promise<string> {
    const token = await this.opts.credentials.resolve("github", agentId);
    const known = this.logins.get(token);
    if (known) return known;
    const me = await this.gh<{ login: string }>("GET", "/user", agentId);
    this.logins.set(token, me.login);
    return me.login;
  }

  async updatePullRequest(
    ref: RepoRef, number: number, spec: PrUpdateSpec, attribution: string, actor: Author,
  ): Promise<PrResult> {
    const path = `${this.repoPath(ref)}/pulls/${number}`;
    // Read first: the author check and the footers both come from the
    // current PR, and a refused edit must write NOTHING.
    const pr = await this.gh<{ body: string | null; user: { login: string } }>(
      "GET", path, actor.name);
    const me = await this.credentialLogin(actor.name);
    // GitHub logins are case-insensitive; compare accordingly.
    if (pr.user.login.toLowerCase() !== me.toLowerCase()) {
      throw new ForgeError("forbidden",
        `PR #${number} on ${ref.owner}/${ref.name} was opened by ${pr.user.login}, `
        + `not by this identity's account (${me}); only its own PRs can be edited`, 403);
    }
    const patch: { title?: string; body?: string } = {};
    if (spec.title !== undefined) patch.title = spec.title;
    if (spec.body !== undefined) patch.body = withProxyFooters(pr.body ?? "", spec.body, attribution);
    const updated = await this.gh<{ number: number; html_url: string }>(
      "PATCH", path, actor.name, patch);
    return { number: updated.number, url: updated.html_url };
  }

  /** Every label the repo defines, paged 100 at a time. Capped at
   *  LABEL_PAGES pages so a pathological repo cannot fan one request out
   *  into unbounded upstream reads; a label beyond the cap reads as unknown,
   *  which fails closed (nothing is written). */
  private async repoLabels(r: string, agentId: string): Promise<string[]> {
    const names: string[] = [];
    for (let page = 1; page <= LABEL_PAGES; page++) {
      const batch = await this.gh<{ name: string }[]>(
        "GET", `${r}/labels?per_page=100&page=${page}`, agentId);
      names.push(...batch.map((l) => l.name));
      if (batch.length < 100) break;
    }
    return names;
  }

  /** Map requested labels to the repo's own spelling, or refuse before any
   *  write. Skipped entirely (no read) for an absent or empty list. */
  private async resolveLabels(
    ref: RepoRef, r: string, wanted: string[] | undefined, agentId: string,
  ): Promise<string[] | undefined> {
    if (!wanted || wanted.length === 0) return wanted;
    return matchLabels(ref, wanted, await this.repoLabels(r, agentId));
  }

  async openIssue(ref: RepoRef, spec: IssueSpec, actor: Author): Promise<IssueResult> {
    const r = this.repoPath(ref);
    const labels = await this.resolveLabels(ref, r, spec.labels, actor.name);
    const post: Record<string, unknown> = { title: spec.title, body: spec.body };
    if (labels !== undefined) post.labels = labels;
    if (spec.assignees !== undefined) post.assignees = spec.assignees;
    if (spec.milestone !== undefined) post.milestone = spec.milestone;
    const issue = await this.gh<GithubIssue>("POST", `${r}/issues`, actor.name, post);
    return issueResult(issue, { labels, assignees: spec.assignees, milestone: spec.milestone });
  }

  async updateIssue(
    ref: RepoRef, number: number, spec: IssueUpdateSpec, attribution: string, actor: Author,
  ): Promise<IssueResult> {
    const r = this.repoPath(ref);
    const path = `${r}/issues/${number}`;
    // Read first: the author check, the PR check, and the footers all come
    // from the current issue, and a refused edit must write NOTHING.
    const issue = await this.gh<GithubIssue & { body: string | null; user: { login: string } }>(
      "GET", path, actor.name);
    // GitHub serves PRs on the issues API too; editing one here would
    // bypass forge_update_pr's PR-specific handling, so send it there.
    if (issue.pull_request) {
      throw new ForgeError("invalid",
        `#${number} on ${ref.owner}/${ref.name} is a pull request; use forge_update_pr`, 422);
    }
    const me = await this.credentialLogin(actor.name);
    if (issue.user.login.toLowerCase() !== me.toLowerCase()) {
      throw new ForgeError("forbidden",
        `issue #${number} on ${ref.owner}/${ref.name} was opened by ${issue.user.login}, `
        + `not by this identity's account (${me}); only its own issues can be edited`, 403);
    }
    const labels = await this.resolveLabels(ref, r, spec.labels, actor.name);
    const patch: Record<string, unknown> = {};
    if (spec.title !== undefined) patch.title = spec.title;
    if (spec.body !== undefined) patch.body = withProxyFooters(issue.body ?? "", spec.body, attribution);
    if (labels !== undefined) patch.labels = labels;
    if (spec.state !== undefined) patch.state = spec.state;
    const updated = await this.gh<GithubIssue>("PATCH", path, actor.name, patch);
    return issueResult(updated, { labels });
  }

  async comment(ref: RepoRef, issue: number, body: string, actor: Author): Promise<CommentResult> {
    const c = await this.gh<{ id: number; html_url: string }>(
      "POST", `${this.repoPath(ref)}/issues/${issue}/comments`, actor.name, { body });
    return { id: c.id, url: c.html_url };
  }

  async fork(ref: RepoRef, actor: Author): Promise<ForkResult> {
    const f = await this.gh<{ name: string; owner: { login: string }; default_branch: string }>(
      "POST", `${this.repoPath(ref)}/forks`, actor.name);
    return { owner: f.owner.login, repo: f.name, defaultBranch: f.default_branch };
  }

  /** GitHub's merge-upstream endpoint, on the FORK, brings `branch` level
   *  with the upstream branch of the same name. It runs on the PAT (the fork
   *  account's own credential), not the commit-path token: a fast-forward is
   *  a ref move GitHub performs server-side, not a commit the proxy
   *  constructs, so there is nothing to sign (#120) and the installation
   *  token's narrow commit-API grant is not the right fit.
   *
   *  GitHub's contract is wider than a fast-forward, though: a fork branch
   *  whose own commits merge cleanly gets a MERGE COMMIT authored by the
   *  fork account (merge_type "merge"), and only a conflicting branch is
   *  refused with 409. Such a commit is neither authored as the acting
   *  identity nor signed, which breaks the proxy's by-construction
   *  authorship property, and because the fork account is shared it could
   *  land on a branch another identity is working on. The write would
   *  happen before the proxy learned of it, so the only defence is to fail
   *  closed BEFORE the call: compare the fork branch against its upstream
   *  and refuse any branch that is ahead at all, not just a conflicting
   *  one. The 409 mapping below stays as the backstop for a race between the
   *  compare and the merge. repoPath() has pinned owner/repo to single
   *  segments and the proxy policy has pinned the ref to the fork namespace
   *  before this runs. */
  async syncFork(ref: RepoRef, branch: string, actor: Author): Promise<SyncResult> {
    const r = this.repoPath(ref);
    const name = `${ref.owner}/${ref.name}@${branch}`;
    const diverged = () => new ForgeError("fork_diverged",
      `${name} is ahead of its upstream and cannot be fast-forwarded; the proxy never `
      + "merges on the agent's behalf, so start a new branch from the fresh base instead", 409);

    // The upstream is whatever GitHub says the fork's parent is. A repo with
    // no parent is not a fork and has nothing to sync from; merge-upstream
    // would answer 422 for it, so say so up front in the same terms.
    const repo = await this.gh<{ parent?: { owner: { login: string } } }>("GET", r, actor.name);
    if (!repo.parent) {
      throw new ForgeError("invalid",
        `cannot sync ${name}: ${ref.owner}/${ref.name} is not a fork`, 422);
    }
    // base...head: `ahead_by` is the number of commits the fork branch has
    // that the upstream branch lacks — any at all means a sync would merge.
    // Every piece is encoded so the branch stays one path unit (dot
    // segments must not re-target the URL outside `r`).
    const basehead = `${encodeURIComponent(repo.parent.owner.login)}:${encodeURIComponent(branch)}`
      + `...${encodeURIComponent(branch)}`;
    let cmp: { ahead_by: number };
    try {
      cmp = await this.gh<{ ahead_by: number }>("GET", `${r}/compare/${basehead}`, actor.name);
    } catch (err) {
      // compare 404s when either side of the range is missing: the branch
      // is not on the fork or not on the upstream. Neither is a "not found"
      // the caller can retry; it is a bad request for this sync.
      // (A fork renamed away from its parent's name can also 404 here, since
      // the OWNER:BRANCH form resolves the parent by owner alone.)
      if (err instanceof ForgeError && err.kind === "not_found") {
        throw new ForgeError("invalid",
          `cannot sync ${name}: the branch does not exist on the fork or on its upstream `
          + "(or the fork is renamed from its parent)", 422);
      }
      throw err;
    }
    if (cmp.ahead_by > 0) throw diverged();

    try {
      const s = await this.gh<{ merge_type: string; base_branch: string; message: string }>(
        "POST", `${r}/merge-upstream`, actor.name, { branch });
      // The pre-check should make "merge" impossible; it can still happen if
      // a commit landed on the fork branch between the compare and the
      // merge. The result is passed through unchanged so the route audits
      // and attests the mergeType it actually got — the ledger must show
      // that a bot-authored merge commit now exists rather than hide it.
      // The value is narrowed first: it reaches attested events and the
      // public fleet projection, which must never carry a string the forge
      // invented. The ref move may already have happened by now, so this is
      // reported as an upstream error rather than passed through.
      if (!isMergeType(s.merge_type)) {
        throw new ForgeError("invalid",
          `github returned an unrecognised merge_type for ${name}`, 502);
      }
      return { mergeType: s.merge_type, baseBranch: s.base_branch, message: s.message };
    } catch (err) {
      if (!(err instanceof ForgeError)) throw err;
      // GitHub answers 409 only when the fork branch's own commits CONFLICT
      // with upstream (a clean divergence is merged, not refused). The
      // compare above refuses any ahead branch first, so reaching this means
      // the branch moved under us; the remedy is the same.
      if (err.upstream === 409) throw diverged();
      // 422 is GitHub's "cannot do that here": the branch does not exist on
      // the fork, or the repo is not a fork at all. mapError's generic 422
      // text is GitHub's "Validation Failed"; say what it means for this
      // call. Narrowed to the generic kind so a 422 mapError already read as
      // non_fast_forward keeps that meaning instead of being relabelled.
      if (err.kind === "invalid" && err.upstream === 422) {
        throw new ForgeError("invalid",
          `cannot sync ${name}: the branch does not exist on the fork or the repo is not a fork`, 422);
      }
      throw err;
    }
  }

  /** forge_merge_base (#156): a real two-parent merge commit on a PR branch
   *  of the identity's FORK. The proxy policy has pinned `ref` to the fork
   *  namespace before this runs. Neither parent is the caller's choice:
   *  the first is the branch's current head on the fork, the second the
   *  current head of the base branch of the open PR from this branch on the
   *  fork's parent repo. The caller's `baseSha` (and optional `headSha`) only
   *  pin what it merged against, and a mismatch is refused. Every refusal
   *  comes from a read, before the first write; the writes are the tree, the
   *  commit (both via commitTree's signing path) and a `force: false` ref
   *  update, so a push that lands meanwhile fails instead of being merged
   *  over. */
  async mergeBase(ref: RepoRef, spec: MergeBaseSpec, actor: Author): Promise<MergeBaseResult> {
    const r = this.repoPath(ref);
    // A partial signer config must fail before any upstream call at all.
    await this.opts.credentials.resolveCommitSigner("github", actor.name);
    const name = `${ref.owner}/${ref.name}@${spec.branch}`;
    const refuse = (why: string) => new ForgeError("invalid", `cannot merge the base into ${name}: ${why}`, 422);
    const moved = (what: string, pinned: string, now: string) => new ForgeError("non_fast_forward",
      `${what} moved: you merged against ${pinned} but it is now ${now}; `
      + "fetch, merge again, and retry", 409);

    // The upstream is whatever GitHub says the fork's parent is.
    const repo = await this.gh<{ parent?: { owner: { login: string }; name: string } }>(
      "GET", r, actor.name);
    if (!repo.parent) throw refuse(`${ref.owner}/${ref.name} is not a fork`);
    const parent: RepoRef = { owner: repo.parent.owner.login, name: repo.parent.name };
    const p = this.repoPath(parent);
    const head = encodeURIComponent(`${ref.owner}:${spec.branch}`);
    const pulls = (await this.gh<{ number: number; base: { ref: string } }[]>(
      "GET", `${p}/pulls?head=${head}&state=open&per_page=100`, actor.name))
      .filter((pr) => spec.base === undefined || pr.base.ref === spec.base);
    if (pulls.length === 0) {
      throw refuse(`no open pull request from ${ref.owner}:${spec.branch} into `
        + `${parent.owner}/${parent.name}${spec.base !== undefined ? `@${spec.base}` : ""}`);
    }
    const bases = [...new Set(pulls.map((pr) => pr.base.ref))];
    if (bases.length > 1) {
      throw refuse(`open pull requests from this branch target several bases (${bases.join(", ")}); `
        + "pass base to pick one");
    }
    const pr = pulls[0]!;
    const baseLabel = `${parent.owner}/${parent.name}:${pr.base.ref}`;
    const baseHead = (await this.gh<{ object: { sha: string } }>(
      "GET", `${p}/git/ref/heads/${encodeURIComponent(pr.base.ref)}`, actor.name)).object.sha;
    if (spec.baseSha !== baseHead) throw moved(`the base ${baseLabel}`, spec.baseSha, baseHead);

    let headSha: string;
    try {
      headSha = (await this.gh<{ object: { sha: string } }>(
        "GET", `${r}/git/ref/heads/${encodeURIComponent(spec.branch)}`, actor.name, undefined, true)).object.sha;
    } catch (err) {
      if (err instanceof ForgeError && err.kind === "not_found") throw refuse("the branch does not exist on the fork");
      throw err;
    }
    if (spec.headSha !== undefined && spec.headSha !== headSha) throw moved(name, spec.headSha, headSha);

    // The base head must be reachable from the fork for the tree and commit
    // to reference it. GitHub serves objects across a fork network, so this
    // normally holds; when it does not, a sync of the fork's base branch
    // brings the commit in.
    let baseTree: string;
    try {
      baseTree = (await this.gh<{ tree: { sha: string } }>(
        "GET", `${r}/git/commits/${baseHead}`, actor.name, undefined, true)).tree.sha;
    } catch (err) {
      if (err instanceof ForgeError && err.kind === "not_found") {
        throw refuse(`the base head ${baseHead} is not reachable from the fork; run forge_sync on `
          + `${ref.owner}/${ref.name} branch ${pr.base.ref}, then retry`);
      }
      throw err;
    }

    // base...head: ahead_by = the branch's own commits, behind_by = base
    // commits the branch lacks; files = the PR's own changes.
    const own = await this.gh<{
      ahead_by: number; behind_by: number; merge_base_commit: { sha: string }; files?: CompareFile[];
    }>("GET", `${r}/compare/${baseHead}...${headSha}`, actor.name);
    if (own.behind_by === 0) throw refuse(`it is already up to date with ${baseLabel}`);
    if (own.ahead_by === 0) {
      throw refuse(`the branch has no commits of its own beyond ${baseLabel}; nothing to merge`);
    }
    const theirs = await this.gh<{ files?: CompareFile[] }>(
      "GET", `${r}/compare/${own.merge_base_commit.sha}...${baseHead}`, actor.name);
    const prFiles = own.files ?? [];
    const baseFiles = theirs.files ?? [];
    const resolved = spec.resolved ?? [];
    const dropped = droppedPaths(prFiles, baseFiles,
      new Set(spec.changes.map((c) => c.path)), new Set(resolved));
    const workflows = workflowPaths(baseFiles);

    const entries = spec.changes.map((c) => {
      if ("deleted" in c) return { path: c.path, sha: null };
      if ("blobSha" in c) return { path: c.path, sha: c.blobSha };
      return { path: c.path, content: c.content };
    });
    const message = mergeMessage(
      spec.message ?? `Merge ${parent.owner}/${parent.name}@${pr.base.ref} into ${spec.branch}`, resolved);
    let commit: CommitResult;
    try {
      commit = await this.commitTree(r, spec.branch, message, entries, actor,
        { parents: [headSha, baseHead], baseTree });
    } catch (err) {
      // GitHub's refusal of a workflow change arrives as a 403, 404 or 422
      // whose text varies by credential type; with workflow files in the
      // base side, say what it means. A real non-fast-forward, rate limit or
      // bad credential keeps its own meaning.
      if (workflows.length > 0 && err instanceof ForgeError
        && (err.kind === "forbidden" || err.kind === "not_found" || err.kind === "invalid")) {
        throw new ForgeError("forbidden",
          `github refused the merge into ${name}: it brings in base changes to `
          + `${workflows.join(", ")}, and the commit credential lacks the workflow permission. `
          + "The operator must grant it (GitHub App: Workflows read/write; PAT: workflow scope); "
          + "the proxy cannot work around this", err.upstream);
      }
      throw err;
    }
    // Read back what the forge recorded, so the caller compares its local
    // tree against the forge's word, not the proxy's.
    const written = await this.gh<{ tree: { sha: string }; parents: { sha: string }[] }>(
      "GET", `${r}/git/commits/${commit.sha}`, actor.name, undefined, true);

    const warnings: string[] = [];
    if (dropped.length > 0) {
      warnings.push(`${dropped.length} path(s) the pull request changed now carry the base's version `
        + `in the merge (${dropped.join(", ")}); if that was not intended, deliver them again`);
    }
    if (prFiles.length >= COMPARE_FILES_CAP || baseFiles.length >= COMPARE_FILES_CAP) {
      warnings.push(`the dropped-change check is partial: GitHub lists at most ${COMPARE_FILES_CAP} `
        + "files per compare; check the pull request's file list");
    }
    return {
      sha: commit.sha, url: commit.url,
      parents: written.parents.map((x) => x.sha), treeSha: written.tree.sha,
      base: baseLabel, pullRequest: pr.number, droppedPaths: dropped,
      ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
    };
  }

  async repoVisibility(ref: RepoRef, actor: Author): Promise<RepoVisibility> {
    const r = await this.gh<{ private?: boolean; visibility?: string }>(
      "GET", this.repoPath(ref), actor.name);
    // "public" only when the payload AFFIRMS world-readability: private must
    // be exactly false, and any `visibility` field (GHES adds "internal")
    // must be exactly "public" when present. Anything else — including a
    // malformed payload — proves nothing and reads as private.
    return r.private === false && (r.visibility === undefined || r.visibility === "public")
      ? "public" : "private";
  }
}
