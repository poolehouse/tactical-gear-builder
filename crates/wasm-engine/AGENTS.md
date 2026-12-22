# wasm-engine AGENTS

- **Primary owner / phase:** Claude (with Antigravity integration later) Phase 1/3 bridge.
- **Scope:** thin wasm-bindgen adapter over `core-engine`; DTO/serde boundary for browser/store.
- **Allowed deps:** `core-engine`, `wasm-bindgen`, serde/serde_json (+ wasm uuid cfg already used). No web fetch/network logic.
- **Forbidden:** no direct DOM/Three.js code; no solver duplication (delegate to core-engine); no catalog mutation side effects beyond in-memory draft state.
- **Spec 05 rules:** keep TS DTO 1:1, preserve Spec 04 offline MSRP behavior, integer cents (`i64`) where Spec 05 extends pricing, fail-closed error propagation.
- **Local test command:** `cargo test -p wasm-engine` (and workspace wasm build: `wasm-pack build crates/wasm-engine --target web --out-dir ../../frontend/src/engine --out-name engine`)
