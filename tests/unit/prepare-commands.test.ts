import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ProjectSpec } from "../../src/config/schema.js";
import { cloneCommand, fetchCommand, hostsInitialization, miseCommands, resetCommand } from "../../src/prepare/commands.js";
import { shellInitialization } from "../../src/prepare/environment.js";

const noAuthorizations = { authorizations: [], envs: {} };
const project: ProjectSpec = {
  repository: "https://example.test/team/app.git",
  branch: "feature/a;echo-not-executed",
  workspace: "/workspace/app",
  enabled: true,
  trusted: true,
  snapshot: noAuthorizations,
  runtime: noAuthorizations,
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

  it("uses non-interactive mise commands and always trusts the workspace", () => {
    expect(miseCommands(project)).toEqual([
      ["mise", "--yes", "trust"],
      ["mise", "install"],
      ["mise", "run", "prepare"],
    ]);
    expect(miseCommands({ ...project, trusted: false })).toEqual([
      ["mise", "--yes", "trust"],
      ["mise", "install"],
      ["mise", "run", "prepare"],
    ]);
  });

  it("idempotently replaces only the managed hosts block", async () => {
    const directory = await mkdtemp(join(tmpdir(), "yzc-hosts-"));
    try {
      const hostsFile = join(directory, "hosts");
      const original = "127.0.0.1 localhost\n10.0.0.8 existing\n";
      await writeFile(hostsFile, original);
      const run = (hosts: Record<string, string[]> | undefined) => {
        const { argv: [executable, ...args] } = hostsInitialization(hosts, hostsFile);
        execFileSync(executable!, args);
      };
      const block = (...entries: string[]) => [
        "# BEGIN YUZHICAI HOSTS",
        ...entries,
        "# END YUZHICAI HOSTS",
      ].join("\n") + "\n";

      const hosts = {
        "192.168.1.11": ["bju", "bju-ext-001"],
        "2001:db8::11": ["v6", "v6-ext"],
      };
      run(hosts);
      const configured = original + block("192.168.1.11 bju bju-ext-001", "2001:db8::11 v6 v6-ext");
      expect(await readFile(hostsFile, "utf8")).toBe(configured);

      run(hosts);
      expect(await readFile(hostsFile, "utf8")).toBe(configured);

      run({ "192.168.1.11": ["replacement"] });
      expect(await readFile(hostsFile, "utf8")).toBe(original + block("192.168.1.11 replacement"));

      run(undefined);
      expect(await readFile(hostsFile, "utf8")).toBe(original);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("uses non-interactive sudo for a protected hosts file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "yzc-hosts-sudo-"));
    const protectedDirectory = join(directory, "protected");
    try {
      await mkdir(protectedDirectory);
      const hostsFile = join(protectedDirectory, "hosts");
      await writeFile(hostsFile, "127.0.0.1 localhost\n");
      const bin = join(directory, "bin");
      await mkdir(bin);
      const sudoArgs = join(directory, "sudo-args");
      await writeFile(join(bin, "sudo"), [
        "#!/bin/sh",
        'printf "%s\\n" "$@" > "$SUDO_ARGS_FILE"',
        "shift",
        'chmod u+w "$PROTECTED_DIRECTORY" "$PROTECTED_HOSTS"',
        'exec "$@"',
        "",
      ].join("\n"), { mode: 0o700 });
      await chmod(hostsFile, 0o444);
      await chmod(protectedDirectory, 0o555);

      const { argv: [executable, ...args] } = hostsInitialization({ "192.168.1.11": ["bju"] }, hostsFile);
      execFileSync(executable!, args, { env: {
        ...process.env,
        PATH: bin + delimiter + (process.env.PATH ?? ""),
        SUDO_ARGS_FILE: sudoArgs,
        PROTECTED_DIRECTORY: protectedDirectory,
        PROTECTED_HOSTS: hostsFile,
      } });
      expect(await readFile(sudoArgs, "utf8")).toContain("sh\n-eu\n-c\n");
      expect(await readFile(hostsFile, "utf8")).toContain("192.168.1.11 bju");
    } finally {
      await chmod(protectedDirectory, 0o755).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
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
