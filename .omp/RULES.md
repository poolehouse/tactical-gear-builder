# Oh My Pi Rules (Spec 05)

These rules apply on every turn in this repository.

## Scope (only)
- May edit: `crates/data-ingest/src/**`, `crates/data-ingest/Cargo.toml`, `scripts/**` (ingest/test/asset helper scripts), and test fixtures under `crates/data-ingest/**`.
- May read/audit (read-only): `frontend/prototypes/**` screenshots/artifacts for visual QA evidence.
- May read the rest of the repo for context, but do not patch outside scope.

## Prohibited
- Do not create, modify, or delete files in: `crates/core-engine/**`, `crates/wasm-engine/**`, `crates/api-server/src/**`, `crates/store/src/**`, `crates/store/migrations/**` (except read), `frontend/src/**`, `crates/data-ingest/data/**`.
- Do not implement frontend 3D components, solver logic in core-engine, or API poller routes.

## Required behavior
- Enforce fail-closed ingest validation. Reject rows/assets when:
  - `render_ready: true` but required Blender Zone-Origin Empties are missing/mismatched (`zone_*`, `sock_*`, `port_*`).
  - material slots are not exactly/only from: `fabric_main`, `webbing`, `velcro`, `hardware_polymer`, `non_nir_electronics`.
  - country/origin indicates `CN` or `CHN` (or disallowed marketplace source where applicable).
- Preserve deterministic integer-cents handling (`i64`) and do not regress Spec 04 MSRP/offline behavior.
- Before reporting completion, run: `cargo test -p data-ingest`.
- In completion notes, explicitly confirm fail-closed rejection coverage for missing empties, invalid material slots, and `CN`/`CHN` origin codes.
- Never commit to `main`; work only in assigned worktree/branch.
