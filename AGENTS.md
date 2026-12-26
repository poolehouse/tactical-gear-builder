# AGENTS.md

## Project identity
- Rust/WASM tactical gear builder (Spec 04 baseline + Spec 05 SQLite loadouts) evolved into Spec 06 (code suffix `v5`): 3D OPERATOR V10-style configurator with strict PALS/zipper/adapter graph, unified sUAS schema, diagnostic White-Phosphor NIR audit, and multi-source vetted pricing.
- Read first: `README.md`, `CODING_STANDARDS.md`, `GLOSSARY.md`, `docs/adr/`, `docs/specs/SPEC_05.md` (index disambiguating `docs/specs/SPEC_05_SQLITE_LOADOUTS.md` and `docs/specs/SPEC_06_3D_CONFIGURATOR.md`).

## Hard global invariants (non-negotiable)
1. Zero Chinese-origin (`CN`/`CHN`) items or unvetted open marketplaces (Amazon/eBay) in SSOT/catalog ingestion. Reject at ingest boundary; never silently coerce.
2. All currency values are deterministic integer cents (`i64`). Preserve Spec 04 offline WASM MSRP behavior and existing pricing semantics.
3. Fail-closed `data-ingest`: `render_ready: true` SKUs must match Blender Zone-Origin Empties (`zone_*`, `sock_*`, `port_*`) and strictly use the 5 material slots (`fabric_main`, `webbing`, `velcro`, `hardware_polymer`, `non_nir_electronics`).
4. Frontend 3D must import exclusively from `three/webgpu` (never mix `three` and `three/webgpu`) and author custom shaders in `three/tsl` (`MeshStandardNodeMaterial`), never legacy GLSL `ShaderMaterial`.
5. Strict git worktree isolation: agents edit only files inside assigned crate/dir ownership boundaries and never commit directly to `main`.

## Crate ownership matrix (Spec 05)
- `OpenCode (big-pickle, spec05-data)` -> `crates/data-ingest/data/**`, `crates/store/migrations/**`, `docs/**`, `scripts/setup_worktrees.sh` (bootstrap only)
- `Oh My Pi (omp / nemotron-3.5-super-vl:free)` -> `crates/data-ingest/src/**`, `crates/data-ingest/Cargo.toml`, `scripts/**` (except bootstrap policy changes without coordination), test fixtures, visual QA/read-only inspection of `frontend/prototypes/**` screenshots
- `Claude` -> `crates/core-engine/**`, `crates/wasm-engine/**`, `frontend/prototypes/**`
- `Antigravity (/swarm)` -> Phase 3 integration across `frontend/src/**`, `crates/api-server/src/**`, and cross-crate verification (after upstream merges)

## Merge/worktree discipline
- Use `scripts/setup_worktrees.sh` to create isolated sibling worktrees/branches.
- Merge order: `spec-05/data-schemas` -> `spec-05/ingest-gltf` -> `spec-05/core-engine` -> `spec-05-main` -> Antigravity `/swarm` integration.
- Do not reformat unrelated Spec 04 files; keep diffs scoped.

## Verification commands (repo-verified)
Run from repo root:
- `cargo check --workspace`
- `cargo test --workspace`
- `cargo clippy --workspace --all-targets -- -D warnings` (CI parity)
- `wasm-pack build crates/wasm-engine --target web --out-dir ../../frontend/src/engine --out-name engine` (frontend WASM build)
- `cd frontend && npm ci && npm run build` (frontend typecheck + Vite build)
- Targeted: `cargo test -p data-ingest` (omp lane), `cargo test -p core-engine` / `cargo test -p wasm-engine` (Claude lane)

## Existing Spec 04 invariants to preserve
- R1 pure `core-engine` (no I/O/async/unsafe). R2 fail-closed ingest/persistence. R3 typed enums. R4 semantic vs transport errors. R5 integer-cents money + deterministic seeds. R6 clippy clean. R7 TS DTO 1:1 mirror. R8 zero network calls in browser demo after initial load.
