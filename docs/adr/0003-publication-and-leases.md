# ADR 0003: Transactional publication and SQLite leases

## Decision

Treat native snapshots as immutable pending artifacts until every prepare step succeeds. Publish a snapshot and update `snapshot_heads` in one SQLite `IMMEDIATE` transaction. Use p-queue only for in-process limits and SQLite leases for cross-process exclusion and resource protection.

## Rationale

A failed or older result must not replace a newer successful head. Memory-only locks cannot coordinate independent CLI processes. Pins, restore leases and delivered-sandbox metadata give GC explicit protection rules without pretending yuzhicai can observe every native SDK consumer.

## Consequences

Publication rejects older timestamps. Prepare leases are renewed at every step and released in `finally`. Recovery marks jobs without a live owner lease as interrupted, cleans only temporary resources with proven reconnection support, and never destroys delivered sandboxes.
