# SPEC 06 — 3D WebGPU/TSL Kit Configurator, sUAS Integration & Multi-Source Pricing

> **Status:** Shipped in merge commit `047e8e2` (`f101408`, `2026-12-26`), with SSOT/subpath/CI hardening on `fix/prod-hardening-gaps`.  
> **Disambiguation:** This specification was previously referred to as "Spec 05" / "Spec 05B" during multi-agent execution (after Legacy Spec 05 SQLite loadouts in `2b8248a`). Code identifiers retain the `v5` module/route suffix (`/api/v5/*`, `BuildTreeV5`, `catalog_v5_seed.json`, `*_v5` WASM exports) for backwards compatibility. See [`SPEC_05.md`](./SPEC_05.md) for the index.

## 1. Hard Global Invariants

1. **SSOT & origin gate:** Zero Chinese-origin (`CN`/`CHN`) items and zero unvetted open marketplaces (Amazon/eBay). Reject invalid rows fail-closed at the ingest boundary.
2. **Integer-cents currency (`i64`):** All prices, deltas, and totals are deterministic USD integer cents (`i64`). Spec 04 offline WASM MSRP behavior is preserved unchanged.
3. **Fail-closed glTF validation:** Every `render_ready: true` SKU must ship a `.glb` matching its SSOT Blender Zone-Origin Empties (`zone_*`, `sock_*`, `port_*`) and using strictly the 5 standardized material slots: `fabric_main`, `webbing`, `velcro`, `hardware_polymer`, `non_nir_electronics`.
4. **Pure `three/webgpu` + `three/tsl` stack:** Never mix bare `from 'three'` with `three/webgpu`, and never use legacy GLSL `ShaderMaterial` or `onBeforeCompile`. Only `three/addons/loaders/GLTFLoader.js`, `three/addons/loaders/KTX2Loader.js`, and `three/addons/libs/meshopt_decoder.module.js` are allowed alongside `three/webgpu` and `three/tsl`.
5. **Diagnostic-only NIR audit:** White-Phosphor (P45) IR audit mode never mutates source material colorway state.
6. **Typed compliance rules:** Berry-compliant, USMCA, NATO-allied, NIR, weight, override, and adapter-chain rules are typed enums/structs (`V5RegulationRule`), never free-text matching.

## 2. Single Source of Truth (SSOT) Pipeline

Canonical CSV inputs live under `crates/data-ingest/data/`:
- `catalog_skus.csv` (28 SKUs: 18 `render_ready=TRUE`, 10 `FALSE`)
- `asset_3d_manifest.csv` (28 matching 3D manifests)
- `vendors_allowlist.csv` (allowlisted US/allied direct & distributor vendors)
- `vendor_listings.csv` (1–4 allowlisted product URLs per SKU, DTC flags)

`crates/data-ingest/src/v5_seed_gen.rs` compiles those CSVs (plus supplemental SOP/sUAS runtime definitions, adapter definitions, and built-in SOP presets) deterministically into the checked-in seed artifact:

- Artifact: `crates/core-engine/data/catalog_v5_seed.json`
- Regenerate command: `cargo run -p data-ingest -- --export-v5-seed`
- Runtime consumer: `core_engine::v5::default_v5_catalog()` deserializes `include_str!("../data/catalog_v5_seed.json")` so `core-engine`, `wasm-engine`, `api-server`, and `frontend` share one SSOT without hardcoding catalog items in Rust.
- Fail-closed drift guard: `crates/data-ingest/tests/v5_ingest_tests.rs` (`v5_catalog_seed_json_matches_canonical_csvs`) fails if `catalog_v5_seed.json` diverges from the canonical CSVs.

## 3. Core Engine Schema & Solvers (`crates/core-engine/src/schema/v5.rs`, `src/v5.rs`)

- **Typed enums & structs:** `ComplianceTier` (`UsBerry`, `UsUsmca`, `NatoAllied`), `NirStatus` (`MilDtl32439bVerified`, `ManufacturerStatedNir`, `NonNir`, `RequiresWrap`), `MaterialRigidity` (`SoftGoods`, `Rigid`), `RigZone` (`PlateCarrier`, `ChestRig`, `BattleBelt`, `Helmet`, `Pack`), `InterfaceStandard` (`Pals1Inch`, `CryeZip8`, `UcasZip10`, `SpiritusLv119Zip`, `SwiftClip1Inch`, `FirstSpearTubes`, `VelcroLoopField`, `VelcroHookField`, `InternalBay`), `PortType` (`UsbCPowerData`, `Xt60Battery`, `Xt30Battery`, `SmaRfAntenna`, `RpSmaRfAntenna`, `U94PttAudio`, `Fischer6Pin`, `GlenairEud`), `PortDirection`, `MaterialSlot`, `SuasPayloadClass`, `DimensionsMm`, `SuasSpecs`, `MountZoneDef`, `PortAnchorDef`, `Asset3DManifest`, `VendorPin`, `BuildNode`, `PortLink`, `V5RegulationRule`, `BuildTreeV5`, `VendorQuoteV5`, `AdapterDefV5`, `AdapterHop`, `AdapterSuggestion`, `CatalogItemV5`, `SopPresetV5`, `CatalogV5`.
- **2D PALS bitmask occupancy:** Tracks `cols x rows` plus `blocked_cells`, reports exact colliding `(col, row)` coordinates, and supports `field_expedient_override` bypass tracking.
- **Bounded BFS adapter chain solver (max depth 4):** Bridges incompatible zipper/buckle/velcro interfaces (e.g., `CryeZip8` to `SpiritusLv119Zip`) and emits structured `AdapterSuggestion` paths.
- **sUAS `InternalBay` axis-sorted fitment:** Compares `folded_dims_mm` (fallback `external_dims_mm`) against `internal_bay_mm` -> `ExactFit`, `TightFit` (min clearance < 5 mm), or `ExceedsEnvelope` (with axis overflow mm).
- **`PortLink` validator & deterministic rollups:** Verifies matching `PortType` and compatible `PortDirection`; computes `total_weight_grams`, `total_battery_wh`, `total_msrp_cents`, and optional `live_market_total_cents` / `savings_vs_msrp_cents`.
- **Typed regulations & built-in SOP presets:** `RequireComplianceTier`, `RequireNirCompliant { allow_wrapped }` (`RequiresWrap` passes only with an attached NIR-compliant wrap child), `MaxTotalWeightGrams`, `MaxOverridePlacements`, `RequireValidAdapterChains`; presets for `Strict Berry SOP`, `Night/NIR Recce`, and `sUAS Operator`.

## 4. WASM Exports (`crates/wasm-engine/src/lib.rs`)

All Spec 04 exports (`Engine`, `Draft`, `embedded`, `platforms`, `presets`, `equip`, `unequip`, etc.) remain unchanged. Additive Spec 06 (`v5`) entrypoints:

- `validate_placement_v5(input_json)`
- `suggest_adapters_v5(input_json)`
- `evaluate_build_v5(input_json)`
- `export_bom_markdown_v5(input_json)`
- `export_bom_csv_v5(input_json)`
- `catalog_v5()`
- `presets_v5()`

## 5. Multi-Source Pricing, Migrations & REST Routes (`crates/store`, `crates/api-server`)

### Additive SQLite migrations
- `0002_spec05_vendor_quotes_saved_builds.sql`: `vendor_allowlist`, `vendor_listings` (1–4 `source_rank`, FK allowlist), `vendor_quotes` (integer-cents USD, `manual_seed` / `shopify_json` / `json_ld_offer` / `html_microdata`), `saved_builds`.
- `0003_spec05_saved_builds_version_and_poll_state.sql`: `saved_builds.version` optimistic lock, `vendor_quotes.colorway`, `vendor_listings` conditional HTTP (`etag`, `last_modified`, `last_checked_at`, `last_error`, `stale`).

### Background price poller (`crates/api-server/src/poller.rs`, `src/parsers.rs`)
- Configurable interval (12–24 h default window), per-domain rate limiting (>= 2 s + jitter), conditional `ETag`/`If-Modified-Since` requests.
- Pure unit-tested parsers for Shopify `/products/<handle>.json` variant pricing and HTML `<script type="application/ld+json">` Schema.org `Offer` blocks.
- Fail-safe retention: HTTP 429/5xx or parse errors retain `last_good_price_cents` + `last_good_at` and set `stale: true`.

### REST endpoints (`crates/api-server/src/v5.rs`)
- `GET /api/v5/quotes?sku=...&colorway=...` — returns 1–4 allowlisted sources sorted lowest-to-highest (`in_stock` prioritized; cheapest OOS fallback), `direct_only_limited: true` when fewer than 3 sources exist, `shipping_note`, `stale`, and `last_checked_at`.
- `POST /api/v5/builds` — persists versioned `BuildTreeV5` with `vendor_pin` overrides vs `auto_lowest`.
- `GET /api/v5/builds/{id}` — loads persisted `BuildTreeV5`.
- `PUT /api/v5/builds/{id}` — optimistic-locking update returning `409` on version mismatch.
- `POST /api/v5/builds/export?format=md|csv` — deterministic Markdown/CSV BOM + compliance export merging cached live quotes and Spec 04 MSRP baseline.

## 6. 3D Asset Pipeline & WebGPU Frontend (`scripts/`, `frontend/`)

- **18 deterministic `.glb` seed assets:** Generated by `scripts/build_seed_glbs.py` from `catalog_skus.csv` + `asset_3d_manifest.csv` into `frontend/public/models/*.glb` (contoured Operator V10 silhouettes, strict triangle budgets, 5 material slots, SSOT Empties). Validated by `validate_catalog_with_glbs()` in `crates/data-ingest/tests/v5_ingest_tests.rs`.
- **Optimization & Blender rigging helpers:** `scripts/optimize_glb.sh` (preserves Empties and material slots via `--flatten false --join false`) and `scripts/blender_rig_template.py`.
- **Self-hosted decoders & subpath safety:** `frontend/public/basis/{basis_transcoder.js,basis_transcoder.wasm}` and `frontend/src/three/gltfAssetLoader.ts` resolve `/models/` and `/basis/` relative to `import.meta.env.BASE_URL` so both `/` and GitHub Pages `/tactical-gear-builder/` work without 404s. `KTX2Loader.setTranscoderPath(...).detectSupport(renderer)` executes only after `await renderer.init()`.
- **Operator V10 viewport & instrumentation:** `operatorMannequin.ts`, `rigScene.ts`, `materials.ts` (`MeshStandardNodeMaterial` + White-Phosphor P45 IR Audit mode), `obbCollision.ts` (10 mm soft-goods amber vs rigid red interference), `instrumentation.ts` (`TransformGizmo3D`, `SpatialInstrumentationLayer`), `Viewport3D.tsx`.
- **BOM & vendor UI:** `BomPanelV5.tsx`, `NodeInspectorV5.tsx`, `VendorDrawer.tsx`, `useBuildStore.ts` (1–4 allowlisted vendor comparison, `Direct-Only / Limited Distribution` badge, `vendor_pin` override, deterministic Markdown/CSV exports).

## 7. Verification & CI

- Rust workspace: `cargo test --workspace` and `cargo clippy --workspace --all-targets -- -D warnings`.
- WASM release build: `wasm-pack build crates/wasm-engine --release --target web --out-dir ../../frontend/src/engine --out-name engine`.
- Frontend & Playwright E2E (run in `.github/workflows/deploy.yml` on GitHub Actions):
  - `cd frontend && npm run build`
  - `cd frontend && npm run test:e2e` -> executes both `tests/placement.spec.mjs` (26 Spec 04 assertions) and `e2e/spec05-3d.spec.ts` (28 Spec 06 3D assertions) with 0 console, page, or asset network errors.
