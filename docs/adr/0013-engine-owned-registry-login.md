# ADR 0013: The engine owns its registry login

## Decision

`yzc build` never logs in to an image registry and never handles the local engine's registry password. Before a build that pushes, it confirms that Docker or Podman is already logged in to the registry named by `image.tag`, and otherwise stops with the `docker login` or `podman login` command to run. The same login covers pulling a private `baseImage` and the push.

`[backend.imageRegistry].auth` is used for one purpose: the provider's template builder passes it to the template API to pull the image. It is resolved on the host before any OpenAPI call and stays out of fingerprints and resource tags.

No registry credential becomes a build argument, an image layer or a process argument.

## Rationale

A login performed into a temporary credential directory would let the push work but not the build, which pulls the base image with the engine's own configuration. Using the user's existing login everywhere is simpler, needs no secret handling in yuzhicai, and matches how the image is pulled while a template is built.

Docker has no query for login state. yuzhicai reads `config.json` for a stored `auth` entry and, when a credential store or helper is configured, asks `docker-credential-<helper>` for the registry and keeps only whether a username came back. Podman answers `login --get-login` directly.

## Consequences

A missing or expired login fails before the long build with an actionable message, and a push can still fail later when the provider rejects the stored login. Credential helpers that prompt or are missing from `PATH` count as not logged in. The check is skipped for `--no-push`. These paths are covered by scripted doubles and a Podman 6.0.2 probe on the development host; see `docs/capability-validation.md`.
