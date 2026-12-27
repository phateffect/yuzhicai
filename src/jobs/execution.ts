import type { Backend, Command, ExecResult, SandboxRef } from "../backends/types.js";
import { ProviderError, YuzhicaiError } from "../core/errors.js";
import type { AppDatabase } from "../db/database.js";
import { updateJob } from "../db/jobs.js";
import { renewLease, type LeaseInput } from "../db/leases.js";
import { redact } from "../network/secrets.js";
import { JobLogger } from "./logger.js";

interface JobExecutionOptions {
  db: AppDatabase;
  backend: Backend;
  lease: LeaseInput;
  jobsDir: string;
  secrets: string[];
  signal?: AbortSignal | undefined;
  operation: "Prepare" | "Run" | "Delivery";
}

function commandLabel(command: Command): string {
  return command.label ?? command.argv.join(" ");
}

/** The caller owns the job and lease for the duration of the operation. */
export class JobExecution {
  readonly #logger: JobLogger;

  constructor(private readonly options: JobExecutionOptions) {
    this.#logger = new JobLogger(options.jobsDir, options.lease.owner, options.secrets);
  }

  async step(label: string): Promise<void> {
    const { db, lease, secrets, signal, operation } = this.options;
    if (signal?.aborted) throw new YuzhicaiError(`${operation} cancelled`, 130, "Retry when ready.");
    if (!renewLease(db, lease)) throw new Error(operation === "Prepare" ? "Prepare lease lost" : "Restore lease lost");
    updateJob(db, lease.owner, { currentStep: redact(label, secrets) });
    await this.#logger.step(label);
  }

  /** Foreground commands return their own exit status to the caller. */
  async exec(sandbox: SandboxRef, command: Command): Promise<ExecResult> {
    const { backend, signal } = this.options;
    await this.step(commandLabel(command));
    const result = await backend.exec(sandbox, signal ? { ...command, signal } : command);
    await this.#logger.result(result);
    return result;
  }

  async checked(sandbox: SandboxRef, command: Command): Promise<ExecResult> {
    const result = await this.exec(sandbox, command);
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      const message = `${commandLabel(command)} failed with exit code ${result.exitCode}${detail ? `: ${detail}` : ""}`;
      throw new ProviderError(redact(message, this.options.secrets));
    }
    return result;
  }

  async commit(sandbox: SandboxRef, cwd: string, env: Record<string, string>): Promise<string> {
    const result = await this.checked(sandbox, { argv: ["git", "rev-parse", "HEAD"], cwd, env });
    const commit = result.stdout.trim();
    if (!commit) throw new ProviderError("Missing Git commit");
    return commit;
  }
}
