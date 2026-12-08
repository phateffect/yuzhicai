import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parse, stringify } from "smol-toml";
import { parseConfig, type Config } from "./schema.js";

function declarations(config: Config) {
  const backends = Object.fromEntries(Object.entries(config.backends).map(([id, backend]) => {
    if (backend.driver !== "e2b" || !backend.build) return [id, backend];
    const { template: _alias, build, ...declaration } = backend;
    if (!build.sizes) return [id, { ...declaration, build }];
    const { cpu: _cpu, memoryGiB: _memory, ...batch } = build;
    return [id, { ...declaration, build: batch }];
  }));
  return { ...config, backends };
}

export class ConfigStore {
  #queue: Promise<void> = Promise.resolve();

  constructor(readonly configFile: string) {}

  async load(): Promise<Config> {
    try {
      const source = await readFile(this.configFile, "utf8");
      return parseConfig(parse(source, { unsafeKeyBehaviour: "throw" }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return parseConfig({});
      throw error;
    }
  }

  update(mutator: (config: Config) => void | Promise<void>): Promise<Config> {
    const operation = this.#queue.then(async () => {
      const current = await this.load();
      const draft = structuredClone(current);
      await mutator(draft);
      const config = parseConfig(declarations(draft));
      await this.#write(config);
      return config;
    });
    this.#queue = operation.then(() => undefined, () => undefined);
    return operation;
  }

  async #write(config: Config): Promise<void> {
    const directory = dirname(this.configFile);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const temporary = join(directory, `.config.${process.pid}.${crypto.randomUUID()}.tmp`);
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(temporary, "wx", 0o600);
      await handle.writeFile(stringify(declarations(config)), "utf8");
      await handle.sync();
      await handle.close();
      handle = undefined;
      await rename(temporary, this.configFile);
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
