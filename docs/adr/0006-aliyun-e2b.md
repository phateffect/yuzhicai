# ADR 0006: Prioritize Aliyun E2B

Use Aliyun's E2B-compatible control plane through a pinned E2B SDK. Use second-generation templates with Snapshot enabled. Publish the opaque snapshot ID and record the documented default lifetime from the start of creation. Keep Gondolin available for explicit local use.

The first Aliyun adapter accepts only an empty public network profile. Credential injection, constrained network policies and detached access require separate provider validation. The native SDK handle remains internal because its connection config holds the API key.

Amended by ADR 0011: Gondolin is no longer available; Aliyun is the only backend.