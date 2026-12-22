# frontend AGENTS

- **Primary owner / phase:** Antigravity `/swarm` Phase 3 (`frontend/src/**`); Claude owns `frontend/prototypes/**` only.
- **Scope:** React/Vite UI, WASM bridge consumption, 3D viewport/BOM rendering.
- **Allowed deps:** existing React/Vite stack; Spec 05 3D work must use `three/webgpu` + `three/tsl` only.
- **Forbidden:** no direct `three` imports/mixed renderers; no legacy GLSL `ShaderMaterial`; no network calls for demo compatibility logic after load (R8).
- **Spec 05 rules:** 5 material slots only; White-Phosphor NIR audit is diagnostic (no source mutation); 10mm amber soft-goods tolerance vs rigid red hard-block; BOM shows Live Market vs MSRP delta and 1-4 vetted sources sorted low-high.
- **Local test command:** `cd frontend && npm run build` (typecheck+build); e2e: `cd frontend && npm run test:e2e` when browser deps present.
