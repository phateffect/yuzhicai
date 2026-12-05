import type { Config } from "../config/schema.js";
import { GondolinDriver } from "./gondolin/driver.js";
import type { Backend } from "./types.js";

export class BackendRegistry {
  readonly #drivers = new Map<string, Backend>();

  constructor(private readonly config: Config) {}

  get(id: string): Backend {
    const existing = this.#drivers.get(id);
    if (existing) return existing;
    const spec = this.config.backends[id];
    if (!spec) throw new Error(`Unknown backend: ${id}`);
    const driver = new GondolinDriver(spec);
    this.#drivers.set(id, driver);
    return driver;
  }
}
