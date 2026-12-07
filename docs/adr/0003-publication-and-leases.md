# ADR 0003: Transactional publication and SQLite leases

## Decision

Treat native snapshots as immutable pending artifacts until every prepare step succeeds. Publish a snapshot and update `snapshot_heads` in one SQLite `IMMEDIATE` transaction. Use p-queue only for in-process limits and SQLite leases for cross-process exclusion and resource protection.

## Rationale

A failed or older result must not replace a newer successful head. Memory-only locks cannot coordinate independent CLI processes. Pins, restore leases and delivered-sandbox metadata give GC explicit protection rules without pretending yuzhicai can observe every native SDK consumer.

## Consequences

Publication checks the active prepare owner and rejects older timestamps in the same transaction. Prepare and restore leases are renewed periodically while provider calls or mise commands run. A lost lease prevents the corresponding state transition. Recovery marks jobs without a live owner lease as interrupted, cleans temporary resources with proven reconnection support, and leaves delivered sandboxes running.

GC rechecks protections and records a deletion claim in an `IMMEDIATE` transaction. Pin and restore reject claimed snapshots. A deletion lease prevents concurrent GC from processing a live claim. If deletion fails or the process exits, a later GC can retry the claimed snapshot.
