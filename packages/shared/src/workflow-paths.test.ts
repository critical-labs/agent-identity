import { describe, expect, it } from "vitest";
import { commitPathProblem, isWorkflowPath, workflowPathsOf } from "./workflow-paths.js";

describe("commitPathProblem (#158)", () => {
  it("accepts the plain relative paths git produces", () => {
    for (const p of [
      "a.txt", "src/a.ts", ".github/workflows/ci.yml", "dir.with.dots/x", "a b/c",
      "tab\there", "new\nline", "back\\slash", "...", ".x/..y",
    ]) {
      expect(commitPathProblem(p), p).toBeUndefined();
    }
  });

  it("refuses every spelling that could hide where a path lands", () => {
    for (const p of [
      "", "/abs", "./x", "a/./b", "a//b", "a/", "../x", "a/../b", "..", ".",
      "a\u0000b",
    ]) {
      expect(commitPathProblem(p), JSON.stringify(p)).toMatch(/./);
    }
  });
});

describe("isWorkflowPath (#158)", () => {
  it("github: anything at or under .github/workflows, in any letter case", () => {
    for (const p of [
      ".github/workflows/ci.yml", ".github/workflows/sub/x.yaml", ".github/workflows",
      ".GitHub/Workflows/ci.yml", ".GITHUB/WORKFLOWS/x", ".github/workflows/README.md",
    ]) {
      expect(isWorkflowPath("github", p), p).toBe(true);
    }
  });

  it("github: an ancestor of the workflows directory counts too, in any letter case", () => {
    // Deleting or replacing `.github` would take every workflow with it.
    for (const p of [".github", ".GitHub", ".GITHUB"]) {
      expect(isWorkflowPath("github", p), p).toBe(true);
    }
  });

  it("github: neighbours are not workflow paths", () => {
    for (const p of [
      ".github/workflows-old/x.yml", ".github/workflow/x.yml", ".github/actions/x/action.yml",
      "x/.github/workflows/ci.yml", ".github/dependabot.yml", "workflows/ci.yml",
      ".github/ISSUE_TEMPLATE/bug.md", "docs/workflows.md", "docs/.github/workflows/ci.yml",
      "docs/.github", ".github-old", ".githubx/workflows/ci.yml",
    ]) {
      expect(isWorkflowPath("github", p), p).toBe(false);
    }
  });

  it("gitlab: the root CI file in any letter case, nothing else", () => {
    expect(isWorkflowPath("gitlab", ".gitlab-ci.yml")).toBe(true);
    expect(isWorkflowPath("gitlab", ".GitLab-CI.yml")).toBe(true);
    expect(isWorkflowPath("gitlab", "sub/.gitlab-ci.yml")).toBe(false);
    expect(isWorkflowPath("gitlab", ".github/workflows/ci.yml")).toBe(false);
  });

  it("an unknown service has no workflow paths", () => {
    expect(isWorkflowPath("other", ".github/workflows/ci.yml")).toBe(false);
  });
});

describe("workflowPathsOf (#158)", () => {
  it("keeps order, drops duplicates", () => {
    expect(workflowPathsOf("github", [
      "a", ".github/workflows/b.yml", ".github/workflows/a.yml", ".github/workflows/b.yml",
    ])).toEqual([".github/workflows/b.yml", ".github/workflows/a.yml"]);
  });
});
