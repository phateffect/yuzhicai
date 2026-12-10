import { spawn } from "node:child_process";
import type { BaseImageSpec } from "../config/schema.js";
import { ProviderError, UnsupportedCapabilityError } from "../core/errors.js";

export type BaseImageEngine = "docker" | "podman";
export type BaseImageEngineProbe = (engine: BaseImageEngine, signal: AbortSignal | undefined) => Promise<boolean>;
export type BaseImageEngineDetector = (signal: AbortSignal | undefined) => Promise<BaseImageEngine>;

export type BaseImageRunner = (
  engine: BaseImageEngine,
  args: string[],
  signal: AbortSignal | undefined,
  stderr: NodeJS.WritableStream,
) => Promise<void>;

export interface BaseImageBuildResult {
  image: string;
  engine: BaseImageEngine;
  platform: "linux/amd64";
}

const baseImageEngineAvailable: BaseImageEngineProbe = (engine, signal) => new Promise((resolve) => {
  const child = spawn(engine, ["info"], { stdio: "ignore", timeout: 5000, ...(signal ? { signal } : {}) });
  child.once("error", () => resolve(false));
  child.once("close", (code) => resolve(code === 0));
});

export async function detectBaseImageEngine(
  signal: AbortSignal | undefined,
  probe: BaseImageEngineProbe = baseImageEngineAvailable,
): Promise<BaseImageEngine> {
  for (const engine of ["docker", "podman"] as const) {
    signal?.throwIfAborted();
    if (await probe(engine, signal)) return engine;
    signal?.throwIfAborted();
  }
  throw new UnsupportedCapabilityError(
    "No available Docker or Podman build engine was found.",
    "Install and start Docker or Podman, or set [base-image].engine to an available engine.",
  );
}

export function baseImageBuildArguments(build: BaseImageSpec): string[] {
  return [
    "build",
    "--platform", build.platform,
    "--file", build.dockerfile,
    "--build-arg", `BASE_IMAGE=${build.baseImage}`,
    "--build-arg", `MISE_DEFAULT_TOOLS=${build.miseDefaultTools.join(" ")}`,
    ...(build.proxy ? [
      "--build-arg", `BUILD_HTTP_PROXY=${build.proxy}`,
      "--build-arg", `BUILD_HTTPS_PROXY=${build.proxy}`,
    ] : []),
    ...(build.noProxy ? ["--build-arg", `BUILD_NO_PROXY=${build.noProxy}`] : []),
    "--tag", build.image,
    build.context,
  ];
}

const runBaseImageBuild: BaseImageRunner = (engine, args, signal, stderr) => new Promise((resolve, reject) => {
  const child = spawn(engine, args, { stdio: ["ignore", "pipe", "pipe"], ...(signal ? { signal } : {}) });
  child.stdout?.pipe(stderr, { end: false });
  child.stderr?.pipe(stderr, { end: false });
  child.once("error", (error) => reject(new ProviderError(
    `Unable to run ${engine}: ${error.message}`,
    "Install the configured build engine or select another engine in [base-image].",
  )));
  child.once("close", (code, terminationSignal) => {
    if (code === 0) {
      resolve();
      return;
    }
    const outcome = code === null ? `terminated by ${terminationSignal ?? "an unknown signal"}` : `failed with exit code ${code}`;
    reject(new ProviderError(
      `${engine} base image build ${outcome}`,
      "Check the Dockerfile, build arguments and network connectivity.",
    ));
  });
});

export async function buildBaseImage(
  build: BaseImageSpec,
  signal: AbortSignal | undefined,
  runner: BaseImageRunner = runBaseImageBuild,
  stderr: NodeJS.WritableStream = process.stderr,
  detectEngine: BaseImageEngineDetector = detectBaseImageEngine,
): Promise<BaseImageBuildResult> {
  const engine = build.engine ?? await detectEngine(signal);
  await runner(engine, baseImageBuildArguments(build), signal, stderr);
  return { image: build.image, engine, platform: build.platform };
}
