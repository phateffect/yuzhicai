# ADR-0020 — Run the prepare task twice before snapshotting

Accepted.

A project task can generate files that its next invocation reads as inputs.
A second pass gives the build tool a chance to record that state without
requiring project-specific cleanup in yuzhicai.

Clean and incremental builds run `mise install` once and `mise run prepare`
twice in order, with the same workspace and snapshot-phase access. Both
passes must succeed. Either failure ends the build and preserves the head.
Prepare tasks should be idempotent and reuse existing outputs to keep the
second pass fast. Cache hits depend on the project's build tools and inputs.

Standalone run and branch delivery refreshes keep one pass. Plain create
continues to skip Git and mise refreshes.
