import { inspect } from "node:util";
import pino, { type Logger } from "pino";

export class Output {
  readonly #logger: Logger;
  json = false;

  constructor(private readonly stdout: NodeJS.WritableStream, private readonly stderr: NodeJS.WritableStream) {
    this.#logger = pino({ level: "info", base: null, timestamp: false }, {
      write: (line: string) => { stderr.write(line); },
    });
  }

  data(value: unknown, human?: string): void {
    if (this.json) this.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
    else this.stdout.write(human ?? `${inspect(value, { depth: 6, colors: false, compact: false })}\n`);
  }

  info(message: string): void {
    this.#logger.info(message);
  }

  error(message: string, fix?: string): void {
    this.stderr.write(`Error: ${message}\n`);
    if (fix) this.stderr.write(`Fix: ${fix}\n`);
  }
}
