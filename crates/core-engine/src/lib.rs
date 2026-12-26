//! `core-engine` — the deterministic compatibility core for the tactical gear
//! visual builder.
//!
//! Pure compute, zero I/O. Given a [`graph::PlatformSpec`], a
//! [`graph::ComponentSpec`], and an adapter registry, it decides whether a
//! component mounts natively, requires exactly one aftermarket adapter, or is
//! incompatible — plus all PALS/MOLLE occupancy math and 2D sprite anchor
//! coordinates for the paper-doll renderer.
//!
//! Design rules:
//! - No free-text compatibility matching: every attachment standard is a
//!   strongly typed [`interfaces::InterfaceStandard`] variant.
//! - Adapter bridging is single-hop only (one physical intermediary).
//! - All public data types are `Debug + Clone + PartialEq + Serialize +
//!   Deserialize` so specs can cross the service boundary as JSON.
//! - Every function is deterministic: results depend only on their inputs.

#![forbid(unsafe_code)]
#![warn(missing_docs)]

pub mod catalog;
pub mod codec;
pub mod graph;
pub mod interfaces;
pub mod loadout;
pub mod pricing;
pub mod regulation;
pub mod schema;
pub mod spatial;
pub mod v5;

pub use catalog::Catalog;
pub use graph::{
    AdapterBridge, CapabilityTag, CompatibilityResult, ComponentKind, ComponentSpec,
    IncompatibilityReason, KitSection, MaterialCoverage, MountSlot, PalsFootprint,
    PlatformCategory, PlatformSpec, SectionFrame3D, mount_on_pals, resolve_mount,
    resolve_slot_mount,
};
/// Re-export so downstream crates can construct `Uuid` id fields without
/// adding `uuid` as a direct dependency.
pub use uuid;
pub use interfaces::{InterfaceFamily, InterfaceStandard, PlateCut, Size};
pub use loadout::{
    ADAPTER_LAYER, CHILD_LAYER, PLATFORM_LAYER, PRIMARY_LAYER, BomLineItem, Layer2D, LayerKind,
    LoadoutDraft, LoadoutError, LoadoutSummary, MountedItem,
};
pub use pricing::{Colorway, VendorOffer, best_offer, effective_price_cents, savings_cents};
pub use regulation::{
    ComplianceIssue, ComplianceRecommendation, ComplianceReport, ComplianceRuleCode,
    OperationalRole, PresetApplyError, PresetPlacement, RegulationPolicy, RolePreset,
    TypedRegulationRule, apply_preset, evaluate_compliance,
};
pub use spatial::{AnchorBox2D, PalsMatrix, SpatialError};
pub use v5::{
    BomLineItemV5, BuildEvaluationV5, MAX_ADAPTER_BFS_DEPTH, NodeEvaluationV5, PalsBitmaskGrid,
    PalsPlacementCheck, PlacementValidationV5, PortLinkError, PortLinkValidation,
    SuasFitmentStatus, TIGHT_FIT_CLEARANCE_THRESHOLD_MM, V5SolverError,
    built_in_sop_presets_v5, default_v5_adapters, default_v5_catalog, evaluate_build_v5,
    evaluate_suas_fitment, evaluate_suas_specs_fitment, export_bom_csv_v5,
    export_bom_markdown_v5, format_cents_usd, suggest_adapters_v5, validate_placement_v5,
    validate_port_links,
};
