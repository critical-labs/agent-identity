// Public fleet tier projection. Operator's requirement, verbatim: "I want a
// public view of agents, but only when they are working on public repos;
// private repos like homefree should never be mentioned publicly."
//
// Fail-closed is the law of this module: an event reaches the public tier
// only by matching an explicit rule below, and every projected event is
// REBUILT field by field — nothing is passed through wholesale, so a stray
// stored attribute can never ride along. When in doubt, show nothing.
import { STATUS_STATES, type ActivityEvent, type AgentStatusState } from "./activity.js";

// ---- repo allowlist -------------------------------------------------------

// One owner or repo segment, after lowercasing: the forge-name charset the
// proxy already enforces, minus all-dot names. Anything else (whitespace,
// unicode, empty) invalidates the pattern or candidate.
const SEGMENT_RE = /^[a-z0-9_.-]+$/;
const ALL_DOTS_RE = /^\.+$/;

const isSegment = (s: string): boolean => SEGMENT_RE.test(s) && !ALL_DOTS_RE.test(s);

/** Split a lowercase "owner/repo" into exactly two valid segments, else undefined. */
function splitRepo(candidate: string): [string, string] | undefined {
  const parts = candidate.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts;
  if (!isSegment(owner) || !isSegment(repo)) return undefined;
  return [owner, repo];
}

// A valid pattern is "owner/repo" or "owner/*": literal owner segment,
// literal repo segment or the exact wildcard "*". Partial wildcards
// ("owner/re*") and wildcard owners ("*/repo") are NOT patterns — a
// malformed pattern must narrow the allowlist, never widen it.
function parsePattern(pattern: string): { owner: string; repo: string } | undefined {
  const parts = pattern.split("/");
  if (parts.length !== 2) return undefined;
  const [owner, repo] = parts;
  if (!isSegment(owner)) return undefined;
  if (repo !== "*" && !isSegment(repo)) return undefined;
  return { owner, repo };
}

/** Parse the comma-separated PUBLIC_REPOS value ("owner/repo" / "owner/*")
 *  into normalized (lowercased, trimmed) patterns. Malformed entries are
 *  dropped; the empty string parses to the empty allowlist, which matches
 *  nothing — the fail-closed default. */
export function parseRepoAllowlist(raw: string): string[] {
  return raw
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0 && parsePattern(p) !== undefined);
}

/** Case-insensitive, exact-segment match of one "owner/repo" candidate
 *  against the allowlist. Patterns are re-validated here, so handing this
 *  function raw, unparsed strings can only narrow the result, never widen
 *  it. "critical-labs/*" matches neither "critical-labs-evil/x" nor
 *  "evil/critical-labs" nor "critical-labs/x/y". */
export function repoMatchesAllowlist(candidate: unknown, allowlist: readonly string[]): boolean {
  if (typeof candidate !== "string") return false;
  const split = splitRepo(candidate.toLowerCase());
  if (!split) return false;
  const [owner, repo] = split;
  return allowlist.some((raw) => {
    const p = parsePattern(raw.trim().toLowerCase());
    return p !== undefined && p.owner === owner && (p.repo === "*" || p.repo === repo);
  });
}

// ---- forge ref re-validation ----------------------------------------------

const FORGE_ORIGINS = new Set(["https://github.com", "https://gitlab.com"]);

// One path segment of a public ref: what forge URLs use, nothing encoded.
const REF_SEGMENT_RE = /^[A-Za-z0-9._~@+-]{1,100}$/;
// A plain in-page anchor (#issuecomment-123, #note_9).
const REF_FRAGMENT_RE = /^#[A-Za-z0-9_-]{1,64}$/;
const REF_MAX = 400;

/** A ref survives only when it parses as a URL with EXACTLY a forge origin
 *  (https, canonical host, default port) AND its path sits at or under the
 *  event's own allowlisted repo at a segment boundary. Everything else —
 *  lookalike hosts, other repos on the real host, path suffix tricks,
 *  non-URLs — drops the ref while keeping the event. The ref is REBUILT
 *  (#102) from the origin, the path's validated segments and a plain
 *  fragment: userinfo and query never ride along, and a path with an
 *  encoded, empty or dot segment is dropped rather than normalised. */
function publicRef(ref: string | undefined, repo: string): string | undefined {
  if (typeof ref !== "string" || ref.length > REF_MAX) return undefined;
  // Checked on the raw text: the URL parser would resolve %2e%2e and ".."
  // segments and hide them.
  if (/[%\\]/.test(ref) || /\/\.{1,2}(?:[/?#]|$)/.test(ref)) return undefined;
  let url: URL;
  try {
    url = new URL(ref);
  } catch {
    return undefined;
  }
  if (!FORGE_ORIGINS.has(url.origin)) return undefined;
  const segments = url.pathname.split("/").slice(1);
  if (!segments.every((seg) => REF_SEGMENT_RE.test(seg))) return undefined;
  const path = `/${segments.join("/")}`;
  const prefix = `/${repo.toLowerCase()}`;
  const lower = path.toLowerCase();
  if (lower !== prefix && !lower.startsWith(`${prefix}/`)) return undefined;
  const fragment = REF_FRAGMENT_RE.test(url.hash) ? url.hash : "";
  return `${url.origin}${path}${fragment}`;
}

// ---- validated parts (#102) -----------------------------------------------

// Each public detail field is copied only when its value has the shape the
// proxy writes; anything else (an older event, an odd stored value) is
// dropped, and the event stays with what remains.
const BRANCH_RE = /^[A-Za-z0-9._/+@-]{1,200}$/;
const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;
const FIELD_CHECKS: Record<string, (v: unknown) => boolean> = {
  service: (v) => v === "github" || v === "gitlab",
  branch: (v) => typeof v === "string" && BRANCH_RE.test(v) && !v.includes(".."),
  // A commit id: letters and digits only (hex in practice), bounded.
  sha: (v) => typeof v === "string" && /^[0-9a-z]{1,64}$/i.test(v),
  number: isCount,
  issue: isCount,
  mergeType: (v) => v === "fast-forward" || v === "merge" || v === "none",
};

/** The public summary, built only from validated parts: the stored summary
 *  is never shown (#102). A missing part gives a generic wording, so an
 *  older event keeps its place in the feed. `repo`, `source` and `fork`
 *  passed the allowlist already. */
function publicSummary(type: string, d: Record<string, unknown>): string {
  const n = d.number as number | undefined;
  const branch = d.branch as string | undefined;
  switch (type) {
    case "forge_commit": return `committed to ${d.repo}${branch ? `@${branch}` : ""}`;
    case "forge_pr": return n ? `opened PR #${n} on ${d.repo}` : `opened a PR on ${d.repo}`;
    case "forge_pr_update": return n ? `updated PR #${n} on ${d.repo}` : `updated a PR on ${d.repo}`;
    case "forge_comment": return d.issue ? `commented on ${d.repo}#${d.issue}` : `commented on ${d.repo}`;
    case "forge_issue": return n ? `opened issue #${n} on ${d.repo}` : `opened an issue on ${d.repo}`;
    case "forge_issue_update": return n ? `updated issue #${n} on ${d.repo}` : `updated an issue on ${d.repo}`;
    case "forge_fork": return `forked ${d.source} to ${d.fork}`;
    case "forge_sync":
      return `synced ${d.fork}${branch ? `@${branch}` : ""} from upstream${d.mergeType ? ` (${d.mergeType})` : ""}`;
    default: return "forge activity";
  }
}

// ---- event projection ------------------------------------------------------

// Per forge type: which detail fields carry repo names (ALL present ones
// must be allowlisted or the event is dropped) and which detail fields may
// be copied into the public projection at all.
const FORGE_RULES: Record<string, { repoFields: string[]; detailFields: string[] }> = {
  forge_commit: { repoFields: ["repo"], detailFields: ["service", "repo", "branch", "sha"] },
  forge_pr: { repoFields: ["repo"], detailFields: ["service", "repo", "number"] },
  // An update names the PR it edited; which fields changed stays private.
  forge_pr_update: { repoFields: ["repo"], detailFields: ["service", "repo", "number"] },
  forge_comment: { repoFields: ["repo"], detailFields: ["service", "repo", "issue"] },
  // An issue (#144) is shown by repo and number only: its title, body,
  // labels, state, and which fields an update changed all stay private —
  // `fields` is detail the projection drops, and the public summary is
  // rebuilt from the public detail (#102), never the stored one.
  forge_issue: { repoFields: ["repo"], detailFields: ["service", "repo", "number"] },
  forge_issue_update: { repoFields: ["repo"], detailFields: ["service", "repo", "number"] },
  forge_fork: { repoFields: ["source", "fork"], detailFields: ["service", "source", "fork"] },
  // A sync names only the fork: the upstream it synced from is the forge's
  // choice, not a field the agent supplied, and the event carries no ref.
  forge_sync: { repoFields: ["fork"], detailFields: ["service", "fork", "branch", "mergeType"] },
  // A merge commit on a fork branch (#156) shows exactly what a commit
  // shows. The base it merged names the upstream repo, which is not a party
  // to the public event (a fork's visibility follows its source anyway), so
  // it stays in the keyed ledger only.
  forge_merge_base: { repoFields: ["repo"], detailFields: ["service", "repo", "branch", "sha"] },
};

const FORGE_SENDER_DOMAINS = ["github.com", "gitlab.com"];

/** Label-boundary domain match: the domain itself or a real subdomain. */
function isForgeSenderDomain(domain: unknown): domain is string {
  if (typeof domain !== "string") return false;
  const d = domain.toLowerCase();
  return FORGE_SENDER_DOMAINS.some(
    (base) => d === base || (d.endsWith(`.${base}`) && d.length > base.length + 1),
  );
}

/** Project ONE event for the public tier: the projected event, or undefined
 *  when the event must not appear publicly. Exported so storage reads can be
 *  projection-aware: a reader that fetches a fixed RAW window and projects
 *  afterwards lets excluded (private) events displace public ones from the
 *  window — turning feed deltas into a public read-out of private volume,
 *  and vanishing legitimately publishable events. Callers page/filter with
 *  this predicate until `limit` PUBLIC events are collected or the log is
 *  exhausted (see the API's /fleet/public routes). */
export function projectPublicEvent(
  e: ActivityEvent, allowlist: readonly string[],
): ActivityEvent | undefined {
  const rule = FORGE_RULES[e.type];
  if (rule) {
    // Forge events must be attested (the write path guarantees it; a
    // laundered claimed row is dropped here anyway) and every repo-shaped
    // field must exist AND match the allowlist.
    if (e.class !== "attested" || e.detail === undefined) return undefined;
    const detail = e.detail;
    // The name allowlist is necessary but NOT sufficient: an "owner/*"
    // pattern also covers every PRIVATE repo that owner has or later gains.
    // The proxy therefore stamps detail.visibility with the repo's ACTUAL
    // visibility, read from the forge at attestation time, and only the
    // exact string "public" opens the public tier. A missing stamp (events
    // attested before stamping existed, or a writer that forgot), "private",
    // or any other value keeps the event out — fail closed. The stamp is a
    // gate, not payload: it is not in any detailFields list, so it never
    // appears in the public output.
    if (detail.visibility !== "public") return undefined;
    const repos = rule.repoFields.map((f) => detail[f]);
    if (!repos.every((r) => repoMatchesAllowlist(r, allowlist))) return undefined;
    // Repo-shaped fields passed the allowlist above; every other field must
    // pass its shape check or is left out.
    const publicDetail: NonNullable<ActivityEvent["detail"]> = Object.fromEntries(
      rule.detailFields.flatMap((f) => {
        const v = detail[f];
        const ok = rule.repoFields.includes(f) || (FIELD_CHECKS[f]?.(v) ?? false);
        return v !== undefined && ok ? [[f, v]] : [];
      }),
    );
    // The ref is re-validated against the event's OWN repo; forge_fork
    // events never carry a ref in the public tier.
    const repo = typeof detail.repo === "string" ? detail.repo : undefined;
    const ref = repo !== undefined ? publicRef(e.ref, repo) : undefined;
    return {
      agentId: e.agentId, ts: e.ts, class: "attested", type: e.type,
      summary: publicSummary(e.type, publicDetail), detail: publicDetail,
      ...(ref !== undefined ? { ref } : {}),
    };
  }

  if (e.type === "status") {
    // Claimed status passes with state + ts ONLY: the label is stripped from
    // detail AND the summary is rebuilt so stored label text cannot leak.
    if (e.class !== "claimed") return undefined;
    const state = e.detail?.state;
    if (!STATUS_STATES.includes(state as AgentStatusState)) return undefined;
    return {
      agentId: e.agentId, ts: e.ts, class: "claimed", type: "status",
      summary: `status: ${state}`, detail: { state: state as AgentStatusState },
    };
  }

  if (e.type === "email_received") {
    const domain = e.detail?.senderDomain;
    if (e.class !== "attested" || !isForgeSenderDomain(domain)) return undefined;
    return {
      agentId: e.agentId, ts: e.ts, class: "attested", type: "email_received",
      summary: `email received from ${domain}`, detail: { senderDomain: domain },
    };
  }

  // task_note, capability_granted, and anything unknown: never public.
  return undefined;
}

// ---- public projections ----------------------------------------------------

export interface PublicAgentStatus {
  state: AgentStatusState;
  stale: boolean;
}

export interface PublicFleetAgent {
  agentId: string;
  capabilities: string[];
  status?: PublicAgentStatus;
  /** Recomputed over PUBLIC events only — a fleet with 100 private events
   *  and 0 public ones shows counts of 0. */
  counts: { attested: number; claimed: number };
}

/** Structural input: the API's FleetAgent satisfies this. Extra fields
 *  (stored counts, status label/updatedAt) are ignored, never copied. */
export interface PublicRosterInput {
  agentId: string;
  capabilities?: string[];
  status?: { state: AgentStatusState; stale: boolean };
}

export interface PublicFleetView {
  agents: PublicFleetAgent[];
  events: ActivityEvent[];
}

/** Pure projection for the unauthenticated fleet tier. Excluded events are
 *  ABSENT — no placeholder, no count. NOTE: absence alone does not remove
 *  the tempo side channel; that also requires the caller's storage read to
 *  be projection-aware (projectPublicEvent above), so that excluded events
 *  can never displace public ones from a fixed pre-projection window. */
export function publicView(
  events: readonly ActivityEvent[],
  roster: readonly PublicRosterInput[],
  allowlist: readonly string[],
): PublicFleetView {
  const publicEvents: ActivityEvent[] = [];
  for (const e of events) {
    const projected = projectPublicEvent(e, allowlist);
    if (projected) publicEvents.push(projected);
  }

  const agents = roster.map((a): PublicFleetAgent => {
    const counts = { attested: 0, claimed: 0 };
    for (const e of publicEvents) {
      if (e.agentId === a.agentId) counts[e.class] += 1;
    }
    const state = a.status?.state;
    return {
      agentId: a.agentId,
      capabilities: [...(a.capabilities ?? [])],
      ...(STATUS_STATES.includes(state as AgentStatusState)
        ? { status: { state: state as AgentStatusState, stale: a.status?.stale === true } }
        : {}),
      counts,
    };
  });

  return { agents, events: publicEvents };
}
