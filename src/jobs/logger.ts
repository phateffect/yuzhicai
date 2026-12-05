import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ExecResult } from "../backends/types.js";
import { redact } from "../network/secrets.js";

export class JobLogger {
  readonly file: string;

  constructor(jobsDir: string, jobId: string, private readonly secrets: Iterable<string>) {
    this.file = join(jobsDir, `${jobId}.log`);
  }

  async step(step: string): Promise<void> {
    await this.#append(`step: ${step}\n`);
  }

  async result(result: ExecResult): Promise<void> {
    let text = `exit: ${result.exitCode}\n`;
    if (result.stdout) text += `stdout:\n${result.stdout}`;
    if (result.stderr) text += `stderr:\n${result.stderr}`;
    await this.#append(text);
  }

  async #append(text: string): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await appendFile(this.file, redact(text, this.secrets), { mode: 0o600 });
  }
}
