# ADR 0021 — Sandbox ownership during execution and recovery

Accepted.

Standalone runs, member connections and builder deliveries share the job and
sandbox lifecycle in `src/jobs/sandbox.ts`. Each caller still selects its
network phase and decides which workspace commands to run. Snapshot builds
retain their own publication transaction and share command execution and
temporary sandbox cleanup with runs.

The job owns a sandbox while it is `preparing` or `ready`. A foreground
command runs in a `ready` sandbox. Success requires confirmed destruction,
even when the command returns a nonzero exit code. A builder handover or
independent delivery records `delivered` and job success together after
checking cancellation and lease ownership. Only the independent delivery
stores the local owner's detached descriptor.

Recovery reads active owners, interrupts stale jobs and selects temporary
sandboxes in one SQLite IMMEDIATE transaction. Cleanup and explicit destroy
share a per-sandbox lease. Provider calls run outside transactions. Temporary
cleanup checks the record before the call and verifies the lease and state
again before writing the outcome. Recovery skips delivered records, including
those created by older versions.
