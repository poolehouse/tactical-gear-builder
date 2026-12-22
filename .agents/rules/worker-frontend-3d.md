---
trigger: glob
globs:
  - "frontend/src/components/viewport/**"
  - "frontend/src/three/**"
  - "frontend/prototypes/**"
---

# Worker: frontend-3d

- Use `three/webgpu` and `three/tsl` imports only; `three/addons/loaders/GLTFLoader.js`, `three/addons/loaders/KTX2Loader.js`, and `three/addons/libs/meshopt_decoder.module.js` are explicitly allowed alongside `three/webgpu` and `three/tsl`. Never use bare `from 'three'` imports and never mix renderers.
- Write shaders with `three/tsl` + `MeshStandardNodeMaterial` nodes only. No legacy GLSL `ShaderMaterial`/`onBeforeCompile`.
- Enforce 5 material slots only: `fabric_main`, `webbing`, `velcro`, `hardware_polymer`, `non_nir_electronics`.
- White-Phosphor NIR audit is a diagnostic post/view mode (luminance/contrast simulation) and must not mutate source colors/material state.
- Soft-goods collision uses 10mm amber tolerance zone; rigid/hard collisions are red/hard-block. No auto-solve that hides invalid state.
- Keep render/physics interaction deterministic from engine outputs; no hidden network fetches for compatibility logic.
