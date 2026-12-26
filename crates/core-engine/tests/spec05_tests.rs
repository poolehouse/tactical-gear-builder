//! Spec 05 acceptance tests for `core-engine`.
//!
//! Covers:
//! 1. Bounded BFS multi-hop adapter bridging (Crye -> LV-119, max depth 4 cap).
//! 2. 2D PALS bitmask occupancy, `blocked_cells`, exact colliding `(col, row)`
//!    reporting, `field_expedient_override`, and `MaxOverridePlacements(0)`.
//! 3. Rotated-axis sUAS `InternalBay` fitment (`ExactFit`, `TightFit < 5mm`,
//!    `ExceedsEnvelope` with axis overflow, `folded_dims_mm` vs `external_dims_mm`).
//! 4. `RequiresWrap` -> NIR-compliant flip with Beez wrap child.
//! 5. Logical `PortLink` validation (`PortType` + `In`/`Out`/`Bidirectional`).
//! 6. Deterministic rollups (`total_weight_grams`, `total_battery_wh`,
//!    `total_msrp_cents`, `live_market_total_cents`, `savings_vs_msrp_cents`,
//!    `VendorPin::AutoLowest` vs `VendorPin::Pinned`) and Markdown/CSV BOM exports.
//! 7. Built-in Spec 05 SOP presets (`Strict Berry SOP`, `Night/NIR Recce`,
//!    `sUAS Operator`) + CN origin fail-closed rejection.

use core_engine::schema::v5::{
    AdapterDefV5, BuildNode, BuildTreeV5, ComplianceTier, DimensionsMm, InterfaceStandard,
    NirStatus, PortLink, RigZone, SCHEMA_VERSION_V5, SuasSpecs, V5RegulationRule, VendorPin,
    VendorQuoteV5,
};
use core_engine::v5::{
    MAX_ADAPTER_BFS_DEPTH, PalsBitmaskGrid, PalsPlacementCheck, SuasFitmentStatus,
    built_in_sop_presets_v5, default_v5_adapters, default_v5_catalog, evaluate_build_v5,
    evaluate_suas_fitment, evaluate_suas_specs_fitment, export_bom_csv_v5,
    export_bom_markdown_v5, format_cents_usd, suggest_adapters_v5, validate_placement_v5,
};
use core_engine::{ComplianceRuleCode, PalsFootprint};

// Note: `Colorway` is imported cleanly below; keep imports explicit.
use core_engine::pricing::Colorway;
use std::collections::BTreeMap;

fn base_node(instance_id: &str, sku_id: &str) -> BuildNode {
    BuildNode {
        instance_id: instance_id.to_owned(),
        sku_id: sku_id.to_owned(),
        colorway: Some(Colorway::Multicam),
        rig_zone: RigZone::PlateCarrier,
        parent_instance_id: None,
        target_zone_empty: None,
        grid_anchor: None,
        field_expedient_override: false,
        override_transform: None,
        vendor_pin: VendorPin::AutoLowest,
        children: Vec::new(),
    }
}

#[test]
fn crye_to_lv119_multi_hop_adapter_bridging_respects_depth_4_bound() {
    let adapters = default_v5_adapters();
    let paths = suggest_adapters_v5(
        InterfaceStandard::CryeZip8,
        InterfaceStandard::SpiritusLv119Zip,
        &adapters,
        MAX_ADAPTER_BFS_DEPTH,
    );
    assert!(!paths.is_empty(), "CryeZip8 -> SpiritusLv119Zip path must resolve");
    let best = &paths[0];
    assert_eq!(best.from_interface, InterfaceStandard::CryeZip8);
    assert_eq!(best.to_interface, InterfaceStandard::SpiritusLv119Zip);
    assert_eq!(best.depth, 4, "expected 4-hop chain via PALS -> SwiftClip -> VelcroHook -> LV119");
    assert_eq!(
        best.hops
            .iter()
            .map(|h| h.sku_id.as_str())
            .collect::<Vec<_>>(),
        vec![
            "crye-zip8-to-pals-adapter",
            "pals-to-swiftclip-adapter",
            "swiftclip-to-velcro-hook-adapter",
            "velcro-hook-to-lv119-zip-adapter",
        ]
    );
    assert!(best.added_msrp_cents > 0);
    assert!(best.added_weight_grams > 0);

    // Bounding max_depth to 3 must exclude the 4-hop chain.
    let shallow = suggest_adapters_v5(
        InterfaceStandard::CryeZip8,
        InterfaceStandard::SpiritusLv119Zip,
        &adapters,
        3,
    );
    assert!(shallow.is_empty());

    // Passing max_depth > 4 is still clamped to MAX_ADAPTER_BFS_DEPTH (4).
    let long_adapters = vec![
        AdapterDefV5 {
            sku_id: "a1".into(),
            name: "A1".into(),
            from_interface: InterfaceStandard::CryeZip8,
            to_interface: InterfaceStandard::Pals1Inch,
            bidirectional: false,
            weight_grams: 10,
            msrp_cents: 1000,
            compliance_tier: None,
            nir_status: None,
        },
        AdapterDefV5 {
            sku_id: "a2".into(),
            name: "A2".into(),
            from_interface: InterfaceStandard::Pals1Inch,
            to_interface: InterfaceStandard::SwiftClip1Inch,
            bidirectional: false,
            weight_grams: 10,
            msrp_cents: 1000,
            compliance_tier: None,
            nir_status: None,
        },
        AdapterDefV5 {
            sku_id: "a3".into(),
            name: "A3".into(),
            from_interface: InterfaceStandard::SwiftClip1Inch,
            to_interface: InterfaceStandard::FirstSpearTubes,
            bidirectional: false,
            weight_grams: 10,
            msrp_cents: 1000,
            compliance_tier: None,
            nir_status: None,
        },
        AdapterDefV5 {
            sku_id: "a4".into(),
            name: "A4".into(),
            from_interface: InterfaceStandard::FirstSpearTubes,
            to_interface: InterfaceStandard::VelcroLoopField,
            bidirectional: false,
            weight_grams: 10,
            msrp_cents: 1000,
            compliance_tier: None,
            nir_status: None,
        },
        AdapterDefV5 {
            sku_id: "a5".into(),
            name: "A5".into(),
            from_interface: InterfaceStandard::VelcroLoopField,
            to_interface: InterfaceStandard::SpiritusLv119Zip,
            bidirectional: false,
            weight_grams: 10,
            msrp_cents: 1000,
            compliance_tier: None,
            nir_status: None,
        },
    ];
    let five_hop_rejected = suggest_adapters_v5(
        InterfaceStandard::CryeZip8,
        InterfaceStandard::SpiritusLv119Zip,
        &long_adapters,
        10,
    );
    assert!(five_hop_rejected.is_empty(), "BFS must cap strictly at 4 hops");

    // In-build mismatch validation returns structured AdapterSuggestion on Crye JPC + LV119 back panel.
    let catalog = default_v5_catalog();
    let mut jpc = base_node("jpc-1", "crye-jpc-2-0");
    let mut lv119_panel = base_node("panel-1", "spiritus-lv119-back-panel");
    lv119_panel.parent_instance_id = Some("jpc-1".into());
    lv119_panel.target_zone_empty = Some("port_zipper_rear".into());
    jpc.children.push(lv119_panel);

    let build = BuildTreeV5 {
        schema_version: SCHEMA_VERSION_V5,
        name: None,
        colorway: Some(Colorway::Multicam),
        regulation_policy: None,
        operational_role: None,
        rules: vec![V5RegulationRule::RequireValidAdapterChains],
        nodes: vec![jpc],
        port_links: Vec::new(),
    };
    let eval = evaluate_build_v5(&catalog, &build, &BTreeMap::new());
    assert!(!eval.valid);
    assert!(!eval.compliance.compliant);
    let panel_eval = eval
        .node_results
        .iter()
        .find(|n| n.instance_id == "panel-1")
        .unwrap();
    assert!(!panel_eval.native_fit);
    assert_eq!(panel_eval.adapter_suggestions.len(), 1);
    assert_eq!(panel_eval.adapter_suggestions[0].depth, 4);
}

#[test]
fn pals_bitmask_overlap_blocked_cells_and_override_with_max_overrides_zero() {
    // Low-level bitmask: 6x4 grid with (2, 1) permanently blocked.
    let mut grid = PalsBitmaskGrid::new(6, 4, &[(2, 1)]).unwrap();
    let ok = grid
        .place(0, 0, PalsFootprint { cols: 2, rows: 2 }, None, false)
        .unwrap();
    assert!(ok.valid);
    assert!(ok.colliding_cells.is_empty());

    // Overlap at (1, 1) hits occupied (1, 1) and blocked (2, 1).
    let clash: PalsPlacementCheck = grid
        .place(1, 1, PalsFootprint { cols: 2, rows: 2 }, None, false)
        .unwrap();
    assert!(!clash.valid);
    assert!(!clash.override_used);
    assert_eq!(clash.colliding_cells, vec![(1, 1), (2, 1)]);
    assert_eq!(clash.blocked_cells_hit, vec![(2, 1)]);

    // Build-level test: two overlapping pouches on crye-jpc-2-0 zone_front.
    let catalog = default_v5_catalog();
    let mut p1 = base_node("pouch-1", "esstac-kywi-556-double");
    p1.parent_instance_id = Some("jpc-1".into());
    p1.target_zone_empty = Some("zone_front".into());
    p1.grid_anchor = Some((0, 0));

    let mut p2 = base_node("pouch-2", "esstac-kywi-556-double");
    p2.parent_instance_id = Some("jpc-1".into());
    p2.target_zone_empty = Some("zone_front".into());
    p2.grid_anchor = Some((1, 0)); // overlaps (1,0) and (1,1)

    let mut jpc = base_node("jpc-1", "crye-jpc-2-0");
    jpc.children = vec![p1.clone(), p2.clone()];

    let build_no_override = BuildTreeV5 {
        schema_version: SCHEMA_VERSION_V5,
        name: None,
        colorway: Some(Colorway::Multicam),
        regulation_policy: None,
        operational_role: None,
        rules: vec![V5RegulationRule::MaxOverridePlacements(0)],
        nodes: vec![jpc],
        port_links: Vec::new(),
    };

    let eval_fail = evaluate_build_v5(&catalog, &build_no_override, &BTreeMap::new());
    assert!(!eval_fail.valid);
    let p2_eval = eval_fail
        .node_results
        .iter()
        .find(|n| n.instance_id == "pouch-2")
        .unwrap();
    let p2_check = p2_eval.pals_check.as_ref().unwrap();
    assert!(!p2_check.valid);
    assert_eq!(p2_check.colliding_cells, vec![(1, 0), (1, 1)]);

    // Now set field_expedient_override: true on pouch-2: placement succeeds,
    // override_count == 1, and MaxOverridePlacements(0) fails compliance!
    let mut jpc_override = base_node("jpc-1", "crye-jpc-2-0");
    p2.field_expedient_override = true;
    jpc_override.children = vec![p1, p2];

    let build_with_override = BuildTreeV5 {
        nodes: vec![jpc_override],
        ..build_no_override
    };
    let eval_override = evaluate_build_v5(&catalog, &build_with_override, &BTreeMap::new());
    assert!(eval_override.valid, "override allows physical placement");
    assert_eq!(eval_override.override_count, 1);
    assert!(!eval_override.compliance.compliant);
    assert!(eval_override.compliance.violations.iter().any(|v| matches!(
        v.code,
        ComplianceRuleCode::MaxOverridePlacementsExceeded {
            max_overrides: 0,
            actual_overrides: 1
        }
    )));
}

#[test]
fn rotated_axis_suas_internal_bay_fitment() {
    // Bay: 220 x 120 x 85 -> sorted [85, 120, 220]
    let bay = DimensionsMm::new(220, 120, 85);

    // Rotated airframe: 75 x 200 x 110 -> sorted [75, 110, 200] -> clearances [10, 10, 20] -> ExactFit
    let exact = evaluate_suas_fitment(DimensionsMm::new(75, 200, 110), bay);
    assert_eq!(
        exact,
        SuasFitmentStatus::ExactFit {
            item_sorted_mm: [75, 110, 200],
            bay_sorted_mm: [85, 120, 220],
            clearances_mm: [10, 10, 20],
            min_clearance_mm: 10,
        }
    );

    // Tight fit (min clearance = 3 mm < 5 mm)
    let tight = evaluate_suas_fitment(DimensionsMm::new(117, 210, 82), bay);
    assert_eq!(
        tight,
        SuasFitmentStatus::TightFit {
            item_sorted_mm: [82, 117, 210],
            bay_sorted_mm: [85, 120, 220],
            clearances_mm: [3, 3, 10],
            min_clearance_mm: 3,
        }
    );

    // Exceeds envelope on rotated axis: 90 x 130 x 210 -> sorted [90, 130, 210] -> overflow [5, 10, 0]
    let over = evaluate_suas_fitment(DimensionsMm::new(90, 130, 210), bay);
    assert_eq!(
        over,
        SuasFitmentStatus::ExceedsEnvelope {
            item_sorted_mm: [90, 130, 210],
            bay_sorted_mm: [85, 120, 220],
            overflow_mm: [5, 10, 0],
        }
    );

    // Verify folded_dims_mm takes precedence over larger external_dims_mm.
    let specs = SuasSpecs {
        payload_class: core_engine::schema::v5::SuasPayloadClass::Airframe,
        folded_dims_mm: Some(DimensionsMm::new(190, 100, 65)),
        external_dims_mm: Some(DimensionsMm::new(340, 340, 95)),
        internal_bay_mm: None,
        battery_wh: 42.0,
        weight_grams: Some(640),
    };
    let folded_fit = evaluate_suas_specs_fitment(&specs, bay).unwrap();
    assert!(matches!(folded_fit, SuasFitmentStatus::ExactFit { .. }));

    // Fallback to external_dims_mm when folded_dims_mm is None -> exceeds envelope.
    let unfolded_specs = SuasSpecs {
        folded_dims_mm: None,
        ..specs
    };
    let unfolded_fit = evaluate_suas_specs_fitment(&unfolded_specs, bay).unwrap();
    assert!(matches!(
        unfolded_fit,
        SuasFitmentStatus::ExceedsEnvelope { .. }
    ));
}

#[test]
fn requires_wrap_flips_nir_compliant_only_with_allow_wrapped_and_beez_wrap_child() {
    let catalog = default_v5_catalog();
    let mut taco = base_node("taco-1", "hsgi-taco-556");
    taco.parent_instance_id = Some("carrier-1".into());
    taco.target_zone_empty = Some("zone_front".into());
    taco.grid_anchor = Some((0, 0));

    let mut carrier = base_node("carrier-1", "spiritus-lv119-overt");
    carrier.children = vec![taco.clone()];

    // 1. No wrap child + allow_wrapped: true -> FAIL.
    let build_unwrapped = BuildTreeV5 {
        schema_version: SCHEMA_VERSION_V5,
        name: None,
        colorway: Some(Colorway::Multicam),
        regulation_policy: None,
        operational_role: None,
        rules: vec![V5RegulationRule::RequireNirCompliant {
            allow_wrapped: true,
        }],
        nodes: vec![carrier],
        port_links: Vec::new(),
    };
    let eval_unwrapped = evaluate_build_v5(&catalog, &build_unwrapped, &BTreeMap::new());
    assert!(!eval_unwrapped.compliance.compliant);
    assert!(eval_unwrapped.compliance.violations.iter().any(|v| matches!(
        &v.code,
        ComplianceRuleCode::NirComplianceViolation { sku_id, status: NirStatus::RequiresWrap, .. }
            if sku_id == "hsgi-taco-556"
    )));

    // 2. Attach Beez NIR wrap child under taco-1.
    let mut wrap = base_node("wrap-1", "beez-nir-wrap");
    wrap.parent_instance_id = Some("taco-1".into());
    wrap.target_zone_empty = Some("zone_wrap".into());
    taco.children.push(wrap);

    let mut carrier_wrapped = base_node("carrier-1", "spiritus-lv119-overt");
    carrier_wrapped.children = vec![taco];

    // allow_wrapped: false -> STILL FAILS!
    let build_disallow_wrap = BuildTreeV5 {
        rules: vec![V5RegulationRule::RequireNirCompliant {
            allow_wrapped: false,
        }],
        nodes: vec![carrier_wrapped.clone()],
        ..build_unwrapped
    };
    let eval_disallow = evaluate_build_v5(&catalog, &build_disallow_wrap, &BTreeMap::new());
    assert!(!eval_disallow.compliance.compliant);

    // allow_wrapped: true + Beez wrap child -> PASSES!
    let build_allow_wrap = BuildTreeV5 {
        rules: vec![V5RegulationRule::RequireNirCompliant {
            allow_wrapped: true,
        }],
        nodes: vec![carrier_wrapped],
        ..build_disallow_wrap
    };
    let eval_allow = evaluate_build_v5(&catalog, &build_allow_wrap, &BTreeMap::new());
    assert!(
        eval_allow.compliance.compliant,
        "violations: {:?}",
        eval_allow.compliance.violations
    );
    let taco_eval = eval_allow
        .node_results
        .iter()
        .find(|n| n.instance_id == "taco-1")
        .unwrap();
    assert!(taco_eval.effective_nir_compliant);
    assert_eq!(taco_eval.wrapped_by_instance_id.as_deref(), Some("wrap-1"));
}

#[test]
fn port_link_validation_rejects_type_and_direction_mismatches() {
    let catalog = default_v5_catalog();
    let mut bay = base_node("bay-1", "suas-pack-bay");
    bay.parent_instance_id = Some("carrier-1".into());
    bay.target_zone_empty = Some("zone_front".into());
    bay.grid_anchor = Some((0, 0));

    let mut quad = base_node("quad-1", "suas-micro-quad");
    quad.parent_instance_id = Some("bay-1".into());
    quad.target_zone_empty = Some("sock_internal_bay".into());
    bay.children.push(quad);

    let mut gcs = base_node("gcs-1", "suas-gcs-controller");
    gcs.parent_instance_id = Some("carrier-1".into());
    gcs.target_zone_empty = Some("zone_front".into());
    gcs.grid_anchor = Some((4, 0));

    let mut bat = base_node("bat-1", "suas-lipo-6s");
    bat.parent_instance_id = Some("carrier-1".into());
    bat.target_zone_empty = Some("zone_front".into());
    bat.grid_anchor = Some((4, 2));

    let mut carrier = base_node("carrier-1", "crye-avs-plate-carrier");
    carrier.children = vec![bay, gcs, bat];

    // Invalid links:
    // 1. Type mismatch: battery Xt60Battery -> quad SmaRfAntenna
    // 2. Direction mismatch: quad Xt60Battery (In) -> battery Xt60Battery (Out)
    let bad_build = BuildTreeV5 {
        schema_version: SCHEMA_VERSION_V5,
        name: None,
        colorway: Some(Colorway::Multicam),
        regulation_policy: None,
        operational_role: None,
        rules: Vec::new(),
        nodes: vec![carrier],
        port_links: vec![
            PortLink {
                from_instance: "bat-1".into(),
                from_port: "port_xt60_out".into(),
                to_instance: "quad-1".into(),
                to_port: "port_sma_rf".into(),
            },
            PortLink {
                from_instance: "quad-1".into(),
                from_port: "port_xt60_in".into(),
                to_instance: "bat-1".into(),
                to_port: "port_xt60_out".into(),
            },
        ],
    };

    let eval = evaluate_build_v5(&catalog, &bad_build, &BTreeMap::new());
    assert!(!eval.valid);
    assert_eq!(eval.port_link_results.len(), 2);
    assert!(!eval.port_link_results[0].valid);
    assert!(!eval.port_link_results[1].valid);
}

#[test]
fn deterministic_rollups_vendor_pin_and_bom_exports() {
    let catalog = default_v5_catalog();
    let mut placard = base_node("placard-1", "esstac-556-triple-kywi-placard");
    placard.parent_instance_id = Some("jpc-1".into());
    placard.target_zone_empty = Some("sock_placard".into());
    placard.vendor_pin = VendorPin::Pinned("esstac_direct".into());

    let mut jpc = base_node("jpc-1", "crye-jpc-2-0");
    jpc.children = vec![placard];

    let build = BuildTreeV5 {
        schema_version: SCHEMA_VERSION_V5,
        name: Some("Alpha Kit".into()),
        colorway: Some(Colorway::Multicam),
        regulation_policy: None,
        operational_role: None,
        rules: vec![V5RegulationRule::MaxTotalWeightGrams(1000)],
        nodes: vec![jpc],
        port_links: Vec::new(),
    };

    // Offline MSRP-only evaluation
    let offline = evaluate_build_v5(&catalog, &build, &BTreeMap::new());
    assert!(offline.valid);
    assert_eq!(offline.total_weight_grams, 581 + 181);
    assert_eq!(offline.total_msrp_cents, 24100 + 6900);
    assert_eq!(offline.live_market_total_cents, None);
    assert_eq!(offline.savings_vs_msrp_cents, None);

    // Live quotes supplied (with vendor pin respected vs auto_lowest)
    let mut quotes = BTreeMap::new();
    quotes.insert(
        "crye-jpc-2-0".to_owned(),
        vec![
            VendorQuoteV5 {
                vendor_id: "crye_precision_direct".into(),
                vendor_name: "Crye Precision Direct".into(),
                price_cents: 24100,
                in_stock: true,
                shipping_cents: Some(0),
                shipping_note: Some("Free shipping".into()),
                stale: false,
                last_checked_at: Some("2026-12-22T00:00:00Z".into()),
                product_url: "https://www.cryeprecision.com/jpc-2-0".into(),
            },
            VendorQuoteV5 {
                vendor_id: "op_tactical".into(),
                vendor_name: "OP Tactical".into(),
                price_cents: 22900,
                in_stock: true,
                shipping_cents: None,
                shipping_note: None,
                stale: false,
                last_checked_at: None,
                product_url: "https://www.optactical.com/jpc".into(),
            },
        ],
    );
    quotes.insert(
        "esstac-556-triple-kywi-placard".to_owned(),
        vec![
            VendorQuoteV5 {
                vendor_id: "skd_tactical".into(),
                vendor_name: "SKD Tactical".into(),
                price_cents: 6200,
                in_stock: true,
                shipping_cents: None,
                shipping_note: None,
                stale: false,
                last_checked_at: None,
                product_url: "https://www.skdtac.com/esstac".into(),
            },
            VendorQuoteV5 {
                vendor_id: "esstac_direct".into(),
                vendor_name: "Esstac Direct".into(),
                price_cents: 6500,
                in_stock: true,
                shipping_cents: None,
                shipping_note: None,
                stale: false,
                last_checked_at: None,
                product_url: "https://esstac.com/5-56-triple-kywi-shorty".into(),
            },
        ],
    );

    let live_eval = evaluate_build_v5(&catalog, &build, &quotes);
    // jpc auto_lowest -> op_tactical (22900), placard pinned -> esstac_direct (6500)
    assert_eq!(live_eval.live_market_total_cents, Some(22900 + 6500));
    assert_eq!(
        live_eval.savings_vs_msrp_cents,
        Some((24100 + 6900) - (22900 + 6500))
    );
    assert!(live_eval.direct_only_limited);

    let md1 = export_bom_markdown_v5(&live_eval, Some("Alpha Kit"));
    let md2 = export_bom_markdown_v5(&live_eval, Some("Alpha Kit"));
    assert_eq!(md1, md2, "Markdown BOM export must be byte-deterministic");
    assert!(md1.contains("$310.00"));
    assert!(md1.contains("$294.00"));
    assert!(md1.contains("pinned:esstac_direct"));
    assert!(md1.contains("auto_lowest"));
    assert!(md1.contains("762 g"));

    let csv1 = export_bom_csv_v5(&live_eval);
    let csv2 = export_bom_csv_v5(&live_eval);
    assert_eq!(csv1, csv2, "CSV BOM export must be byte-deterministic");
    assert!(csv1.contains("pinned:esstac_direct"));
    assert!(csv1.contains("29400"));
    assert_eq!(format_cents_usd(24100), "$241.00");
}

#[test]
fn built_in_sop_presets_evaluate_valid_and_compliant() {
    let catalog = default_v5_catalog();
    let presets = built_in_sop_presets_v5();
    assert_eq!(presets.len(), 3);
    let ids: Vec<&str> = presets.iter().map(|p| p.preset_id.as_str()).collect();
    assert_eq!(
        ids,
        vec!["strict-berry-sop", "night-nir-recce", "suas-operator"]
    );

    for preset in &presets {
        let eval = evaluate_build_v5(&catalog, &preset.build, &BTreeMap::new());
        assert!(
            eval.valid,
            "preset `{}` invalid: {:?}",
            preset.preset_id, eval.errors
        );
        assert!(
            eval.compliance.compliant,
            "preset `{}` non-compliant: {:?}",
            preset.preset_id, eval.compliance.violations
        );
    }

    // Also verify validate_placement_v5 accepts a clean child placement and rejects collision.
    let candidate_ok = BuildNode {
        instance_id: "extra-1".into(),
        sku_id: "spiritus-556-single-kywi".into(),
        colorway: Some(Colorway::Multicam),
        rig_zone: RigZone::PlateCarrier,
        parent_instance_id: Some("carrier-1".into()),
        target_zone_empty: Some("zone_front".into()),
        grid_anchor: Some((3, 0)),
        field_expedient_override: false,
        override_transform: None,
        vendor_pin: VendorPin::AutoLowest,
        children: Vec::new(),
    };
    let ok = validate_placement_v5(&catalog, &presets[0].build, &candidate_ok);
    assert!(ok.valid, "errors: {:?}", ok.errors);

    let mut candidate_collide = candidate_ok;
    candidate_collide.grid_anchor = Some((0, 0)); // collides with ifak-1 at (0,0)
    let bad = validate_placement_v5(&catalog, &presets[0].build, &candidate_collide);
    assert!(!bad.valid);
    assert_eq!(
        bad.pals_check.unwrap().colliding_cells,
        vec![(0, 0), (0, 1)]
    );
}

#[test]
fn compliance_tier_weight_and_cn_origin_fail_closed() {
    let mut catalog = default_v5_catalog();

    // NATO_ALLIED carrier fails UsBerry-only rule and MaxTotalWeightGrams(500).
    let nato_build = BuildTreeV5 {
        schema_version: SCHEMA_VERSION_V5,
        name: None,
        colorway: Some(Colorway::Multicam),
        regulation_policy: None,
        operational_role: None,
        rules: vec![
            V5RegulationRule::RequireComplianceTier(vec![ComplianceTier::UsBerry]),
            V5RegulationRule::MaxTotalWeightGrams(500),
        ],
        nodes: vec![base_node("spitfire-1", "direct-action-spitfire-mk2")],
        port_links: Vec::new(),
    };
    let eval = evaluate_build_v5(&catalog, &nato_build, &BTreeMap::new());
    assert!(eval.valid);
    assert!(!eval.compliance.compliant);
    assert!(eval.compliance.violations.iter().any(|v| matches!(
        v.code,
        ComplianceRuleCode::ComplianceTierViolation {
            found: ComplianceTier::NatoAllied,
            ..
        }
    )));
    assert!(eval.compliance.violations.iter().any(|v| matches!(
        v.code,
        ComplianceRuleCode::MaxTotalWeightExceeded {
            max_grams: 500,
            actual_grams: 850
        }
    )));

    // CN origin item injected into catalog must fail closed.
    let mut cn_item = catalog.item("esstac-kywi-556-double").unwrap().clone();
    cn_item.sku_id = "bad-cn-pouch".into();
    cn_item.made_in_country = "CN".into();
    catalog.items.push(cn_item);

    let cn_build = BuildTreeV5 {
        nodes: vec![base_node("cn-1", "bad-cn-pouch")],
        rules: Vec::new(),
        ..nato_build
    };
    let cn_eval = evaluate_build_v5(&catalog, &cn_build, &BTreeMap::new());
    assert!(!cn_eval.valid);
    assert!(cn_eval.errors.iter().any(|e| e.contains("CN")));
}
