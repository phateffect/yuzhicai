import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolvePaths } from "../../src/config/paths.js";
import { parseConfig, type Config } from "../../src/config/schema.js";
import { createDatabase, type AppDatabase } from "../../src/db/database.js";
import { startBuilderServer } from "../../src/server/serve.js";
import { YuzhicaiError } from "../../src/core/errors.js";
import { FakeBackend } from "../helpers/fake-backend.js";

let directory: string;
let db: AppDatabase;
let config: Config;
let backend: FakeBackend;
const env = { YZC_TEST_TOKEN: "test-token", GIT_TOKEN: "real-canary" };

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yzc-serve-"));
  db = createDatabase(":memory:");
  backend = new FakeBackend();
  config = parseConfig({
    backend: { provider: "aliyun", region: "cn-beijing", teamId: "team-test", template: "coding-base" },
    server: { listen: "127.0.0.1:0", token: "env:YZC_TEST_TOKEN" },
    authorizations: { git: { host: "git.example.test", type: "gitlab", args: { token: "env:GIT_TOKEN" } } },
    projects: {
      app: {
        repository: "https://git.example.test/team/app.git",
        branch: "main",
        enabled: true,
        trusted: true,
        schedule: "1h",
        snapshot: { authorizations: ["git"], envs: {} },
        runtime: { authorizations: [], envs: {} },
      },
    },
  });
});

afterEach(async () => {
  db.$client.close();
  await rm(directory, { recursive: true, force: true });
});

describe("startBuilderServer", () => {
  it("rejects a configuration without the builder role", async () => {
    const member = parseConfig({
      backend: config.backend,
      server: { url: "https://builder.example.com", token: "env:YZC_TEST_TOKEN" },
      projects: {},
    });
    await expect(startBuilderServer({
      paths: resolvePaths({ stateDir: join(directory, "state") }), config: member, db, env,
    })).rejects.toBeInstanceOf(YuzhicaiError);
  });

  it("builds on schedule and serves delivery over HTTP with the composed backend", async () => {
    const paths = resolvePaths({ configFile: join(directory, "config.toml"), stateDir: join(directory, "state") });
    const instance = await startBuilderServer({
      paths, config, db, env, backend: () => backend, tickMs: 10,
    });

    // The scheduler's first tick builds the project with the builder provenance.
    const deadline = Date.now() + 5_000;
    while (!backend.snapshotNames.length && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(backend.snapshotNames.length).toBeGreaterThan(0);

    const base = `http://127.0.0.1:${instance.port}`;
    const auth = { authorization: "Bearer test-token" };
    const info = await (await fetch(`${base}/projects/app`, { headers: auth })).json();
    expect(info).toMatchObject({ name: "app", head: { commit: "a82f9c1", preparedBy: "builder" } });

    const request = () => fetch(`${base}/projects/app/sandboxes`, {
      method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ branch: "main" }),
    });
    const [delivery, another] = await Promise.all([request(), request()]);
    expect(delivery.status).toBe(200);
    expect(another.status).toBe(200);
    expect((await another.json() as { sandboxId: string }).sandboxId).not.toBe(
      (await delivery.clone().json() as { sandboxId: string }).sandboxId,
    );
    expect(await delivery.json()).toMatchObject({ project: "app", branch: "main", commit: "a82f9c1" });

    await instance.close();
  });
});
