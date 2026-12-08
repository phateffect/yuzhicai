# ADR 0007: Managed Aliyun templates

The Aliyun backend accepts an existing Template ID or a build declaration. OpenAPI binds CPU, memory and VPC to a Gen2 template and runs the system tool installation steps. E2B consumes the resulting Template ID. Pass explicit RAM environment credentials to the template OpenAPI client. E2B operations use their own API key.

Derive the local alias from CPU and memory. Name each provider template `yuzhi-<size>-YYYY-MM-DD-<n>` using the Asia/Shanghai date and the next sequence for that size, date, region and Team. An explicit build creates a version or waits for a matching build in progress. Cold prepare reuses a template matching the current specification, including legacy names. Store the ready provider ID and request fingerprint by region, Team and alias in SQLite. A lease serializes work on the alias, and a matching provider tag lets a retry rediscover a submitted build. Publish the new ID only when the provider reports it is ready.

Managed VPC templates can use an empty network profile and rely on VPC routing and security groups. Users can supply optional exact-host rules for create and restore. Build steps use public HTTPS and do not receive project credentials.
