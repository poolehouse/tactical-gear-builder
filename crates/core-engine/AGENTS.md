# core-engine AGENTS

- **Primary owner / phase:** Claude (`spec-05/core-engine`) Phase 0/1.
- **Scope:** pure domain/solver/schema/types/spatial/pricing/compliance logic; additive Spec 05 schema under `src/schema/`.
- **Allowed deps:** serde/serde_json/thiserror/uuid (and existing workspace-safe pure crates only). No I/O, no async, no network, no DB, no filesystem.
- **Forbidden:** no imports from `api-server`, `store`, `data-ingest`, `wasm-engine`, `frontend`; no HTTP/poller logic; no UI code.
- **Spec 05 rules:** preserve Spec 04 API compatibility; integer cents (`i64`) for money paths; bounded BFS adapter pathfinding max depth 4; fail-closed validation.
- **Local test command:** `cargo test -p core-engine`
