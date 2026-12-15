import { closeSync, openSync } from "node:fs";
import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { parse, stringify } from "smol-toml";
import { configurationFiles } from "./paths.js";
import {
  authorizationsFileSchema, configFileSchema, parseConfigSources, runtimeFileSchema,
  type Config, type ConfigSources,
} from "./schema.js";

/** Split the validated configuration into the three documents that store it. */
export function configSources(config: Config): Required<ConfigSources> {
  return {
    config: { backend: config.backend, server: config.server, defaults: config.defaults, "network-profiles": config["network-profiles"] },
    authorizations: { authorizations: config.authorizations },
    runtime: { projects: config.projects },
  };
}

async function withConfigWriteLock<T>(directory: string, write: () => Promise<T>): Promise<T> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, ".yuzhicai-config-lock.db");
  try {
    closeSync(openSync(path, "wx", 0o600));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  // Hold a SQLite write reservation until the TOML replacements finish. A dead process releases it.
  const lock = new Database(path, { timeout: 0 });
  try {
    const deadline = performance.now() + 5000;
    for (;;) {
      try {
        lock.exec("BEGIN IMMEDIATE");
        break;
      } catch (error) {
        if (!(error instanceof Database.SqliteError) || error.code !== "SQLITE_BUSY" || performance.now() >= deadline) throw error;
        await delay(25);
      }
    }
    return await write();
  } finally {
    lock.close();
  }
}

export class ConfigStore {
  #queue: Promise<void> = Promise.resolve();
  readonly authorizationsFile: string;
  readonly runtimeFile: string;

  constructor(readonly configFile: string) {
    ({ authorizationsFile: this.authorizationsFile, runtimeFile: this.runtimeFile } = configurationFiles(configFile));
  }

  async load(): Promise<Config> {
    return (await this.#read()).config;
  }

  update(mutator: (config: Config) => void | Promise<void>): Promise<Config> {
    const operation = this.#queue.then(() => withConfigWriteLock(dirname(this.configFile), async () => {
      const { config: current, sources } = await this.#read();
      const draft = structuredClone(current);
      await mutator(draft);
      const config = parseConfigSources(configSources(draft));
      const updated = configSources(config);
      for (const [file, schema, source, value] of [
        [this.configFile, configFileSchema, sources.config, updated.config],
        [this.authorizationsFile, authorizationsFileSchema, sources.authorizations, updated.authorizations],
        [this.runtimeFile, runtimeFileSchema, sources.runtime, updated.runtime],
      ] as const) {
        // Write only a document whose content changed; an absent file stays absent when it has nothing to declare.
        if (stringify(schema.parse(value)) !== stringify(schema.parse(source))) await this.#write(file, stringify(value));
      }
      return config;
    }));
    this.#queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async #read(): Promise<{ config: Config; sources: Required<ConfigSources> }> {
    const source = async (file: string): Promise<unknown> => {
      try {
        return parse(await readFile(file, "utf8"), { unsafeKeyBehaviour: "throw" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
        throw error;
      }
    };
    const sources = {
      config: await source(this.configFile),
      authorizations: await source(this.authorizationsFile),
      runtime: await source(this.runtimeFile),
    };
    return { config: parseConfigSources(sources), sources };
  }

  async #write(file: string, contents: string): Promise<void> {
    const directory = dirname(file);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.${basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(contents, "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, file);
      const directoryHandle = await open(directory, "r");
      await directoryHandle.sync();
      await directoryHandle.close();
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
