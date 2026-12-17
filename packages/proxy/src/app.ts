import {
  signatureAuth, type AgentRecord, type AgentsRepo, type NoncesRepo,
} from "@agent-identity/api";
import {
  sanitizeAttestedEvent,
  type ActivityEvent, type CommitChange, type ForgeFile, type IssueSpec, type IssueUpdateSpec,
  type MergeBaseCheckSpec, type MergeBaseSpec, type RepoRef, type RepoVisibility,
} from "@agent-identity/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import {
  ForgeError, statusFor, type Author, type Forge, type Provisioner,
} from "./forge.js";
import { evaluate, type ForgeOp, type Policy } from "./policy.js";
import { withProxyFooters } from "./pr-footers.js";
import { gateCommitPaths, type GateDecision } from "./workflow-gate.js";

/** Attested-event sink (the shared data layer's ActivityRepo in production).
 *  The proxy is infrastructure: it observed the forge operation succeed, so
 *  it — and only it — may write these events as class "attested". */
export interface ActivityLedger {
  putEvent(event: ActivityEvent): Promise<unknown>;
}

/** What a route contributes to the attested event; agentId/ts/class are
 *  filled in centrally so no route can mislabel an event's class. */
type Attestation = Pick<ActivityEvent, "type" | "summary" | "detail" | "ref">;

/** The workflow gate (#158) a commit route runs after the policy allowed
 *  the target and before the adapter is reached. */
interface Gate {
  branch: string;
  decide: () => GateDecision | Promise<GateDecision>;
}

export interface ProxyDeps {
  agents: AgentsRepo;
  nonces: NoncesRepo;
  forges: Record<string, Forge>;
  provisioners?: Record<string, Provisioner>;
  policy?: Policy;
  audit?: (line: Record<string, unknown>) => void;
  activity?: ActivityLedger;
}

interface Guarded {
  service: string;
  forge: Forge;
  agent: AgentRecord;
  actor: Author;
}

/** The most paths one merge-base dry run may name: far above any merge a
 *  client sends in practice (GitHub's compare lists at most 300 files), and
 *  low enough to bound the work one request can ask for. */
export const MERGE_CHECK_MAX_PATHS = 10_000;

export function createProxyApp(deps: ProxyDeps): Hono {
  const app = new Hono();
  const audit = deps.audit ?? ((line: Record<string, unknown>) => console.log(JSON.stringify(line)));
  app.use("*", signatureAuth(deps.agents, deps.nonces));

  const guard = (c: Context): Guarded | Response => {
    const agent = c.get("agent") as AgentRecord;
    const service = c.req.param("service");
    const forge = service ? deps.forges[service] : undefined;
    if (!service || !forge) {
      audit({ agentId: agent.agentId, service: service ?? "-", outcome: "rejected", reason: "unknown_service" });
      return c.json({ error: "unknown_service" }, 404);
    }
    if (!(agent.capabilities ?? []).includes(service)) {
      audit({ agentId: agent.agentId, service, outcome: "rejected", reason: "missing_capability" });
      return c.json({
        error: "missing_capability",
        remediation: `ask the operator to run: mailctl agent tag ${agent.agentId} ${service}`,
      }, 403);
    }
    return { service, forge, agent, actor: { name: agent.agentId, email: agent.address } };
  };

  // Fail-closed visibility stamp for attested forge events. The public
  // fleet tier publishes a forge event ONLY when detail.visibility is the
  // exact string "public" (shared/public-fleet.ts): a name allowlist alone
  // cannot know a repo's actual visibility, so the proxy — which holds a
  // live forge credential — asks the forge at attestation time. "public"
  // is stamped only when EVERY named repo reads public; a failed lookup
  // stamps nothing, which keeps the event out of the public tier while
  // preserving it in the keyed ledger.
  const visibilityStamp = async (
    g: Guarded, refs: RepoRef[],
  ): Promise<{ visibility?: RepoVisibility }> => {
    try {
      const all = await Promise.all(refs.map((r) => g.forge.repoVisibility(r, g.actor)));
      return { visibility: all.every((v) => v === "public") ? "public" : "private" };
    } catch {
      return {};
    }
  };

  // `okFields` lets a route add to the success audit line what `op` alone
  // cannot name — a value resolved inside the gated call (a defaulted
  // branch) or an outcome the operator must be able to grep for (a sync's
  // mergeType). The attested event carries these too, but the audit log is
  // what exists when no ledger is configured.
  const run = async <T>(
    c: Context, g: Guarded, op: ForgeOp, call: () => Promise<T>,
    attest?: (result: T) => Attestation | Promise<Attestation>,
    okFields?: (result: T) => Record<string, unknown>,
    gate?: Gate,
  ): Promise<Response> => {
    const base = {
      agentId: g.agent.agentId, service: op.service, op: op.kind,
      owner: op.owner, repo: op.repo,
    };
    const decision = (deps.policy ?? evaluate)(g.agent, op);
    if (!decision.allow) {
      audit({ ...base, outcome: "denied", reason: decision.reason });
      return c.json({ error: "denied", reason: decision.reason }, 403);
    }
    if (gate) {
      const g2 = await gate.decide();
      if (!g2.allow) {
        if (g2.status === 400) {
          audit({ ...base, outcome: "rejected", reason: "invalid_path", branch: gate.branch });
          return c.json({ error: g2.error, reason: g2.reason }, 400);
        }
        audit({
          ...base, outcome: "denied", reason: "workflow_paths",
          branch: gate.branch, workflowPaths: g2.paths,
        });
        return c.json({ error: g2.error, reason: g2.reason, paths: g2.paths }, 403);
      }
    }
    const started = Date.now();
    try {
      const result = await call();
      // `base` is spread LAST: a route's extra fields may add to the line but
      // never relabel who did what (agentId, service, op, owner, repo).
      audit({ ...okFields?.(result), ...base, outcome: "ok", latencyMs: Date.now() - started });
      if (attest && deps.activity) {
        try {
          // Central character/length defense: route attestations embed
          // request strings (branch, repo) that forges accept with arbitrary
          // non-ASCII and unbounded length. Sanitizing here — not per route —
          // means no route can forget it.
          await deps.activity.putEvent(sanitizeAttestedEvent({
            agentId: g.agent.agentId, ts: new Date().toISOString(),
            class: "attested", ...(await attest(result)),
          }));
        } catch (ledgerErr) {
          // The forge operation already succeeded; a ledger outage must
          // never turn that success into a failure. Log and continue.
          audit({
            ...base, outcome: "ledger_write_failed",
            error: (ledgerErr as Error).message,
          });
        }
      }
      return c.json(result as object);
    } catch (err) {
      if (err instanceof ForgeError) {
        audit({
          ...base, outcome: "error", errorKind: err.kind,
          upstreamStatus: err.upstream, latencyMs: Date.now() - started,
        });
        const label = err.kind === "upstream_auth" ? "upstream_credential_invalid" : err.kind;
        // provision runs with the group-owner admin token; its upstream error
        // text is admin-context, so don't echo it to the calling agent.
        const payload = op.kind === "provision"
          ? { error: label }
          : { error: label, detail: err.message };
        return c.json(payload, statusFor(err.kind) as never);
      }
      // Never silently swallow an unexpected failure in a credential proxy.
      audit({ ...base, outcome: "unexpected", latencyMs: Date.now() - started });
      throw err;
    }
  };

  app.get("/forge/:service/repo/:owner/:repo", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const { owner, repo } = c.req.param();
    const op: ForgeOp = { service: g.service, kind: "repo", owner, repo };
    return run(c, g, op, () => g.forge.getRepo({ owner, name: repo }, g.actor));
  });

  // Upper bound on paths one preflight may name (a delivery's file count).
  const MAX_CHECK_PATHS = 10_000;
  const isStr = (v: unknown): v is string => typeof v === "string" && v.length > 0;
  // owner/repo/branch are interpolated into upstream URL paths by adapters,
  // where fetch's WHATWG URL normalization turns ".." into an escape from the
  // policy-pinned fork repo — so names must be single path segments and a
  // branch may contain "/" but never dot segments, "..", "\", or controls.
  const isName = (v: unknown): v is string =>
    isStr(v) && /^[A-Za-z0-9_.-]+$/.test(v) && !/^\.+$/.test(v);
  const isBranch = (v: unknown): v is string =>
    isStr(v) && !v.includes("..") && !/[\\\u0000-\u001f\u007f]/.test(v) &&
    v.split("/").every((s) => s.length > 0 && s !== ".");
  // A pinned commit base (#137) reaches upstream URL paths (compare, commit
  // reads), so it must be exactly a full lowercase hex commit SHA: no ref
  // names, separators, dot segments or escapes. GitLab's start_sha also
  // demands the full 40 characters.
  const isSha = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{40}$/.test(v);
  // A file mode, when given, is a regular file's (#157). Symlinks (120000),
  // submodules (160000) and anything else are refused before any write.
  const isMode = (v: unknown): boolean => v === undefined || v === "100644" || v === "100755";
  const isFiles = (v: unknown): v is ForgeFile[] =>
    Array.isArray(v) && v.length > 0 &&
    v.every((f) => isStr((f as { path?: unknown }).path) &&
      typeof (f as { content?: unknown }).content === "string" &&
      isMode((f as { mode?: unknown }).mode));
  // A change is A/M (a pre-uploaded blobSha OR inline content) or a deletion.
  // File paths ride in the JSON body (tree entries / gitlab actions), never a
  // URL path, so the #94 owner/repo/branch URL hardening does not apply to
  // them; each need only be a non-empty string.
  const isChanges = (v: unknown): boolean =>
    Array.isArray(v) && v.length > 0 &&
    v.every((c) => {
      const o = c as Record<string, unknown>;
      if (!isStr(o.path) || !isMode(o.mode)) return false;
      if (o.deleted === true) return true;
      if (typeof o.blobSha === "string" && o.blobSha.length > 0) return true;
      return typeof o.content === "string";
    });

  app.post("/forge/:service/commit", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isName(b.owner) || !isName(b.repo) || !isBranch(b.branch)
      || !isStr(b.message) || !isFiles(b.files)) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "commit", owner: b.owner, repo: b.repo };
    const repo = `${b.owner}/${b.repo}`;
    const gate: Gate = {
      branch: b.branch,
      decide: () => gateCommitPaths(g.service, b.owner as string, b.repo as string,
        (b.files as ForgeFile[]).map((f) => f.path)),
    };
    return run(c, g, op, () => g.forge.createCommit(
      { owner: b.owner as string, name: b.repo as string },
      {
        branch: b.branch as string, message: b.message as string,
        files: b.files as ForgeFile[],
      },
      g.actor,
    ), async (r) => ({
      type: "forge_commit",
      summary: `committed to ${repo}@${b.branch}`,
      detail: {
        service: g.service, repo, branch: b.branch as string, sha: r.sha,
        ...(await visibilityStamp(g, [{ owner: b.owner as string, name: b.repo as string }])),
      },
      ref: r.url,
    }), undefined, gate);
  });

  // Streaming blob upload (#118), the first write of the size-agnostic commit
  // path. Same signature auth + capability guard as every forge route, and —
  // crucially — the SAME policy gate: op.kind "blob" is fork-namespace-pinned
  // (see policy.ts), so a rejected target creates NOTHING, blobs included.
  app.post("/forge/:service/blob", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isName(b.owner) || !isName(b.repo) || !isStr(b.contentBase64)) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "blob", owner: b.owner, repo: b.repo };
    return run(c, g, op, () => g.forge.putBlob(
      { owner: b.owner as string, name: b.repo as string },
      { contentBase64: b.contentBase64 as string },
      g.actor,
    ));
  });

  // Size-agnostic commit (#118): a set of changes (blob shas, inline content,
  // or deletions) rather than whole-file inline content. Same validation and
  // attestation as /commit; the fork-namespace pin (op.kind "commit") gates it
  // BEFORE any write.
  app.post("/forge/:service/commit-changes", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isName(b.owner) || !isName(b.repo) || !isBranch(b.branch)
      || !isStr(b.message) || !isChanges(b.changes)) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "commit", owner: b.owner, repo: b.repo };
    const repo = `${b.owner}/${b.repo}`;
    const gate: Gate = {
      branch: b.branch,
      decide: () => gateCommitPaths(g.service, b.owner as string, b.repo as string,
        (b.changes as CommitChange[]).map((ch) => ch.path)),
    };
    return run(c, g, op, () => g.forge.commitChanges(
      { owner: b.owner as string, name: b.repo as string },
      {
        branch: b.branch as string, message: b.message as string,
        changes: b.changes as CommitChange[],
      },
      g.actor,
    ), async (r) => ({
      type: "forge_commit",
      summary: `committed to ${repo}@${b.branch}`,
      detail: {
        service: g.service, repo, branch: b.branch as string, sha: r.sha,
        ...(await visibilityStamp(g, [{ owner: b.owner as string, name: b.repo as string }])),
      },
      ref: r.url,
    }), undefined, gate);
  });

  // Read-only preflight (#158): what /commit and /commit-changes would decide
  // about these paths, asked BEFORE the client uploads any blob (a blob
  // carries no path, so the commit route alone would refuse too late to
  // keep the fork free of uploaded objects). Pinned to the fork namespace
  // like a commit, gated identically, and it asks the forge nothing.
  app.post("/forge/:service/commit-paths", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isName(b.owner) || !isName(b.repo) || !isBranch(b.branch)
      || !Array.isArray(b.paths) || b.paths.length === 0 || b.paths.length > MAX_CHECK_PATHS
      || !b.paths.every((p) => typeof p === "string")) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "commit_check", owner: b.owner, repo: b.repo };
    const paths = b.paths as string[];
    let decision: GateDecision | undefined;
    const gate: Gate = {
      branch: b.branch,
      decide: async () => (decision = await gateCommitPaths(g.service, b.owner as string, b.repo as string, paths)),
    };
    return run(c, g, op, async () => ({
      workflowPaths: decision?.allow ? decision.workflowPaths : [],
    }), undefined, () => ({ branch: b.branch }), gate);
  });

  app.post("/forge/:service/pr", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isStr(b.owner) || !isStr(b.repo) || !isStr(b.head)
      || !isStr(b.base) || !isStr(b.title) || typeof b.body !== "string") {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "pr", owner: b.owner, repo: b.repo };
    const footer = `\n\n_opened by agent ${g.agent.agentId} via agent-identity proxy_`;
    const repo = `${b.owner}/${b.repo}`;
    return run(c, g, op, () => g.forge.openPullRequest(
      { owner: b.owner as string, name: b.repo as string },
      {
        head: b.head as string, base: b.base as string,
        title: b.title as string, body: `${b.body}${footer}`,
      },
      g.actor,
    ), async (r) => ({
      type: "forge_pr",
      summary: `opened PR #${r.number} on ${repo}`,
      detail: {
        service: g.service, repo, number: r.number,
        ...(await visibilityStamp(g, [{ owner: b.owner as string, name: b.repo as string }])),
      },
      ref: r.url,
    }));
  });

  // Edit the title and/or body of a PR the acting account opened. Not
  // fork-namespace-pinned (it targets the source repo, like /pr), but
  // author-gated inside the adapter: the forge reads the PR first and a PR
  // another account opened is refused before any write. The attribution
  // line is appended by the adapter AFTER the footers the old body already
  // carried (pr-footers.ts), so a rewrite never erases who opened the PR.
  app.post("/forge/:service/pr-update", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    const hasTitle = b?.title !== undefined;
    const hasBody = b?.body !== undefined;
    if (!b || !isStr(b.owner) || !isStr(b.repo)
      || !Number.isInteger(b.number) || (b.number as number) <= 0
      || (!hasTitle && !hasBody)
      || (hasTitle && !isStr(b.title))
      || (hasBody && typeof b.body !== "string")) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "pr_update", owner: b.owner, repo: b.repo };
    const attribution = `_description updated by agent ${g.agent.agentId} via agent-identity proxy_`;
    const repo = `${b.owner}/${b.repo}`;
    const number = b.number as number;
    const spec = {
      ...(hasTitle ? { title: b.title as string } : {}),
      ...(hasBody ? { body: b.body as string } : {}),
    };
    const fields = [...(hasTitle ? ["title"] : []), ...(hasBody ? ["body"] : [])].join(",");
    return run(c, g, op, () => g.forge.updatePullRequest(
      { owner: b.owner as string, name: b.repo as string }, number, spec, attribution, g.actor,
    ), async (r) => ({
      type: "forge_pr_update",
      summary: `updated PR #${r.number} on ${repo} (${fields})`,
      detail: {
        service: g.service, repo, number: r.number, fields,
        ...(await visibilityStamp(g, [{ owner: b.owner as string, name: b.repo as string }])),
      },
      ref: r.url,
    }), () => ({ number, fields }));
  });

  // Issue fields (#144). A label/assignee list is a short list of non-empty
  // names; the adapter checks labels against the repo's own list, so this is
  // only the shape. The cap keeps one request from fanning out unbounded
  // upstream lookups (GitLab resolves each assignee separately).
  const isNameList = (v: unknown): v is string[] =>
    Array.isArray(v) && v.length <= 100 && v.every(isStr);
  const isPositiveInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) > 0;

  // Open an issue on the SOURCE repo (#144). Not fork-namespace-pinned (see
  // policy.ts): an issue is a tracker entry, not a repo-content write. The
  // footer is the proxy's, never the agent's: footer-shaped lines in the
  // agent's body are stripped (withProxyFooters over an empty old body), so
  // an issue cannot claim it was opened by another identity. owner/repo are
  // single path segments — they are interpolated into upstream URL paths.
  app.post("/forge/:service/issue", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isName(b.owner) || !isName(b.repo) || !isStr(b.title) || typeof b.body !== "string"
      || (b.labels !== undefined && !isNameList(b.labels))
      || (b.assignees !== undefined && !isNameList(b.assignees))
      || (b.milestone !== undefined && !isPositiveInt(b.milestone))) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "issue", owner: b.owner, repo: b.repo };
    const footer = `_opened by agent ${g.agent.agentId} via agent-identity proxy_`;
    const ref: RepoRef = { owner: b.owner, name: b.repo };
    const repo = `${b.owner}/${b.repo}`;
    const spec: IssueSpec = {
      title: b.title,
      body: withProxyFooters("", b.body, footer),
      ...(b.labels !== undefined ? { labels: b.labels as string[] } : {}),
      ...(b.assignees !== undefined ? { assignees: b.assignees as string[] } : {}),
      ...(b.milestone !== undefined ? { milestone: b.milestone as number } : {}),
    };
    // The attested event names the repo and number only: an issue's title
    // and body are free text the fleet feeds must never carry.
    return run(c, g, op, () => g.forge.openIssue(ref, spec, g.actor), async (r) => ({
      type: "forge_issue",
      summary: `opened issue #${r.number} on ${repo}`,
      detail: { service: g.service, repo, number: r.number, ...(await visibilityStamp(g, [ref])) },
      ref: r.url,
    }));
  });

  // Edit an issue the acting account opened (#144): author-gated in the
  // adapter exactly like pr-update, with the same footer carry-forward.
  app.post("/forge/:service/issue-update", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    const has = (k: string) => b?.[k] !== undefined;
    if (!b || !isName(b.owner) || !isName(b.repo) || !isPositiveInt(b.number)
      || !["title", "body", "labels", "state"].some(has)
      || (has("title") && !isStr(b.title))
      || (has("body") && typeof b.body !== "string")
      || (has("labels") && !isNameList(b.labels))
      || (has("state") && b.state !== "open" && b.state !== "closed")) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "issue_update", owner: b.owner, repo: b.repo };
    const attribution = `_description updated by agent ${g.agent.agentId} via agent-identity proxy_`;
    const ref: RepoRef = { owner: b.owner, name: b.repo };
    const repo = `${b.owner}/${b.repo}`;
    const number = b.number;
    const spec: IssueUpdateSpec = {
      ...(has("title") ? { title: b.title as string } : {}),
      ...(has("body") ? { body: b.body as string } : {}),
      ...(has("labels") ? { labels: b.labels as string[] } : {}),
      ...(has("state") ? { state: b.state as "open" | "closed" } : {}),
    };
    const fields = ["title", "body", "labels", "state"].filter(has).join(",");
    return run(c, g, op, () => g.forge.updateIssue(ref, number, spec, attribution, g.actor),
      async (r) => ({
        type: "forge_issue_update",
        // The summary is passed to the public tier verbatim, so it names the
        // issue only; which fields changed stays in `detail` (keyed ledger).
        summary: `updated issue #${r.number} on ${repo}`,
        detail: {
          service: g.service, repo, number: r.number, fields,
          ...(await visibilityStamp(g, [ref])),
        },
        ref: r.url,
      }), () => ({ number, fields }));
  });

  app.post("/forge/:service/comment", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isStr(b.owner) || !isStr(b.repo)
      || !Number.isInteger(b.issue) || typeof b.body !== "string") {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "comment", owner: b.owner, repo: b.repo };
    const footer = `\n\n_comment by agent ${g.agent.agentId} via agent-identity proxy_`;
    const repo = `${b.owner}/${b.repo}`;
    return run(c, g, op, () => g.forge.comment(
      { owner: b.owner as string, name: b.repo as string },
      b.issue as number, `${b.body}${footer}`, g.actor,
    ), async (r) => ({
      type: "forge_comment",
      summary: `commented on ${repo}#${b.issue}`,
      detail: {
        service: g.service, repo, issue: b.issue as number,
        ...(await visibilityStamp(g, [{ owner: b.owner as string, name: b.repo as string }])),
      },
      ref: r.url,
    }));
  });

  app.post("/forge/:service/fork", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isStr(b.owner) || !isStr(b.repo)) return c.json({ error: "invalid_request" }, 400);
    const op: ForgeOp = { service: g.service, kind: "fork", owner: b.owner, repo: b.repo };
    const source = `${b.owner}/${b.repo}`;
    return run(c, g, op,
      () => g.forge.fork({ owner: b.owner as string, name: b.repo as string }, g.actor),
      async (r) => ({
        type: "forge_fork",
        summary: `forked ${source} to ${r.owner}/${r.repo}`,
        detail: {
          service: g.service, source, fork: `${r.owner}/${r.repo}`,
          // A fork event names TWO repos; it is public only when both are.
          ...(await visibilityStamp(g, [
            { owner: b.owner as string, name: b.repo as string },
            { owner: r.owner, name: r.repo },
          ])),
        },
      }));
  });

  // Sync a fork branch from its upstream. `owner`/`repo` name the FORK: the
  // op is a ref write to that repo, so it is fork-namespace-pinned (op.kind
  // "sync", see policy.ts) and a sync aimed at the source is refused before
  // the adapter is reached. `branch` is optional and defaults to the fork's
  // default branch, resolved here rather than required of the caller: the
  // default is one more upstream read, and resolving it inside the gated
  // call keeps the resolution behind the same policy decision, so a denied
  // target gets no read either. Doing it in the proxy — not the MCP tool —
  // means every client (MCP, raw SDK) gets the same default without a
  // second signed round trip. (getRepo also reads the head sha, which a
  // default needs not; one spare read per defaulted sync is cheaper than a
  // second repo-read method on every adapter.) The success audit line names
  // the branch actually moved and the mergeType the forge reported, because
  // `op` alone cannot carry a defaulted branch, and a "merge" — the trace of
  // a bot-authored merge commit the adapter's pre-check failed to prevent —
  // must be greppable in the log, not only in the ledger.
  app.post("/forge/:service/sync", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    if (!b || !isName(b.owner) || !isName(b.repo)
      || (b.branch !== undefined && !isBranch(b.branch))) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "sync", owner: b.owner, repo: b.repo };
    const ref: RepoRef = { owner: b.owner, name: b.repo };
    const fork = `${b.owner}/${b.repo}`;
    let branch = b.branch as string | undefined;
    return run(c, g, op, async () => {
      branch ??= (await g.forge.getRepo(ref, g.actor)).defaultBranch;
      return g.forge.syncFork(ref, branch, g.actor);
    }, async (r) => ({
      type: "forge_sync",
      summary: `synced ${fork}@${branch} from upstream (${r.mergeType})`,
      detail: {
        service: g.service, fork, branch: branch as string, mergeType: r.mergeType,
        // A sync names ONE repo, the fork; the upstream is not a party to
        // the event (the forge chose it), so only the fork's visibility
        // decides whether the event may be public.
        ...(await visibilityStamp(g, [ref])),
      },
    }), (r) => ({ branch, mergeType: r.mergeType }));
  });

  // Bring a PR branch of the FORK up to date with its base by one two-parent
  // merge commit (#156). `owner`/`repo` name the fork: the op writes a tree,
  // a commit and a ref there, so it is fork-namespace-pinned (op.kind
  // "merge_base", see policy.ts) and refused before the adapter is reached
  // when aimed anywhere else. The adapter derives both parents itself;
  // `baseSha` is required because the caller's changes were computed against
  // it, and a base that moved since is refused there.
  // Hand-resolved paths become commit trailers: one line each, so no line
  // break or control character may ride in.
  const isPathList = (v: unknown): v is string[] =>
    Array.isArray(v) && v.length <= 300
    && v.every((p) => isStr(p) && !/[\u0000-\u001f\u007f]/.test(p));
  // The fields the dry run and the write share; null when any is malformed.
  const mergeFields = (b: Record<string, unknown> | undefined) => {
    if (!b || !isName(b.owner) || !isName(b.repo) || !isBranch(b.branch) || !isSha(b.baseSha)
      || (b.headSha !== undefined && !isSha(b.headSha))
      || (b.base !== undefined && !isBranch(b.base))
      || (b.message !== undefined && !isStr(b.message))
      || (b.resolved !== undefined && !isPathList(b.resolved))
      || (b.allowPartialCheck !== undefined && typeof b.allowPartialCheck !== "boolean")) {
      return null;
    }
    return {
      ref: { owner: b.owner, name: b.repo } as RepoRef,
      spec: {
        branch: b.branch, baseSha: b.baseSha,
        ...(b.headSha !== undefined ? { headSha: b.headSha as string } : {}),
        ...(b.base !== undefined ? { base: b.base as string } : {}),
        ...(b.message !== undefined ? { message: b.message as string } : {}),
        ...(b.resolved !== undefined ? { resolved: b.resolved as string[] } : {}),
        ...(b.allowPartialCheck !== undefined ? { allowPartialCheck: b.allowPartialCheck as boolean } : {}),
      },
    };
  };

  // The workflow gate (#158) on a merge (#156): the caller's own paths, the
  // ones it sends, go through the same gate as a commit, with the same
  // refusal. What the merge takes from the base side without the caller
  // sending it (base-side changes, and `resolved` paths, which keep the
  // base's version) is upstream content already: it is not gated here, and
  // GitHub's own workflow-permission check stays the backstop for it.
  const mergeGate = (service: string, ref: RepoRef, branch: string, paths: string[]): Gate => ({
    branch, decide: () => gateCommitPaths(service, ref.owner, ref.name, paths),
  });

  // The read-only dry run of a merge (#156): the changed paths only, no
  // content. A client runs it BEFORE uploading any blob, so a refusal writes
  // nothing at all. Pinned like the merge itself; no attestation, since
  // nothing is written.
  app.post("/forge/:service/merge-base-check", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    const f = mergeFields(b);
    if (!f || !Array.isArray(b!.paths) || b!.paths.length > MERGE_CHECK_MAX_PATHS || !b!.paths.every(isStr)
      || (b!.deleted !== undefined && !(Array.isArray(b!.deleted) && b!.deleted.every(isStr)))) {
      return c.json({ error: "invalid_request" }, 400);
    }
    // A deletion names a path the merge changes; one outside `paths` would
    // be checked as deleted while the merge never sends it.
    const pathSet = new Set(b!.paths as string[]);
    if (b!.deleted !== undefined && !(b!.deleted as string[]).every((d) => pathSet.has(d))) {
      return c.json({ error: "invalid_request" }, 400);
    }
    const op: ForgeOp = { service: g.service, kind: "merge_base", owner: f.ref.owner, repo: f.ref.name };
    const spec: MergeBaseCheckSpec = {
      ...f.spec, paths: b!.paths as string[],
      ...(b!.deleted !== undefined ? { deleted: b!.deleted as string[] } : {}),
    };
    // The workflow gate (#158) on the paths the merge would send, exactly as
    // the merge itself runs it, so the dry run refuses what the merge would.
    return run(c, g, op, () => g.forge.mergeBaseCheck(f.ref, spec, g.actor), undefined, undefined,
      mergeGate(g.service, f.ref, spec.branch, spec.paths));
  });

  app.post("/forge/:service/merge-base", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const b = await c.req.json().catch(() => undefined) as Record<string, unknown> | undefined;
    const f = mergeFields(b);
    if (!f || !isChanges(b!.changes)) return c.json({ error: "invalid_request" }, 400);
    const op: ForgeOp = { service: g.service, kind: "merge_base", owner: f.ref.owner, repo: f.ref.name };
    const repo = `${f.ref.owner}/${f.ref.name}`;
    const spec: MergeBaseSpec = { ...f.spec, changes: b!.changes as CommitChange[] };
    return run(c, g, op, () => g.forge.mergeBase(f.ref, spec, g.actor), async (r) => ({
      type: "forge_merge_base",
      summary: `merged the base into ${repo}@${spec.branch}`,
      detail: {
        service: g.service, repo, branch: spec.branch, sha: r.sha, base: r.base,
        pullRequest: r.pullRequest, partialCheck: r.partialCheck,
        ...(await visibilityStamp(g, [f.ref])),
      },
      ref: r.url,
    }), (r) => ({
      branch: spec.branch, base: r.base, pullRequest: r.pullRequest,
      parents: r.parents.join(","), partialCheck: r.partialCheck,
    }), mergeGate(g.service, f.ref, spec.branch, spec.changes.map((ch) => ch.path)));
  });

  app.post("/forge/:service/provision", async (c) => {
    const g = guard(c);
    if (g instanceof Response) return g;
    const provisioner = deps.provisioners?.[g.service];
    if (!provisioner) return c.json({ error: "provisioning_unsupported" }, 404);
    const op: ForgeOp = { service: g.service, kind: "provision", owner: "-", repo: "-" };
    // The event deliberately records only the service: the provisioned
    // username and mailbox address must never reach fleet feeds.
    return run(c, g, op, () => provisioner.provision(g.actor), () => ({
      type: "capability_granted",
      summary: `provisioned a ${g.service} service account`,
      detail: { service: g.service },
    }));
  });

  return app;
}
