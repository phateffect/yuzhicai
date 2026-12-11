# ADR 0010: Three configuration files and phase-scoped access

## Decision

Split one configuration into three TOML files in one directory, selected by `--config`:

- `config.toml` declares the single `[backend]` (`provider = "aliyun"` or `"gondolin"`), its optional `[backend.image]` build, `[backend.imageRegistry.auth]` and `[backend.template]` declaration, `[defaults]` and host-only `[network-profiles.*]`.
- `authorizations.toml` declares `[authorizations.<name>]`: one exact host, a typed `args` table of environment references, an optional non-secret `env` table, and `availableInRuntime`.
- `runtime.toml` declares `[projects.<id>]`, each with a `snapshot` phase and a `runtime` phase that select `authorizations` and literal `envs`.

Prepare uses the snapshot phase. Run, launch and detach use the runtime phase. An authorization is available to the runtime phase only with `availableInRuntime = true`. A restored sandbox refreshes Git only when the runtime phase covers a repository host that the snapshot phase protects; otherwise it keeps the snapshot commit and rejects `--ref`.

`yzc build` turns the backend declaration into ready templates: it builds `[backend.image]` with the provider's built-in Dockerfile, pushes it when `push = true`, then builds each declared template spec from that image. Registry passwords reach the engine over standard input through a private temporary credential file that is removed afterwards.

## Rationale

The three files answer separate questions, change for separate reasons and have different audiences: infrastructure operators own the backend and image pipeline, security owns credential references, and project owners own which access each project needs. Keeping credentials out of `config.toml` and host rules out of `authorizations.toml` makes each file reviewable on its own.

Prepare needs broader access than a restored sandbox: cloning a private repository needs a Git token that an agent workspace should not keep. Phases express that difference without duplicating credentials, and `availableInRuntime` lets the credential owner cap usage independently of any project selection.

A single backend per configuration removes backend IDs from every command. Snapshots are keyed by the provider name, and another Team, region or provider uses its own configuration and state directory.

An image that templates consume must be in a registry the provider can pull from, so the build pushes by default. The push is an explicit, documented step of `yzc build`, limited to the declared image and registry; disabling it, or passing `--no-push`, keeps the image local. Passing the password over standard input and isolating credentials in a temporary directory keeps real values out of process arguments, logs and the user's engine configuration.

## Consequences

The Config Store parses each file with its own strict schema, so a table placed in the wrong file is rejected by name, and writes only documents whose content changed. Cross-file references (project phases to authorizations, projects to network profiles) are validated at load and reported with exit code 2.

Network profiles no longer carry headers or inline authorization rules. Existing `[base-image]`, `[backends.<id>]`, `[authorization.<name>]` with positional `args`, and project-level `authorizations`/`env` keys are rejected; migration is a manual reorganization. The default template installation path keeps its request shape and fingerprints, so existing managed templates and snapshot sources remain reusable. Backend IDs change for configurations that named a backend differently from its provider.

Unit and integration doubles cover the image push, the phase model and credential references. They are not Provider contract evidence; see `docs/capability-validation.md`.

Amended by ADR 0011, ADR 0012 and ADR 0013: `provider` is `aliyun` only, a restored sandbox is refreshed with its snapshot phase before the runtime phase is applied for delivery, and the local engine's registry login is the user's own.