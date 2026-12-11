# ADR 0004: Embedded and detached environment consumption

## Decision

Keep native snapshots as the primary artifact. Support foreground CLI commands and in-process native handles for Embedded backends, and make detached sandbox delivery conditional on explicit provider capabilities.

`yzc run <project> -- <command>` owns the sandbox until command completion, destroys it and returns the command exit code. `yuzhicai.launch()` returns the provider-native handle and transfers disposal ownership to the caller. `yzc run --detach --json` fails with `UnsupportedCapabilityError` on Gondolin because its direct SDK VM stops with the creator process.

## Rationale

Real QEMU validation confirmed both external reconnection while the creator is alive and VM termination after creator exit. A foreground process or caller-owned native handle matches that lifecycle without hiding it. A detached descriptor would be invalid on Gondolin.

## Consequences

Gondolin supports interactive and non-interactive foreground execution through native SDK streaming and PTY APIs. It does not support detached delivery. No daemon, background supervisor, sandbox gateway, process proxy or remote execution server is introduced. Public APIs do not expose generic exec, file or process-management operations.

Amended by ADR 0011: the Gondolin driver, the in-process `launch()` handle and the Embedded/Detached naming are gone. `yzc run <project> -- <command>` and the capability-gated `detach` remain, and the Aliyun adapter fails closed on detached delivery for the same reason: independent lifetime, external access and persistent authentication are unproven.