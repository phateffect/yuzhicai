import { describe, expect, it, vi } from "vitest";
import { baseImageBuildArguments, buildBaseImage, detectBaseImageEngine } from "../../src/images/base.js";
import { parseConfig } from "../../src/config/schema.js";

function declaration() {
  return parseConfig({
    "base-image": {
      image: "registry.example.test/team/yuzhicai:1.8.0",
      baseImage: "registry.example.test/runtime/base:v0.0.52",
      engine: "podman",
      miseDefaultTools: ["fd@10.5.2", "rg@16.0.0"],
      proxy: "http://proxy.example.test:1080",
      noProxy: "localhost,127.0.0.1",
    },
  })["base-image"]!;
}

describe("base image build", () => {
  it("maps the configuration to Docker-compatible build arguments", () => {
    expect(baseImageBuildArguments(declaration())).toEqual([
      "build",
      "--platform", "linux/amd64",
      "--file", "images/yuzhicai-pi/Dockerfile",
      "--build-arg", "BASE_IMAGE=registry.example.test/runtime/base:v0.0.52",
      "--build-arg", "MISE_DEFAULT_TOOLS=fd@10.5.2 rg@16.0.0",
      "--build-arg", "BUILD_HTTP_PROXY=http://proxy.example.test:1080",
      "--build-arg", "BUILD_HTTPS_PROXY=http://proxy.example.test:1080",
      "--build-arg", "BUILD_NO_PROXY=localhost,127.0.0.1",
      "--tag", "registry.example.test/team/yuzhicai:1.8.0",
      "images/yuzhicai-pi",
    ]);
  });

  it("runs the configured engine without a shell and returns a stable descriptor", async () => {
    const runner = vi.fn(async (_engine: string, _args: string[], _signal: AbortSignal | undefined) => {});
    const spec = declaration();
    await expect(buildBaseImage(spec, undefined, runner)).resolves.toEqual({
      image: spec.image, engine: "podman", platform: "linux/amd64",
    });
    expect(runner).toHaveBeenCalledWith("podman", baseImageBuildArguments(spec), undefined, process.stderr);
  });

  it("auto-detects the engine when the declaration omits it", async () => {
    const { engine: _engine, ...spec } = declaration();
    const runner = vi.fn(async (_engine: string, _args: string[], _signal: AbortSignal | undefined) => {});
    const detector = vi.fn(async (_signal: AbortSignal | undefined) => "docker" as const);
    await expect(buildBaseImage(spec, undefined, runner, process.stderr, detector)).resolves.toEqual({
      image: spec.image, engine: "docker", platform: "linux/amd64",
    });
    expect(detector).toHaveBeenCalledWith(undefined);
    expect(runner).toHaveBeenCalledWith("docker", baseImageBuildArguments(spec), undefined, process.stderr);
  });

  it("tries Docker before Podman and rejects when neither engine is available", async () => {
    const probe = vi.fn(async (engine: "docker" | "podman") => engine === "podman");
    await expect(detectBaseImageEngine(undefined, probe)).resolves.toBe("podman");
    expect(probe.mock.calls.map(([engine]) => engine)).toEqual(["docker", "podman"]);
    await expect(detectBaseImageEngine(undefined, async () => false)).rejects.toThrow(/Docker.*Podman/i);
  });
});
