# ADR 0012: Two-phase sandbox delivery

## Decision

A restored sandbox is delivered in four steps:

1. Restore it with the project's `snapshot` phase and update Git to the latest default branch, or check out `--ref`.
2. Run `mise install` and `mise run prepare` again with the same access.
3. Clear every credential on the sandbox, then apply only what the `runtime` phase selects.
4. Deliver it with the runtime environment.

The Backend contract gains one required method, `applyNetwork(sandbox, network)`. The Aliyun adapter implements it with two `updateNetwork` calls: first the host selectors with empty rules, then the runtime rules when there are any.

## Rationale

Refreshing a snapshot needs the same access as preparing it: a private repository still needs its Git token, and `mise run prepare` still needs the package registries. A delivered sandbox should not keep that access. Selecting credentials per phase at restore time cannot express both needs in one sandbox, so the switch happens on the live sandbox between the refresh and delivery.

The E2B SDK documents `updateNetwork` as an atomic replacement, so the second call alone would remove earlier rules. Clearing first keeps the guarantee if the Provider ever merged rule sets, and makes the step explicit in job logs. A failed switch destroys the sandbox: nothing is delivered with preparation credentials.

## Consequences

`runtime.authorizations` no longer needs to include the repository host for `--ref` to work. `applyNetwork` is required, so a future backend must be able to replace credentials on a running sandbox before it can deliver one. Each run costs two extra provider calls. The switch is covered by adapter and integration doubles only; see `docs/capability-validation.md`.
