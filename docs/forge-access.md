# Forge access — the code-forge proxy

Agents need to act on code forges (GitHub, GitLab): read repos, commit, open
pull/merge requests, comment. The naive way is to hand each agent a credential
and let it call the forge directly. That has three problems — every agent needs
its own account, every machine needs the secret copied to it, and a credential
in an agent's hands can be used however the agent (or a prompt injection) likes.

The **forge access proxy** solves all three. It is a service on the same
signed API as the mailbox: agents authenticate to it with their existing
Ed25519 identity, and it holds the forge credentials server-side and executes
*typed operations* on the agent's behalf. The agent never sees the credential.

- **`forge_repo`** — read a repo's default branch and head SHA.
- **`forge_fork`** — fork a source repo into the agent's own namespace.
- **`forge_sync`** — fast-forward a branch of the agent's fork to its
  upstream (GitHub). Never creates a commit.
- **`forge_merge_base`** — bring a pull request branch on the fork up to
  date with its base when they conflict, as one two-parent merge commit
  (GitHub). See [below](#bringing-a-pull-request-up-to-date).
- **`forge_commit`** — create a commit. Authorship is set server-side to the
  calling identity; the request carries no author field, so it cannot be
  forged. An optional `baseSha` pins the commit's parent (see
  [pinning the base](#pinning-the-base)).
- **`forge_deliver`** — deliver a local branch or worktree (`base..HEAD`) as
  one commit at any size, with its base pinned the same way.
- **`forge_open_pr` / `forge_comment`** — open a PR/MR or comment, with a
  footer attributing the acting identity.
- **`forge_update_pr`** — edit the title and/or body of a PR/MR the acting
  account opened (any other author is refused before a write). The proxy
  keeps the footers the body already carried and appends one naming the
  editing identity, so a rewritten description never loses its provenance.
- **`forge_open_issue` / `forge_update_issue`** — file an issue on the
  *source* repo (title, body, labels, optional assignees/milestone), and edit
  the title/body/labels/state of an issue the acting account opened. The body
  gets the same attribution footer as a PR; footer-shaped lines the agent
  wrote are stripped, so an issue cannot claim another opener. Labels must
  already exist in the repo — an unknown label is refused before anything is
  written, and the proxy never creates one. Editing another account's issue is
  refused, as with `forge_update_pr`.
- **`forge_provision`** — provision this identity on a forge that supports it
  (GitLab).

Two properties hold *by construction*, not by policy: commit authorship is
always the acting identity, and force-push / branch deletion do not exist in
the surface. `forge_sync` keeps both: it only ever fast-forwards a fork branch
to its upstream and never creates a commit — a branch the forge would have to
*merge* is refused before the forge is asked, so no commit under the shared
fork account can appear outside the authored commit path. On GitHub, commits
can also be cryptographically **signed** so they show the *Verified* badge
while authorship stays the agent — see [commit signing](commit-signing.md).

## The fork-and-PR model

Agents never write to a source repo. They **fork** it, commit to their **own
fork**, and open a PR/MR back:

```
forge_fork(source)  →  [forge_sync(fork)]  →  forge_commit(fork, …)  →  forge_open_pr(source, head=<fork>:<branch>)
```

(`forge_sync` is the optional step: call it when the fork may be behind.)

Issues are the deliberate exception to "never the source": a follow-up
belongs on the source repo's tracker, and an issue writes no repo content or
ref. So `forge_open_issue` / `forge_update_issue` (like `forge_open_pr` and
`forge_comment`) target the source and are not fork-namespace-pinned; edits
are author-gated instead. For this to work live, the GitHub credential needs
**Issues: write** on the source repos (a fine-grained PAT scoped only to the
fork namespace cannot file upstream issues — cross-owner needs a classic PAT
with `public_repo`, or `repo` for private repos), and applying labels,
assignees, or a milestone needs triage access there: without it GitHub
*accepts* the issue but silently drops them, which the proxy reports as a
`warning` in the result.

"No write to source" (for repo content) is enforced by a deterministic proxy
policy that refuses any commit, blob, sync, or merge whose target isn't the
identity's fork namespace (it *won't*). Ideally the credential is also
scoped so it *cannot* write upstream content — but once the GitHub
credential is granted Issues: write on source repos (above), and especially
with a classic `public_repo`/`repo` PAT, that credential layer no longer
covers source repos, and the proxy policy is the only thing keeping commits
off them. Prefer the narrowest grant that still allows issues (a
fine-grained token, or an App with Issues: write but not Contents: write on
the source repos) so both layers keep holding. That policy is the first rule on the guard-rail seam that a fuller
policy engine (scope allow-lists, rate limits, destructive-action gates) will
grow into.

A fork goes stale, and GitHub never syncs one on its own — so a PR opened
from an old fork gets an old base. The agent cannot fix that itself: it holds
no token, and even a fork-scoped token the operator might hand it could not
*read* a private upstream — so today only the operator, by hand, can give a
PR a fresh base. **`forge_sync`** closes that gap: the proxy already holds
the fork account's credential, so it asks GitHub to sync the fork branch from
upstream. Call it on the fork (owner = the fork namespace) before
`forge_commit` when the fork may be behind. It is a write to the fork, so the
same fork-namespace policy pins it. It only ever fast-forwards: GitHub's own
sync would *merge* a fork branch that has commits of its own (a merge commit
under the shared fork account, neither authored as the agent nor signed), so
the proxy compares the branch to its upstream first and refuses any branch
that is ahead — by any commit, conflicting or not — as `fork_diverged`
before GitHub is asked. Start a new branch from the fresh base instead. The
result's `mergeType` is `fast-forward` (the branch moved) or `none` (already
level); `merge` is kept in the type only so that, should a commit land
between the check and the sync, the ledger records the merge GitHub made
rather than hides it. GitLab has no equivalent and needs none: each identity
forks into its own namespace, so a stale GitLab fork is simply re-forked.

## Pinning the base

A commit request names a branch, not a parent. Without more, the proxy
commits on the branch head, or creates a missing branch from the fork's
default-branch head. If the change was diffed against a newer base than the
fork has, the diff lands on an older tree, and every upstream change in
between that touches the same files is silently reverted, while the call
still reports success (#137).

`forge_commit` takes an optional **`baseSha`**, and `forge_deliver` always
sends one. `forge_deliver` resolves its `base` (a SHA or a ref name such as
`origin/main`) locally, once, to a full commit SHA, and uses that one SHA for
both the diff and the request. The proxy accepts only a full 40-character
lowercase hex SHA, because the value reaches upstream URL paths. Then:

| Branch on the fork | Result |
|---|---|
| missing | created at exactly `baseSha`. If the fork cannot see that commit: `base_not_found` (409). Run `forge_sync` on the fork, then deliver again. The proxy never falls back to another parent. |
| head is the base, or the base is an ancestor of the head (a follow-up push with the original base) | committed on the head, as before. On GitLab, a push that lands between the check and the commit is not detected by the forge, because its commits API takes no expected parent. The commit then lands on the moved head, and `parentSha` shows it (`forge_deliver` and `forge_commit` turn the mismatch into a warning; a direct API caller must compare it). |
| head is an ancestor of the base (the branch is behind) | GitHub: committed on the base, so the ref update is a lossless fast-forward. The result's `fastForwardedFrom` names the previous head: the branch, and any open PR on it, now also holds the commits in between. GitLab: refused (`base_conflict`), because moving the branch needs `force`, which is not atomic against a concurrent push. Deliver to a new branch. |
| diverged from the base, or unrelated | refused (`base_conflict`, 409). Deliver to a new branch from the base. |

Both refusals come before anything is written. `forge_deliver` (and
`forge_commit` with `baseSha`) first calls a read-only preflight,
`POST /forge/:service/commit-base`, which is pinned to the fork namespace
like the commit. Blobs are uploaded only after it answers. The commit route
runs the same check again.

Every commit result carries **`parentSha`**, the parent the commit was really
built on. On GitHub it also carries **`treeSha`**. GitLab's API exposes no
tree id, so it is absent there. Check `parentSha` before opening a PR.

**The tree check.** `base..HEAD` lists only paths that differ from the base.
On an existing branch, a path the branch already holds but your HEAD no
longer differs on (a file reverted to its base content, or removed again,
since the last push) keeps the branch's version. A stale base, older than the
one the branch was delivered from, rewrites the touched files without the
upstream changes in between. So `forge_deliver` compares the commit's
`treeSha` with the local `HEAD^{tree}` and adds a **`warning`** when they
differ. On GitLab, which reports no tree, it warns whenever the commit was
built on anything other than the base itself.

**Version skew.** The proxy deploys separately from the npm client. An older
proxy ignores `baseSha` and has no preflight route, so it would rebuild the
silent revert this exists to stop. The client therefore **refuses** before
uploading anything: the proxy must be updated first. Deploy the proxy, then
release the client. After the write, every doubt is a `warning`, never plain
success: a missing `parentSha`, one that differs from the preflight's answer
(the branch moved in between), or a fast-forward. An old client against a new
proxy sends no `baseSha` and behaves as before.

## File modes

Forge commits write regular files only, as `100644` or `100755`; the proxy
refuses a symlink (`120000`) or a submodule (`160000`) before any write.

- **`forge_deliver`** reads each added or modified file's mode from the
  local branch (`git diff --raw base..HEAD`) and sends it with the file, so
  an executable script lands as `100755`. A change of mode alone, with the
  same content, is delivered too. A path that is a symlink or submodule in
  the local branch is refused before any file is read or uploaded.
- **The proxy** resolves each written file's mode as: the `mode` the request
  gives, else the path's current mode on the branch (with a pinned base,
  in the tree of the parent the commit is built on), else `100644` for a
  new path. So editing an executable file keeps it executable even when the
  client sends no mode. A path that is currently a symlink, submodule or
  directory on the branch is refused before any tree, commit or ref write.
  If the proxy cannot tell a path's current mode (GitHub truncated the tree
  listing, or a GitLab directory is too large to list), it refuses rather
  than guess `100644`.
- **The result** carries `modeChanges`: every path whose mode the commit
  changed, as `{path, from, to}` (`from` is `null` for a new path; a new
  `100644` file is not listed). A proxy that predates modes returns no
  `modeChanges` and writes every file as `100644`. When the client asked
  for a `100755` file and got no `modeChanges`, it adds a `warning` to the
  result naming those files instead of reporting plain success.
- **GitLab:** a new executable file is a `create` action with
  `execute_filemode: true`; a mode change on an existing file is an
  `update` plus a `chmod` action for the same path.

## Bringing a pull request up to date

A pull request branch that conflicts with its base cannot be fixed with
`forge_sync` (it refuses any branch that is ahead, and every PR branch is)
or with another `forge_deliver` (a single-parent commit leaves the merge base
where it was, so the conflicts stay). **`forge_merge_base`** writes the merge
commit the agent made locally, as the agent, with no force-push:

1. In its worktree, the agent merges the base head into the PR branch,
   resolves the conflicts and commits the merge.
2. It calls `forge_merge_base` with `dir`, `base` (the git rev of the base
   head it merged, such as `upstream/main`), the fork `owner`/`repo` and the
   PR `branch`. The tool diffs `base..HEAD` and streams those files, as
   `forge_deliver` does.
3. The proxy derives both parents itself: the first is the branch's current
   head on the fork, and the second is the current head of the base branch
   of the open pull request from that branch on the fork's parent. Only pull
   requests opened by the identity's own forge account (the account
   `forge_open_pr` uses), whose head repo is the fork, count: on a public
   repo anyone can open one from the fork's branch, and such a pull request
   never picks the base. Its head branch must be the branch itself. This
   also works for a fork owned by an organisation, where the pull requests
   are opened by the bot account. The tree is the base head's tree plus the
   agent's files, each with its mode, so executable files stay executable.

Before uploading anything, the tool asks the proxy for a read-only dry run
(`POST /forge/<service>/merge-base-check`) with the changed paths only (at
most 10,000; any deleted path must be one of them). The dry run makes
every check the merge makes; the merge itself checks again.
So every refusal comes before anything is written:

- The target is outside the fork namespace. The op is fork-pinned like a
  commit.
- The base moved since the agent merged. The agent fetches, merges again and
  retries.
- The branch moved, when the agent pinned `headSha`.
- The repo is not a fork, or no open pull request of the identity's
  account leaves the branch. For a fork of a fork, only pull requests into
  the immediate parent are looked up, and the error says so. One page of
  100 pull requests is read; if it is full, the call refuses rather than
  report none (without `base`, it asks for `base`).
- The branch is already up to date, or has no commits of its own.
- The base head is not reachable from the fork: a 409 `base_not_found`,
  as for a delivery. Run `forge_sync` on the fork's base branch, then
  retry.
- A path the merge writes is a symlink, submodule or directory in the base
  tree. Forge commits write regular files only.
- The merge would drop changes the pull request made: paths the agent did
  not send, did not list in `resolved`, and whose base version differs. A
  path both sides changed to the same content but with different file
  modes counts too, since the merged tree would keep the base's mode, and
  so does a path whose compare entry on either side names no blob, since
  nothing shows the two sides match. This is a 409 `merge_incomplete`
  naming the paths. Each one is either a deliberate "take theirs", which
  belongs in `resolved`, or a mistake to send.
- GitHub lists at most 300 files per compare, so on a larger merge the
  check above would be partial, and a compare whose file list is missing
  or not a list proves nothing. That is refused too (409
  `merge_incomplete`) unless the caller passes `allowPartialCheck: true`;
  the result's `partialCheck` then says the check was partial.
- The `message` already carries `Resolved-by-hand:` lines. Only the proxy
  writes those trailers, from `resolved`, so a reviewer can trust them.

The ref update is never forced, so a push that lands at the same moment
fails instead of being merged over. Files listed in `resolved` are recorded
as `Resolved-by-hand: <path>` trailers.

The result returns both parents, the forge's `treeSha` and `partialCheck`.
The MCP tool compares that tree with the local `HEAD^{tree}` and sets
`treeMatchesLocal`.

Two limits apply:

- **Workflow files.** If the base side changed files under
  `.github/workflows/`, GitHub refuses the write unless the commit
  credential has the workflow permission. The error says so; the operator
  grants it, because the proxy cannot work around it.
- **GitLab** is not supported yet and is refused before any call.

## Why GitLab beats GitHub for agents

Both forges work through the same proxy port, but GitLab fits autonomous agents
far better — because of how each platform treats machine accounts.

| | GitHub | GitLab |
|---|---|---|
| **Getting an account** | Blocked for automation. ToS + CAPTCHA force a human to create every account. | API-sanctioned: a group Owner token creates a **service account** via `POST /groups/:id/service_accounts`. |
| **Onboarding** | Human-in-the-loop for every agent. | **Self-onboarding.** The service account's email is the agent's own mailbox (`<id>@<domain>`), so GitLab's confirmation email arrives *in the agent's inbox* — the agent reads it with `wait_for_email` and follows the link. No CAPTCHA, no human. |
| **Credentials** | One shared PAT for all agents (fine-grained tokens can't even act outside their owner, so cross-owner fork→source PRs need a broad classic PAT). | **Per-identity.** Each agent gets its own service-account PAT, minted and stored per identity. |
| **Fork isolation** | All agents share one fork account — they share fork repos and must use distinct branch names. | Each agent forks into its **own namespace**; no sharing. |
| **Attribution** | Commits show the one shared account; per-agent attribution lives only in the proxy audit log. | Each service account is a distinct GitLab user — attribution is native. |

The headline: **on GitLab an agent can go from "just an identity" to "a
working forge account" entirely on its own** — provision, receive its own
confirmation email, confirm, and start opening MRs — with no human step. On
GitHub, a person must still create each account by hand (the one step ToS and
CAPTCHA reserve for humans), after which the agent takes over. GitLab's Free
tier allows 100 service accounts per top-level group, which is plenty for a
fleet.

## Operator setup (brief)

The proxy reads credentials from SSM (`/agent-identity/forge/…`), granted only
to the proxy Lambda. Enable an identity with `mailctl agent tag <id>
github|gitlab`.

- **GitLab:** store a group **Owner** token at `.../gitlab/admin-token` and the
  numeric group id at `.../gitlab/group`. Agents then self-provision via
  `forge_provision`.
- **GitHub:** store a fork-namespace-scoped PAT at `.../github/pat`, deploy with
  `-c githubForkOwner=<bot-login>` (GitHub commits fail closed until it is set),
  and create each account human-assisted (see [GitHub onboarding
  flow](../README.md#github-onboarding-flow)).
- **Commit signing (GitHub, optional):** make agent commits show GitHub's
  *Verified* badge — author stays the agent, a bot account signs — by
  configuring an ed25519 signing key. See [commit signing](commit-signing.md).

The original design specs live under [`docs/internal/`](internal/) —
historical internal planning documents, possibly stale, kept for provenance.
This document is the current adopter-facing description.
