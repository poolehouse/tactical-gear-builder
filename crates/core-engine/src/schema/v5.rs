//! Spec 05 canonical schema v5 types.
//!
//! Pure, deterministic data structures aligned with
//! `crates/data-ingest/src/v5_models.rs` and `crates/data-ingest/data/catalog_skus.csv`.
//! All monetary values are integer US cents (`i64`).

use crate::graph::{CapabilityTag, MaterialCoverage, PalsFootprint};
use crate::pricing::Colorway;
use crate::regulation::{OperationalRole, RegulationPolicy};
use serde::{Deserialize, Serialize};
use std::str::FromStr;

/// Current Spec 05 build tree schema version.
pub const SCHEMA_VERSION_V5: u32 = 5;

/// Country-of-origin / trade-compliance tier for a tactical gear item.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComplianceTier {
    /// US Berry Amendment compliant (100% US-sourced & manufactured).
    #[serde(alias = "UsBerry", alias = "US_BERRY", alias = "US_MILITARY_BERRY", alias = "us_military_berry")]
    UsBerry,
    /// US / USMCA compliant manufacturing.
    #[serde(alias = "UsUsmca", alias = "US_USMCA")]
    UsUsmca,
    /// NATO-allied country of origin (e.g. DE, FI, PL, UK).
    #[serde(alias = "NatoAllied", alias = "NATO_ALLIED")]
    NatoAllied,
}

impl ComplianceTier {
    /// All supported compliance tiers.
    pub const ALL: [ComplianceTier; 3] = [Self::UsBerry, Self::UsUsmca, Self::NatoAllied];

    /// Canonical wire/display label.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::UsBerry => "us_berry",
            Self::UsUsmca => "us_usmca",
            Self::NatoAllied => "nato_allied",
        }
    }
}

impl FromStr for ComplianceTier {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_uppercase().as_str() {
            "US_BERRY" | "US_MILITARY_BERRY" => Ok(Self::UsBerry),
            "US_USMCA" => Ok(Self::UsUsmca),
            "NATO_ALLIED" => Ok(Self::NatoAllied),
            other => Err(format!("unknown compliance_tier `{other}`")),
        }
    }
}

/// Near-infrared (NIR) signature compliance classification for White-Phosphor
/// diagnostic audit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NirStatus {
    /// Verified compliant with MIL-DTL-32439B NIR reflectance specification.
    #[serde(alias = "MilDtl32439bVerified", alias = "MIL_DTL_32439B_VERIFIED")]
    MilDtl32439bVerified,
    /// Manufacturer claims NIR compliance without independent MIL-DTL-32439B verification.
    #[serde(alias = "ManufacturerStatedNir", alias = "MANUFACTURER_STATED_NIR", alias = "PARTIAL_COMPLIANT")]
    ManufacturerStatedNir,
    /// Non-NIR-compliant material (e.g. shiny polymer, untreated nylon, electronics).
    #[serde(alias = "NonNir", alias = "NON_NIR", alias = "NOT_APPLICABLE")]
    NonNir,
    /// Shiny/non-NIR item that passes NIR audit only when covered by an NIR-compliant wrap.
    #[serde(alias = "RequiresWrap", alias = "REQUIRES_WRAP")]
    RequiresWrap,
}

impl NirStatus {
    /// Canonical wire/display label.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MilDtl32439bVerified => "mil_dtl_32439b_verified",
            Self::ManufacturerStatedNir => "manufacturer_stated_nir",
            Self::NonNir => "non_nir",
            Self::RequiresWrap => "requires_wrap",
        }
    }

    /// Whether this status is natively NIR compliant without wrapping.
    pub const fn is_natively_compliant(self) -> bool {
        matches!(
            self,
            Self::MilDtl32439bVerified | Self::ManufacturerStatedNir
        )
    }
}

impl FromStr for NirStatus {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_uppercase().as_str() {
            "MIL_DTL_32439B_VERIFIED" | "COMPLIANT" => Ok(Self::MilDtl32439bVerified),
            "MANUFACTURER_STATED_NIR" | "PARTIAL_COMPLIANT" => Ok(Self::ManufacturerStatedNir),
            "NON_NIR" | "NOT_APPLICABLE" => Ok(Self::NonNir),
            "REQUIRES_WRAP" => Ok(Self::RequiresWrap),
            other => Err(format!("unknown nir_status `{other}`")),
        }
    }
}

/// Physical material rigidity class affecting 3D fitment and solver behavior.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MaterialRigidity {
    /// Cordura, laminate, elastic, or other compliant soft-goods textiles.
    #[serde(alias = "SoftGoods", alias = "SOFT_GOODS")]
    SoftGoods,
    /// Injection-molded polymer, Kydex, Tegris, aluminum, or carbon chassis.
    #[serde(alias = "Rigid", alias = "RIGID")]
    Rigid,
}

impl FromStr for MaterialRigidity {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "soft_goods" => Ok(Self::SoftGoods),
            "rigid" => Ok(Self::Rigid),
            other => Err(format!("unknown material_rigidity `{other}`")),
        }
    }
}

/// Top-level anatomical or equipment rig zone in the 3D configurator.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RigZone {
    /// Torso armor plate carrier.
    #[serde(alias = "PlateCarrier", alias = "PLATE_CARRIER")]
    PlateCarrier,
    /// Standalone or placard chest rig.
    #[serde(alias = "ChestRig", alias = "CHEST_RIG")]
    ChestRig,
    /// Duty / gun / battle belt.
    #[serde(alias = "BattleBelt", alias = "BATTLE_BELT")]
    BattleBelt,
    /// Ballistic or bump helmet assembly.
    #[serde(alias = "Helmet", alias = "HELMET")]
    Helmet,
    /// Assault, sustainment, or sUAS transport pack.
    #[serde(alias = "Pack", alias = "PACK")]
    Pack,
}

impl RigZone {
    /// Canonical wire/display label.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::PlateCarrier => "plate_carrier",
            Self::ChestRig => "chest_rig",
            Self::BattleBelt => "battle_belt",
            Self::Helmet => "helmet",
            Self::Pack => "pack",
        }
    }
}

impl FromStr for RigZone {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim().to_ascii_lowercase().as_str() {
            "plate_carrier" => Ok(Self::PlateCarrier),
            "chest_rig" => Ok(Self::ChestRig),
            "battle_belt" => Ok(Self::BattleBelt),
            "helmet" => Ok(Self::Helmet),
            "pack" => Ok(Self::Pack),
            other => Err(format!("unknown rig_zone `{other}`")),
        }
    }
}

/// Canonical Spec 05 physical attachment interface standard for PALS, zippers,
/// buckles, Velcro fields, and internal sUAS bays.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterfaceStandard {
    /// Standard 1" PALS / MOLLE webbing grid.
    #[serde(alias = "Pals1Inch", alias = "PALS_1_INCH", alias = "StandardPals1In")]
    Pals1Inch,
    /// Crye Precision #8 / JPC/AVS legacy zipper track.
    #[serde(alias = "CryeZip8", alias = "CRYE_ZIP_8")]
    CryeZip8,
    /// UCAS / Crye #10 heavy back-panel zipper standard.
    #[serde(alias = "UcasZip10", alias = "UCAS_ZIP_10", alias = "Crye_YKK_10")]
    UcasZip10,
    /// Spiritus Systems LV-119 zipper track.
    #[serde(alias = "SpiritusLv119Zip", alias = "SPIRITUS_LV119_ZIP", alias = "Spiritus_YKK_10")]
    SpiritusLv119Zip,
    /// 1" QASM SwiftClip placard buckle standard.
    #[serde(alias = "SwiftClip1Inch", alias = "SWIFT_CLIP_1_INCH", alias = "SwiftClip1InchQasm")]
    SwiftClip1Inch,
    /// FirstSpear Tubes quick-release hardware.
    #[serde(alias = "FirstSpearTubes", alias = "FIRST_SPEAR_TUBES")]
    FirstSpearTubes,
    /// Hook-and-loop soft loop field.
    #[serde(alias = "VelcroLoopField", alias = "VELCRO_LOOP_FIELD")]
    VelcroLoopField,
    /// Hook-and-loop hook field.
    #[serde(alias = "VelcroHookField", alias = "VELCRO_HOOK_FIELD")]
    VelcroHookField,
    /// Enclosed volumetric internal bay (e.g. sUAS / payload carry bay).
    #[serde(alias = "InternalBay", alias = "INTERNAL_BAY")]
    InternalBay,
}

impl InterfaceStandard {
    /// All Spec 05 interface standards in deterministic declaration order.
    pub const ALL: [InterfaceStandard; 9] = [
        Self::Pals1Inch,
        Self::CryeZip8,
        Self::UcasZip10,
        Self::SpiritusLv119Zip,
        Self::SwiftClip1Inch,
        Self::FirstSpearTubes,
        Self::VelcroLoopField,
        Self::VelcroHookField,
        Self::InternalBay,
    ];

    /// Canonical wire/display name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pals1Inch => "pals1_inch",
            Self::CryeZip8 => "crye_zip8",
            Self::UcasZip10 => "ucas_zip10",
            Self::SpiritusLv119Zip => "spiritus_lv119_zip",
            Self::SwiftClip1Inch => "swift_clip1_inch",
            Self::FirstSpearTubes => "first_spear_tubes",
            Self::VelcroLoopField => "velcro_loop_field",
            Self::VelcroHookField => "velcro_hook_field",
            Self::InternalBay => "internal_bay",
        }
    }
}

/// Logical electrical, RF, data, or audio connector standard on a `port_*` anchor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortType {
    /// USB-C power delivery and data link.
    #[serde(alias = "UsbCPowerData", alias = "USB_C_POWER_DATA")]
    UsbCPowerData,
    /// XT60 high-current LiPo battery connector.
    #[serde(alias = "Xt60Battery", alias = "XT60_BATTERY")]
    Xt60Battery,
    /// XT30 medium-current LiPo battery connector.
    #[serde(alias = "Xt30Battery", alias = "XT30_BATTERY")]
    Xt30Battery,
    /// Standard SMA RF antenna connector.
    #[serde(alias = "SmaRfAntenna", alias = "SMA_RF_ANTENNA")]
    SmaRfAntenna,
    /// Reverse-polarity SMA RF antenna connector.
    #[serde(alias = "RpSmaRfAntenna", alias = "RP_SMA_RF_ANTENNA")]
    RpSmaRfAntenna,
    /// U-94 PTT military tactical audio connector.
    #[serde(alias = "U94PttAudio", alias = "U94_PTT_AUDIO")]
    U94PttAudio,
    /// Fischer 6-pin tactical data/power connector.
    #[serde(alias = "Fischer6Pin", alias = "fischer_6_pin", alias = "FISCHER_6_PIN")]
    Fischer6Pin,
    /// Glenair Mighty Mouse / EUD tactical interconnect.
    #[serde(alias = "GlenairEud", alias = "GLENAIR_EUD")]
    GlenairEud,
}

/// Signal / power flow direction of a [`PortAnchorDef`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortDirection {
    /// Accepts incoming power/signal/data.
    #[serde(alias = "In")]
    In,
    /// Supplies outgoing power/signal/data.
    #[serde(alias = "Out")]
    Out,
    /// Supports bidirectional power/data/RF flow.
    #[serde(alias = "Bidirectional")]
    Bidirectional,
}

/// The five strict Spec 05 GLB material slot names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MaterialSlot {
    /// Primary textile/Cordura body.
    FabricMain,
    /// PALS/MOLLE webbing straps.
    Webbing,
    /// Hook-and-loop fields.
    Velcro,
    /// Buckles, tubes, polymer hardware.
    HardwarePolymer,
    /// Exposed electronics, connectors, lenses, screens.
    NonNirElectronics,
}

impl MaterialSlot {
    /// Canonical wire/GLB material slot name.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FabricMain => "fabric_main",
            Self::Webbing => "webbing",
            Self::Velcro => "velcro",
            Self::HardwarePolymer => "hardware_polymer",
            Self::NonNirElectronics => "non_nir_electronics",
        }
    }
}

impl FromStr for MaterialSlot {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s.trim() {
            "fabric_main" => Ok(Self::FabricMain),
            "webbing" => Ok(Self::Webbing),
            "velcro" => Ok(Self::Velcro),
            "hardware_polymer" => Ok(Self::HardwarePolymer),
            "non_nir_electronics" => Ok(Self::NonNirElectronics),
            other => Err(format!("illegal material slot `{other}`")),
        }
    }
}

/// sUAS classification of a catalog item.
#[derive(
    Debug, Clone, Copy, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum SuasPayloadClass {
    /// Standard tactical gear item (not an sUAS component).
    #[default]
    #[serde(alias = "NotApplicable", alias = "NOT_APPLICABLE")]
    NotApplicable,
    /// Foldable or rigid sUAS airframe.
    #[serde(alias = "Airframe", alias = "AIRFRAME")]
    Airframe,
    /// Ground control station / handheld controller.
    #[serde(alias = "Controller", alias = "CONTROLLER")]
    Controller,
    /// Flight or ground station battery pack.
    #[serde(alias = "Battery", alias = "BATTERY")]
    Battery,
    /// EO/IR or ISR sensor payload.
    #[serde(alias = "SensorPayload", alias = "SENSOR_PAYLOAD")]
    SensorPayload,
    /// Tactical radio / mesh relay.
    #[serde(alias = "RadioRelay", alias = "RADIO_RELAY")]
    RadioRelay,
    /// Protective internal-bay carry pouch or hard case.
    #[serde(alias = "CarryCase", alias = "CARRY_CASE")]
    CarryCase,
}

/// Physical 3D bounding envelope in integer millimeters.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct DimensionsMm {
    /// Length along primary axis in millimeters.
    pub length_mm: u32,
    /// Width along secondary axis in millimeters.
    pub width_mm: u32,
    /// Height/thickness along tertiary axis in millimeters.
    pub height_mm: u32,
}

impl DimensionsMm {
    /// Construct a new millimeter bounding box.
    pub const fn new(length_mm: u32, width_mm: u32, height_mm: u32) -> Self {
        Self {
            length_mm,
            width_mm,
            height_mm,
        }
    }

    /// Return the three axis dimensions sorted ascending `[min, mid, max]`
    /// for rotation-invariant fitment checks.
    pub fn sorted_axes(self) -> [u32; 3] {
        let mut axes = [self.length_mm, self.width_mm, self.height_mm];
        axes.sort_unstable();
        axes
    }
}

/// Unified sUAS physical, electrical, and fitment specifications.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SuasSpecs {
    /// sUAS operational payload/component classification.
    #[serde(default)]
    pub payload_class: SuasPayloadClass,
    /// Folded dimensions in millimeters (checked first for `InternalBay` fitment).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub folded_dims_mm: Option<DimensionsMm>,
    /// Unfolded/external dimensions in millimeters (fallback when `folded_dims_mm` is absent).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub external_dims_mm: Option<DimensionsMm>,
    /// Internal stowage bay dimensions in millimeters (for cases/packs/pouches).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub internal_bay_mm: Option<DimensionsMm>,
    /// Battery energy capacity in Watt-hours (`0.0` for non-battery items).
    #[serde(default)]
    pub battery_wh: f32,
    /// Optional explicit sUAS weight override in grams.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub weight_grams: Option<u32>,
}

impl SuasSpecs {
    /// Effective stowage envelope of this item: `folded_dims_mm` with fallback to
    /// `external_dims_mm`.
    pub fn stow_dims_mm(&self) -> Option<DimensionsMm> {
        self.folded_dims_mm.or(self.external_dims_mm)
    }
}

/// Definition of one mountable zone or socket exposed by a Spec 05 asset.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MountZoneDef {
    /// Canonical Blender empty name (`zone_*` or `sock_*`).
    pub zone_empty: String,
    /// Attachment standard exposed by this zone.
    pub interface: InterfaceStandard,
    /// Number of PALS columns (`0` if non-grid zone).
    #[serde(default)]
    pub pals_cols: u8,
    /// Number of PALS rows (`0` if non-grid zone).
    #[serde(default)]
    pub pals_rows: u8,
    /// `(col, row)` grid coordinates permanently blocked by hardware/buckles.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blocked_cells: Vec<(u8, u8)>,
    /// Internal bay dimensions when `interface == InterfaceStandard::InternalBay`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub internal_bay_mm: Option<DimensionsMm>,
}

/// Definition of one logical electrical/RF/audio port anchor on an item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortAnchorDef {
    /// Stable port identifier (e.g. `"port_xt60_out"`).
    pub port_id: String,
    /// Connector/signal standard.
    pub port_type: PortType,
    /// Signal or power flow direction (`in`, `out`, `bidirectional`).
    pub direction: PortDirection,
    /// Optional Blender empty name in the GLB asset (`port_*`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub empty_name: Option<String>,
}

/// Validated 3D asset manifest metadata aligned with `asset_3d_manifest.csv`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Asset3DManifest {
    /// Catalog SKU slug.
    pub sku_id: String,
    /// Whether this SKU has a validated, render-ready GLB asset.
    pub render_ready: bool,
    /// Relative GLB path when `render_ready == true`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glb_path: Option<String>,
    /// Primary anatomical rig zone.
    pub rig_zone: RigZone,
    /// Soft-goods vs. rigid material class.
    pub material_rigidity: MaterialRigidity,
    /// Item weight in grams.
    pub weight_grams: u32,
    /// Required Blender empty names (`zone_*`, `sock_*`, `port_*`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_empties: Vec<String>,
    /// Required GLB material slots (strict subset of the 5 allowed slots).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub required_material_slots: Vec<MaterialSlot>,
    /// Default NIR reflectance `[0.0..=1.0]`.
    pub default_nir_reflectance: f32,
    /// NIR compliance status.
    pub nir_status: NirStatus,
    /// Whether MIL-DTL-32439B verification is documented (`None` = unknown).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mil_dtl_32439b_compliant: Option<bool>,
}

/// Vendor pricing selection mode for a single placed item instance.
#[derive(Debug, Clone, Default, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorPin {
    /// Automatically choose the lowest-priced in-stock allowlisted vendor quote
    /// (falling back to cheapest OOS, then MSRP).
    #[default]
    #[serde(alias = "AutoLowest")]
    AutoLowest,
    /// Pin pricing to a specific allowlisted `vendor_id`.
    #[serde(alias = "Pinned")]
    Pinned(String),
}

/// A recursive node in a Spec 05 3D gear build tree.
///
/// Supports both hierarchical nesting via `children` and flat-tree parent
/// references via `parent_instance_id`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BuildNode {
    /// Unique instance identifier within the build tree.
    pub instance_id: String,
    /// Catalog SKU identifier.
    pub sku_id: String,
    /// Optional per-node colorway (inherits build colorway if omitted).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colorway: Option<Colorway>,
    /// Target rig zone for this node.
    pub rig_zone: RigZone,
    /// Parent node's `instance_id` (`None` for root platforms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_instance_id: Option<String>,
    /// Target zone/socket empty on the parent node (e.g. `"zone_front"`, `"sock_placard"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_zone_empty: Option<String>,
    /// 0-based `(col, row)` PALS grid anchor when mounted onto a gridded zone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub grid_anchor: Option<(u8, u8)>,
    /// Operator override bypassing non-fatal PALS collisions or blocked cells.
    #[serde(default)]
    pub field_expedient_override: bool,
    /// Optional manual 3D transform override `[tx, ty, tz, qx, qy, qz, qw]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_transform: Option<[f32; 7]>,
    /// Vendor pricing pin (`auto_lowest` or `pinned(vendor_id)`).
    #[serde(default)]
    pub vendor_pin: VendorPin,
    /// Recursive child gear nodes attached to this node.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub children: Vec<BuildNode>,
}

/// Directed logical power, RF, audio, or data connection between two node ports.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct PortLink {
    /// Source node `instance_id`.
    pub from_instance: String,
    /// Source port identifier on `from_instance`.
    pub from_port: String,
    /// Destination node `instance_id`.
    pub to_instance: String,
    /// Destination port identifier on `to_instance`.
    pub to_port: String,
}

/// Spec 05 typed compliance rules beyond Spec 04 policy/role checks.
#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum V5RegulationRule {
    /// Every item in the build must belong to one of the listed compliance tiers.
    RequireComplianceTier(Vec<ComplianceTier>),
    /// Every item must be NIR-compliant (`RequiresWrap` passes ONLY when
    /// `allow_wrapped == true` and an NIR-compliant wrap child is attached).
    RequireNirCompliant {
        /// Whether an NIR-compliant wrap child satisfies `NirStatus::RequiresWrap`.
        allow_wrapped: bool,
    },
    /// Total build weight in grams must not exceed the cap.
    MaxTotalWeightGrams(u32),
    /// Total `field_expedient_override: true` placements must not exceed the cap.
    MaxOverridePlacements(u8),
    /// Every cross-interface mount must resolve cleanly (native or valid <= 4-hop chain).
    RequireValidAdapterChains,
}

/// Canonical Spec 05 build tree document (`schema_version: 5`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BuildTreeV5 {
    /// Schema version (must equal [`SCHEMA_VERSION_V5`] = 5).
    pub schema_version: u32,
    /// Optional human-readable build name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Optional build-level colorway.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub colorway: Option<Colorway>,
    /// Optional Spec 04 regulation policy.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub regulation_policy: Option<RegulationPolicy>,
    /// Optional Spec 04 operational role.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operational_role: Option<OperationalRole>,
    /// Spec 05 typed compliance rules active for this build.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rules: Vec<V5RegulationRule>,
    /// Root (or flat list of) build nodes.
    pub nodes: Vec<BuildNode>,
    /// Logical port-to-port links between nodes.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub port_links: Vec<PortLink>,
}

/// Allowlisted live vendor quote entry (integer cents USD).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VendorQuoteV5 {
    /// Allowlisted vendor identifier.
    pub vendor_id: String,
    /// Human-readable vendor name.
    pub vendor_name: String,
    /// Unit price in integer US cents (`i64`).
    pub price_cents: i64,
    /// Whether stock is currently available.
    pub in_stock: bool,
    /// Optional shipping estimate in integer US cents.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shipping_cents: Option<i64>,
    /// Optional vendor shipping note.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shipping_note: Option<String>,
    /// Whether this quote is retained from a previous successful poll after a poll error.
    #[serde(default)]
    pub stale: bool,
    /// RFC 3339 timestamp of the last check.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<String>,
    /// Canonical product page URL (display only).
    #[serde(default)]
    pub product_url: String,
}

/// One adapter edge definition for the Spec 05 multi-hop BFS solver.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdapterDefV5 {
    /// Adapter SKU identifier.
    pub sku_id: String,
    /// Display name of the adapter.
    pub name: String,
    /// Parent/source interface standard.
    pub from_interface: InterfaceStandard,
    /// Child/target interface standard exposed by the adapter.
    pub to_interface: InterfaceStandard,
    /// Whether this adapter can bridge in reverse (`to_interface -> from_interface`).
    #[serde(default)]
    pub bidirectional: bool,
    /// Weight of the adapter hardware in grams.
    pub weight_grams: u32,
    /// MSRP of the adapter in integer US cents.
    pub msrp_cents: i64,
    /// Optional compliance tier of the adapter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compliance_tier: Option<ComplianceTier>,
    /// Optional NIR status of the adapter.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub nir_status: Option<NirStatus>,
}

/// One hop inside a suggested multi-hop adapter chain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdapterHop {
    /// Adapter SKU identifier.
    pub sku_id: String,
    /// Adapter display name.
    pub name: String,
    /// Interface consumed at this step.
    pub from_interface: InterfaceStandard,
    /// Interface produced at this step.
    pub to_interface: InterfaceStandard,
    /// Added weight in grams.
    pub weight_grams: u32,
    /// Added MSRP in integer US cents.
    pub msrp_cents: i64,
}

/// A deterministic multi-hop adapter path bridging two mismatched interfaces.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdapterSuggestion {
    /// Starting interface standard (on the parent zone).
    pub from_interface: InterfaceStandard,
    /// Target interface standard (required by the child item).
    pub to_interface: InterfaceStandard,
    /// Ordered sequence of adapter hops (`1..=4`).
    pub hops: Vec<AdapterHop>,
    /// Number of hops (`hops.len() as u8`).
    pub depth: u8,
    /// Total added weight across all hops in grams.
    pub added_weight_grams: u32,
    /// Total added MSRP across all hops in integer US cents.
    pub added_msrp_cents: i64,
}

/// Spec 05 catalog item record combining metadata, mount zones, ports, sUAS
/// specifications, and optional 3D manifest data.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CatalogItemV5 {
    /// Unique SKU slug.
    pub sku_id: String,
    /// Human-readable product name.
    pub name: String,
    /// Manufacturer / brand name.
    pub brand: String,
    /// Normalized category string (e.g. `"plate_carrier"`, `"pouch"`).
    pub category: String,
    /// Primary anatomical rig zone.
    pub rig_zone: RigZone,
    /// Trade/origin compliance tier.
    pub compliance_tier: ComplianceTier,
    /// Whether the SKU is Berry-compliant.
    pub berry_compliant: bool,
    /// ISO country code (CN/CHN strictly rejected).
    pub made_in_country: String,
    /// White-Phosphor NIR compliance status.
    pub nir_status: NirStatus,
    /// Default NIR reflectance `[0.0..=1.0]`.
    pub default_nir_reflectance: f32,
    /// Soft goods vs. rigid chassis classification.
    pub material_rigidity: MaterialRigidity,
    /// Item weight in grams.
    pub weight_grams: u32,
    /// Baseline MSRP in integer US cents (`i64`).
    pub msrp_cents: i64,
    /// Attachment interface standard when mounted as a child item (`None` for root platforms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mount_interface: Option<InterfaceStandard>,
    /// PALS strap footprint when mounted onto a PALS grid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pals_footprint: Option<PalsFootprint>,
    /// Optional physical material overhang coverage beyond `pals_footprint`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material_coverage: Option<MaterialCoverage>,
    /// Child mount zones / sockets / internal bays exposed by this item.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mount_zones: Vec<MountZoneDef>,
    /// Logical electrical / RF / audio ports exposed by this item.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub port_anchors: Vec<PortAnchorDef>,
    /// Unified sUAS dimensions, bay size, and battery Wh specifications.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suas_specs: Option<SuasSpecs>,
    /// Optional 3D GLB asset manifest.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub manifest: Option<Asset3DManifest>,
    /// Whether this item serves as an NIR-compliant wrap for `RequiresWrap` equipment.
    #[serde(default)]
    pub is_nir_wrap: bool,
    /// Typed operational capability tags (shared with Spec 04 regulations).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<CapabilityTag>,
    /// Allowed colorways (`empty` means unrestricted).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub allowed_colorways: Vec<Colorway>,
    /// Optional embedded vendor quotes (used when external quotes map is empty).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub vendor_offers: Vec<VendorQuoteV5>,
}

/// Built-in or custom Spec 05 SOP preset definition.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SopPresetV5 {
    /// Stable preset identifier (e.g. `"strict-berry-sop"`).
    pub preset_id: String,
    /// Human-readable SOP preset name.
    pub name: String,
    /// Short mission description.
    pub description: String,
    /// Pre-configured valid `BuildTreeV5`.
    pub build: BuildTreeV5,
}

/// Complete Spec 05 catalog bundle (items, multi-hop adapters, SOP presets).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CatalogV5 {
    /// Spec 05 catalog items keyed by `sku_id`.
    pub items: Vec<CatalogItemV5>,
    /// Multi-hop adapter graph edges.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adapters: Vec<AdapterDefV5>,
    /// Spec 05 SOP presets.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub presets: Vec<SopPresetV5>,
}

impl CatalogV5 {
    /// Look up an item by `sku_id`.
    pub fn item(&self, sku_id: &str) -> Option<&CatalogItemV5> {
        self.items.iter().find(|item| item.sku_id == sku_id)
    }

    /// Look up an SOP preset by `preset_id`.
    pub fn preset(&self, preset_id: &str) -> Option<&SopPresetV5> {
        self.presets.iter().find(|p| p.preset_id == preset_id)
    }
}
