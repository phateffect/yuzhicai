# ADR 0001: Thin Gondolin SDK adapter

## Decision

Use `@earendil-works/gondolin` directly behind the internal Backend interface. Do not wrap the CLI, reimplement the daemon protocol, or expose generic sandbox operations through yuzhicai's public API.

## Rationale

The SDK provides typed VM creation, argv execution, checkpoints, resume overlays, sessions and host-mediated networking. A thin adapter preserves those semantics and keeps cleanup testable. CLI parsing and daemon-protocol duplication would add failure modes without delivering additional project value.

## Consequences

`VM.create` and `checkpoint.resume` are isolated in `GondolinDriver`. QEMU and krun are explicit `vmm` choices; failures never trigger silent fallback. Public Core remains limited to projects, preparation, snapshots and environment delivery. The direct SDK VM is Embedded: foreground CLI execution keeps the creator alive, and `launch` returns the native VM with explicit disposal ownership. Detached delivery is rejected without a daemon or supervisor.

Superseded by ADR 0011: Gondolin support was removed, and with it the only Embedded backend and its native VM handle. Foreground run keeps owning the sandbox until the command exits.