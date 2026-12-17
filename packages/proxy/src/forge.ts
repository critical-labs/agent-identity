import type {
  BlobResult, BlobSpec, CommentResult, CommitBaseResult, CommitBaseSpec,
  CommitChangesSpec, CommitResult, CommitSpec,
  ForgeProvisionResult, ForkResult, IssueResult, IssueSpec, IssueUpdateSpec,
  MergeBaseCheckResult, MergeBaseCheckSpec, MergeBaseResult, MergeBaseSpec, PrResult, PrSpec, PrUpdateSpec,
  RepoInfo, RepoRef, RepoVisibility, SyncResult,
} from "@agent-identity/shared";

/** The acting identity: name is the agentId, email its mailbox address.
 *  Constructed by the core from the authenticated agent record only. */
export interface Author {
  name: string;
  email: string;
}

export type ForgeErrorKind =
  | "merge_incomplete"
  | "not_found" | "forbidden" | "non_fast_forward" | "rate_limited"
  | "upstream_auth" | "invalid" | "not_provisioned" | "fork_diverged"
  | "base_not_found" | "base_conflict";

const STATUS: Record<ForgeErrorKind, number> = {
  // A merge (#156) that would drop pull-request changes the caller neither
  // sent nor listed as resolved, or whose check was cut short. Nothing was
  // written; the remedy is in the caller's request, so a conflict.
  merge_incomplete: 409,
  not_found: 404,
  forbidden: 403,
  non_fast_forward: 409,
  rate_limited: 429,
  upstream_auth: 502,
  invalid: 400,
  not_provisioned: 403,
  // A fork branch that is ahead of its upstream — by any commit, conflicting
  // or not — cannot be synced without a merge the proxy refuses to make for
  // the agent; the agent's remedy is a fresh branch, so this is a conflict,
  // not a bad request.
  fork_diverged: 409,
  // A pinned commit base (#137) the fork cannot see: the fork is behind its
  // upstream, and forge_sync is the remedy. 409 (state), not 404, so a client
  // can tell it apart from a proxy that has no such route.
  base_not_found: 409,
  // A pinned base that has diverged from (or is unrelated to) the existing
  // branch: committing would silently revert work. Remedy: a new branch.
  base_conflict: 409,
};

export const statusFor = (kind: ForgeErrorKind): number => STATUS[kind];

export class ForgeError extends Error {
  constructor(
    public readonly kind: ForgeErrorKind,
    message: string,
    public readonly upstream?: number,
  ) {
    super(message);
  }
}

/** The hexagon's outbound port. Every operation executes AS an identity:
 *  actor is supplied by the core from the authenticated record — adapters
 *  must never accept caller-controlled authorship, and per-identity
 *  adapters (gitlab) resolve the actor's own credential from actor.name. */
export interface Forge {
  getRepo(ref: RepoRef, actor: Author): Promise<RepoInfo>;
  createCommit(ref: RepoRef, spec: CommitSpec, actor: Author): Promise<CommitResult>;
  /** Upload one file's bytes as a blob and return its sha (#118). Streaming
   *  path: the caller uploads each file separately so no single request
   *  carries the whole change. Policy-gated identically to a commit — a
   *  rejected target must create NOTHING. GitLab carries content inline in
   *  the commit and rejects this as unsupported. */
  putBlob(ref: RepoRef, spec: BlobSpec, actor: Author): Promise<BlobResult>;
  /** Size-agnostic commit (#118): a tree/actions-based commit over a set of
   *  changes (pre-uploaded blobs, inline content, or deletions). Authorship
   *  is FORCED to the actor exactly as createCommit; branch auto-create and
   *  the fork-namespace pin are unchanged. */
  commitChanges(ref: RepoRef, spec: CommitChangesSpec, actor: Author): Promise<CommitResult>;
  /** Read-only preflight for a pinned base (#137): the parent a commit to
   *  `spec.branch` with `spec.baseSha` would get, or the same refusal
   *  (base_not_found / base_conflict) the commit would raise. Writes nothing,
   *  so a client can run it before uploading any blob. */
  commitBase(ref: RepoRef, spec: CommitBaseSpec, actor: Author): Promise<CommitBaseResult>;
  openPullRequest(ref: RepoRef, spec: PrSpec, actor: Author): Promise<PrResult>;
  /** Edit the title and/or body of PR/MR `number` on `ref`. Author-only by
   *  construction: the adapter reads the PR first and refuses, with
   *  ForgeError("forbidden"), one that the acting credential's own account
   *  did not open — on GitHub that is the shared bot account, so any
   *  identity may edit any bot-opened PR (the ledger records which one did);
   *  on GitLab it is the identity's own service account. A body edit keeps
   *  every attribution footer the old body carried and appends
   *  `attribution` (see pr-footers.ts), so the agent can never remove or
   *  forge provenance. A title-only edit leaves the body untouched. */
  updatePullRequest(
    ref: RepoRef, number: number, spec: PrUpdateSpec, attribution: string, actor: Author,
  ): Promise<PrResult>;
  /** Open an issue on `ref` — the SOURCE repo (#144). `spec.body` already
   *  carries the proxy's attribution footer. Labels are validated against the
   *  repo's existing labels BEFORE the write and sent in the repo's own
   *  spelling; an unknown one is ForgeError("invalid") and nothing is
   *  written. The proxy never creates a label. Assignees and milestone are
   *  passed to the forge, which may refuse them. */
  openIssue(ref: RepoRef, spec: IssueSpec, actor: Author): Promise<IssueResult>;
  /** Edit title / body / labels / state of issue `number`. Author-only, as
   *  updatePullRequest: the adapter reads the issue first and refuses, with
   *  ForgeError("forbidden") and before any write, one that the acting
   *  credential's own account did not open. A body edit carries the old
   *  footers forward and appends `attribution` (pr-footers.ts). Labels are
   *  validated exactly as in openIssue; a list REPLACES the issue's labels. */
  updateIssue(
    ref: RepoRef, number: number, spec: IssueUpdateSpec, attribution: string, actor: Author,
  ): Promise<IssueResult>;
  comment(ref: RepoRef, issue: number, body: string, actor: Author): Promise<CommentResult>;
  fork(ref: RepoRef, actor: Author): Promise<ForkResult>;
  /** Bring one branch of the identity's FORK level with the same branch on
   *  its upstream, using the credential the proxy already holds. Exists
   *  because GitHub never syncs a fork on its own, and a private upstream
   *  cannot even be read by a fork-scoped token the operator might hand an
   *  agent — so without this the operator is the only one who can give a PR
   *  a fresh base. `ref` names the fork, never the source; it is a write to
   *  the fork and is fork-namespace-pinned by the proxy policy exactly like a
   *  commit. A sync only ever fast-forwards: a branch that is merely behind
   *  moves to the upstream head, one already level is a no-op ("none"), and
   *  one that is ahead of upstream by any commit — conflicting or not — is
   *  refused with ForgeError("fork_diverged") BEFORE the forge is asked,
   *  because the forge's own sync would otherwise create a merge commit under
   *  the shared fork account, outside the authored-and-signed commit path.
   *  The agent starts a new branch instead. */
  syncFork(ref: RepoRef, branch: string, actor: Author): Promise<SyncResult>;
  /** Bring a PR branch of the identity's FORK up to date with its base by
   *  ONE two-parent merge commit (#156). `ref` names the fork; the proxy
   *  policy pins it exactly like a commit. Both parents are derived by the
   *  adapter (branch head; head of the open PR's base branch on the fork's
   *  parent), never taken from the caller, whose `baseSha`/`headSha` only
   *  pin what it merged against. Every refusal comes before the first write;
   *  the commit goes through the same authored-and-signed path as a commit,
   *  and the ref update is never forced. Adapters that cannot do this refuse
   *  with ForgeError("invalid") before any call. */
  mergeBase(ref: RepoRef, spec: MergeBaseSpec, actor: Author): Promise<MergeBaseResult>;
  /** The read-only dry run of mergeBase (#156): every read and refusal of
   *  the write, from the changed paths only, so a client runs it before
   *  uploading any blob. Writes nothing. */
  mergeBaseCheck(ref: RepoRef, spec: MergeBaseCheckSpec, actor: Author): Promise<MergeBaseCheckResult>;
  /** The repo's ACTUAL visibility on the forge right now. Adapters answer
   *  "public" ONLY for a world-readable repo; private, internal, and
   *  malformed upstream payloads all collapse to "private". The proxy uses
   *  this to stamp attested forge events — the public fleet tier shows a
   *  forge event only when that stamp is exactly "public", so a name
   *  allowlist (owner/*) can never publish a private repo. */
  repoVisibility(ref: RepoRef, actor: Author): Promise<RepoVisibility>;
}

/** Signs the commit object the proxy constructs so the forge reports the
 *  commit `verified` (issue #120). The committer identity is stamped on the
 *  commit (the signing bot, whose public key is registered as a signing key on
 *  its forge account); the author stays the acting agent. */
export interface CommitSigner {
  committer: Author;
  /** SSH-sign the canonical git commit object, returning the armored
   *  "-----BEGIN SSH SIGNATURE-----" blob for the commit API's signature
   *  field. Synchronous: signing is a pure crypto operation over the bytes. */
  sign(canonicalCommitObject: Buffer): string;
}

export interface CredentialStore {
  /** Per-identity parameter first, shared fallback; throws
   *  ForgeError("not_provisioned") when neither exists. Used for every
   *  non-commit call (fork, PR-open, comment, repo reads). */
  resolve(service: string, agentId: string): Promise<string>;
  /** Token for the COMMIT write path. For github, mints a GitHub App
   *  installation token when the app is configured (a revocable, per-installation
   *  auth for the commit-API calls — issue #121); a fully-absent app config
   *  falls back to resolve() (the PAT), and a partially-configured app FAILS
   *  CLOSED. Other services fall back to resolve(). This is AUTH only —
   *  signing (verified=true) is a separate concern, see resolveCommitSigner. */
  resolveCommitToken(service: string, agentId: string): Promise<string>;
  /** The commit signer when SSH commit signing is configured for the service
   *  (the forge then reports the commit `verified` — issue #120), or undefined
   *  when it is not (unsigned, as before). For github, reads the ed25519
   *  signing key + committer identity from the store; FAILS CLOSED (throws)
   *  when the key is present but the committer identity is not, so a half-set
   *  signer can never silently emit an unverifiable commit. Non-signing
   *  services (gitlab) return undefined. */
  resolveCommitSigner(service: string, agentId: string): Promise<CommitSigner | undefined>;
}

export interface Provisioner {
  provision(actor: Author): Promise<ForgeProvisionResult>;
}
