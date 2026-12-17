// Pure helpers for forge_merge_base (#156), kept out of the adapters so the
// loss check and the message rules are testable without a forge.

import { workflowPathsOf } from "@agent-identity/shared";

/** One file of a forge compare: path, status, and blob sha at the compare's
 *  head side (GitHub's compare `files` shape). */
export interface CompareFile {
  filename: string;
  status: string;
  sha?: string | null;
  previous_filename?: string;
}

/** GitHub caps a compare's `files` list at 300 entries. */
export const COMPARE_FILES_CAP = 300;

/** A path that is present but whose blob the compare did not name. */
const UNKNOWN = Symbol("unknown blob");

/** Each path's state at a compare's head side: a blob sha, null when the
 *  path is absent there (removed, or the old side of a rename), or UNKNOWN
 *  when it is present without a sha. UNKNOWN equals nothing, not even
 *  itself, so such a path never passes as unchanged: it fails closed. */
function states(files: readonly CompareFile[]): Map<string, string | null | typeof UNKNOWN> {
  const m = new Map<string, string | null | typeof UNKNOWN>();
  for (const f of files) {
    m.set(f.filename, f.status === "removed" ? null : (f.sha ? f.sha : UNKNOWN));
    if (f.previous_filename !== undefined && f.status === "renamed") m.set(f.previous_filename, null);
  }
  return m;
}

/**
 * The paths whose pull-request change the merged tree loses.
 *
 * The merged tree is the base head's tree plus the caller's changes, so a
 * path the caller did not send takes the base head's version. A path the PR
 * changed (merge base → branch head) is lost when the caller did not send
 * it, did not list it as resolved by hand, and the base's version differs
 * from the PR's: either the base never touched it (so the base still holds
 * the merge base's version, which the PR changed) or the base changed it
 * differently. A side whose compare entry has no sha is unknown and
 * counts as lost too, so only `resolved` lets it through.
 */
export function droppedPaths(
  prFiles: readonly CompareFile[], baseFiles: readonly CompareFile[],
  sent: ReadonlySet<string>, resolved: ReadonlySet<string>,
): string[] {
  const base = states(baseFiles);
  const out: string[] = [];
  for (const [path, prState] of states(prFiles)) {
    if (sent.has(path) || resolved.has(path)) continue;
    const baseState = base.get(path);
    if (!base.has(path) || prState === UNKNOWN || baseState === UNKNOWN || baseState !== prState) out.push(path);
  }
  return out;
}

/** True when a caller's message already holds a `Resolved-by-hand:` line.
 *  The proxy writes those trailers from `resolved` only, so a reviewer can
 *  trust that the list is exactly what the caller declared; a message that
 *  carries its own is refused. Case-insensitive, like git's trailer keys. */
export function hasResolvedTrailer(message: string): boolean {
  return /^[ \t]*resolved-by-hand[ \t]*:/im.test(message);
}

/** The commit message: the caller's (or a default) plus one
 *  `Resolved-by-hand:` trailer per hand-resolved path, so a reviewer can find
 *  them in `git log`. */
export function mergeMessage(message: string, resolved: readonly string[]): string {
  if (resolved.length === 0) return message;
  return `${message.replace(/\n+$/, "")}\n\n${resolved.map((p) => `Resolved-by-hand: ${p}`).join("\n")}`;
}

/** The workflow paths (#158's shared classifier, so case variants and
 *  `.github` itself count) among a compare's files: GitHub refuses a write
 *  that brings in a change to them unless the credential holds the
 *  workflow permission. Used for the error message only. */
export function workflowPaths(files: readonly CompareFile[]): string[] {
  return workflowPathsOf("github", files.flatMap((f) =>
    f.previous_filename !== undefined ? [f.filename, f.previous_filename] : [f.filename]));
}
