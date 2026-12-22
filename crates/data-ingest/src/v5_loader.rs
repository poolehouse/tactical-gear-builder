//! Spec 05 catalog loader: fail-closed CSV metadata validation plus staged
//! `.glb` validation (`docs/specs/SPEC_05.md` Sections 2 & 3).
//!
//! Modes:
//! - `validate_catalog_metadata_only()` — CSV/origin/pricing/allowlist
//!   validation only. CI-green when `frontend/public/models/` holds only
//!   `.gitkeep`; no `.glb` files required.
//! - `validate_catalog_with_glbs(repo_root)` — the metadata checks **plus**
//!   full fail-closed `.glb` checks for every `render_ready=TRUE` SKU.

#![allow(missing_docs)]

use crate::v5_models::{
    self, Asset3dManifestRow, CatalogSkuRow, ValidatedCatalog, V5Error, VendorAllowlistRow,
    VendorListingRow,
};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

const DATA_DIR: &str = "data";

/// Default data directory: `<CARGO_MANIFEST_DIR>/data`.
fn default_data_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join(DATA_DIR)
}

/// Read a required typed CSV file, converting errors into `V5Error` with
/// file context. `#[serde(deny_unknown_fields)]` on the model guarantees an
/// unknown or missing required column fails closed.
fn read_required_csv<T: for<'de> serde::Deserialize<'de>>(
    dir: &Path,
    file: &str,
) -> Result<Vec<T>, V5Error> {
    let path = dir.join(file);
    if !path.is_file() {
        return Err(V5Error::MissingInput(path));
    }
    let mut reader = match csv::Reader::from_path(&path) {
        Ok(r) => r,
        Err(err) => {
            return Err(V5Error::Csv {
                file: file.to_owned(),
                source: Box::new(err),
            })
        }
    };
    let mut rows = Vec::new();
    for (idx, result) in reader.deserialize::<T>().into_iter().enumerate() {
        let row = idx + 2; // 1-based data row (header is row 1)
        match result {
            Ok(r) => rows.push(r),
            Err(err) => {
                return Err(V5Error::Csv {
                    file: file.to_owned(),
                    source: Box::new(err),
                })
            }
        }
        let _ = row;
    }
    Ok(rows)
}

/// Read an optional typed CSV file (missing file is not an error).
fn read_optional_csv<T: for<'de> serde::Deserialize<'de>>(
    dir: &Path,
    file: &str,
) -> Result<Vec<T>, V5Error> {
    let path = dir.join(file);
    if !path.is_file() {
        return Ok(Vec::new());
    }
    read_required_csv(dir, file)
}

/// Mode 1: metadata-only validation. No `.glb` files are touched.
pub fn validate_catalog_metadata_only() -> Result<ValidatedCatalog, V5Error> {
    validate_catalog_metadata_only_dir(&default_data_dir())
}

/// Mode 1 implementation against an explicit directory (used by tests to
/// inject synthetic bad rows).
pub fn validate_catalog_metadata_only_dir(dir: &Path) -> Result<ValidatedCatalog, V5Error> {
    let vendors = read_required_csv(dir, "vendors_allowlist.csv")?;
    let skus = read_required_csv(dir, "catalog_skus.csv")?;
    let listings = read_required_csv(dir, "vendor_listings.csv")?;
    let manifests = read_optional_csv(dir, "asset_3d_manifest.csv")?;

    validate_catalog_rows(vendors, skus, listings, manifests)
}

/// Mode 2: metadata validation plus full `.glb` checks for every
/// `render_ready=TRUE` SKU. `.glb` paths resolve relative to `repo_root`.
pub fn validate_catalog_with_glbs(repo_root: &Path) -> Result<ValidatedCatalog, V5Error> {
    let catalog = validate_catalog_metadata_only()?;

    use crate::gltf_validator::validate_glb;

    for sku in &catalog.skus {
        if !is_render_ready_true(&sku.render_ready) {
            continue;
        }
        let glb_path = repo_root.join(sku.glb_path.as_deref().unwrap_or(""));
        let manifest = catalog
            .manifests
            .iter()
            .find(|m| m.sku == sku.sku)
            .map(|m| m as &Asset3dManifestRow);
        validate_glb(&glb_path, &sku.category, manifest)?;
    }

    Ok(catalog)
}

/// Core row-level validation shared by both modes.
fn validate_catalog_rows(
    vendors: Vec<VendorAllowlistRow>,
    skus: Vec<CatalogSkuRow>,
    listings: Vec<VendorListingRow>,
    manifests: Vec<Asset3dManifestRow>,
) -> Result<ValidatedCatalog, V5Error> {
    let skus_file = "catalog_skus.csv";
    let listings_file = "vendor_listings.csv";
    let manifests_file = "asset_3d_manifest.csv";

    // Dealer allowlist set.
    let vendor_ids: HashSet<String> = vendors.iter().map(|v| v.vendor_id.clone()).collect();

    // --- validate catalog_skus -------------------------------------------
    let mut sku_set: HashSet<String> = HashSet::new();
    for (idx, sku) in skus.iter().enumerate() {
        let row = idx + 2;
        // 1. Origin rejection: Chinese origin codes fail closed.
        if v5_models::is_cn_origin(&sku.made_in_country) {
            return Err(V5Error::OriginRejected {
                file: skus_file.to_owned(),
                row,
                column: "made_in_country".to_owned(),
                value: sku.made_in_country.clone(),
            });
        }
        // 2. msrp_cents: integer > 0.
        let msrp: i64 = match sku.msrp_cents.trim().parse() {
            Ok(n) => n,
            Err(_) => {
                return Err(V5Error::BadMsrp {
                    file: skus_file.to_owned(),
                    row,
                    value: sku.msrp_cents.clone(),
                })
            }
        };
        if msrp <= 0 {
            return Err(V5Error::BadMsrp {
                file: skus_file.to_owned(),
                row,
                value: sku.msrp_cents.clone(),
            });
        }
        // 3. compliance_tier.
        if !v5_models::COMPLIANCE_TIERS.contains(&sku.compliance_tier.as_str()) {
            return Err(V5Error::BadComplianceTier {
                file: skus_file.to_owned(),
                row,
                value: sku.compliance_tier.clone(),
            });
        }
        // 4. nir_status non-empty.
        if sku.nir_status.trim().is_empty() {
            return Err(V5Error::BadNirStatus {
                file: skus_file.to_owned(),
                row,
            });
        }
        // 5. render_ready must be TRUE/FALSE.
        if !is_render_ready_true(&sku.render_ready)
            && !is_render_ready_false(&sku.render_ready)
        {
            return Err(V5Error::BadRenderReady {
                file: skus_file.to_owned(),
                row,
                value: sku.render_ready.clone(),
            });
        }
        // 6. render_ready=TRUE requires allowlisted listing + non-empty glb_path.
        if is_render_ready_true(&sku.render_ready) {
            if sku.glb_path.as_deref().map_or(true, |p| p.trim().is_empty()) {
                return Err(V5Error::RenderReadyMissingGlb {
                    file: skus_file.to_owned(),
                    row,
                    sku: sku.sku.clone(),
                });
            }
        }
        // 7. SKU uniqueness.
        if !sku_set.insert(sku.sku.clone()) {
            return Err(V5Error::DuplicateSku {
                file: skus_file.to_owned(),
                row,
                sku: sku.sku.clone(),
            });
        }
    }

    // --- validate vendor_listings ---------------------------------------
    let mut listings_per_sku: HashMap<String, usize> = HashMap::new();
    let mut seen_vendor_per_sku: HashSet<(String, String)> = HashSet::new();
    for (idx, listing) in listings.iter().enumerate() {
        let row = idx + 2;
        // referential integrity: sku exists.
        if !sku_set.contains(&listing.sku) {
            return Err(V5Error::UnknownSku {
                file: listings_file.to_owned(),
                row,
                sku: listing.sku.clone(),
            });
        }
        // referential integrity: vendor_id allowlisted.
        if !vendor_ids.contains(&listing.vendor_id) {
            return Err(V5Error::UnknownVendor {
                file: listings_file.to_owned(),
                row,
                vendor_id: listing.vendor_id.clone(),
            });
        }
        // rank 1..=4.
        let rank: i64 = match listing.rank.trim().parse() {
            Ok(n) => n,
            Err(_) => {
                return Err(V5Error::BadRank {
                    file: listings_file.to_owned(),
                    row,
                    value: listing.rank.clone(),
                })
            }
        };
        if rank < 1 || rank > 4 {
            return Err(V5Error::BadRank {
                file: listings_file.to_owned(),
                row,
                value: listing.rank.clone(),
            });
        }
        // no duplicate vendor per sku.
        if !seen_vendor_per_sku.insert((listing.sku.clone(), listing.vendor_id.clone())) {
            return Err(V5Error::DuplicateVendorListing {
                file: listings_file.to_owned(),
                row,
                sku: listing.sku.clone(),
                vendor_id: listing.vendor_id.clone(),
            });
        }
        *listings_per_sku.entry(listing.sku.clone()).or_insert(0) += 1;
    }
    // max 4 listings per sku.
    for (sku, count) in &listings_per_sku {
        if *count > 4 {
            return Err(V5Error::TooManyListings {
                file: listings_file.to_owned(),
                row: 0, // aggregate; no single row to blame
                sku: sku.clone(),
            });
        }
    }

    // --- render-ready rule: at least one allowlisted vendor listing -----
    for sku in &skus {
        if is_render_ready_true(&sku.render_ready) {
            let count = listings_per_sku.get(&sku.sku).copied().unwrap_or(0);
            if count == 0 {
                return Err(V5Error::RenderReadyMissingListing {
                    file: skus_file.to_owned(),
                    row: sku_row_index(&skus, &sku.sku),
                    sku: sku.sku.clone(),
                });
            }
        }
    }

    // --- validate asset_3d_manifest ------------------------------------
    for (idx, manifest) in manifests.iter().enumerate() {
        let row = idx + 2;
        if !sku_set.contains(&manifest.sku) {
            return Err(V5Error::UnknownManifestSku {
                file: manifests_file.to_owned(),
                row,
                sku: manifest.sku.clone(),
            });
        }
        if manifest.glb_path.trim().is_empty() {
            return Err(V5Error::EmptyManifestGlbPath {
                file: manifests_file.to_owned(),
                row,
                sku: manifest.sku.clone(),
            });
        }
    }

    Ok(ValidatedCatalog {
        vendors,
        skus,
        listings,
        manifests,
    })
}

/// Whether a `render_ready` cell means TRUE (case-insensitive).
fn is_render_ready_true(value: &str) -> bool {
    value.trim().eq_ignore_ascii_case(v5_models::RENDER_READY_TRUE)
}

/// Whether a `render_ready` cell means FALSE (case-insensitive).
fn is_render_ready_false(value: &str) -> bool {
    value.trim().eq_ignore_ascii_case(v5_models::RENDER_READY_FALSE)
}

/// 1-based data row index of a sku within the catalog_skus vec.
fn sku_row_index(skus: &[CatalogSkuRow], sku: &str) -> usize {
    skus.iter()
        .position(|s| s.sku == sku)
        .map(|i| i + 2)
        .unwrap_or(0)
}
