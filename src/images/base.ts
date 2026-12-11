import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultMiseTools, type AliyunBackendSpec } from "../config/schema.js";
import { ProviderError, UnsupportedCapabilityError, YuzhicaiError } from "../core/errors.js";

export type ImageEngine = "docker" | "podman";
export type ImageEngineProbe = (engine: ImageEngine, signal: AbortSignal | undefined) => Promise<boolean>;
export type ImageEngineDetector = (signal: AbortSignal | undefined) => Promise<ImageEngine>;

/** One engine invocation. Registry credentials never appear here: the engine uses its own login. */
export interface EngineCommand {
  engine: ImageEngine;
  args: string[];
}

export type EngineRunner = (
  command: EngineCommand,
  signal: AbortSignal | undefined,
  stderr: NodeJS.WritableStream,
) => Promise<void>;

export interface ImageBuildResult {
  image: string;
  engine: ImageEngine;
  platform: "linux/amd64";
  pushed: boolean;
}

/** Everything needed to build an image with the built-in Dockerfile of its provider. */
export interface ImageBuildPlan {
  tag: string;
  baseImage: string;
  dockerfile: string;
  context: string;
  platform: "linux/amd64";
  engine?: ImageEngine;
  miseTools: string[];
  proxy?: string;
  noProxy?: string;
}

/** Each provider ships one Dockerfile under images/<provider>; it is not configurable. */
const builtInImages = fileURLToPath(new URL("../../images/", import.meta.url));
const officialAliyunImage = (region: string) => `fc-e2b-registry.${region}.cr.aliyuncs.com/runtime/base:v0.0.52`;

export function imageBuildPlan(backend: AliyunBackendSpec): ImageBuildPlan {
  const image = backend.image;
  if (!image) throw new YuzhicaiError("Declare [backend.image] before building an image", 2);
  const directory = join(builtInImages, backend.provider);
  return {
    tag: image.tag,
    baseImage: image.baseImage ?? officialAliyunImage(backend.region),
    dockerfile: join(directory, "Dockerfile"),
    context: directory,
    platform: "linux/amd64",
    ...(image.engine ? { engine: image.engine } : {}),
    miseTools: [...new Set([...defaultMiseTools, ...image.extraMiseTools])],
    ...(image.proxy ? { proxy: image.proxy } : {}),
    ...(image.noProxy ? { noProxy: image.noProxy } : {}),
  };
}

const engineAvailable: ImageEngineProbe = (engine, signal) => new Promise((resolve) => {
  const child = spawn(engine, ["info"], { stdio: "ignore", timeout: 5000, ...(signal ? { signal } : {}) });
  child.once("error", () => resolve(false));
  child.once("close", (code) => resolve(code === 0));
});

export async function detectImageEngine(
  signal: AbortSignal | undefined,
  probe: ImageEngineProbe = engineAvailable,
): Promise<ImageEngine> {
  for (const engine of ["docker", "podman"] as const) {
    signal?.throwIfAborted();
    if (await probe(engine, signal)) return engine;
    signal?.throwIfAborted();
  }
  throw new UnsupportedCapabilityError(
    "No available Docker or Podman build engine was found.",
    "Install and start Docker or Podman, or set [backend.image].engine to an available engine.",
  );
}

export function imageBuildArguments(plan: ImageBuildPlan): string[] {
  // Only non-secret values reach the build. The base image never carries registry credentials:
  // a private pull and the later push use the engine's own login on the host.
  return [
    "build",
    "--platform", plan.platform,
    "--file", plan.dockerfile,
    "--build-arg", `BASE_IMAGE=${plan.baseImage}`,
    "--build-arg", `MISE_DEFAULT_TOOLS=${plan.miseTools.join(" ")}`,
    ...(plan.proxy ? [
      "--build-arg", `BUILD_HTTP_PROXY=${plan.proxy}`,
      "--build-arg", `BUILD_HTTPS_PROXY=${plan.proxy}`,
    ] : []),
    ...(plan.noProxy ? ["--build-arg", `BUILD_NO_PROXY=${plan.noProxy}`] : []),
    "--tag", plan.tag,
    plan.context,
  ];
}

/** The registry host of an image reference: a domain, `localhost` or a host with a numeric port. Names without one belong to Docker Hub. */
export function imageRegistryHost(tag: string): string | undefined {
  const first = tag.split("/")[0] ?? "";
  return first.includes(".") || first === "localhost" || /^[^:]+:[0-9]+$/.test(first) ? first : undefined;
}

const dockerHub = "https://index.docker.io/v1/";
const hubKeys = [dockerHub, "registry-1.docker.io", "docker.io"];

interface DockerConfig {
  auths?: Record<string, { auth?: unknown }>;
  credsStore?: string;
  credHelpers?: Record<string, string>;
}

/** Ask a `docker-credential-*` helper for a stored login. Its reply holds the secret, so it is parsed and dropped. */
function credentialHelperLoggedIn(command: string, server: string, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, ["get"], { stdio: ["pipe", "pipe", "ignore"], timeout: 5000, ...(signal ? { signal } : {}) });
    let reply = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { reply += chunk; });
    child.stdin.on("error", () => undefined);
    child.once("error", () => resolve(false));
    child.stdin.end(`${server}\n`);
    child.once("close", (code) => {
      if (code !== 0) {
        resolve(false);
        return;
      }
      try {
        resolve(Boolean((JSON.parse(reply) as { Username?: unknown }).Username));
      } catch {
        resolve(false);
      }
    });
  });
}

async function dockerLoggedIn(registry: string, hub: boolean, signal: AbortSignal | undefined): Promise<boolean> {
  const directory = process.env.DOCKER_CONFIG || join(homedir(), ".docker");
  const config = await readFile(join(directory, "config.json"), "utf8")
    .then((text) => JSON.parse(text) as DockerConfig)
    .catch(() => undefined);
  if (!config) return false;
  const keys = hub ? hubKeys : [registry];
  if (keys.some((key) => typeof config.auths?.[key]?.auth === "string" && config.auths[key].auth)) return true;
  const helper = keys.map((key) => config.credHelpers?.[key]).find(Boolean) ?? config.credsStore;
  return helper ? credentialHelperLoggedIn(`docker-credential-${helper}`, hub ? dockerHub : registry, signal) : false;
}

function podmanLoggedIn(registry: string, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn("podman", ["login", "--get-login", registry], { stdio: ["ignore", "pipe", "ignore"], timeout: 5000, ...(signal ? { signal } : {}) });
    let user = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { user += chunk; });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0 && user.trim().length > 0));
  });
}

/**
 * Whether the local engine is already logged in to the registry. yuzhicai never logs in itself:
 * the user's own login covers pulling a private base image and pushing, and no registry
 * credential reaches the build or the image.
 */
export async function registryLogin(engine: ImageEngine, registry: string | undefined, signal?: AbortSignal): Promise<boolean> {
  if (engine === "podman") return podmanLoggedIn(registry ?? "docker.io", signal);
  return dockerLoggedIn(registry ?? "docker.io", registry === undefined, signal);
}

export async function assertRegistryLogin(engine: ImageEngine, registry: string | undefined, signal?: AbortSignal): Promise<void> {
  if (await registryLogin(engine, registry, signal)) return;
  const server = registry ?? "docker.io";
  throw new YuzhicaiError(
    `${engine} is not logged in to ${server}`,
    2,
    `Run \`${engine} login ${server}\` first. yzc does not handle registry credentials for the local engine.`,
  );
}

const runEngine: EngineRunner = ({ engine, args }, signal, stderr) => new Promise<void>((resolve, reject) => {
  const subcommand = args.find((arg) => !arg.startsWith("-"));
  const child = spawn(engine, args, { stdio: ["ignore", "pipe", "pipe"], ...(signal ? { signal } : {}) });
  for (const stream of [child.stdout, child.stderr]) {
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => stderr.write(chunk));
  }
  child.once("error", (error) => reject(new ProviderError(
    `Unable to run ${engine}: ${error.message}`,
    "Install the configured build engine or select another engine in [backend.image].engine.",
  )));
  child.once("close", (code, terminationSignal) => {
    if (code === 0) {
      resolve();
      return;
    }
    const outcome = code === null ? `terminated by ${terminationSignal ?? "an unknown signal"}` : `failed with exit code ${code}`;
    reject(new ProviderError(
      `${engine} ${subcommand} ${outcome}`,
      subcommand === "push"
        ? "Check the registry address, the image tag and network connectivity."
        : "Check the Dockerfile, build arguments and network connectivity.",
    ));
  });
});

export interface ImageBuildOptions {
  /** Push the built image to the registry named by its tag with the engine's existing login. */
  push: boolean;
  signal?: AbortSignal;
  stderr?: NodeJS.WritableStream;
  runner?: EngineRunner;
  detectEngine?: ImageEngineDetector;
}

export async function buildImage(plan: ImageBuildPlan, options: ImageBuildOptions): Promise<ImageBuildResult> {
  const { signal } = options;
  const engine = plan.engine ?? await (options.detectEngine ?? detectImageEngine)(signal);
  const runner = options.runner ?? runEngine;
  const stderr = options.stderr ?? process.stderr;
  // Confirm the login before the long build, so a push cannot fail after it.
  if (options.push) await assertRegistryLogin(engine, imageRegistryHost(plan.tag), signal);
  await runner({ engine, args: imageBuildArguments(plan) }, signal, stderr);
  if (options.push) await runner({ engine, args: ["push", plan.tag] }, signal, stderr);
  return { image: plan.tag, engine, platform: plan.platform, pushed: options.push };
}
