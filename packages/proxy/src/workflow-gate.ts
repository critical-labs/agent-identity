import { commitPathProblem, workflowPathsOf } from "@agent-identity/shared";

// The workflow gate (#158). A commit that touches the files a forge runs as
// CI is refused here, on the request's own paths, BEFORE any adapter call:
// no read, blob, tree, commit or ref. The only mode in this step: refuse,
// naming the paths.

export type GateDecision =
  | { allow: true; workflowPaths: string[] }
  | { allow: false; status: 400; error: "invalid_request"; reason: string }
  | { allow: false; status: 403; error: "workflow_paths_refused"; reason: string; paths: string[] };

const NOTHING_WRITTEN = "This request wrote nothing: no blob, tree, commit or ref.";

/** The gate's decision for a commit to `owner/repo` touching `paths`. */
export function gateCommitPaths(service: string, owner: string, repo: string, paths: string[]): GateDecision {
  for (const p of paths) {
    const problem = commitPathProblem(p);
    if (problem) {
      return {
        allow: false, status: 400, error: "invalid_request",
        reason: `commit path ${JSON.stringify(p)} ${problem}; paths must be plain relative paths as git writes them`,
      };
    }
  }
  const workflowPaths = workflowPathsOf(service, paths);
  if (workflowPaths.length === 0) return { allow: true, workflowPaths };
  const list = workflowPaths.join(", ");
  const reason = service === "gitlab"
    ? `CI configuration cannot be changed through this proxy on GitLab (refused: ${list}); `
      + "workflow changes are not offered for GitLab. " + NOTHING_WRITTEN
    : `workflow files cannot be changed through this proxy (refused: ${list}): they need an `
      + `operator opt-in for ${owner}/${repo}, which this proxy does not offer yet (#158). `
      + NOTHING_WRITTEN;
  return { allow: false, status: 403, error: "workflow_paths_refused", reason, paths: workflowPaths };
}
