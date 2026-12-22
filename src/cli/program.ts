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

const collect = (value: string, previous: string[]) => [...previous, value];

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
    .option("--config <path>", "config.toml path; authorizations.toml and runtime.toml sit beside it")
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
    .description("register a Git project in runtime.toml")
    .option("--id <id>", "project ID")
    .option("--branch <branch>", "default branch")
    .option("--network <profile>", "network profile for both phases")
    .option("--authorization <name>", "authorization used while preparing the snapshot (repeatable)", collect, [])
    .option("--runtime-authorization <name>", "authorization available in restored sandboxes (repeatable)", collect, [])
    .action(async (repository: string, commandOptions: {
      id?: string; network?: string; branch?: string; authorization: string[]; runtimeAuthorization: string[];
    }) => {
      const current = await getRuntime(program.opts());
      const id = commandOptions.id ?? projectIdFromRepository(repository);
      const project: ProjectSpec = {
        repository,
        enabled: true,
        ...(commandOptions.network ? { network: commandOptions.network } : {}),
        ...(commandOptions.branch ? { branch: commandOptions.branch } : {}),
        snapshot: { authorizations: commandOptions.authorization, envs: {} },
        runtime: { authorizations: commandOptions.runtimeAuthorization, envs: {} },
      };
      await current.core.register(id, project);
      output.info(`registered ${id}`);
      output.data({ id, project });
    });

  program.command("rm <project>").description("remove a project from runtime.toml").action(async (project: string) => {
    const current = await getRuntime(program.opts());
    await current.core.removeProject(project);
    output.info(`removed ${project}`);
    output.data({ removed: project });
  });

  program.command("ls").description("list projects").action(async () => {
    const current = await getRuntime(program.opts());
    output.data({ projects: current.core.config.projects });
  });

  program.command("inspect <project>").description("show a project's declared phases and workspace").action(async (project: string) => {
    const current = await getRuntime(program.opts());
    const value = current.core.config.projects[project];
    if (!value) throw new YuzhicaiError(`Unknown project: ${project}`, 2);
    output.data({ id: project, ...value });
  });

  program.command("build")
    .description("build and push the declared image, then build every declared template spec")
    .option("--image", "build only the image declared in [backend.image]")
    .option("--template", "build only the templates declared in [backend.template]")
    .option("--no-push", "build the image without pushing it to its registry")
    .action(async (commandOptions: { image?: boolean; template?: boolean; push?: boolean }) => {
      if (commandOptions.image && commandOptions.template) {
        throw new YuzhicaiError("--image and --template select one target each", 2, "Pass at most one of them.");
      }
      const current = await getRuntime(program.opts());
      output.data(await current.core.build({
        ...(commandOptions.image ? { image: true } : {}),
        ...(commandOptions.template ? { template: true } : {}),
        ...(commandOptions.push === false ? { push: false } : {}),
      }, stderr));
    });

  program.command("prepare [project]")
    .description("build a snapshot with the project's snapshot-phase access")
    .option("--all", "prepare every enabled project")
    .option("--clean", "rebuild from the base template")
    .option("--concurrency <number>", "global prepare concurrency", (value) => Number(value))
    .action(async (project: string | undefined, commandOptions: { all?: boolean; clean?: boolean; concurrency?: number }) => {
      const current = await getRuntime(program.opts());
      const prepareOptions = { ...(commandOptions.clean === undefined ? {} : { clean: commandOptions.clean }) };
      if (commandOptions.all) {
        output.info("preparing all enabled projects");
        output.data(await current.core.prepareAll({
          ...prepareOptions,
          ...(commandOptions.concurrency ? { concurrency: commandOptions.concurrency } : {}),
        }));
      } else {
        if (!project) throw new YuzhicaiError("Project is required unless --all is used", 2);
        output.info(`preparing ${project}`);
        output.data(await current.core.prepare(project, prepareOptions));
      }
    });

  program.command("snapshots <project>").description("list a project's snapshots").action(async (project: string) => {
    const current = await getRuntime(program.opts());
    output.data(current.core.listSnapshots(project));
  });

  program.command("resolve <project>").description("print the latest ready snapshot descriptor").action(async (project: string) => {
    const current = await getRuntime(program.opts());
    output.info(`resolving ${project}`);
    output.data(await current.core.resolve(project));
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
    .description("delete snapshots beyond retention, expired or orphaned")
    .option("--dry-run", "report candidates without deleting")
    .option("--retention <number>", "successful snapshots to retain", (value) => Number(value))
    .action(async (commandOptions: { dryRun?: boolean; retention?: number }) => {
      const current = await getRuntime(program.opts());
      output.data(await current.core.gc({
        ...(commandOptions.dryRun === undefined ? {} : { dryRun: commandOptions.dryRun }),
        ...(commandOptions.retention === undefined ? {} : { retention: commandOptions.retention }),
      }));
    });

  program.command("create <project>")
    .description("create an independent sandbox at the prepared commit (requires detached support)")
    .option("--branch <branch>", "fetch and prepare this remote branch")
    .option("--new-branch <branch>", "prepare a sandbox-local branch from --branch or the project default")
    .option("--network <profile>", "override runtime host rules")
    .option("--fail-if-missing", "do not prepare a missing snapshot")
    .action(async (project: string, options: { branch?: string; newBranch?: string; network?: string; failIfMissing?: boolean }) => {
      const { core } = await getRuntime(program.opts());
      const { failIfMissing, ...launch } = options;
      output.data(await core.create({ project, ...launch, ifMissing: failIfMissing ? "fail" : "prepare" }));
    });

  program.command("sandboxes").description("list locally tracked independent sandboxes").action(async () => {
    const { core } = await getRuntime(program.opts());
    output.data(core.sandboxes());
  });

  program.command("destroy <sandbox-id>").description("destroy a locally tracked independent sandbox")
    .action(async (id: string) => {
      const { core } = await getRuntime(program.opts());
      await core.destroy(id);
      output.data({ sandboxId: id, status: "destroyed" }, `Destroyed ${id}\n`);
    });

  program.command("run <project> [command...]")
    .description("run a foreground command, or deliver a detached sandbox when supported")
    .option("--ref <ref>", "branch, tag or commit (standalone only)")
    .option("--branch <branch>", "member mode: check out this branch in the delivered sandbox")
    .option("--new-branch <branch>", "member mode: create this sandbox-local branch from --branch")
    .option("--network <profile>", "host rules for the restored sandbox, replacing the project's profile")
    .option("--fail-if-missing", "do not prepare a missing snapshot")
    .option("--no-pty", "run without a pseudo-terminal")
    .option("--detach", "deliver a sandbox that survives this process")
    .addHelpText("after", "\nExamples:\n  yzc run kt-mixer -- ./gradlew check\n  yzc run kt-mixer --ref feature/foo -- pi\n  yzc run kt-mixer --no-pty -- bash\n  yzc run kt-mixer --detach --json")
    .action(async (project: string, argv: string[], commandOptions: { ref?: string; branch?: string; newBranch?: string; network?: string; failIfMissing?: boolean; detach?: boolean; pty?: boolean }) => {
      const current = await getRuntime(program.opts());
      const launchOptions = {
        project,
        ...(commandOptions.ref ? { ref: commandOptions.ref } : {}),
        ...(commandOptions.branch ? { branch: commandOptions.branch } : {}),
        ...(commandOptions.newBranch ? { newBranch: commandOptions.newBranch } : {}),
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

  program.command("backend").description("show the configured backend and its capabilities").action(async () => {
    const current = await getRuntime(program.opts());
    const spec = current.config.backend;
    if (!spec) throw new YuzhicaiError("No [backend] is configured", 2, "Declare [backend] in config.toml.");
    const registry = new BackendRegistry(() => current.config, current.db, current.env);
    output.data({ ...spec, capabilities: registry.get(spec.provider).capabilities() });
  });

  program.command("serve")
    .description("run the builder server: scheduled snapshot builds and HTTP sandbox delivery")
    .addHelpText("after", "\nRequires [server] listen in config.toml; members point [server] url at it.")
    .action(async () => {
      const current = await getRuntime(program.opts());
      const { startBuilderServer } = await import("../server/serve.js");
      const instance = await startBuilderServer({
        paths: current.paths,
        config: current.config,
        db: current.db,
        ...(current.env ? { env: current.env } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        onError: (name, error) => {
          const message = error instanceof Error ? error.message : String(error);
          stderr.write(`build failed for ${name}: ${message}\n`);
        },
      });
      output.info(`builder server listening on ${current.config.server!.listen}`);
      await new Promise<void>((resolve) => {
        const stop = () => { void instance.close().then(() => resolve()); };
        if (options.signal?.aborted) stop();
        else options.signal?.addEventListener("abort", stop, { once: true });
      });
      output.info("builder server stopped");
    });

  program.command("jobs").description("list jobs").action(async () => {
    const current = await getRuntime(program.opts());
    output.data(listJobs(current.db));
  });

  program.command("logs <job-id>").description("print a redacted job log").action(async (jobId: string) => {
    const current = await getRuntime(program.opts());
    const log = await readFile(`${current.paths.jobsDir}/${jobId}.log`, "utf8");
    output.data({ jobId, log }, log);
  });

  program.command("doctor").description("check configuration, backend capabilities and secret references").action(async () => {
    const current = await getRuntime(program.opts());
    const registry = new BackendRegistry(() => current.config, current.db, current.env);
    const checks = await runDoctor({
      config: current.config,
      db: current.db,
      backend: (id) => registry.get(id),
      ...(current.env ? { env: current.env } : {}),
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
      const fields = error.issues
        .map((issue) => (issue.path.length ? `${issue.path.join(".")}: ${issue.message}` : issue.message))
        .join("; ");
      output.error(`Invalid configuration: ${fields}`, "Fix the reported TOML fields and retry.");
      return 2;
    }
    output.error(error instanceof Error ? error.message : String(error), "Inspect the command and configuration, then retry.");
    return 1;
  } finally {
    if (runtime?.db.$client.open) runtime.db.$client.close();
  }
}
