import {
  canonicalString, sign, type ActivityEvent, type AgentIdentity, type AgentStatusState,
  type AgentStatusView, type BlobResult, type CommentResult, type CommitBaseResult,
  type CommitBaseSpec, type CommitChangesSpec,
  type CommitResult, type CommitSpec, type EmailFull, type EmailSummary, type ForgeProvisionResult,
  type ForkResult, type IssueResult, type IssueSpec, type IssueUpdateSpec,
  type Keypair, type MergeBaseCheckResult, type MergeBaseCheckSpec, type MergeBaseResult,
  type MergeBaseSpec, type OutboundMode, type OutboundResult,
  type PrResult, type PrSpec, type PrUpdateSpec,
  type RegisterResponse, type RepoInfo, type RepoRef, type SyncResult,
} from "@agent-identity/shared";

/** GET /me: identity plus operator-set capabilities and, when one has been
 *  recorded, the agent's own claimed status with server-computed freshness. */
export interface MeResponse extends AgentIdentity {
  capabilities?: string[];
  status?: AgentStatusView;
}

export interface ClientOptions {
  apiUrl: string;
  keypair: Keypair;
  fleetKey?: string;
  fetch?: typeof globalThis.fetch;
  sleep?: (ms: number) => Promise<void>;
}

// 429 retry policy: throttling is default and the bucket is shared across
// agents, so brief bursts are expected. Max 2 retries keeps worst-case
// latency bounded; Retry-After (seconds, capped) wins over the jittered
// backoff when the server sends it.
const MAX_RETRIES_429 = 2;

export class AgentIdentityClient {
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: ClientOptions) {
    this.fetchFn = opts.fetch ?? globalThis.fetch;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  private async request<T>(method: string, pathWithQuery: string, body = "", extra: Record<string, string> = {}): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      // Sign inside the loop: each attempt needs a fresh timestamp to pass
      // the server's signature-freshness check.
      const timestamp = new Date().toISOString();
      const signature = sign(
        canonicalString(method, pathWithQuery, timestamp, body),
        this.opts.keypair.privateKeyPem,
      );
      const res = await this.fetchFn(`${this.opts.apiUrl}${pathWithQuery}`, {
        method,
        body: body || undefined,
        headers: {
          "x-agent-key": this.opts.keypair.publicKeySpkiBase64,
          "x-agent-timestamp": timestamp,
          "x-agent-signature": signature,
          ...(body ? { "content-type": "application/json" } : {}),
          ...extra,
        },
      });
      if (res.status === 429 && attempt < MAX_RETRIES_429) {
        const retryAfter = Number(res.headers.get("retry-after"));
        const delayMs = retryAfter > 0
          ? Math.min(retryAfter, 30) * 1000
          : 500 * (attempt + 1) + Math.random() * 250;
        // Drain the discarded response so the underlying socket is released to
        // the pool instead of left pinned by an unconsumed body stream (undici
        // holds the connection until the body is read or cancelled).
        await res.body?.cancel().catch(() => {});
        await this.sleep(delayMs);
        continue;
      }
      const text = await res.text();
      if (!res.ok) throw new Error(`API ${res.status}: ${text}`);
      return JSON.parse(text) as T;
    }
  }

  /** Register (idempotent). `requestedCapabilities` asks the deployment's
   *  AUTO_CAPABILITIES policy for birth grants; slugs outside the policy are
   *  silently ignored server-side. With no request the wire shape is
   *  unchanged (empty body), so older servers are unaffected. */
  register(opts: { requestedCapabilities?: string[] } = {}): Promise<RegisterResponse> {
    const body = opts.requestedCapabilities && opts.requestedCapabilities.length > 0
      ? JSON.stringify({ requestedCapabilities: opts.requestedCapabilities })
      : "";
    return this.request("POST", "/register", body,
      this.opts.fleetKey ? { "x-fleet-key": this.opts.fleetKey } : {});
  }

  me(): Promise<MeResponse> {
    return this.request("GET", "/me");
  }

  /** CLAIMED self-report: sets this agent's public status. The server stores
   *  it as class "claimed" — it is never presented as attested. */
  setStatus(state: AgentStatusState, label?: string): Promise<{ event: ActivityEvent }> {
    return this.request("POST", "/activity",
      JSON.stringify({ type: "status", state, ...(label !== undefined ? { label } : {}) }));
  }

  /** CLAIMED self-report: appends a short public task note to the ledger. */
  reportTaskNote(note: string): Promise<{ event: ActivityEvent }> {
    return this.request("POST", "/activity", JSON.stringify({ type: "task_note", note }));
  }

  myActivity(opts: { limit?: number; cursor?: string } = {}):
    Promise<{ events: ActivityEvent[]; cursor?: string }> {
    const q = new URLSearchParams();
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.cursor) q.set("cursor", opts.cursor);
    const qs = q.toString();
    return this.request("GET", `/agents/me/activity${qs ? `?${qs}` : ""}`);
  }

  listEmails(opts: {
    since?: string; limit?: number; cursor?: string;
    includeUnsolicited?: boolean; includeUnauthenticated?: boolean;
  } = {}): Promise<{ emails: EmailSummary[]; cursor?: string }> {
    const q = new URLSearchParams();
    if (opts.since) q.set("since", opts.since);
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.cursor) q.set("cursor", opts.cursor);
    if (opts.includeUnsolicited) q.set("includeUnsolicited", "true");
    if (opts.includeUnauthenticated) q.set("includeUnauthenticated", "true");
    const qs = q.toString();
    return this.request("GET", `/emails${qs ? `?${qs}` : ""}`);
  }

  getEmail(id: string): Promise<EmailFull> {
    return this.request("GET", `/emails/${id}`);
  }

  /** Operator contact channel: send an email to a REGISTERED contact slug as
   *  this identity. NON-BLOCKING by design — send, keep working, and pick the
   *  reply up later (it arrives in this identity's mailbox tagged with
   *  replyToOutboundId = the returned id). `to` omitted lets the server
   *  default to "operator". */
  sendOutbound(spec: {
    to?: string; subject: string; body: string;
    mode?: OutboundMode; sessionName?: string;
  }): Promise<OutboundResult> {
    return this.request("POST", "/outbound", JSON.stringify({
      subject: spec.subject, body: spec.body,
      ...(spec.to !== undefined ? { to: spec.to } : {}),
      ...(spec.mode !== undefined ? { mode: spec.mode } : {}),
      ...(spec.sessionName !== undefined ? { sessionName: spec.sessionName } : {}),
    }));
  }

  forgeRepo(service: string, ref: RepoRef): Promise<RepoInfo> {
    return this.request("GET", `/forge/${service}/repo/${ref.owner}/${ref.name}`);
  }

  forgeCommit(service: string, ref: RepoRef, spec: CommitSpec): Promise<CommitResult> {
    return this.request("POST", `/forge/${service}/commit`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, ...spec }));
  }

  /** Upload one file's bytes as a blob (#118). Streaming path: one call per
   *  file, so no single request carries the whole change. */
  forgePutBlob(service: string, ref: RepoRef, contentBase64: string): Promise<BlobResult> {
    return this.request("POST", `/forge/${service}/blob`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, contentBase64 }));
  }

  /** Size-agnostic commit (#118) over a set of changes (blob shas, inline
   *  content, or deletions). Authorship is forced server-side. */
  forgeCommitChanges(service: string, ref: RepoRef, spec: CommitChangesSpec): Promise<CommitResult> {
    return this.request("POST", `/forge/${service}/commit-changes`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, ...spec }));
  }

  /** Read-only preflight for a commit with a pinned base (#137): the parent
   *  the commit would get, or the proxy's refusal (base_not_found,
   *  base_conflict) as a thrown error. Resolves undefined when the proxy
   *  predates the route (a bare, non-JSON 404): the caller then cannot rely on
   *  the base being honoured and must say so. */
  async forgeCommitBase(
    service: string, ref: RepoRef, spec: CommitBaseSpec,
  ): Promise<CommitBaseResult | undefined> {
    try {
      return await this.request<CommitBaseResult>("POST", `/forge/${service}/commit-base`,
        JSON.stringify({ owner: ref.owner, repo: ref.name, ...spec }));
    } catch (err) {
      const m = /^API 404: ([\s\S]*)$/.exec((err as Error).message);
      if (m) {
        let body: unknown;
        try { body = JSON.parse(m[1]!); } catch { /* not the proxy's JSON */ }
        if (!(body && typeof body === "object" && "error" in body)) return undefined;
      }
      throw err;
    }
  }

  forgeOpenPr(service: string, ref: RepoRef, spec: PrSpec): Promise<PrResult> {
    return this.request("POST", `/forge/${service}/pr`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, ...spec }));
  }

  /** Edit the title and/or body of a PR/MR this identity's account opened.
   *  The proxy refuses any other PR and carries the attribution footers
   *  forward itself; send the body WITHOUT footers. */
  forgeUpdatePr(service: string, ref: RepoRef, number: number, spec: PrUpdateSpec): Promise<PrResult> {
    return this.request("POST", `/forge/${service}/pr-update`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, number, ...spec }));
  }

  /** Open an issue on a SOURCE repo (#144). Labels must already exist in
   *  the repo (the proxy refuses unknown ones and never creates them); send
   *  the body WITHOUT a footer — the proxy appends the attribution. */
  forgeOpenIssue(service: string, ref: RepoRef, spec: IssueSpec): Promise<IssueResult> {
    return this.request("POST", `/forge/${service}/issue`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, ...spec }));
  }

  /** Edit title / body / labels / state of an issue this identity's account
   *  opened (#144). The proxy refuses any other author's issue and carries
   *  the attribution footers forward itself. */
  forgeUpdateIssue(service: string, ref: RepoRef, number: number, spec: IssueUpdateSpec): Promise<IssueResult> {
    return this.request("POST", `/forge/${service}/issue-update`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, number, ...spec }));
  }

  forgeComment(service: string, ref: RepoRef, issue: number, body: string): Promise<CommentResult> {
    return this.request("POST", `/forge/${service}/comment`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, issue, body }));
  }

  forgeFork(service: string, ref: RepoRef): Promise<ForkResult> {
    return this.request("POST", `/forge/${service}/fork`,
      JSON.stringify({ owner: ref.owner, repo: ref.name }));
  }

  /** Fast-forward a branch of the agent's FORK to its upstream, with the
   *  proxy's own credential. `ref` names the fork; `branch` omitted means the
   *  fork's default branch (the proxy resolves it). The proxy never creates a
   *  commit here: a 409 `fork_diverged` means the fork branch is ahead of
   *  upstream by any commit, conflicting or not, and was refused before the
   *  forge was asked — start a new branch instead. mergeType in the result is
   *  "fast-forward" (moved) or "none" (already level). */
  forgeSync(service: string, ref: RepoRef, branch?: string): Promise<SyncResult> {
    return this.request("POST", `/forge/${service}/sync`,
      JSON.stringify({ owner: ref.owner, repo: ref.name, ...(branch !== undefined ? { branch } : {}) }));
  }

  /** A forge_merge_base route call (#156). A proxy older than the route
   *  answers a bare 404, which is reported as such rather than as "not
   *  found"; a route's own 404 is JSON with an `error` and passes through. */
  private async mergeBaseRequest<T>(service: string, route: string, ref: RepoRef, spec: object): Promise<T> {
    try {
      return await this.request<T>("POST", `/forge/${service}/${route}`,
        JSON.stringify({ owner: ref.owner, repo: ref.name, ...spec }));
    } catch (err) {
      const m = /^API 404: ([\s\S]*)$/.exec((err as Error).message);
      let routeError = false;
      try {
        routeError = m !== null && typeof JSON.parse(m[1]!)?.error === "string";
      } catch { /* not JSON: the route is missing */ }
      if (m && !routeError) {
        throw new Error(`the forge proxy does not support forge_merge_base (POST /forge/${service}/${route} `
          + "answered 404): it predates the tool; ask the operator to deploy a newer proxy");
      }
      throw err;
    }
  }

  /** The read-only dry run of forge_merge_base (#156): the planned parents,
   *  or the refusal the merge would raise, from the changed paths only. Run
   *  it before uploading any blob. An answer without the planned parents and
   *  `partialCheck` is refused rather than read as a clean check. */
  async forgeMergeBaseCheck(service: string, ref: RepoRef, spec: MergeBaseCheckSpec): Promise<MergeBaseCheckResult> {
    const r = await this.mergeBaseRequest<MergeBaseCheckResult>(service, "merge-base-check", ref, spec);
    if (!Array.isArray(r.parents) || r.parents.length !== 2 || typeof r.partialCheck !== "boolean") {
      throw new Error("the forge proxy answered the forge_merge_base check without parents and partialCheck; "
        + "it did not confirm the plan, so nothing was uploaded");
    }
    return r;
  }

  /** Bring a PR branch of the agent's FORK up to date with its base by one
   *  two-parent merge commit (#156). The proxy derives both parents; `spec`
   *  pins what the caller merged against. A success without the confirming
   *  `parents`/`treeSha`/`partialCheck` fields is refused, so a proxy that
   *  did something else never reads as success. */
  async forgeMergeBase(service: string, ref: RepoRef, spec: MergeBaseSpec): Promise<MergeBaseResult> {
    const r = await this.mergeBaseRequest<MergeBaseResult>(service, "merge-base", ref, spec);
    if (!Array.isArray(r.parents) || r.parents.length !== 2 || typeof r.treeSha !== "string"
      || typeof r.partialCheck !== "boolean") {
      throw new Error("the forge proxy answered forge_merge_base without parents, treeSha and partialCheck; "
        + "it did not confirm a two-parent merge, so treat the branch as unverified and check it on the forge");
    }
    return r;
  }

  forgeProvision(service: string): Promise<ForgeProvisionResult> {
    return this.request("POST", `/forge/${service}/provision`);
  }
}
