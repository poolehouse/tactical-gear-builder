# data-ingest AGENTS

- **Primary owner / phase:** Oh My Pi (`omp`) for `src/**` + scripts fixtures; OpenCode (`spec05-data`) for `data/**` (Phase 0 SSOT/migrations lane).
- **Scope:** CSV/schema normalization, fail-closed validation, seed/fixture generation helpers.
- **Allowed deps:** `core-engine` types, workspace serde/csv/clap/thiserror; no network/filesystem side channels beyond explicit CLI inputs/outputs.
- **Forbidden:** no solver/UI logic; no writes to `core-engine/`, `wasm-engine/`, `api-server/src/`, `frontend/src/`; no CN/CHN or unvetted marketplace data.
- **Spec 05 rule:** `render_ready: true` requires matching `zone_*`/`sock_*`/`port_*` empties and only `fabric_main, webbing, velcro, hardware_polymer, non_nir_electronics`.
- **Local test command:** `cargo test -p data-ingest`
