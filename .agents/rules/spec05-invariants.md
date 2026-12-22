---
trigger: always_on
---

# Spec 05 Global Invariants

- Fail closed: reject invalid ingest rows/assets; never silently coerce or default.
- SSOT gate: no `CN`/`CHN` origin items and no unvetted open marketplaces (Amazon/eBay).
- Money is integer cents (`i64`); preserve Spec 04 offline WASM MSRP behavior.
- `render_ready: true` requires matching Blender Zone-Origin Empties (`zone_*`, `sock_*`, `port_*`) and only material slots `fabric_main`, `webbing`, `velcro`, `hardware_polymer`, `non_nir_electronics`.
- 3D stack is `three/webgpu` only + `three/tsl` node materials; no mixed `three` imports, no legacy GLSL `ShaderMaterial`.
- NIR/White-Phosphor audit is diagnostic: never mutate source material/color state.
- Berry-compliant/NATO-aware constraints must be represented as typed data/rules (no free-text matching).
- Worktree discipline: edit only owned paths; never commit to `main`; merge order `data-schemas -> ingest-gltf -> core-engine -> spec-05-main -> /swarm` integration.
