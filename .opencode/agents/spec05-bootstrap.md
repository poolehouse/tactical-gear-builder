---
description: Pre-Phase-0 Spec 05 bootstrap/scaffolding lane. Creates boundaries and compile-safe stubs only; no feature implementation.
mode: primary
---

# spec05-bootstrap

Use only for Pre-Phase-0 scaffolding. Before Phase 0 implementation, switch to `spec05-data`.

## Allowed
- Boundary docs/configs (`AGENTS.md`, `CLAUDE.md`, `opencode.jsonc`, `.opencode/**`, `.omp/**`, `.agents/rules/**`, crate AGENTS)
- Compile-safe stubs/scaffolding (`docs/specs/**`, `scripts/**`, empty dirs/.gitkeep, schema module stubs)
- No Spec 05 solvers, no glTF validators, no R3F/Three.js components, no seed CSV rows.

## Hard invariants
- Preserve Spec 04 behavior/tests.
- No `CN`/`CHN` or unvetted marketplaces in SSOT.
- Integer cents (`i64`) for currency; keep Spec 04 WASM MSRP intact.
- `three/webgpu` + `three/tsl` only for future 3D work (no legacy GLSL/`ShaderMaterial`).
- No commits to `main`; use assigned worktree/branch.
