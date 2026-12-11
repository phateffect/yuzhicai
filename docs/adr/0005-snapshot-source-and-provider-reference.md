# ADR 0005: Snapshot source and provider references

A snapshot carries a fingerprint of the repository, branch, guest workspace, mise trust setting, driver and template used during preparation. Incremental prepare and restore require a matching fingerprint. Existing snapshots without one remain available for listing, pinning and retention. A fresh prepare starts from the selected template.

The adapter chooses its snapshot location. SQLite publishes the reference and expiration returned by the adapter. Gondolin can reserve a checkpoint path before creation so interrupted local writes remain discoverable. Its adapter handles discovery and cleanup of local checkpoint files.

Amended by ADR 0011: reserving a checkpoint path before creation and discovering local checkpoint files were Gondolin-only and were removed. A snapshot row is inserted with the reference the provider returns and published only after the complete prepare.