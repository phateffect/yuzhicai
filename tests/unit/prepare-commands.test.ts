import { describe, expect, it } from "vitest";
import { cloneCommand, fetchCommand, miseCommands, resetCommand } from "../../src/prepare/commands.js";

const project = {
  repository: "https://example.test/team/app.git",
  branch: "feature/a;echo-not-executed",
  workspace: "/workspace/app",
  backends: ["local"],
  enabled: true,
  trusted: true,
};

describe("prepare commands", () => {
  it("keeps repository and branch values in separate argv entries", () => {
    expect(cloneCommand(project)).toEqual([
      "git", "clone", "--branch", "feature/a;echo-not-executed", "--", project.repository, project.workspace,
    ]);
  });

  it("fetches and resets without a shell", () => {
    expect(fetchCommand()).toEqual(["git", "fetch", "--prune", "origin"]);
    expect(resetCommand(project)).toEqual(["git", "reset", "--hard", "origin/feature/a;echo-not-executed"]);
    expect(resetCommand({ ...project, branch: undefined })).toEqual(["git", "reset", "--hard", "origin/HEAD"]);
  });

  it("uses non-interactive mise commands and explicit trust", () => {
    expect(miseCommands(project)).toEqual([
      ["mise", "--yes", "trust"],
      ["mise", "install"],
      ["mise", "run", "prepare"],
    ]);
    expect(miseCommands({ ...project, trusted: false })).toEqual([
      ["mise", "install"],
      ["mise", "run", "prepare"],
    ]);
  });
});
