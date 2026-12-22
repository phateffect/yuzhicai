# ADR 0018 — Independent sandboxes from prepared commits

Accepted, 2026-12-18

A caller requesting an independent workspace should be able to use the exact prepared commit without contacting Git or resolving build secrets again.

Plain `create` restores the ready head with its current host restrictions and no snapshot credentials. It skips Git refresh and mise preparation. The builder accepts `prepared: true` for this path. Explicit branch requests refresh and prepare using the snapshot phase. All paths retain the runtime credential switch and shell initialization. Existing `run` semantics are unchanged.

Both independent delivery commands require verified detached capabilities. Record ownership, snapshot provenance and job success atomically in the local database. Only the client recording a detached descriptor may list or destroy it through that state directory and provider scope. Foreground and builder handovers have separate owners. A destroy lease serializes attempts and a failed provider call leaves the record available for retry.

The list reflects local delivery history. Provider expiry, out-of-band destruction and remote builder records are not reconciled by these commands.
