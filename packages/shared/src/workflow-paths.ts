// Workflow paths (#158). A commit that touches the files a forge runs as CI
// is gated: the proxy refuses it unless the operator allowed it, and the
// client classifies paths the same way so it can ask before uploading
// anything. Shared so both sides always agree.

/** Why a commit path is refused, or undefined for a plain relative path.
 *  A path must be what git itself writes: relative, "/"-separated, with no
 *  empty, "." or ".." segment and no NUL. Any other spelling ("./x",
 *  "a//b", "/x", "a/../b") could land somewhere the classification below
 *  did not look, so it is refused outright. Tabs, newlines and backslashes
 *  are ordinary characters in a git path (a backslash is not a separator in
 *  a tree), so they are kept: delivering such a file stays possible (#157). */
export function commitPathProblem(path: string): string | undefined {
  if (path.length === 0) return "is empty";
  if (path.includes("\u0000")) return "contains a NUL character";
  if (path.startsWith("/")) return "is absolute";
  for (const seg of path.split("/")) {
    if (seg === "") return "has an empty segment (a doubled or trailing slash)";
    if (seg === "." || seg === "..") return `has a "${seg}" segment`;
  }
  return undefined;
}

/** Does `path` (already canonical, see commitPathProblem) change what the
 *  forge runs as CI? Compared in lower case: the conservative reading, so a
 *  case variant is never treated as an ordinary file.
 *  - github: `.github/workflows`, everything under it, and its ancestor
 *    `.github` itself: a deletion, write or mode change at `.github` could
 *    make the forge drop or replace the whole subtree, workflows included.
 *    (The root, the only other ancestor, is never a valid path.)
 *  - gitlab: the root `.gitlab-ci.yml`.
 *  Not covered (documented): files a workflow calls (local actions,
 *  scripts), GitLab `include:` files and a custom CI config path. */
export function isWorkflowPath(service: string, path: string): boolean {
  const p = path.toLowerCase();
  if (service === "github") {
    return p === ".github" || p === ".github/workflows" || p.startsWith(".github/workflows/");
  }
  if (service === "gitlab") return p === ".gitlab-ci.yml";
  return false;
}

/** The workflow paths among `paths`, in order, without duplicates. */
export function workflowPathsOf(service: string, paths: string[]): string[] {
  return [...new Set(paths.filter((p) => isWorkflowPath(service, p)))];
}
