# ADR 0009: Configured local base-image builds

## Decision

Use the optional `[base-image]` block for local OCI image builds. It declares the output tag, base image, optional Docker/Podman engine override, Dockerfile, build context, user-global mise tool specifications and optional non-secret proxy values. The platform is fixed to `linux/amd64`. When the engine is omitted, probe `docker info` and then `podman info`, using the first available engine. `yzc build --base-image` maps these values to engine arguments directly without a shell.

Keep local image builds separate from Aliyun template builds. The base-image mode does not push, call provider APIs or alter `yzc build --backend` behavior. Relative paths use the command's working directory.

The optional `proxy` value maps to both `BUILD_HTTP_PROXY` and `BUILD_HTTPS_PROXY`; `noProxy` maps to `BUILD_NO_PROXY`. Unlike Docker BuildKit, Podman/Buildah does not reliably inject undeclared proxy arguments into `RUN`, and inherited empty environment variables can mask standard names. Explicit custom arguments work across both engines. Proxy URLs reject embedded credentials because custom arguments can appear in build history; values are not persisted as runtime environment variables.

## Rationale

A single declaration removes repeated build-argument plumbing while keeping local image creation explicit and provider-independent. Literal non-secret proxies and argument-array execution prevent accidental credential persistence and shell interpretation.
