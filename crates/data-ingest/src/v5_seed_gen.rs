//! Deterministic Spec 05/06 `CatalogV5` seed compiler (`catalog_v5_seed.json`).
//!
//! Compiles the fail-closed canonical CSVs under `crates/data-ingest/data/`
//! (`vendors_allowlist.csv`, `catalog_skus.csv`, `vendor_listings.csv`,
//! `asset_3d_manifest.csv`) into the checked-in JSON artifact embedded by
//! `core_engine::v5::default_v5_catalog()`.
//!
//! Editing any CSV row and re-running
//! `cargo run -p data-ingest -- --export-v5-seed` updates `core-engine`,
//! `wasm-engine`, `api-server`, and `frontend` from a single source of truth.

use crate::v5_loader::{is_render_ready_true, validate_catalog_metadata_only_dir};
use crate::v5_models::{
    self, Asset3dManifestRow, CatalogSkuRow, ValidatedCatalog, V5Error,
};
use core_engine::graph::{CapabilityTag, PalsFootprint};
use core_engine::schema::v5::{
    Asset3DManifest, CatalogItemV5, CatalogV5, ComplianceTier, DimensionsMm, InterfaceStandard,
    MaterialRigidity, MaterialSlot, MountZoneDef, NirStatus, PortAnchorDef, PortDirection,
    PortType, RigZone, SuasPayloadClass, SuasSpecs,
};
use core_engine::v5::{built_in_sop_presets_v5, default_v5_adapters};
use std::collections::HashMap;
use std::path::Path;
use std::str::FromStr;

/// Default output path (relative to repo root) for the compiled Spec 05 seed JSON.
pub const DEFAULT_V5_SEED_REL_PATH: &str = "crates/core-engine/data/catalog_v5_seed.json";

/// Compile a validated Spec 05 CSV bundle into a deterministic [`CatalogV5`].
///
/// Every scalar attribute, origin code, price (`msrp_cents: i64`), weight
/// (`weight_grams`), NIR reflectance/status, compliance tier, PALS footprint,
/// zipper interface, and `Asset3DManifest` comes directly from the canonical
/// CSV rows (fail-closed on any invalid or unknown enum string).
///
/// Runtime-only supplemental SKUs required by built-in SOP presets (`bfg-micro-trauma-now`,
/// `spiritus-lv119-back-panel`, `beez-nir-wrap`, and sUAS payloads) plus the
/// multi-hop adapter graph (`default_v5_adapters()`) are appended cleanly without
/// overwriting CSV rows.
pub fn compile_v5_catalog_seed(validated: &ValidatedCatalog) -> Result<CatalogV5, V5Error> {
    let manifest_by_sku: HashMap<&str, &Asset3dManifestRow> = validated
        .manifests
        .iter()
        .map(|m| (m.sku.as_str(), m))
        .collect();

    let mut items = Vec::with_capacity(validated.skus.len() + 16);
    for (idx, row) in validated.skus.iter().enumerate() {
        let csv_row = idx + 2;
        let manifest_row = manifest_by_sku.get(row.sku.as_str()).copied();
        items.push(compile_csv_sku_item(row, manifest_row, csv_row)?);
    }

    // Append runtime-only supplemental SKUs required by SOP presets & 3D rigs
    // (kept separate from the 28-row canonical catalog_skus.csv fixture set).
    for sup in supplemental_runtime_items() {
        if !items.iter().any(|existing| existing.sku_id == sup.sku_id) {
            items.push(sup);
        }
    }

    // Append adapter graph definitions (deduped against CSV `axl-avp-ktar-3s`).
    let adapters = default_v5_adapters();
    for adapter in &adapters {
        if !items.iter().any(|existing| existing.sku_id == adapter.sku_id) {
            items.push(CatalogItemV5 {
                sku_id: adapter.sku_id.clone(),
                name: adapter.name.clone(),
                brand: "Spec 05 Adapter".to_owned(),
                category: "adapter".to_owned(),
                rig_zone: RigZone::PlateCarrier,
                compliance_tier: adapter.compliance_tier.unwrap_or(ComplianceTier::UsBerry),
                berry_compliant: adapter.compliance_tier == Some(ComplianceTier::UsBerry),
                made_in_country: "US".to_owned(),
                nir_status: adapter.nir_status.unwrap_or(NirStatus::NonNir),
                default_nir_reflectance: if adapter
                    .nir_status
                    .unwrap_or(NirStatus::NonNir)
                    .is_natively_compliant()
                {
                    0.65
                } else {
                    0.05
                },
                material_rigidity: MaterialRigidity::SoftGoods,
                weight_grams: adapter.weight_grams,
                msrp_cents: adapter.msrp_cents,
                mount_interface: Some(adapter.from_interface),
                pals_footprint: None,
                material_coverage: None,
                mount_zones: vec![MountZoneDef {
                    zone_empty: "zone_out".to_owned(),
                    interface: adapter.to_interface,
                    pals_cols: 0,
                    pals_rows: 0,
                    blocked_cells: Vec::new(),
                    internal_bay_mm: None,
                }],
                port_anchors: Vec::new(),
                suas_specs: None,
                manifest: None,
                is_nir_wrap: false,
                capabilities: Vec::new(),
                allowed_colorways: Vec::new(),
                vendor_offers: Vec::new(),
            });
        }
    }

    Ok(CatalogV5 {
        items,
        adapters,
        presets: built_in_sop_presets_v5(),
    })
}

/// Compile a validated Spec 05 CSV bundle into byte-deterministic pretty JSON.
pub fn compile_v5_catalog_seed_json(validated: &ValidatedCatalog) -> Result<String, V5Error> {
    let catalog = compile_v5_catalog_seed(validated)?;
    let mut json = serde_json::to_string_pretty(&catalog)?;
    json.push('\n');
    Ok(json)
}

/// Validate `data_dir` (fail-closed) and write the compiled `catalog_v5_seed.json`
/// artifact to `output_path`.
pub fn export_v5_seed_from_dir(data_dir: &Path, output_path: &Path) -> Result<CatalogV5, V5Error> {
    let validated = validate_catalog_metadata_only_dir(data_dir)?;
    let catalog = compile_v5_catalog_seed(&validated)?;
    let mut json = serde_json::to_string_pretty(&catalog)?;
    json.push('\n');
    if let Some(parent) = output_path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    std::fs::write(output_path, json)?;
    Ok(catalog)
}

fn compile_csv_sku_item(
    sku: &CatalogSkuRow,
    manifest_row: Option<&Asset3dManifestRow>,
    csv_row: usize,
) -> Result<CatalogItemV5, V5Error> {
    let rig_zone = RigZone::from_str(&sku.rig_zone).map_err(|detail| V5Error::BadSchema {
        file: "catalog_skus.csv".to_owned(),
        detail: format!("row {csv_row}: {detail}"),
    })?;
    let compliance_tier = ComplianceTier::from_str(&sku.compliance_tier).map_err(|_| {
        V5Error::BadComplianceTier {
            file: "catalog_skus.csv".to_owned(),
            row: csv_row,
            value: sku.compliance_tier.clone(),
        }
    })?;
    let nir_status = NirStatus::from_str(&sku.nir_status).map_err(|detail| V5Error::BadSchema {
        file: "catalog_skus.csv".to_owned(),
        detail: format!("row {csv_row}: {detail}"),
    })?;
    let material_rigidity =
        MaterialRigidity::from_str(&sku.material_rigidity).map_err(|detail| V5Error::BadSchema {
            file: "catalog_skus.csv".to_owned(),
            detail: format!("row {csv_row}: {detail}"),
        })?;
    let weight_grams: u32 =
        sku.weight_grams
            .trim()
            .parse()
            .map_err(|_| V5Error::BadSchema {
                file: "catalog_skus.csv".to_owned(),
                detail: format!("row {csv_row}: invalid weight_grams {:?}", sku.weight_grams),
            })?;
    let msrp_cents: i64 = sku.msrp_cents.trim().parse().map_err(|_| V5Error::BadMsrp {
        file: "catalog_skus.csv".to_owned(),
        row: csv_row,
        value: sku.msrp_cents.clone(),
    })?;
    let default_nir_reflectance: f32 =
        sku.default_nir_reflectance
            .trim()
            .parse()
            .map_err(|_| V5Error::BadSchema {
                file: "catalog_skus.csv".to_owned(),
                detail: format!(
                    "row {csv_row}: invalid default_nir_reflectance {:?}",
                    sku.default_nir_reflectance
                ),
            })?;
    let pals_cols: u8 = sku
        .pals_columns
        .trim()
        .parse()
        .map_err(|_| V5Error::BadSchema {
            file: "catalog_skus.csv".to_owned(),
            detail: format!("row {csv_row}: invalid pals_columns {:?}", sku.pals_columns),
        })?;
    let pals_rows: u8 = sku
        .pals_rows
        .trim()
        .parse()
        .map_err(|_| V5Error::BadSchema {
            file: "catalog_skus.csv".to_owned(),
            detail: format!("row {csv_row}: invalid pals_rows {:?}", sku.pals_rows),
        })?;
    let berry_compliant = parse_csv_bool("catalog_skus.csv", csv_row, "berry_compliant", &sku.berry_compliant)?;
    let zipper_iface = parse_zipper_standard("catalog_skus.csv", csv_row, &sku.zipper_standard)?;
    let suas_specs = parse_suas_specs(sku, csv_row)?;
    let manifest = manifest_row
        .map(|m| compile_manifest(m, csv_row))
        .transpose()?;

    // Structural mounting topology & capability tags keyed by category/kind/SKU
    let (mount_interface, pals_footprint, mount_zones) =
        derive_mount_topology(sku, pals_cols, pals_rows, zipper_iface);
    let capabilities = derive_capabilities(&sku.sku);

    Ok(CatalogItemV5 {
        sku_id: sku.sku.clone(),
        name: sku.name.clone(),
        brand: sku.brand.clone(),
        category: sku.category.clone(),
        rig_zone,
        compliance_tier,
        berry_compliant,
        made_in_country: sku.made_in_country.clone(),
        nir_status,
        default_nir_reflectance,
        material_rigidity,
        weight_grams,
        msrp_cents,
        mount_interface,
        pals_footprint,
        material_coverage: None,
        mount_zones,
        port_anchors: Vec::new(),
        suas_specs,
        manifest,
        is_nir_wrap: false,
        capabilities,
        allowed_colorways: Vec::new(),
        vendor_offers: Vec::new(),
    })
}

fn compile_manifest(m: &Asset3dManifestRow, csv_row: usize) -> Result<Asset3DManifest, V5Error> {
    let rig_zone = RigZone::from_str(&m.rig_zone).map_err(|detail| V5Error::BadSchema {
        file: "asset_3d_manifest.csv".to_owned(),
        detail: format!("row {csv_row}: {detail}"),
    })?;
    let material_rigidity =
        MaterialRigidity::from_str(&m.material_rigidity).map_err(|detail| V5Error::BadSchema {
            file: "asset_3d_manifest.csv".to_owned(),
            detail: format!("row {csv_row}: {detail}"),
        })?;
    let nir_status = NirStatus::from_str(&m.nir_status).map_err(|detail| V5Error::BadSchema {
        file: "asset_3d_manifest.csv".to_owned(),
        detail: format!("row {csv_row}: {detail}"),
    })?;
    let weight_grams: u32 =
        m.weight_grams
            .trim()
            .parse()
            .map_err(|_| V5Error::BadSchema {
                file: "asset_3d_manifest.csv".to_owned(),
                detail: format!("row {csv_row}: invalid weight_grams {:?}", m.weight_grams),
            })?;
    let default_nir_reflectance: f32 =
        m.default_nir_reflectance
            .trim()
            .parse()
            .map_err(|_| V5Error::BadSchema {
                file: "asset_3d_manifest.csv".to_owned(),
                detail: format!(
                    "row {csv_row}: invalid default_nir_reflectance {:?}",
                    m.default_nir_reflectance
                ),
            })?;
    let mil_dtl_32439b_compliant = match m.mil_dtl_32439b_compliant.trim().to_ascii_uppercase().as_str() {
        "TRUE" => Some(true),
        "FALSE" => Some(false),
        "UNKNOWN" | "" => None,
        other => {
            return Err(V5Error::BadSchema {
                file: "asset_3d_manifest.csv".to_owned(),
                detail: format!("row {csv_row}: invalid mil_dtl_32439b_compliant {other:?}"),
            });
        }
    };
    let required_empties = v5_models::split_list(m.required_empties.as_deref());
    let required_material_slots = v5_models::split_list(m.required_material_slots.as_deref())
        .into_iter()
        .map(|slot| {
            MaterialSlot::from_str(&slot).map_err(|detail| V5Error::BadSchema {
                file: "asset_3d_manifest.csv".to_owned(),
                detail: format!("row {csv_row}: {detail}"),
            })
        })
        .collect::<Result<Vec<_>, _>>()?;

    let glb_path = if m.glb_path.trim().is_empty() {
        None
    } else {
        Some(m.glb_path.trim().to_owned())
    };

    Ok(Asset3DManifest {
        sku_id: m.sku.clone(),
        render_ready: is_render_ready_true(&m.render_ready),
        glb_path,
        rig_zone,
        material_rigidity,
        weight_grams,
        required_empties,
        required_material_slots,
        default_nir_reflectance,
        nir_status,
        mil_dtl_32439b_compliant,
    })
}

fn parse_csv_bool(file: &str, row: usize, column: &str, raw: &str) -> Result<bool, V5Error> {
    match raw.trim().to_ascii_uppercase().as_str() {
        "TRUE" => Ok(true),
        "FALSE" => Ok(false),
        other => Err(V5Error::BadSchema {
            file: file.to_owned(),
            detail: format!("row {row}: invalid boolean for `{column}`: {other:?}"),
        }),
    }
}

fn parse_zipper_standard(
    file: &str,
    row: usize,
    raw: &str,
) -> Result<Option<InterfaceStandard>, V5Error> {
    match raw.trim() {
        "" | "NO_ZIPPER" => Ok(None),
        "Crye_Zip_8" => Ok(Some(InterfaceStandard::CryeZip8)),
        "Crye_YKK_10" | "Proprietary_Ferro_YKK" | "Proprietary_YKK" | "Shaw_YKK_10"
        | "HRT_YKK_10" => Ok(Some(InterfaceStandard::UcasZip10)),
        "Spiritus_YKK_10" => Ok(Some(InterfaceStandard::SpiritusLv119Zip)),
        other => Err(V5Error::BadSchema {
            file: file.to_owned(),
            detail: format!("row {row}: unmapped zipper_standard {other:?}"),
        }),
    }
}

fn parse_suas_specs(sku: &CatalogSkuRow, csv_row: usize) -> Result<Option<SuasSpecs>, V5Error> {
    let class = match sku.suas_payload_class.trim().to_ascii_uppercase().as_str() {
        "" | "NOT_APPLICABLE" => return Ok(None),
        "AIRFRAME" => SuasPayloadClass::Airframe,
        "CONTROLLER" => SuasPayloadClass::Controller,
        "BATTERY" => SuasPayloadClass::Battery,
        "SENSOR_PAYLOAD" => SuasPayloadClass::SensorPayload,
        "RADIO_RELAY" => SuasPayloadClass::RadioRelay,
        "CARRY_CASE" => SuasPayloadClass::CarryCase,
        other => {
            return Err(V5Error::BadSchema {
                file: "catalog_skus.csv".to_owned(),
                detail: format!("row {csv_row}: invalid suas_payload_class {other:?}"),
            });
        }
    };
    let parse_opt_u32 = |field: &str, val: &Option<String>| -> Result<Option<u32>, V5Error> {
        match val.as_deref().map(str::trim) {
            None | Some("") => Ok(None),
            Some(s) => s.parse().map(Some).map_err(|_| V5Error::BadSchema {
                file: "catalog_skus.csv".to_owned(),
                detail: format!("row {csv_row}: invalid {field} {s:?}"),
            }),
        }
    };
    let l = parse_opt_u32("suas_length_mm", &sku.suas_length_mm)?;
    let w = parse_opt_u32("suas_width_mm", &sku.suas_width_mm)?;
    let h = parse_opt_u32("suas_height_mm", &sku.suas_height_mm)?;
    let wg = parse_opt_u32("suas_weight_g", &sku.suas_weight_g)?;
    let dims = match (l, w, h) {
        (Some(l), Some(w), Some(h)) => Some(DimensionsMm::new(l, w, h)),
        _ => None,
    };
    Ok(Some(SuasSpecs {
        payload_class: class,
        folded_dims_mm: dims,
        external_dims_mm: None,
        internal_bay_mm: None,
        battery_wh: 0.0,
        weight_grams: wg,
    }))
}

fn derive_mount_topology(
    sku: &CatalogSkuRow,
    pals_cols: u8,
    pals_rows: u8,
    zipper_iface: Option<InterfaceStandard>,
) -> (Option<InterfaceStandard>, Option<PalsFootprint>, Vec<MountZoneDef>) {
    if sku.kind == "platform" {
        let mut zones = vec![
            MountZoneDef {
                zone_empty: "zone_front".to_owned(),
                interface: InterfaceStandard::Pals1Inch,
                pals_cols,
                pals_rows,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            },
            MountZoneDef {
                zone_empty: "sock_placard".to_owned(),
                interface: InterfaceStandard::SwiftClip1Inch,
                pals_cols: 0,
                pals_rows: 0,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            },
        ];
        let rear_zip = zipper_iface.unwrap_or(InterfaceStandard::SwiftClip1Inch);
        zones.push(MountZoneDef {
            zone_empty: "port_zipper_rear".to_owned(),
            interface: rear_zip,
            pals_cols: 0,
            pals_rows: 0,
            blocked_cells: Vec::new(),
            internal_bay_mm: None,
        });
        zones.push(MountZoneDef {
            zone_empty: "zone_cummerbund_left".to_owned(),
            interface: InterfaceStandard::FirstSpearTubes,
            pals_cols: 0,
            pals_rows: 0,
            blocked_cells: Vec::new(),
            internal_bay_mm: None,
        });
        return (None, None, zones);
    }

    match sku.category.as_str() {
        "placard" => (
            Some(InterfaceStandard::SwiftClip1Inch),
            None,
            vec![MountZoneDef {
                zone_empty: "zone_placard_front".to_owned(),
                interface: InterfaceStandard::Pals1Inch,
                pals_cols: 6,
                pals_rows: 3,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            }],
        ),
        "back_panel" => (
            Some(zipper_iface.unwrap_or(InterfaceStandard::UcasZip10)),
            None,
            Vec::new(),
        ),
        "adapter" => (
            Some(InterfaceStandard::VelcroLoopField),
            None,
            vec![MountZoneDef {
                zone_empty: "zone_out".to_owned(),
                interface: InterfaceStandard::SwiftClip1Inch,
                pals_cols: 0,
                pals_rows: 0,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            }],
        ),
        "cummerbund" => (
            Some(InterfaceStandard::FirstSpearTubes),
            None,
            vec![MountZoneDef {
                zone_empty: "zone_cummerbund_front".to_owned(),
                interface: InterfaceStandard::Pals1Inch,
                pals_cols,
                pals_rows,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            }],
        ),
        _ => {
            let footprint = if pals_cols > 0 && pals_rows > 0 {
                Some(PalsFootprint {
                    cols: pals_cols,
                    rows: pals_rows,
                })
            } else {
                None
            };
            let zones = if sku.nir_status.eq_ignore_ascii_case("REQUIRES_WRAP") {
                vec![MountZoneDef {
                    zone_empty: "zone_wrap".to_owned(),
                    interface: InterfaceStandard::VelcroLoopField,
                    pals_cols: 0,
                    pals_rows: 0,
                    blocked_cells: Vec::new(),
                    internal_bay_mm: None,
                }]
            } else {
                Vec::new()
            };
            (Some(InterfaceStandard::Pals1Inch), footprint, zones)
        }
    }
}

fn derive_capabilities(sku: &str) -> Vec<CapabilityTag> {
    match sku {
        "esstac-556-triple-kywi-placard" => vec![CapabilityTag::RifleMagCapacity(3)],
        "esstac-kywi-556-double" | "blue-force-gear-ten-speed-m4" => {
            vec![CapabilityTag::RifleMagCapacity(2)]
        }
        "spiritus-556-single-kywi" | "hsgi-taco-556" => vec![CapabilityTag::RifleMagCapacity(1)],
        "bcs-smg-double-pouch" => vec![CapabilityTag::AdminAtakUtility],
        "ferro-back-panel-banger" => vec![CapabilityTag::BreachingOrOrdnance],
        _ => Vec::new(),
    }
}

/// Runtime-only supplemental SKUs required by the built-in Spec 05 SOP presets
/// (`strict-berry-sop`, `night-nir-recce`, `suas-operator`) that are outside
/// the 28-row canonical `catalog_skus.csv` manifest set.
fn supplemental_runtime_items() -> Vec<CatalogItemV5> {
    vec![
        CatalogItemV5 {
            sku_id: "bfg-micro-trauma-now".to_owned(),
            name: "Blue Force Gear Micro Trauma Kit NOW!".to_owned(),
            brand: "Blue Force Gear".to_owned(),
            category: "pouch".to_owned(),
            rig_zone: RigZone::PlateCarrier,
            compliance_tier: ComplianceTier::UsBerry,
            berry_compliant: true,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::MilDtl32439bVerified,
            default_nir_reflectance: 0.65,
            material_rigidity: MaterialRigidity::SoftGoods,
            weight_grams: 135,
            msrp_cents: 8900,
            mount_interface: Some(InterfaceStandard::Pals1Inch),
            pals_footprint: Some(PalsFootprint { cols: 2, rows: 2 }),
            material_coverage: None,
            mount_zones: Vec::new(),
            port_anchors: Vec::new(),
            suas_specs: None,
            manifest: None,
            is_nir_wrap: false,
            capabilities: vec![CapabilityTag::MedicalIfak],
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        CatalogItemV5 {
            sku_id: "spiritus-lv119-back-panel".to_owned(),
            name: "Spiritus Systems LV-119 Zip-On Back Panel".to_owned(),
            brand: "Spiritus Systems".to_owned(),
            category: "back_panel".to_owned(),
            rig_zone: RigZone::PlateCarrier,
            compliance_tier: ComplianceTier::UsBerry,
            berry_compliant: true,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::MilDtl32439bVerified,
            default_nir_reflectance: 0.65,
            material_rigidity: MaterialRigidity::SoftGoods,
            weight_grams: 245,
            msrp_cents: 12900,
            mount_interface: Some(InterfaceStandard::SpiritusLv119Zip),
            pals_footprint: None,
            material_coverage: None,
            mount_zones: Vec::new(),
            port_anchors: Vec::new(),
            suas_specs: None,
            manifest: None,
            is_nir_wrap: false,
            capabilities: vec![CapabilityTag::HydrationSustainment],
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        CatalogItemV5 {
            sku_id: "beez-nir-wrap".to_owned(),
            name: "Beez Combat Systems Predator NIR Wrap".to_owned(),
            brand: "Beez Combat Systems".to_owned(),
            category: "accessory".to_owned(),
            rig_zone: RigZone::PlateCarrier,
            compliance_tier: ComplianceTier::UsBerry,
            berry_compliant: true,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::MilDtl32439bVerified,
            default_nir_reflectance: 0.65,
            material_rigidity: MaterialRigidity::SoftGoods,
            weight_grams: 45,
            msrp_cents: 3600,
            mount_interface: Some(InterfaceStandard::VelcroLoopField),
            pals_footprint: None,
            material_coverage: None,
            mount_zones: Vec::new(),
            port_anchors: Vec::new(),
            suas_specs: None,
            manifest: None,
            is_nir_wrap: true,
            capabilities: Vec::new(),
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        CatalogItemV5 {
            sku_id: "suas-pack-bay".to_owned(),
            name: "sUAS Tactical Internal Bay Pouch".to_owned(),
            brand: "Tracer Tactical".to_owned(),
            category: "pack".to_owned(),
            rig_zone: RigZone::Pack,
            compliance_tier: ComplianceTier::UsBerry,
            berry_compliant: true,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::MilDtl32439bVerified,
            default_nir_reflectance: 0.65,
            material_rigidity: MaterialRigidity::SoftGoods,
            weight_grams: 320,
            msrp_cents: 16500,
            mount_interface: Some(InterfaceStandard::Pals1Inch),
            pals_footprint: Some(PalsFootprint { cols: 4, rows: 4 }),
            material_coverage: None,
            mount_zones: vec![MountZoneDef {
                zone_empty: "sock_internal_bay".to_owned(),
                interface: InterfaceStandard::InternalBay,
                pals_cols: 0,
                pals_rows: 0,
                blocked_cells: Vec::new(),
                internal_bay_mm: Some(DimensionsMm::new(220, 120, 85)),
            }],
            port_anchors: Vec::new(),
            suas_specs: Some(SuasSpecs {
                payload_class: SuasPayloadClass::CarryCase,
                folded_dims_mm: None,
                external_dims_mm: Some(DimensionsMm::new(235, 135, 95)),
                internal_bay_mm: Some(DimensionsMm::new(220, 120, 85)),
                battery_wh: 0.0,
                weight_grams: None,
            }),
            manifest: None,
            is_nir_wrap: false,
            capabilities: vec![CapabilityTag::AdminAtakUtility],
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        CatalogItemV5 {
            sku_id: "suas-micro-quad".to_owned(),
            name: "NDAA Micro Recon Quad Airframe".to_owned(),
            brand: "Skydio / US sUAS".to_owned(),
            category: "payload".to_owned(),
            rig_zone: RigZone::Pack,
            compliance_tier: ComplianceTier::UsUsmca,
            berry_compliant: false,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::RequiresWrap,
            default_nir_reflectance: 0.12,
            material_rigidity: MaterialRigidity::Rigid,
            weight_grams: 640,
            msrp_cents: 195000,
            mount_interface: Some(InterfaceStandard::InternalBay),
            pals_footprint: None,
            material_coverage: None,
            mount_zones: vec![MountZoneDef {
                zone_empty: "zone_wrap".to_owned(),
                interface: InterfaceStandard::VelcroLoopField,
                pals_cols: 0,
                pals_rows: 0,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            }],
            port_anchors: vec![
                PortAnchorDef {
                    port_id: "port_xt60_in".to_owned(),
                    port_type: PortType::Xt60Battery,
                    direction: PortDirection::In,
                    empty_name: Some("port_xt60_in".to_owned()),
                },
                PortAnchorDef {
                    port_id: "port_sma_rf".to_owned(),
                    port_type: PortType::SmaRfAntenna,
                    direction: PortDirection::Bidirectional,
                    empty_name: Some("port_sma_rf".to_owned()),
                },
            ],
            suas_specs: Some(SuasSpecs {
                payload_class: SuasPayloadClass::Airframe,
                folded_dims_mm: Some(DimensionsMm::new(190, 100, 65)),
                external_dims_mm: Some(DimensionsMm::new(340, 340, 95)),
                internal_bay_mm: None,
                battery_wh: 42.0,
                weight_grams: Some(640),
            }),
            manifest: None,
            is_nir_wrap: false,
            capabilities: Vec::new(),
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        CatalogItemV5 {
            sku_id: "suas-gcs-controller".to_owned(),
            name: "Tactical EUD Ground Control Station".to_owned(),
            brand: "US Avionics".to_owned(),
            category: "payload".to_owned(),
            rig_zone: RigZone::PlateCarrier,
            compliance_tier: ComplianceTier::UsUsmca,
            berry_compliant: false,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::NonNir,
            default_nir_reflectance: 0.08,
            material_rigidity: MaterialRigidity::Rigid,
            weight_grams: 410,
            msrp_cents: 89000,
            mount_interface: Some(InterfaceStandard::Pals1Inch),
            pals_footprint: Some(PalsFootprint { cols: 2, rows: 2 }),
            material_coverage: None,
            mount_zones: Vec::new(),
            port_anchors: vec![
                PortAnchorDef {
                    port_id: "port_usbc_data".to_owned(),
                    port_type: PortType::UsbCPowerData,
                    direction: PortDirection::Bidirectional,
                    empty_name: Some("port_usbc_data".to_owned()),
                },
                PortAnchorDef {
                    port_id: "port_sma_rf".to_owned(),
                    port_type: PortType::SmaRfAntenna,
                    direction: PortDirection::Bidirectional,
                    empty_name: Some("port_sma_rf".to_owned()),
                },
            ],
            suas_specs: Some(SuasSpecs {
                payload_class: SuasPayloadClass::Controller,
                folded_dims_mm: Some(DimensionsMm::new(165, 90, 35)),
                external_dims_mm: None,
                internal_bay_mm: None,
                battery_wh: 22.5,
                weight_grams: Some(410),
            }),
            manifest: None,
            is_nir_wrap: false,
            capabilities: vec![CapabilityTag::AdminAtakUtility],
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        CatalogItemV5 {
            sku_id: "suas-lipo-6s".to_owned(),
            name: "6S Tactical Flight LiPo Pack".to_owned(),
            brand: "US Power Cells".to_owned(),
            category: "payload".to_owned(),
            rig_zone: RigZone::Pack,
            compliance_tier: ComplianceTier::UsUsmca,
            berry_compliant: false,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::NonNir,
            default_nir_reflectance: 0.05,
            material_rigidity: MaterialRigidity::Rigid,
            weight_grams: 380,
            msrp_cents: 14500,
            mount_interface: Some(InterfaceStandard::Pals1Inch),
            pals_footprint: Some(PalsFootprint { cols: 2, rows: 2 }),
            material_coverage: None,
            mount_zones: Vec::new(),
            port_anchors: vec![PortAnchorDef {
                port_id: "port_xt60_out".to_owned(),
                port_type: PortType::Xt60Battery,
                direction: PortDirection::Out,
                empty_name: Some("port_xt60_out".to_owned()),
            }],
            suas_specs: Some(SuasSpecs {
                payload_class: SuasPayloadClass::Battery,
                folded_dims_mm: Some(DimensionsMm::new(110, 45, 40)),
                external_dims_mm: None,
                internal_bay_mm: None,
                battery_wh: 99.0,
                weight_grams: Some(380),
            }),
            manifest: None,
            is_nir_wrap: false,
            capabilities: Vec::new(),
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
    ]
}
