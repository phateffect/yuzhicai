# ADR-0019 — GitLab Custom Executor

Accepted for experimental use. Cloud validation pending.

GitLab owns scheduling, scripts, checkout, cache and artifact handling. The separate
`yzc-runner` entry point maps a trusted GitLab origin and numeric project ID to a
dedicated CI project. Only ci-jvm is supported. The existing head and restore
lease select and protect the snapshot. No GitLab data is added to snapshot metadata.

Use one persistent SQLite database per Manager and backend identity. A unique
scope and Job ID bind a random execution key to a fixed snapshot. Compare-and-swap
transitions reserve creation and script execution before network I/O. Unknown
outcomes block retries. Known sandboxes are reclaimed by cleanup or deadline GC.
Unknown creation outcomes rely on bounded provider TTL. Never publish CI changes.

This adapter requires trusted CI snapshots and isolated guest Docker. It does
not change standalone create, detached run or team-mode capability gates.
