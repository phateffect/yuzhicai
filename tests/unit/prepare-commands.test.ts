import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cloneCommand, fetchCommand, miseCommands, resetCommand } from "../../src/prepare/commands.js";
import { shellInitialization } from "../../src/prepare/environment.js";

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

  it("persists a sourceable shell profile and installs its hook once", async () => {
    const home = await mkdtemp(join(tmpdir(), "yzc-shell-"));
    try {
      const workspace = join(home, "work space");
      const bin = join(home, "bin");
      await mkdir(workspace);
      await mkdir(bin);
      await writeFile(join(bin, "mise"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
      const shellEnv = { HOME: home, PATH: bin + ":/usr/bin:/bin" };
      const proxy = "http://proxy.example.test:1080";
      const literal = "keep 'quotes' and $(false)";
      const { argv: [executable, ...args] } = shellInitialization({ ...project, workspace }, { HTTPS_PROXY: proxy, FIXTURE: literal });
      for (let iteration = 0; iteration < 2; iteration++) {
        execFileSync(executable!, args, { cwd: workspace, env: shellEnv });
      }
      const profile = await readFile(join(home, ".profile"), "utf8");
      expect(profile.split(" || . ")).toHaveLength(2);
      const output = execFileSync("sh", ["-ec", '. "$HOME/.profile"; printf "%s\\n" "$PWD" "$HTTPS_PROXY" "$FIXTURE" "$PATH"'], {
        cwd: home, env: shellEnv, encoding: "utf8",
      });
      expect(output.trimEnd().split("\n")).toEqual([workspace, proxy, literal, join(home, ".local/share/mise/shims") + ":" + shellEnv.PATH]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});
