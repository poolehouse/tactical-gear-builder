//! Spec 05 3D asset catalog models.
//!
//! Serde models mirroring the **exact** CSV column headers of
//! `vendors_allowlist.csv`, `catalog_skus.csv`, `vendor_listings.csv`, and
//! `asset_3d_manifest.csv` (see `docs/specs/SPEC_05.md` Section 2).
//!
//! Every model uses `#[serde(deny_unknown_fields)]` so an unknown or missing
//! required column fails closed rather than being silently ignored.
//! Numeric cells (`msrp_cents`, `rank`) are captured as `String` and parsed
//! manually so validation errors carry row/column context.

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

/// Valid `compliance_tier` values.
pub const COMPLIANCE_TIERS: &[&str] = &["us_berry", "us_usmca", "nato_allied"];

/// Chinese origin codes rejected case-insensitively (substring match).
pub const CN_ORIGIN_CODES: &[&str] = &["cn", "chn", "china"];

/// Valid categories and their triangle budgets (Spec 05 Section 3.3).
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
    #[serde(rename = "vendor_id")]
    pub vendor_id: String,
    #[serde(rename = "vendor_name")]
    pub vendor_name: String,
    #[serde(rename = "country_code")]
    pub country_code: String,
}

/// Row of `catalog_skus.csv`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogSkuRow {
    #[serde(rename = "sku")]
    pub sku: String,
    #[serde(rename = "product_name")]
    pub product_name: String,
    #[serde(rename = "category")]
    pub category: String,
    #[serde(rename = "made_in_country")]
    pub made_in_country: String,
    #[serde(rename = "msrp_cents")]
    pub msrp_cents: String,
    #[serde(rename = "compliance_tier")]
    pub compliance_tier: String,
    #[serde(rename = "nir_status")]
    pub nir_status: String,
    #[serde(rename = "render_ready")]
    pub render_ready: String,
    #[serde(rename = "glb_path")]
    pub glb_path: Option<String>,
}

/// Row of `vendor_listings.csv`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VendorListingRow {
    #[serde(rename = "listing_id")]
    pub listing_id: String,
    #[serde(rename = "sku")]
    pub sku: String,
    #[serde(rename = "vendor_id")]
    pub vendor_id: String,
    #[serde(rename = "rank")]
    pub rank: String,
}

/// Row of `asset_3d_manifest.csv` (optional file).
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Asset3dManifestRow {
    #[serde(rename = "sku")]
    pub sku: String,
    #[serde(rename = "glb_path")]
    pub glb_path: String,
    #[serde(rename = "zone_nodes")]
    pub zone_nodes: Option<String>,
    #[serde(rename = "sock_nodes")]
    pub sock_nodes: Option<String>,
    #[serde(rename = "port_nodes")]
    pub port_nodes: Option<String>,
    #[serde(rename = "material_slots")]
    pub material_slots: Option<String>,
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

/// Split a `\|`-separated manifest cell into trimmed, non-empty tokens.
pub fn split_pipe(cell: Option<&str>) -> Vec<String> {
    match cell {
        None | Some("") => Vec::new(),
        Some(s) => s
            .split('|')
            .map(|t| t.trim().to_string())
            .filter(|t| !t.is_empty())
            .collect(),
    }
}

/// Triangle budget for a category (Spec 05 Section 3.3).
pub fn tri_budget_for_category(category: &str) -> Option<usize> {
    match category {
        "carrier" | "belt" | "pack" => Some(CATEGORY_BUDGET_CARRIER_BELT_PACK),
        "pouch" | "adapter" | "payload" => Some(CATEGORY_BUDGET_POUCH_ADAPTER_PAYLOAD),
        _ => None,
    }
}

/// Whether a category has a defined Spec 05 triangle budget.
pub fn category_has_budget(category: &str) -> bool {
    tri_budget_for_category(category).is_some()
}
