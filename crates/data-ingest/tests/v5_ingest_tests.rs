//! Spec 05 ingest tests (data/metadata + staged glTF fixtures).
//!
//! These tests are additive and must not affect existing Spec 04 tests.

use data_ingest::gltf_validator::validate_glb;
use data_ingest::v5_loader::validate_catalog_metadata_only_dir;
use data_ingest::v5_models::{self, Asset3dManifestRow, CatalogSkuRow, V5Error};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};

fn temp_dir(tag: &str) -> PathBuf {
    static COUNTER: AtomicU32 = AtomicU32::new(0);
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let p = std::env::temp_dir().join(format!(
        "v5-ingest-test-{}-{tag}-{n}",
        std::process::id()
    ));
    let _ = fs::remove_dir_all(&p);
    fs::create_dir_all(&p).expect("create temp dir");
    p
}

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn real_data_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("data")
}

fn fixture(path: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures").join(path)
}

fn copy_real_csvs_to(dir: &Path) {
    for name in [
        "vendors_allowlist.csv",
        "catalog_skus.csv",
        "vendor_listings.csv",
        "asset_3d_manifest.csv",
    ] {
        fs::copy(real_data_dir().join(name), dir.join(name)).expect("copy csv");
    }
}

fn read_csv_rows(path: &Path) -> (Vec<String>, Vec<Vec<String>>) {
    let mut rdr = csv::Reader::from_path(path).expect("open csv");
    let headers = rdr.headers().expect("headers").iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut rows = Vec::new();
    for rec in rdr.records() {
        let rec = rec.expect("record");
        rows.push(rec.iter().map(|s| s.to_string()).collect::<Vec<_>>());
    }
    (headers, rows)
}

fn write_csv_rows(path: &Path, headers: &[String], rows: &[Vec<String>]) {
    let mut wtr = csv::Writer::from_path(path).expect("create csv");
    wtr.write_record(headers).expect("write header");
    for row in rows {
        wtr.write_record(row).expect("write row");
    }
    wtr.flush().expect("flush");
}

#[test]
fn real_catalog_csvs_pass_metadata_validation() {
    let catalog = validate_catalog_metadata_only_dir(&real_data_dir())
        .expect("real canonical data CSVs should pass metadata validation");

    assert_eq!(catalog.skus.len(), 28, "expected 28 catalog rows");
    let render_true = catalog
        .skus
        .iter()
        .filter(|s| s.render_ready.eq_ignore_ascii_case("TRUE"))
        .count();
    let render_false = catalog
        .skus
        .iter()
        .filter(|s| s.render_ready.eq_ignore_ascii_case("FALSE"))
        .count();
    assert_eq!(render_true, 18);
    assert_eq!(render_false, 10);

    // Every render_ready row has an allowlisted listing and required 3D metadata.
    let listings_by_sku = catalog
        .listings
        .iter()
        .fold(std::collections::HashMap::<String, usize>::new(), |mut m, l| {
            *m.entry(l.sku.clone()).or_insert(0) += 1;
            m
        });
    for sku in catalog.skus.iter().filter(|s| s.render_ready.eq_ignore_ascii_case("TRUE")) {
        assert!(*listings_by_sku.get(&sku.sku).unwrap_or(&0) >= 1, "missing listing for {}", sku.sku);
        assert!(sku.glb_path.as_deref().unwrap_or("").starts_with("frontend/public/models/"));
        let empties = v5_models::split_list(sku.required_empties.as_deref());
        assert!(v5_models::has_required_empty_prefixes(&empties), "missing empties for {}", sku.sku);
        let slots = v5_models::split_list(sku.required_material_slots.as_deref());
        assert!(!slots.is_empty(), "missing material slots for {}", sku.sku);
    }

    // Sanity: manifest covers all rows and matches SKU set.
    assert_eq!(catalog.manifests.len(), 28);
}

#[test]
fn rejects_cn_origin_made_in_country() {
    let dir = temp_dir("cn-origin");
    copy_real_csvs_to(&dir);
    let path = dir.join("catalog_skus.csv");
    let (headers, mut rows) = read_csv_rows(&path);
    let made_in_idx = headers.iter().position(|h| h == "made_in_country").unwrap();
    rows[0][made_in_idx] = "CN".to_string();
    write_csv_rows(&path, &headers, &rows);

    let err = validate_catalog_metadata_only_dir(&dir).unwrap_err();
    match err {
        V5Error::OriginRejected { column, value, .. } => {
            assert_eq!(column, "made_in_country");
            assert_eq!(value, "CN");
        }
        other => panic!("expected OriginRejected, got: {other}"),
    }
}

#[test]
fn rejects_unallowlisted_vendor_id_in_vendor_listings() {
    let dir = temp_dir("bad-vendor");
    copy_real_csvs_to(&dir);
    let path = dir.join("vendor_listings.csv");
    let (headers, mut rows) = read_csv_rows(&path);
    let vendor_idx = headers.iter().position(|h| h == "vendor_id").unwrap();
    rows[0][vendor_idx] = "amazon_marketplace".to_string();
    write_csv_rows(&path, &headers, &rows);

    let err = validate_catalog_metadata_only_dir(&dir).unwrap_err();
    match err {
        V5Error::UnknownVendor { vendor_id, .. } => assert_eq!(vendor_id, "amazon_marketplace"),
        other => panic!("expected UnknownVendor, got: {other}"),
    }
}

fn sample_catalog_row() -> CatalogSkuRow {
    CatalogSkuRow {
        sku: "test-sku".into(),
        name: "Test".into(),
        brand: "Test".into(),
        category: "plate_carrier".into(),
        kind: "platform".into(),
        rig_zone: "plate_carrier".into(),
        compliance_tier: "US_MILITARY_BERRY".into(),
        berry_compliant: "TRUE".into(),
        made_in_country: "US".into(),
        nir_status: "COMPLIANT".into(),
        mil_dtl_32439b_compliant: "TRUE".into(),
        default_nir_reflectance: "0.65".into(),
        pals_columns: "6".into(),
        pals_rows: "6".into(),
        zipper_standard: "NO_ZIPPER".into(),
        material_rigidity: "soft_goods".into(),
        weight_oz: "20.0".into(),
        weight_grams: "567".into(),
        msrp_cents: "10000".into(),
        suas_payload_class: "NOT_APPLICABLE".into(),
        suas_length_mm: None,
        suas_width_mm: None,
        suas_height_mm: None,
        suas_weight_g: None,
        render_ready: "TRUE".into(),
        glb_path: Some("frontend/public/models/test.glb".into()),
        required_empties: Some("zone_mount;zone_front;sock_placard;port_zipper_mount".into()),
        required_material_slots: Some("fabric_main;webbing;velcro;hardware_polymer".into()),
        notes: None,
    }
}

fn sample_manifest() -> Asset3dManifestRow {
    Asset3dManifestRow {
        sku: "test-sku".into(),
        render_ready: "TRUE".into(),
        glb_path: "frontend/public/models/test.glb".into(),
        rig_zone: "plate_carrier".into(),
        material_rigidity: "soft_goods".into(),
        weight_grams: "567".into(),
        required_empties: Some("zone_mount;zone_front;sock_placard;port_zipper_mount".into()),
        required_material_slots: Some("fabric_main;webbing;velcro;hardware_polymer".into()),
        default_nir_reflectance: "0.65".into(),
        nir_status: "COMPLIANT".into(),
        mil_dtl_32439b_compliant: "TRUE".into(),
    }
}

#[test]
fn gltf_validator_passes_valid_fixture() {
    let row = sample_catalog_row();
    let manifest = sample_manifest();
    validate_glb(&fixture("valid_carrier.glb"), "plate_carrier", Some(&manifest), Some(&row))
        .expect("valid fixture should pass");
}

#[test]
fn gltf_validator_fails_on_missing_empty() {
    let row = sample_catalog_row();
    let manifest = sample_manifest();
    let err = validate_glb(
        &fixture("bad_missing_empty.glb"),
        "plate_carrier",
        Some(&manifest),
        Some(&row),
    )
    .unwrap_err();
    match err {
        V5Error::GlbMissingEmptyNode { node, .. } => assert_eq!(node, "zone_front"),
        other => panic!("expected GlbMissingEmptyNode, got: {other}"),
    }
}

#[test]
fn gltf_validator_fails_on_illegal_material() {
    let row = sample_catalog_row();
    let manifest = sample_manifest();
    let err = validate_glb(
        &fixture("bad_material_slot.glb"),
        "plate_carrier",
        Some(&manifest),
        Some(&row),
    )
    .unwrap_err();
    match err {
        V5Error::GlbIllegalMaterial { material, .. } => assert_eq!(material, "Material.001"),
        other => panic!("expected GlbIllegalMaterial, got: {other}"),
    }
}

#[test]
fn gltf_validator_fails_on_missing_port() {
    let row = sample_catalog_row();
    let manifest = sample_manifest();
    let err = validate_glb(
        &fixture("bad_missing_port.glb"),
        "plate_carrier",
        Some(&manifest),
        Some(&row),
    )
    .unwrap_err();
    match err {
        V5Error::GlbMissingEmptyNode { node, .. } => assert_eq!(node, "port_zipper_mount"),
        other => panic!("expected GlbMissingEmptyNode, got: {other}"),
    }
}

#[test]
fn gltf_validator_fails_on_missing_glb_path() {
    let row = sample_catalog_row();
    let manifest = sample_manifest();
    let err = validate_glb(
        &repo_root().join("frontend/public/models/does_not_exist.glb"),
        "plate_carrier",
        Some(&manifest),
        Some(&row),
    )
    .unwrap_err();
    match err {
        V5Error::GlbMissing { path } => assert!(path.ends_with("does_not_exist.glb")),
        other => panic!("expected GlbMissing, got: {other}"),
    }
}

#[test]
fn full_catalog_with_all_18_real_glbs_passes_validation() {
    use data_ingest::v5_loader::validate_catalog_with_glbs;

    let catalog = validate_catalog_with_glbs(&repo_root())
        .expect("all 18 render_ready=TRUE SKUs should pass strict glTF validation against real GLBs");

    let render_ready_skus: Vec<&str> = catalog
        .skus
        .iter()
        .filter(|s| s.render_ready.eq_ignore_ascii_case("TRUE"))
        .map(|s| s.sku.as_str())
        .collect();
    assert_eq!(render_ready_skus.len(), 18, "expected 18 render_ready SKUs");

    // Also confirm every generated GLB has non-trivial size and valid glTF 2.0 header.
    for sku in catalog
        .skus
        .iter()
        .filter(|s| s.render_ready.eq_ignore_ascii_case("TRUE"))
    {
        let rel = sku.glb_path.as_deref().expect("render_ready glb_path");
        let abs = repo_root().join(rel);
        let bytes = fs::read(&abs).expect("read generated glb");
        assert!(bytes.len() > 256, "glb too small for {}: {} bytes", sku.sku, bytes.len());
        assert_eq!(&bytes[0..4], b"glTF", "missing glTF magic in {}", abs.display());
    }
}

#[test]
fn v5_catalog_seed_json_matches_canonical_csvs() {
    use data_ingest::v5_seed_gen::{compile_v5_catalog_seed_json, DEFAULT_V5_SEED_REL_PATH};

    let validated = validate_catalog_metadata_only_dir(&real_data_dir())
        .expect("canonical CSVs must validate cleanly");
    let expected = compile_v5_catalog_seed_json(&validated)
        .expect("compiling canonical CSVs to CatalogV5 seed JSON must succeed");
    let seed_path = repo_root().join(DEFAULT_V5_SEED_REL_PATH);
    let actual = fs::read_to_string(&seed_path).unwrap_or_else(|err| {
        panic!(
            "missing {} ({err}); run `cargo run -p data-ingest -- --export-v5-seed`",
            seed_path.display()
        )
    });

    assert_eq!(
        actual, expected,
        "{} is stale relative to crates/data-ingest/data/*.csv; regenerate with `cargo run -p data-ingest -- --export-v5-seed`",
        seed_path.display()
    );
}


