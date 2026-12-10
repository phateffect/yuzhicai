import { readFile } from "node:fs/promises";
import { CommanderError, Command } from "commander";
import { ZodError } from "zod";
import { BackendRegistry } from "../backends/registry.js";
import { listJobs } from "../db/jobs.js";
import { projectIdFromRepository, type ProjectSpec } from "../config/schema.js";
import { YuzhicaiError } from "../core/errors.js";
import { VERSION } from "../version.js";
import type { CliRuntime, RuntimeFactory } from "./main.js";
import { runDoctor } from "./doctor.js";
import { Output } from "./output.js";

interface GlobalOptions {
  config?: string;
  state?: string;
  json?: boolean;
}

export async function runCli(
  args: string[],
  options: {
    stdin?: NodeJS.ReadableStream;
    stdout?: NodeJS.WritableStream;
    stderr?: NodeJS.WritableStream;
    createRuntime?: RuntimeFactory;
    signal?: AbortSignal;
  } = {},
): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  let exitCode = 0;
  const output = new Output(stdout, stderr);
  const createRuntime = options.createRuntime ?? (await import("./runtime.js")).createRuntime;
  let runtime: CliRuntime | undefined;
  const getRuntime = async (global: GlobalOptions) => {
    runtime ??= await createRuntime({
      ...(global.config ? { configFile: global.config } : {}),
      ...(global.state ? { stateDir: global.state } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return runtime;
  };

  const program = new Command();
  program
    .name("yzc")
    .description("A mise-native development environment snapshot manager")
    .version(VERSION)
    .option("--config <path>", "TOML configuration path")
    .option("--state <path>", "runtime state directory")
    .option("--json", "stable JSON output on stdout")
    .showHelpAfterError()
    .showSuggestionAfterError()
    .exitOverride()
    .configureOutput({
      writeOut: (text) => stdout.write(text),
      writeErr: (text) => stderr.write(text),
    });
  program.hook("preAction", () => { output.json = Boolean(program.opts<GlobalOptions>().json); });

  program.command("add <repository>")
    .description("register a Git project")
    .option("--id <id>", "project ID")
    .option("--backend <backend>", "backend binding")
    .option("--network <profile>", "network profile")
    .option("--branch <branch>", "default branch")
    .option("--trusted", "allow credentialed network profiles")
    .action(async (repository: string, commandOptions: { id?: string; backend?: string; network?: string; branch?: string; trusted?: boolean }) => {
      const current = await getRuntime(program.opts());
      const id = commandOptions.id ?? projectIdFromRepository(repository);
      const project: ProjectSpec = {
        repository,
        backends: commandOptions.backend ? [commandOptions.backend] : [],
        enabled: true,
        trusted: Boolean(commandOptions.trusted),
        ...(commandOptions.network ? { network: commandOptions.network } : {}),
        ...(commandOptions.branch ? { branch: commandOptions.branch } : {}),
      };
      await current.core.register(id, project);
      output.info(`registered ${id}`);
      output.data({ id, project });
    });

  program.command("rm <project>").action(async (project: string) => {
    const current = await getRuntime(program.opts());
    await current.core.removeProject(project);
    output.info(`removed ${project}`);
    output.data({ removed: project });
  });

  program.command("ls").action(async () => {
    const current = await getRuntime(program.opts());
    output.data({ projects: current.core.config.projects });
  });

  program.command("inspect <project>").action(async (project: string) => {
    const current = await getRuntime(program.opts());
    const value = current.core.config.projects[project];
    if (!value) throw new YuzhicaiError(`Unknown project: ${project}`, 2);
    output.data({ id: project, ...value });
  });

  program.command("build")
    .description("build the configured base image or a new version of each Aliyun sandbox template size")
    .option("--base-image", "build the local image declared in [base-image]")
    .option("--backend <backend>", "backend ID")
    .action(async (commandOptions: { baseImage?: boolean; backend?: string }) => {
      const current = await getRuntime(program.opts());
      if (commandOptions.baseImage) {
        if (commandOptions.backend) throw new YuzhicaiError("--backend cannot be combined with --base-image", 2);
        output.data(await current.core.buildBaseImage(stderr));
        return;
      }
      output.data(await current.core.buildTemplate(commandOptions.backend));
    });

  program.command("prepare [project]")
    .option("--all", "prepare every enabled project")
    .option("--clean", "rebuild from the base template")
    .option("--backend <backend>", "backend ID")
    .option("--concurrency <number>", "global prepare concurrency", (value) => Number(value))
    .action(async (project: string | undefined, commandOptions: { all?: boolean; clean?: boolean; backend?: string; concurrency?: number }) => {
      const current = await getRuntime(program.opts());
      if (commandOptions.all) {
        output.info("preparing all enabled projects");
        output.data(await current.core.prepareAll({
          ...(commandOptions.clean === undefined ? {} : { clean: commandOptions.clean }),
          ...(commandOptions.concurrency ? { concurrency: commandOptions.concurrency } : {}),
        }));
      } else {
        if (!project) throw new YuzhicaiError("Project is required unless --all is used", 2);
        output.info(`preparing ${project}`);
        output.data(await current.core.prepare(project, {
          ...(commandOptions.backend ? { backend: commandOptions.backend } : {}),
          ...(commandOptions.clean === undefined ? {} : { clean: commandOptions.clean }),
        }));
      }
    });

  program.command("snapshots <project>")
    .option("--backend <backend>", "backend ID")
    .action(async (project: string, commandOptions: { backend?: string }) => {
      const current = await getRuntime(program.opts());
      output.data(current.core.listSnapshots(project, commandOptions.backend ? { backend: commandOptions.backend } : {}));
    });

  program.command("resolve <project>")
    .option("--backend <backend>", "backend ID")
    .action(async (project: string, commandOptions: { backend?: string }) => {
      const current = await getRuntime(program.opts());
      output.info(`resolving ${project}`);
      output.data(current.core.resolve(project, commandOptions.backend ? { backend: commandOptions.backend } : {}));
    });

  for (const [name, description] of [["pin", "protect a snapshot from GC"], ["unpin", "remove snapshot GC protection"]] as const) {
    program.command(`${name} <snapshot-id>`).description(description).action(async (snapshotId: string) => {
      const current = await getRuntime(program.opts());
      if (name === "pin") current.core.pin(snapshotId);
      else current.core.unpin(snapshotId);
      output.data({ [name === "pin" ? "pinned" : "unpinned"]: snapshotId });
    });
  }

  program.command("gc")
    .option("--dry-run", "report candidates without deleting")
    .option("--retention <number>", "successful snapshots to retain", (value) => Number(value))
    .action(async (commandOptions: { dryRun?: boolean; retention?: number }) => {
      const current = await getRuntime(program.opts());
      output.data(await current.core.gc({
        ...(commandOptions.dryRun === undefined ? {} : { dryRun: commandOptions.dryRun }),
        ...(commandOptions.retention === undefined ? {} : { retention: commandOptions.retention }),
      }));
    });

  program.command("run <project> [command...]")
    .description("run a foreground command, or deliver a detached sandbox when supported")
    .option("--ref <ref>", "branch, tag or commit")
    .option("--backend <backend>", "backend ID")
    .option("--network <profile>", "network profile")
    .option("--fail-if-missing", "do not prepare a missing snapshot")
    .option("--no-pty", "run without a pseudo-terminal")
    .option("--detach", "deliver a sandbox that survives this process")
    .addHelpText("after", "\nExamples:\n  yzc run kt-mixer -- bash\n  yzc run kt-mixer --ref feature/foo -- ./gradlew check\n  yzc run kt-mixer --detach --json")
    .action(async (project: string, argv: string[], commandOptions: { ref?: string; backend?: string; network?: string; failIfMissing?: boolean; detach?: boolean; pty?: boolean }) => {
      const current = await getRuntime(program.opts());
      const launchOptions = {
        project,
        ...(commandOptions.ref ? { ref: commandOptions.ref } : {}),
        ...(commandOptions.backend ? { backend: commandOptions.backend } : {}),
        ...(commandOptions.network ? { network: commandOptions.network } : {}),
        ifMissing: commandOptions.failIfMissing ? "fail" as const : "prepare" as const,
      };
      if (commandOptions.detach) {
        if (argv.length > 0) throw new YuzhicaiError("Detached run does not accept a command", 2, "Remove -- <command> or run in the foreground.");
        output.info(`launching detached ${project}`);
        output.data(await current.core.detach(launchOptions));
        return;
      }
      if (argv.length === 0) throw new YuzhicaiError("A foreground command is required", 2, "Append -- <command> [args...], or use --detach on a supported backend.");
      if (program.opts<GlobalOptions>().json) throw new YuzhicaiError("JSON output is only available for detached run", 2, "Remove --json to preserve the command's stdout and stderr.");
      output.info(`running ${project}`);
      const interactive = Boolean(
        commandOptions.pty !== false && (stdin as NodeJS.ReadStream).isTTY && (stdout as NodeJS.WriteStream).isTTY && (stderr as NodeJS.WriteStream).isTTY,
      );
      const result = await current.core.run({
        ...launchOptions,
        command: argv,
        ...((interactive || !(stdin as NodeJS.ReadStream).isTTY) ? { stdin } : {}),
        stdout,
        stderr,
        ...(interactive ? { pty: true } : {}),
      });
      exitCode = result.exitCode;
    });

  program.command("backends").action(async () => {
    const current = await getRuntime(program.opts());
    const registry = new BackendRegistry(current.config, current.paths.snapshotsDir, current.db);
    output.data(Object.entries(current.config.backends).map(([id, spec]) => ({
      id, ...spec, capabilities: registry.get(id).capabilities(),
    })));
  });

  program.command("jobs").action(async () => {
    const current = await getRuntime(program.opts());
    output.data(listJobs(current.db));
  });

  program.command("logs <job-id>").action(async (jobId: string) => {
    const current = await getRuntime(program.opts());
    const log = await readFile(`${current.paths.jobsDir}/${jobId}.log`, "utf8");
    output.data({ jobId, log }, log);
  });

  program.command("doctor").action(async () => {
    const current = await getRuntime(program.opts());
    const registry = new BackendRegistry(current.config, current.paths.snapshotsDir, current.db);
    const checks = await runDoctor({
      config: current.config,
      db: current.db,
      backend: (id) => registry.get(id),
    });
    output.data(checks);
    if (checks.some((check) => check.status === "fail")) {
      throw new YuzhicaiError("Doctor found required checks failing", 4, "Resolve each failing check and rerun yzc doctor.");
    }
  });

  try {
    if (args.length === 0) {
      program.outputHelp();
      return 0;
    }
    await program.parseAsync(args, { from: "user" });
    return exitCode;
  } catch (error) {
    if (error instanceof CommanderError) return error.exitCode === 0 ? 0 : 2;
    if (error instanceof YuzhicaiError) {
      output.error(error.message, error.fix);
      return error.exitCode;
    }
    if (error instanceof ZodError) {
      output.error("Invalid configuration", "Fix the reported TOML fields and retry.");
      return 2;
    }
    output.error(error instanceof Error ? error.message : String(error), "Inspect the command and configuration, then retry.");
    return 1;
  } finally {
    if (runtime?.db.$client.open) runtime.db.$client.close();
  }
}
