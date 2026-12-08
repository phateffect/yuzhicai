import type { Config } from "../config/schema.js";
import type { AppDatabase } from "../db/database.js";
import { AliyunTemplateBuilder } from "./e2b/template.js";
import { AliyunE2BDriver } from "./e2b/aliyun.js";
import type { SecretEnvironment } from "../network/secrets.js";
import { GondolinDriver } from "./gondolin/driver.js";
import type { Backend } from "./types.js";

export class BackendRegistry {
  readonly #drivers = new Map<string, Backend>();

  constructor(private readonly config: Config, private readonly snapshotsDir: string, private readonly db: AppDatabase, private readonly env?: SecretEnvironment) {}

  get(id: string): Backend {
    const existing = this.#drivers.get(id);
    if (existing) return existing;
    const spec = this.config.backends[id];
    if (!spec) throw new Error(`Unknown backend: ${id}`);
    const driver = spec.driver === "gondolin"
      ? new GondolinDriver(spec, this.snapshotsDir)
      : new AliyunE2BDriver(spec, this.env, undefined, spec.build ? new AliyunTemplateBuilder(this.db, spec.build, undefined, this.env) : undefined);
    this.#drivers.set(id, driver);
    return driver;
  }
}
