---
trigger: glob
globs:
  - "frontend/src/store/**"
  - "crates/wasm-engine/**"
---

# Worker: wasm-bridge

- Own only WASM bridge + frontend store glue; do not mutate 3D scene objects directly in React/Zustand state.
- Mirror Spec 05 Rust/TS DTOs 1:1 (serde wire names/casing); keep backward-compatible Spec 04 fields.
- Keep WASM boundary deterministic and side-effect minimal; no network calls from browser demo path.
- Preserve offline MSRP/pricing behavior and integer-cents (`i64`) money fields.
- Validate/propagate typed solver errors and placement states; do not coerce invalid states into "success".
- If store touches 3D, pass typed commands/events only; rendering belongs to `frontend/src/components/viewport/**`.
