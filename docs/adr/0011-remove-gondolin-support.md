# ADR 0011: Remove Gondolin support

## Decision

Remove the Gondolin local VM backend and everything that existed only for it: the driver and its placeholder-based network compiler, the `@earendil-works/gondolin` dependency and the `zig` build tool, the QEMU and krun contracts, the example configuration, and the `provider = "gondolin"` schema. Aliyun E2B is the only backend.

The internal Backend contract loses the hooks that only a local VM could implement: reserving a checkpoint path before creation, listing orphaned checkpoint files for GC, the in-process native handle with `launch()`, and the "snapshot terminates its source" capability. PTY and detached delivery remain as capability-gated paths that fail closed on Aliyun.

## Rationale

Gondolin carried the Embedded lifecycle, native handles and local checkpoint files. Every one of them needed code that no other provider can exercise, and its credentials were bound into a VM at creation, so a sandbox could not move from its preparation credentials to a narrower runtime set. Aliyun can replace the egress rules of a running sandbox, which makes two-phase delivery possible (ADR 0012). Supporting one provider keeps the capability model honest: what remains is either verified against Aliyun or fails closed.

## Consequences

`provider` accepts only `aliyun`. `launch()` and `EnvironmentHandle` are gone from the public API; `run` and `detach` remain. `recover()` marks unfinished sandboxes as orphaned, because Aliyun does not document reconnection. `allowedInternal` is removed from network profiles; managed VPC templates use `allowed` and `denied`. Snapshots keep their `aliyun` backend ID and fingerprints, so existing Aliyun snapshots stay reusable. The earlier Gondolin validation record is archived under `docs/archive/` and is not evidence for the shipped tool.

`recover()` keeps unfinished sandboxes with removed backend IDs visible as orphaned. GC skips snapshots with removed backend IDs. For the current Aliyun backend, the later scope validation documents which snapshot fingerprints remain reusable. [Config writers and snapshot scope](0014-config-writers-and-snapshot-scope.md)
