# DRYRAG ownership

Read the [ownership contract](docs/plans/2026-11-19-2255-feat-dryrag-plan.md#ownership) before changing a public API or adding a function.

- Own the decisions that determine which artifact to reuse, revise, generate, join or publish. Own the evidence, identity, freshness and conditional-write rules that make those decisions correct.
- Use the existing Node.js API, project dependency or host client for general functionality. For each new function, identify the DRYRAG rule it enforces and explain why the existing API alone cannot express it. Remove wrappers that only rename or forward an existing API.
- Keep the public plugin system. Use Avvio for registration, startup order, errors and shutdown. Ship integrations as native Avvio plugins and ESM exports. A plugin connects a provider to the artifact library. Use Unstorage drivers and mounts for storage. Accept existing host clients. Keep the direct package options available for hosts that already manage their dependencies.
- Before replacing an in-house infrastructure component, identify the capability it provided. Keep that capability available through a maintained dependency and verify it with a separately installed consumer.
- Use existing clients for Git, GitHub, MCP, model calls, locks and database transactions. Put only artifact-specific conditions around those operations. The distributed coordinator must check the claim and the expected revision in the same transaction.
- Exercise both the json-render and repository skill workflows after lifecycle or retrieval changes. For public integration changes, verify an installed tarball with an independently packaged storage driver. For judge changes, run the release evaluation on a single fixed model and profile and record failed cases.
