import type { Config } from "../config/schema.js";
import { AliyunE2BDriver } from "./e2b/aliyun.js";
import type { SecretEnvironment } from "../network/secrets.js";
import { GondolinDriver } from "./gondolin/driver.js";
import type { Backend } from "./types.js";

export class BackendRegistry {
  readonly #drivers = new Map<string, Backend>();

  constructor(private readonly config: Config, private readonly snapshotsDir: string, private readonly env?: SecretEnvironment) {}

  get(id: string): Backend {
    const existing = this.#drivers.get(id);
    if (existing) return existing;
    const spec = this.config.backends[id];
    if (!spec) throw new Error(`Unknown backend: ${id}`);
    const driver = spec.driver === "gondolin"
      ? new GondolinDriver(spec, this.snapshotsDir)
      : new AliyunE2BDriver(spec, this.env);
    this.#drivers.set(id, driver);
    return driver;
  }
}
