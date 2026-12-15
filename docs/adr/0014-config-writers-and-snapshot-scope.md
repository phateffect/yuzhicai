# ADR 0014 Config writers and snapshot scope

Config Store writers reserve a SQLite write lock in the directory shared by the three TOML files. They hold it from the initial read through the last atomic file replacement. SQLite releases the reservation when a writer exits, including after a crash. The lock database contains no configuration and stays in place for subsequent writers.

Snapshots created from a prebuilt Aliyun Template ID include the configured region and Team in the source fingerprint. A legacy fingerprint based on the Template ID alone cannot verify either field. Those snapshots remain available for listing and pinning under the current backend and require a fresh prepare for reuse. Managed templates already bind region and Team through the build fingerprint, which stays compatible. [ADR 0016](0016-drop-snapshot-source-fingerprint.md) later removes source fingerprints entirely; this paragraph is historical.
