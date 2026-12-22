# CLAUDE.md

Follow root `AGENTS.md` as the canonical project contract. This file adds Claude-lane guardrails for Spec 05.

## Claude scope (only)
- `crates/core-engine/**`
- `crates/wasm-engine/**`
- `frontend/prototypes/**`

## Prohibited for Claude
- Do not edit bulk CSV catalogs: `crates/data-ingest/data/**`
- Do not edit SQL migrations: `crates/store/migrations/**`
- Do not edit production API routes/pollers: `crates/api-server/src/**` (and do not add HTTP/poller behavior there)
- Do not edit `crates/data-ingest/src/**` ingest rules (omp lane) except read-only reference

## Required technical guardrails
- Preserve Spec 04 API/backward compatibility (existing `core-engine` exports/types/serde shapes) unless an additive, versioned Spec 05 extension is explicitly required.
- Keep deterministic integer-cents math (`i64` for Spec 05 money paths; preserve existing Spec 04 pricing semantics/WASM MSRP behavior).
- Adapter/pathfinding logic must be bounded BFS with max depth 4 (fail closed on cycles/depth overflow).
- Frontend prototypes must use `three/webgpu` exclusively (no mixed `three` imports) and `three/tsl` node materials (`MeshStandardNodeMaterial` nodes) only; no legacy GLSL `ShaderMaterial`.
- Keep `core-engine` pure (no I/O, no async, no network, no filesystem, no unsafe).

## Verification before handoff
- `cargo test -p core-engine`
- `cargo test -p wasm-engine` (or workspace check if wasm target unavailable)
- If prototypes touched: ensure imports are `three/webgpu`/`three/tsl` only and note any manual run steps.
- Never commit to `main`; work only in assigned worktree/branch.
