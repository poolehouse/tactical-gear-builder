# Specification Index — Spec 05 / Spec 06 Disambiguation

Two distinct milestones in this repository shared the "Spec 05" label. This index replaces the earlier placeholder and points to the canonical specification for each milestone:

| Milestone | Commit | Canonical Spec | Summary |
|---|---|---|---|
| **Spec 05 (Legacy)** | `2b8248a` (`2026-11-10`) | [`SPEC_05_SQLITE_LOADOUTS.md`](./SPEC_05_SQLITE_LOADOUTS.md) | SQLite persistence layer (`crates/store`, `0001_initial_schema.sql`), append-only SHA-256 catalog revisions, `/api/v1/loadouts*` CRUD with `409` optimistic locking, audit trail, fail-closed reads. |
| **Spec 06 (formerly Spec 05B)** | `047e8e2` / `f101408` (`2026-12-26`) | [`SPEC_06_3D_CONFIGURATOR.md`](./SPEC_06_3D_CONFIGURATOR.md) | 3D WebGPU/TSL Operator V10 configurator, PALS/zipper/adapter graph, unified sUAS schema, diagnostic White-Phosphor NIR audit, 1–4 vetted allowlisted vendor pricing + poller, 18 `.glb` seed assets, `catalog_v5_seed.json` SSOT pipeline. |

> **Compatibility note:** Code symbols, SQL migrations (`0002_*`, `0003_*`), WASM functions (`*_v5`), and REST routes (`/api/v5/*`) keep their `v5` naming for backwards compatibility.
