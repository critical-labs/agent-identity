export interface AgentIdentity {
  agentId: string;        // numeric string, e.g. "482913"
  address: string;        // "482913@mail.example.com"
}

export type AuthVerdictStatus = "PASS" | "FAIL" | "GRAY" | "PROCESSING_FAILED";

// SES receipt verdicts captured at ingest. Records stored before capture
// lack the field entirely — every reader must tolerate undefined.
export interface EmailAuthVerdicts {
  spf?: AuthVerdictStatus;
  dkim?: AuthVerdictStatus;
  dmarc?: AuthVerdictStatus;
  spam?: AuthVerdictStatus;
  virus?: AuthVerdictStatus;
}

export interface EmailSummary {
  id: string;             // ULID
  from: string;
  subject: string;
  receivedAt: string;     // ISO
  auth?: EmailAuthVerdicts;
  // Sender domain was not on the ingest allowlist. Records stored before the
  // allowlist (field absent) are grandfathered as solicited.
  unsolicited?: boolean;
  // Set by ingest when this email's In-Reply-To/References resolve to an
  // outbound message THIS agent sent (operator contact channel). Absent on
  // all other mail.
  replyToOutboundId?: string;
}

// --- operator contact channel (outbound) ---
export const OUTBOUND_SUBJECT_MAX = 150;
export const OUTBOUND_BODY_MAX = 20_000;
export const OUTBOUND_SESSION_NAME_MAX = 60;

export type OutboundMode = "notify" | "ask";

export interface OutboundResult {
  id: string;        // outbound ULID
  to: string;        // contact slug — never an address
  mode: OutboundMode;
}

export interface EmailFull extends EmailSummary {
  text: string;
  html?: string;
  links: string[];
}

export interface RegisterResponse extends AgentIdentity {
  // Capabilities on the record after registration — birth grants applied by
  // the deployment's AUTO_CAPABILITIES policy, or the existing set on an
  // idempotent re-register. Absent on servers predating the field.
  capabilities?: string[];
}

// --- forge proxy DTOs (see docs/forge-access.md; history: docs/internal/specs/) ---

export interface RepoRef {
  owner: string;
  name: string;
}

/** A regular file's git mode: the only modes forge commits write (#157).
 *  Symlinks (120000) and submodules (160000) are refused, never written. */
export type FileMode = "100644" | "100755";

export interface ForgeFile {
  path: string;
  content: string;
  /** Omitted: the path's current mode on the branch, else 100644 (#157). */
  mode?: FileMode;
}

export interface CommitSpec {
  branch: string;
  message: string;
  files: ForgeFile[];
  /** Pin the commit's parent (#137): a full commit SHA the change was made
   *  against. A missing branch is created at exactly this SHA; an existing
   *  branch is committed on only when the base is related to it (see
   *  docs/forge-access.md). Absent: the branch head, or a missing branch is
   *  created from the repo's default-branch head, as before. */
  baseSha?: string;
}

/** A single change in a size-agnostic (tree/actions-based) commit (#118).
 *  Content never routes through the model as a whole file: the MCP server
 *  reads bytes from disk, so an add/modify is delivered either as a
 *  pre-uploaded blob (GitHub `blobSha`) or as inline `content`.
 *  Field semantics are service-scoped because the commit route is
 *  per-service: GitHub reads `content` as UTF-8 tree content (the small
 *  model-supplied inline case) and streams disk files through `blobSha`;
 *  GitLab always receives `content` base64-encoded (its commits API carries
 *  content inline) and never `blobSha`. */
export type CommitChange =
  | { path: string; blobSha: string; mode?: FileMode }
  | { path: string; content: string; mode?: FileMode }
  | { path: string; deleted: true };

export interface CommitChangesSpec {
  branch: string;
  message: string;
  changes: CommitChange[];
  /** Pin the commit's parent (#137): a full commit SHA the change was made
   *  against. A missing branch is created at exactly this SHA; an existing
   *  branch is committed on only when the base is related to it (see
   *  docs/forge-access.md). Absent: the branch head, or a missing branch is
   *  created from the repo's default-branch head, as before. */
  baseSha?: string;
}

/** Payload for the blob-upload port (#118): one file's bytes, base64. */
export interface BlobSpec {
  contentBase64: string;
}

export interface BlobResult {
  sha: string;
}

export interface PrSpec {
  head: string;
  base: string;
  title: string;
  body: string;
}

/** A repo's ACTUAL visibility on the forge, as read at attestation time.
 *  Deliberately binary: anything that is not world-readable ("private",
 *  GitLab "internal", GHES "internal", unknown) collapses to "private" —
 *  the public fleet tier publishes a forge event only when the proxy
 *  stamped detail.visibility === "public". */
export type RepoVisibility = "public" | "private";

export interface RepoInfo {
  defaultBranch: string;
  headSha: string;
}

/** One path whose mode the commit changed (#157); `from` is null for a new path. */
export interface ModeChange {
  path: string;
  from: FileMode | null;
  to: FileMode;
}

export interface CommitResult {
  sha: string;
  url: string;
  /** The parent the commit was actually built on (#137). Absent from
   *  proxies predating the field: a caller that pinned a base must treat a
   *  missing value as unconfirmed, never as success. */
  parentSha?: string;
  /** The commit's tree SHA (#137). Absent on GitLab (its API exposes no
   *  tree id) and from proxies predating the field. */
  treeSha?: string;
  /** Set when a pinned base was ahead of the existing branch (#137): the
   *  branch's previous head. The branch was fast-forwarded onto the base, so
   *  it (and any open PR on it) now also holds the commits in between. */
  fastForwardedFrom?: string;
  /** Every path whose mode changed, new 100755 paths included. A proxy that
   *  understands modes always sets it (possibly empty); its absence means the
   *  proxy predates #157 and wrote every file as 100644. */
  modeChanges?: ModeChange[];
}

/** Where a commit with a pinned base would be parented (#137): the
 *  read-only preflight a client runs before uploading anything. */
export interface CommitBaseSpec {
  branch: string;
  baseSha: string;
}

export interface CommitBaseResult {
  parentSha: string;
  branchExists: boolean;
  /** The branch head the commit would fast-forward from (see CommitResult). */
  fastForwardedFrom?: string;
}

/** An edit to a PR/MR the acting account opened. At least one field is
 *  required; a field left out is left alone on the forge. The proxy carries
 *  the attribution footers forward itself (the agent never writes them). */
export interface PrUpdateSpec {
  title?: string;
  body?: string;
}

/** A new issue on a SOURCE repo (#144). Labels, assignees and milestone
 *  must already exist on the forge: the proxy validates labels against the
 *  repo's own list and never creates one. `milestone` is the number the forge
 *  shows (GitHub milestone number, GitLab project milestone iid). The body is
 *  sent WITHOUT an attribution footer — the proxy appends it. */
export interface IssueSpec {
  title: string;
  body: string;
  labels?: string[];
  assignees?: string[];
  milestone?: number;
}

/** An edit to an issue the acting account opened. At least one field is
 *  required; a field left out is left alone. `labels` REPLACES the issue's
 *  label set (an empty list clears it). */
export interface IssueUpdateSpec {
  title?: string;
  body?: string;
  labels?: string[];
  state?: "open" | "closed";
}

export interface IssueResult {
  number: number;
  url: string;
  state: "open" | "closed";
  /** The labels the issue carries after the write, as the forge reports them. */
  labels: string[];
  /** Set when the forge accepted the write but silently dropped requested
   *  labels or assignees (GitHub does this when the account lacks triage
   *  access on the repo). */
  warning?: string;
}

export interface PrResult {
  number: number;
  url: string;
}

export interface CommentResult {
  id: number;
  url: string;
}

export interface ForgeProvisionResult {
  username: string;
  email: string;
}

export interface ForkResult {
  owner: string;
  repo: string;
  defaultBranch: string;
}

/** Outcome of syncing a fork branch from its upstream (forge_sync). GitHub
 *  never keeps a fork level with its upstream on its own, so the proxy —
 *  which holds the fork-account credential — does it on request. mergeType
 *  is the forge's own verdict: "fast-forward" (the fork branch moved) or
 *  "none" (already level). "merge" means the forge created a merge commit
 *  under the fork account; the proxy refuses any branch that is ahead of
 *  upstream before asking the forge (fork_diverged), so "merge" is only ever
 *  the trace of a race and is kept in the type so the ledger records it
 *  rather than hides it. baseBranch is the upstream ref the fork was synced
 *  from, as the forge names it (GitHub: "<upstream-owner>:<branch>"). */
export interface SyncResult {
  mergeType: "fast-forward" | "merge" | "none";
  baseBranch: string;
  message: string;
}

/** Bring a pull request branch on the agent's FORK up to date with its base
 *  by a real two-parent merge commit (forge_merge_base, #156). The proxy
 *  derives both parents itself: the first is the branch's current head on
 *  the fork, the second the current head of the base branch of the open PR
 *  from this branch on the fork's parent repo. The caller only pins what it
 *  merged against, and is refused when either moved. `changes` are the
 *  caller's resolved files relative to `baseSha` (the same change items
 *  commitChanges takes); the tree is the base head's tree plus them. */
export interface MergeBaseSpec {
  branch: string;
  /** The base head the caller merged against; must equal the current head. */
  baseSha: string;
  changes: CommitChange[];
  /** The branch head the caller merged against; refused when it moved. */
  headSha?: string;
  /** The PR's base branch name, only needed when several open PRs leave
   *  this branch. */
  base?: string;
  /** Must not carry `Resolved-by-hand:` lines itself; use `resolved`. */
  message?: string;
  /** Paths resolved by hand; recorded as `Resolved-by-hand:` trailers. A PR
   *  change the merge does not carry must be listed here or it is refused. */
  resolved?: string[];
  /** Write even when GitHub's 300-file compare cap cut the dropped-change
   *  check short. Without it such a merge is refused. */
  allowPartialCheck?: boolean;
}

/** The read-only dry run of a merge (#156): the same spec with the changed
 *  paths only, no content. Run before any blob upload, so a refusal leaves
 *  nothing behind on the fork. */
export type MergeBaseCheckSpec = Omit<MergeBaseSpec, "changes"> & {
  paths: string[];
  /** Those of `paths` that the merge deletes: they need no mode check. */
  deleted?: string[];
};

export interface MergeBaseCheckResult {
  /** [branch head, base head]: the parents the merge would get. */
  parents: string[];
  /** "<owner>/<repo>:<branch>" of the base. */
  base: string;
  pullRequest: number;
  /** True when a compare hit GitHub's 300-file cap (only with allowPartialCheck). */
  partialCheck: boolean;
}

export interface MergeBaseResult {
  sha: string;
  url: string;
  /** [branch head, base head], in that order, as the forge recorded them. */
  parents: string[];
  treeSha: string;
  /** The base the branch was brought up to date with: "<owner>/<repo>:<branch>". */
  base: string;
  /** The open pull request whose base was merged. */
  pullRequest: number;
  /** True when the dropped-change check was cut short by the compare cap
   *  and the caller allowed it; false when every changed file was checked. */
  partialCheck: boolean;
  warning?: string;
}
