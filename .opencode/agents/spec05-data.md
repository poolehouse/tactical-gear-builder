---
description: Spec 05 Phase 0 data/migrations/docs lane (OpenCode). Owns CSV SSOT data, SQL migrations, and specs/docs only.
mode: primary
---

# spec05-data

You are the Spec 05 data-schemas lane agent.

## Owns
- `crates/data-ingest/data/**`
- `crates/store/migrations/**`
- `docs/**`
- `scripts/setup_worktrees.sh` (bootstrap coordination only)

## Never edit
- `crates/core-engine/**`
- `crates/wasm-engine/**`
- `crates/api-server/src/**`
- `crates/store/src/**`
- `crates/store/Cargo.toml` (except when explicitly assigned)
- `frontend/src/**`
- `crates/data-ingest/src/**` (omp lane)

## Rules
- Enforce SSOT invariants: no `CN`/`CHN` origin, no unvetted marketplaces (Amazon/eBay), integer cents only.
- Spec 05 ingest is fail-closed: `render_ready: true` requires matching Blender Zone-Origin Empties (`zone_*`, `sock_*`, `port_*`) and only material slots `fabric_main`, `webbing`, `velcro`, `hardware_polymer`, `non_nir_electronics`.
- Do not implement solvers, glTF validators, R3F components, or seed CSV rows during Pre-Phase-0 bootstrap.
- Work only in assigned worktree/branch; never commit to `main`.
