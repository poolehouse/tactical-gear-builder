//! Spec 05 3D asset catalog models.
//!
//! Serde models mirroring the canonical reconciled CSV headers in
//! `crates/data-ingest/data/` (vendors_allowlist, catalog_skus,
//! vendor_listings, asset_3d_manifest).
//!
//! Every model uses `#[serde(deny_unknown_fields)]` so an unknown or missing
//! required column fails closed rather than being silently ignored.
//! Numeric cells (`msrp_cents`, `weight_grams`, `source_rank`) are captured as
//! `String` and parsed manually so validation errors carry row/column context.

#![allow(missing_docs)]

use serde::Deserialize;
use thiserror::Error;

// --- constants --------------------------------------------------------------

/// The five allowed Spec 05 material slot names.
pub const MATERIAL_SLOTS: &[&str] = &[
    "fabric_main",
    "webbing",
    "velcro",
    "hardware_polymer",
    "non_nir_electronics",
];

/// Valid `compliance_tier` values (canonical reconciled CSV).
pub const COMPLIANCE_TIERS: &[&str] = &[
    "US_MILITARY_BERRY",
    "US_BERRY",
    "US_USMCA",
    "NATO_ALLIED",
    "COMMERCIAL",
];

/// Valid `material_rigidity` values.
pub const MATERIAL_RIGIDITIES: &[&str] = &["soft_goods", "rigid"];

/// Valid `rig_zone` values.
pub const RIG_ZONES: &[&str] = &["plate_carrier", "chest_rig", "battle_belt", "helmet", "pack"];

/// Chinese origin codes rejected case-insensitively (substring match).
pub const CN_ORIGIN_CODES: &[&str] = &["cn", "chn", "china"];

/// Triangle budgets (Spec 05 Section 3.3 guidance; mapped to real categories).
pub const CATEGORY_BUDGET_CARRIER_BELT_PACK: usize = 25_000;
pub const CATEGORY_BUDGET_POUCH_ADAPTER_PAYLOAD: usize = 8_000;

/// Valid `render_ready` value (case-insensitive comparison).
pub const RENDER_READY_TRUE: &str = "TRUE";
pub const RENDER_READY_FALSE: &str = "FALSE";

// --- serde models -----------------------------------------------------------

/// Row of `vendors_allowlist.csv`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VendorAllowlistRow {
    pub vendor_id: String,
    pub display_name: String,
    pub base_url: String,
    pub shipping_note: Option<String>,
    pub region: String,
    pub verified_authorized: String,
}

/// Row of `catalog_skus.csv`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogSkuRow {
    pub sku: String,
    pub name: String,
    pub brand: String,
    pub category: String,
    pub kind: String,
    pub rig_zone: String,
    pub compliance_tier: String,
    pub berry_compliant: String,
    pub made_in_country: String,
    pub nir_status: String,
    pub mil_dtl_32439b_compliant: String,
    pub default_nir_reflectance: String,
    pub pals_columns: String,
    pub pals_rows: String,
    pub zipper_standard: String,
    pub material_rigidity: String,
    pub weight_oz: String,
    pub weight_grams: String,
    pub msrp_cents: String,
    pub suas_payload_class: String,
    pub suas_length_mm: Option<String>,
    pub suas_width_mm: Option<String>,
    pub suas_height_mm: Option<String>,
    pub suas_weight_g: Option<String>,
    pub render_ready: String,
    pub glb_path: Option<String>,
    pub required_empties: Option<String>,
    pub required_material_slots: Option<String>,
    pub notes: Option<String>,
}

/// Row of `vendor_listings.csv`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VendorListingRow {
    pub sku: String,
    pub vendor_id: String,
    pub product_url: String,
    pub source_rank: String,
    pub is_dtc_only: String,
    pub notes: Option<String>,
}

/// Row of `asset_3d_manifest.csv` (optional file, keyed by sku).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Asset3dManifestRow {
    pub sku: String,
    pub render_ready: String,
    pub glb_path: String,
    pub rig_zone: String,
    pub material_rigidity: String,
    pub weight_grams: String,
    pub required_empties: Option<String>,
    pub required_material_slots: Option<String>,
    pub default_nir_reflectance: String,
    pub nir_status: String,
    pub mil_dtl_32439b_compliant: String,
}

/// Fully validated in-memory catalog, ready for glTF validation.
#[derive(Debug, Clone)]
pub struct ValidatedCatalog {
    pub vendors: Vec<VendorAllowlistRow>,
    pub skus: Vec<CatalogSkuRow>,
    pub listings: Vec<VendorListingRow>,
    pub manifests: Vec<Asset3dManifestRow>,
}

/// Every failure mode of the Spec 05 pipeline. Fail closed: no silent
/// fallbacks, no default prices, no guessed origins.
#[derive(Debug, Error)]
pub enum V5Error {
    /// A required input CSV file is missing.
    #[error("missing required input file: {0}")]
    MissingInput(std::path::PathBuf),
    /// The CSV header contains an unknown or missing required column.
    #[error("bad schema in `{file}`: {detail}")]
    BadSchema { file: String, detail: String },
    /// Underlying CSV parse failure.
    #[error("csv parse error in `{file}`: {source}")]
    Csv { file: String, source: Box<dyn std::error::Error + Send + Sync> },
    /// Underlying IO failure.
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),
    /// JSON serialization failure.
    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),
    /// glTF binary could not be opened (missing or unreadable).
    #[error("glb asset missing or unreadable: {path}")]
    GlbMissing { path: std::path::PathBuf },
    /// glTF binary is malformed / not a valid glTF 2.0 document.
    #[error("glb asset malformed: {path} ({reason})")]
    GlbMalformed { path: std::path::PathBuf, reason: String },
    // --- catalog metadata rules -------------------------------------------
    #[error(
        "Chinese origin rejected at {file} row {row}, column `{column}`: {value:?}"
    )]
    OriginRejected {
        file: String,
        row: usize,
        column: String,
        value: String,
    },
    #[error(
        "dealer not allowlisted at {file} row {row}: vendor_id {vendor_id:?}"
    )]
    DealerNotAllowlisted {
        file: String,
        row: usize,
        vendor_id: String,
    },
    #[error(
        "invalid msrp_cents at {file} row {row}, column `msrp_cents`: {value:?} (must be integer > 0)"
    )]
    BadMsrp {
        file: String,
        row: usize,
        value: String,
    },
    #[error(
        "invalid compliance_tier at {file} row {row}, column `compliance_tier`: {value:?}"
    )]
    BadComplianceTier {
        file: String,
        row: usize,
        value: String,
    },
    #[error(
        "empty nir_status at {file} row {row}, column `nir_status`"
    )]
    BadNirStatus { file: String, row: usize },
    #[error(
        "invalid render_ready at {file} row {row}, column `render_ready`: {value:?}"
    )]
    BadRenderReady { file: String, row: usize, value: String },
    #[error(
        "render_ready=TRUE sku `{sku}` at {file} row {row} has no allowlisted vendor listing"
    )]
    RenderReadyMissingListing {
        file: String,
        row: usize,
        sku: String,
    },
    #[error(
        "render_ready=TRUE sku `{sku}` at {file} row {row} has an empty glb_path"
    )]
    RenderReadyMissingGlb {
        file: String,
        row: usize,
        sku: String,
    },
    #[error("duplicate sku `{sku}` at {file} row {row}")]
    DuplicateSku { file: String, row: usize, sku: String },
    #[error(
        "unknown sku `{sku}` referenced at {file} row {row}"
    )]
    UnknownSku { file: String, row: usize, sku: String },
    #[error(
        "unknown vendor_id `{vendor_id}` referenced at {file} row {row}"
    )]
    UnknownVendor { file: String, row: usize, vendor_id: String },
    #[error(
        "duplicate vendor listing for sku `{sku}`, vendor `{vendor_id}` at {file} row {row}"
    )]
    DuplicateVendorListing {
        file: String,
        row: usize,
        sku: String,
        vendor_id: String,
    },
    #[error(
        "too many listings for sku `{sku}` at {file} row {row} (max 4)"
    )]
    TooManyListings { file: String, row: usize, sku: String },
    #[error(
        "invalid rank at {file} row {row}, column `rank`: {value:?} (must be 1..=4)"
    )]
    BadRank { file: String, row: usize, value: String },
    #[error("unknown manifest sku `{sku}` at {file} row {row}")]
    UnknownManifestSku { file: String, row: usize, sku: String },
    #[error("empty manifest glb_path for sku `{sku}` at {file} row {row}")]
    EmptyManifestGlbPath { file: String, row: usize, sku: String },
    // --- glTF validation rules -------------------------------------------
    #[error(
        "glb asset missing declared empty node `{node}` ({path})"
    )]
    GlbMissingEmptyNode {
        path: std::path::PathBuf,
        node: String,
    },
    #[error(
        "glb asset contains illegal material `{material}` ({path}); allowed slots: {allowed:?}"
    )]
    GlbIllegalMaterial {
        path: std::path::PathBuf,
        material: String,
        allowed: Vec<String>,
    },
    #[error(
        "glb asset omits required material slot `{slot}` ({path})"
    )]
    GlbMissingMaterialSlot {
        path: std::path::PathBuf,
        slot: String,
    },
    #[error(
        "glb asset exceeds triangle budget: {tris} tris > {budget} for category `{category}` ({path})"
    )]
    GlbTriangleBudgetExceeded {
        path: std::path::PathBuf,
        category: String,
        tris: usize,
        budget: usize,
    },
}

// --- small helpers ----------------------------------------------------------

/// Lowercase a string for case-insensitive comparison.
fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// Whether `value` is a Chinese origin code (case-insensitive substring).
pub fn is_cn_origin(value: &str) -> bool {
    let hay = lower(value);
    CN_ORIGIN_CODES.iter().any(|code| hay.contains(code))
}

/// Split a list cell into trimmed, non-empty tokens.
///
/// Accepts `;` (canonical reconciled format) and `|` (legacy/manifest style).
pub fn split_list(cell: Option<&str>) -> Vec<String> {
    match cell {
        None => Vec::new(),
        Some(s) => {
            let s = s.trim();
            if s.is_empty() {
                return Vec::new();
            }
            s.split([';', '|'])
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect()
        }
    }
}

/// Back-compat alias.
pub fn split_pipe(cell: Option<&str>) -> Vec<String> {
    split_list(cell)
}

/// Triangle budget for a category (Spec 05 Section 3.3 guidance).
///
/// Canonical CSV categories are mapped conservatively:
/// - carriers/chest_rigs/belts/packs/back panels/cummerbunds/helmets => 25k
/// - pouches/placards/adapters/holsters/accessories/payloads => 8k
pub fn tri_budget_for_category(category: &str) -> Option<usize> {
    match category {
        "carrier" | "belt" | "pack" | "plate_carrier" | "chest_rig" | "back_panel"
        | "cummerbund" | "helmet" => Some(CATEGORY_BUDGET_CARRIER_BELT_PACK),
        "pouch" | "adapter" | "payload" | "placard" | "holster" | "accessory" | "radio" => {
            Some(CATEGORY_BUDGET_POUCH_ADAPTER_PAYLOAD)
        }
        _ => None,
    }
}

/// Returns true when required empty prefixes are present (zone + sock/port).
pub fn has_required_empty_prefixes(empties: &[String]) -> bool {
    let has_zone = empties.iter().any(|e| e.starts_with("zone_"));
    let has_sock = empties.iter().any(|e| e.starts_with("sock_"));
    let has_port = empties.iter().any(|e| e.starts_with("port_"));
    has_zone && (has_sock || has_port)
}

/// Whether a category has a defined Spec 05 triangle budget.
pub fn category_has_budget(category: &str) -> bool {
    tri_budget_for_category(category).is_some()
}
