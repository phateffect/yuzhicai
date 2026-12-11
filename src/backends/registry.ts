import { aliyunTemplateSpec, type Config } from "../config/schema.js";
import type { AppDatabase } from "../db/database.js";
import type { SecretEnvironment } from "../network/secrets.js";
import type { Backend } from "./types.js";
import { AliyunE2BDriver } from "./e2b/aliyun.js";
import { AliyunTemplateBuilder } from "./e2b/template.js";

/** Resolves the single configured backend. `id` must name its provider when given. */
export class BackendRegistry {
  #driver: Backend | undefined;
  #config: () => Config;

  constructor(config: Config | (() => Config), private readonly db: AppDatabase, private readonly env?: SecretEnvironment) {
    this.#config = typeof config === "function" ? config : () => config;
  }

  get(id?: string): Backend {
    if (this.#driver) return this.#driver;
    const spec = this.#config().backend;
    if (!spec) throw new Error("No [backend] is configured in config.toml");
    if (id !== undefined && id !== spec.provider) throw new Error(`Unknown backend: ${id}`);
    const template = typeof spec.template === "object" ? aliyunTemplateSpec(spec)! : undefined;
    const builder = template ? new AliyunTemplateBuilder(this.db, template, undefined, this.env) : undefined;
    this.#driver = new AliyunE2BDriver(
      spec,
      this.env,
      undefined,
      template && builder ? { template, ensure: (signal, size, options) => builder.ensure(signal, size, options) } : undefined,
    );
    return this.#driver;
  }
}
