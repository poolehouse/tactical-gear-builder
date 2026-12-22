//! Spec 05 deterministic solvers, build evaluator, SOP presets, and BOM
//! exporters.
//!
//! Pure Rust (no I/O, no network, no async). All monetary math uses integer US
//! cents (`i64`).

use crate::graph::{CapabilityTag, MaterialCoverage, PalsFootprint};
use crate::pricing::Colorway;
use crate::regulation::{
    ComplianceIssue, ComplianceRecommendation, ComplianceReport, ComplianceRuleCode,
    OperationalRole, RegulationPolicy,
};
use crate::schema::v5::{
    AdapterDefV5, AdapterHop, AdapterSuggestion, BuildNode, BuildTreeV5, CatalogItemV5, CatalogV5,
    ComplianceTier, DimensionsMm, InterfaceStandard, MaterialRigidity, MountZoneDef, NirStatus,
    PortAnchorDef, PortDirection, PortLink, PortType, RigZone, SCHEMA_VERSION_V5, SopPresetV5,
    SuasPayloadClass, SuasSpecs, V5RegulationRule, VendorPin, VendorQuoteV5,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use thiserror::Error;

/// Maximum adapter hop count explored by the bounded BFS adapter solver.
pub const MAX_ADAPTER_BFS_DEPTH: usize = 4;

/// Minimum axis clearance (in millimeters) required for an `ExactFit` in an
/// `InternalBay`; clearances strictly below this threshold produce `TightFit`.
pub const TIGHT_FIT_CLEARANCE_THRESHOLD_MM: u32 = 5;

/// Errors returned by low-level Spec 05 spatial/solver helpers.
#[derive(Debug, Clone, PartialEq, Eq, Error, Serialize, Deserialize)]
pub enum V5SolverError {
    /// Grid dimensions must be non-zero.
    #[error("PALS grid dimensions must be non-zero, got {cols}x{rows}")]
    InvalidGrid {
        /// Grid columns.
        cols: u8,
        /// Grid rows.
        rows: u8,
    },
    /// Attachment or coverage footprint dimensions must be non-zero.
    #[error("PALS footprint must be at least 1x1, got {cols}x{rows}")]
    InvalidFootprint {
        /// Footprint columns.
        cols: u8,
        /// Footprint rows.
        rows: u8,
    },
}

// --- 2D PALS bitmask occupancy ----------------------------------------------

/// 2D PALS/MOLLE occupancy matrix backed by compact `u64` bitmask words.
///
/// Tracks both placed gear (`occupied`) and permanently unusable cells
/// (`blocked` from `MountZoneDef.blocked_cells`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PalsBitmaskGrid {
    /// Number of vertical PALS columns.
    pub cols: u8,
    /// Number of horizontal PALS rows.
    pub rows: u8,
    /// Bitmask of occupied cells (`row * cols + col`).
    occupied_words: Vec<u64>,
    /// Bitmask of permanently blocked cells (`row * cols + col`).
    blocked_words: Vec<u64>,
}

/// Result of attempting or checking a 2D PALS placement.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PalsPlacementCheck {
    /// Whether the placement is permitted (true when no conflicts, or when
    /// `field_expedient_override` bypassed them).
    pub valid: bool,
    /// Whether `field_expedient_override` bypassed one or more conflicts.
    pub override_used: bool,
    /// Exact `(col, row)` coordinates that collided with occupied or blocked cells.
    pub colliding_cells: Vec<(u8, u8)>,
    /// Subset of colliding cells that were permanently blocked.
    pub blocked_cells_hit: Vec<(u8, u8)>,
    /// Attachment `(col, row)` coordinates falling outside `0..cols` x `0..rows`.
    pub out_of_bounds_cells: Vec<(i16, i16)>,
}

impl PalsBitmaskGrid {
    /// Construct a new PALS bitmask grid of size `cols x rows`, marking any
    /// in-bounds `blocked_cells` as permanently unavailable.
    pub fn new(cols: u8, rows: u8, blocked_cells: &[(u8, u8)]) -> Result<Self, V5SolverError> {
        if cols == 0 || rows == 0 {
            return Err(V5SolverError::InvalidGrid { cols, rows });
        }
        let total = usize::from(cols) * usize::from(rows);
        let word_count = total.div_ceil(64);
        let mut grid = Self {
            cols,
            rows,
            occupied_words: vec![0; word_count],
            blocked_words: vec![0; word_count],
        };
        for &(col, row) in blocked_cells {
            if col < cols && row < rows {
                grid.set_blocked(col, row);
            }
        }
        Ok(grid)
    }

    fn bit_index(&self, col: u8, row: u8) -> usize {
        usize::from(row) * usize::from(self.cols) + usize::from(col)
    }

    fn set_bit(words: &mut [u64], idx: usize) {
        let word = idx / 64;
        let bit = idx % 64;
        if let Some(slot) = words.get_mut(word) {
            *slot |= 1_u64 << bit;
        }
    }

    fn get_bit(words: &[u64], idx: usize) -> bool {
        let word = idx / 64;
        let bit = idx % 64;
        words
            .get(word)
            .is_some_and(|w| (*w & (1_u64 << bit)) != 0)
    }

    fn set_blocked(&mut self, col: u8, row: u8) {
        let idx = self.bit_index(col, row);
        Self::set_bit(&mut self.blocked_words, idx);
    }

    fn set_occupied(&mut self, col: u8, row: u8) {
        let idx = self.bit_index(col, row);
        Self::set_bit(&mut self.occupied_words, idx);
    }

    /// Whether `(col, row)` is occupied by a previously placed item.
    pub fn is_occupied(&self, col: u8, row: u8) -> bool {
        if col >= self.cols || row >= self.rows {
            return true;
        }
        Self::get_bit(&self.occupied_words, self.bit_index(col, row))
    }

    /// Whether `(col, row)` is permanently blocked by hardware/buckles.
    pub fn is_blocked(&self, col: u8, row: u8) -> bool {
        if col >= self.cols || row >= self.rows {
            return true;
        }
        Self::get_bit(&self.blocked_words, self.bit_index(col, row))
    }

    /// Evaluate a placement without mutating grid state.
    pub fn check_placement(
        &self,
        col: u8,
        row: u8,
        footprint: PalsFootprint,
        coverage: Option<MaterialCoverage>,
        field_expedient_override: bool,
    ) -> Result<PalsPlacementCheck, V5SolverError> {
        if footprint.cols == 0 || footprint.rows == 0 {
            return Err(V5SolverError::InvalidFootprint {
                cols: footprint.cols,
                rows: footprint.rows,
            });
        }
        if let Some(cov) = coverage {
            if cov.cols == 0 || cov.rows == 0 {
                return Err(V5SolverError::InvalidFootprint {
                    cols: cov.cols,
                    rows: cov.rows,
                });
            }
        }

        let mut colliding_set = BTreeSet::new();
        let mut blocked_set = BTreeSet::new();
        let mut oob_set = BTreeSet::new();

        for dr in 0..footprint.rows {
            for dc in 0..footprint.cols {
                let c = i16::from(col) + i16::from(dc);
                let r = i16::from(row) + i16::from(dr);
                if c < 0 || r < 0 || c >= i16::from(self.cols) || r >= i16::from(self.rows) {
                    oob_set.insert((c, r));
                } else {
                    let cu = c as u8;
                    let ru = r as u8;
                    if self.is_blocked(cu, ru) {
                        blocked_set.insert((cu, ru));
                        colliding_set.insert((cu, ru));
                    } else if self.is_occupied(cu, ru) {
                        colliding_set.insert((cu, ru));
                    }
                }
            }
        }

        if let Some(cov) = coverage {
            let start_c = i16::from(col) + i16::from(cov.offset_col);
            let start_r = i16::from(row) + i16::from(cov.offset_row);
            for r in start_r..(start_r + i16::from(cov.rows)) {
                for c in start_c..(start_c + i16::from(cov.cols)) {
                    if c >= 0 && r >= 0 && c < i16::from(self.cols) && r < i16::from(self.rows) {
                        let cu = c as u8;
                        let ru = r as u8;
                        if self.is_blocked(cu, ru) {
                            blocked_set.insert((cu, ru));
                            colliding_set.insert((cu, ru));
                        } else if self.is_occupied(cu, ru) {
                            colliding_set.insert((cu, ru));
                        }
                    }
                }
            }
        }

        let has_conflict = !colliding_set.is_empty() || !oob_set.is_empty();
        let valid = !has_conflict || field_expedient_override;
        let override_used = has_conflict && field_expedient_override;

        Ok(PalsPlacementCheck {
            valid,
            override_used,
            colliding_cells: colliding_set.into_iter().collect(),
            blocked_cells_hit: blocked_set.into_iter().collect(),
            out_of_bounds_cells: oob_set.into_iter().collect(),
        })
    }

    /// Check and commit a placement onto the bitmask grid when valid.
    pub fn place(
        &mut self,
        col: u8,
        row: u8,
        footprint: PalsFootprint,
        coverage: Option<MaterialCoverage>,
        field_expedient_override: bool,
    ) -> Result<PalsPlacementCheck, V5SolverError> {
        let check = self.check_placement(
            col,
            row,
            footprint,
            coverage,
            field_expedient_override,
        )?;
        if check.valid {
            for dr in 0..footprint.rows {
                for dc in 0..footprint.cols {
                    let c = col.saturating_add(dc);
                    let r = row.saturating_add(dr);
                    if c < self.cols && r < self.rows {
                        self.set_occupied(c, r);
                    }
                }
            }
            if let Some(cov) = coverage {
                let start_c = i16::from(col) + i16::from(cov.offset_col);
                let start_r = i16::from(row) + i16::from(cov.offset_row);
                for r in start_r..(start_r + i16::from(cov.rows)) {
                    for c in start_c..(start_c + i16::from(cov.cols)) {
                        if c >= 0
                            && r >= 0
                            && c < i16::from(self.cols)
                            && r < i16::from(self.rows)
                        {
                            self.set_occupied(c as u8, r as u8);
                        }
                    }
                }
            }
        }
        Ok(check)
    }
}

// --- Bounded BFS multi-hop adapter solver -----------------------------------

/// Deterministic bounded BFS multi-hop adapter solver (capped at
/// [`MAX_ADAPTER_BFS_DEPTH`] = 4 hops).
///
/// Finds shortest bridging paths from `from_interface` to `to_interface`
/// across `adapters` (including `CryeZip8`, `UcasZip10`, `SpiritusLv119Zip`,
/// `SwiftClip1Inch`, `FirstSpearTubes`, `VelcroLoopField`, `VelcroHookField`).
/// Returns empty when `from_interface == to_interface` (native fit) or when no
/// path exists within `min(max_depth, 4)` hops.
pub fn suggest_adapters_v5(
    from_interface: InterfaceStandard,
    to_interface: InterfaceStandard,
    adapters: &[AdapterDefV5],
    max_depth: usize,
) -> Vec<AdapterSuggestion> {
    if from_interface == to_interface {
        return Vec::new();
    }
    let bounded_depth = max_depth.min(MAX_ADAPTER_BFS_DEPTH);
    if bounded_depth == 0 {
        return Vec::new();
    }

    // Build deterministic directed edge list.
    let mut edges: Vec<(InterfaceStandard, AdapterHop)> = Vec::new();
    for adapter in adapters {
        edges.push((
            adapter.from_interface,
            AdapterHop {
                sku_id: adapter.sku_id.clone(),
                name: adapter.name.clone(),
                from_interface: adapter.from_interface,
                to_interface: adapter.to_interface,
                weight_grams: adapter.weight_grams,
                msrp_cents: adapter.msrp_cents,
            },
        ));
        if adapter.bidirectional {
            edges.push((
                adapter.to_interface,
                AdapterHop {
                    sku_id: adapter.sku_id.clone(),
                    name: adapter.name.clone(),
                    from_interface: adapter.to_interface,
                    to_interface: adapter.from_interface,
                    weight_grams: adapter.weight_grams,
                    msrp_cents: adapter.msrp_cents,
                },
            ));
        }
    }
    edges.sort_by(|a, b| {
        (a.0, a.1.to_interface, &a.1.sku_id).cmp(&(b.0, b.1.to_interface, &b.1.sku_id))
    });

    let mut queue: VecDeque<(InterfaceStandard, Vec<AdapterHop>)> = VecDeque::new();
    queue.push_back((from_interface, Vec::new()));

    // Track minimum depth reached per interface so we collect all shortest
    // tied paths without exploring cycles or longer detours.
    let mut best_depth: BTreeMap<InterfaceStandard, usize> = BTreeMap::new();
    best_depth.insert(from_interface, 0);

    let mut solutions: Vec<AdapterSuggestion> = Vec::new();
    let mut target_min_depth: Option<usize> = None;

    while let Some((current, path)) = queue.pop_front() {
        let depth = path.len();
        if let Some(found_depth) = target_min_depth {
            if depth >= found_depth {
                continue;
            }
        }
        if depth >= bounded_depth {
            continue;
        }

        for (src, hop) in &edges {
            if *src != current {
                continue;
            }
            let next_iface = hop.to_interface;
            // Avoid revisiting any interface already in current path.
            if next_iface == from_interface
                || path.iter().any(|prev| prev.to_interface == next_iface)
            {
                continue;
            }

            let next_depth = depth + 1;
            let mut next_path = path.clone();
            next_path.push(hop.clone());

            if next_iface == to_interface {
                let added_weight_grams: u32 =
                    next_path.iter().map(|h| h.weight_grams).sum();
                let added_msrp_cents: i64 =
                    next_path.iter().map(|h| h.msrp_cents).sum();
                target_min_depth = Some(
                    target_min_depth.map_or(next_depth, |prev| prev.min(next_depth)),
                );
                solutions.push(AdapterSuggestion {
                    from_interface,
                    to_interface,
                    depth: next_depth as u8,
                    hops: next_path,
                    added_weight_grams,
                    added_msrp_cents,
                });
                continue;
            }

            let dominated = best_depth
                .get(&next_iface)
                .is_some_and(|&prev_best| next_depth > prev_best);
            if !dominated {
                best_depth.insert(next_iface, next_depth);
                queue.push_back((next_iface, next_path));
            }
        }
    }

    solutions.sort_by(|a, b| {
        let a_skus: Vec<&str> = a.hops.iter().map(|h| h.sku_id.as_str()).collect();
        let b_skus: Vec<&str> = b.hops.iter().map(|h| h.sku_id.as_str()).collect();
        (a.depth, a.added_msrp_cents, a.added_weight_grams, a_skus).cmp(&(
            b.depth,
            b.added_msrp_cents,
            b.added_weight_grams,
            b_skus,
        ))
    });
    solutions
}

// --- sUAS InternalBay axis-sorted fitment evaluator -------------------------

/// Outcome of fitting an sUAS payload (`folded_dims_mm`, fallback
/// `external_dims_mm`) into a stowage bay (`internal_bay_mm`) using
/// rotation-invariant sorted axes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SuasFitmentStatus {
    /// Fits cleanly with at least 5 mm clearance on every sorted axis.
    ExactFit {
        /// Item dimensions sorted ascending `[min, mid, max]` in mm.
        item_sorted_mm: [u32; 3],
        /// Bay dimensions sorted ascending `[min, mid, max]` in mm.
        bay_sorted_mm: [u32; 3],
        /// Per-axis clearance (`bay - item`) in mm.
        clearances_mm: [u32; 3],
        /// Minimum clearance across the three axes in mm (`>= 5`).
        min_clearance_mm: u32,
    },
    /// Fits inside the bay, but at least one axis has `< 5 mm` clearance.
    TightFit {
        /// Item dimensions sorted ascending `[min, mid, max]` in mm.
        item_sorted_mm: [u32; 3],
        /// Bay dimensions sorted ascending `[min, mid, max]` in mm.
        bay_sorted_mm: [u32; 3],
        /// Per-axis clearance (`bay - item`) in mm.
        clearances_mm: [u32; 3],
        /// Minimum clearance across the three axes in mm (`< 5`).
        min_clearance_mm: u32,
    },
    /// One or more sorted axes exceed the bay envelope.
    ExceedsEnvelope {
        /// Item dimensions sorted ascending `[min, mid, max]` in mm.
        item_sorted_mm: [u32; 3],
        /// Bay dimensions sorted ascending `[min, mid, max]` in mm.
        bay_sorted_mm: [u32; 3],
        /// Per-axis overflow (`item.saturating_sub(bay)`) in mm.
        overflow_mm: [u32; 3],
    },
}

impl SuasFitmentStatus {
    /// Whether the item physically fits inside the bay (`ExactFit` or `TightFit`).
    pub const fn fits(&self) -> bool {
        !matches!(self, Self::ExceedsEnvelope { .. })
    }
}

/// Evaluate rotation-invariant axis-sorted fitment of `item_dims` inside
/// `bay_dims`.
pub fn evaluate_suas_fitment(
    item_dims: DimensionsMm,
    bay_dims: DimensionsMm,
) -> SuasFitmentStatus {
    let item_sorted_mm = item_dims.sorted_axes();
    let bay_sorted_mm = bay_dims.sorted_axes();

    let overflow_mm = [
        item_sorted_mm[0].saturating_sub(bay_sorted_mm[0]),
        item_sorted_mm[1].saturating_sub(bay_sorted_mm[1]),
        item_sorted_mm[2].saturating_sub(bay_sorted_mm[2]),
    ];

    if overflow_mm.iter().any(|&ov| ov > 0) {
        return SuasFitmentStatus::ExceedsEnvelope {
            item_sorted_mm,
            bay_sorted_mm,
            overflow_mm,
        };
    }

    let clearances_mm = [
        bay_sorted_mm[0] - item_sorted_mm[0],
        bay_sorted_mm[1] - item_sorted_mm[1],
        bay_sorted_mm[2] - item_sorted_mm[2],
    ];
    let min_clearance_mm = clearances_mm[0].min(clearances_mm[1]).min(clearances_mm[2]);

    if min_clearance_mm < TIGHT_FIT_CLEARANCE_THRESHOLD_MM {
        SuasFitmentStatus::TightFit {
            item_sorted_mm,
            bay_sorted_mm,
            clearances_mm,
            min_clearance_mm,
        }
    } else {
        SuasFitmentStatus::ExactFit {
            item_sorted_mm,
            bay_sorted_mm,
            clearances_mm,
            min_clearance_mm,
        }
    }
}

/// Evaluate fitment of `item`'s `folded_dims_mm` (falling back to
/// `external_dims_mm`) against `bay_dims`. Returns `None` if `item` has no
/// declared dimensions.
pub fn evaluate_suas_specs_fitment(
    item: &SuasSpecs,
    bay_dims: DimensionsMm,
) -> Option<SuasFitmentStatus> {
    item.stow_dims_mm()
        .map(|dims| evaluate_suas_fitment(dims, bay_dims))
}

// --- Logical PortLink validator ---------------------------------------------

/// Reason a logical [`PortLink`] is invalid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PortLinkError {
    /// Referenced node instance does not exist in the build tree.
    UnknownInstance {
        /// Missing node `instance_id`.
        instance_id: String,
    },
    /// Link connects a port directly to itself.
    SelfLink {
        /// Node `instance_id`.
        instance_id: String,
        /// Port id.
        port_id: String,
    },
    /// Referenced port id does not exist on the node's catalog item.
    UnknownPort {
        /// Node `instance_id`.
        instance_id: String,
        /// Missing port id.
        port_id: String,
    },
    /// Source and destination ports use incompatible connector standards.
    PortTypeMismatch {
        /// Source connector type.
        from_type: PortType,
        /// Destination connector type.
        to_type: PortType,
    },
    /// Source and destination port directions cannot drive each other.
    IncompatibleDirection {
        /// Source port direction (`in` cannot source).
        from_direction: PortDirection,
        /// Destination port direction (`out` cannot sink).
        to_direction: PortDirection,
    },
}

/// Validation result for one [`PortLink`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortLinkValidation {
    /// The evaluated port link.
    pub link: PortLink,
    /// Whether the link is physically and logically valid.
    pub valid: bool,
    /// Matched connector type when both ports exist and share a type.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub port_type: Option<PortType>,
    /// Detailed failure reason when `valid == false`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<PortLinkError>,
}

/// Validate all [`PortLink`] connections across a flattened node index.
pub fn validate_port_links(
    nodes_by_id: &BTreeMap<String, (&BuildNode, Option<&CatalogItemV5>)>,
    links: &[PortLink],
) -> Vec<PortLinkValidation> {
    links
        .iter()
        .map(|link| validate_single_port_link(nodes_by_id, link))
        .collect()
}

fn validate_single_port_link(
    nodes_by_id: &BTreeMap<String, (&BuildNode, Option<&CatalogItemV5>)>,
    link: &PortLink,
) -> PortLinkValidation {
    let Some((_, from_item_opt)) = nodes_by_id.get(&link.from_instance) else {
        return PortLinkValidation {
            link: link.clone(),
            valid: false,
            port_type: None,
            error: Some(PortLinkError::UnknownInstance {
                instance_id: link.from_instance.clone(),
            }),
        };
    };
    let Some((_, to_item_opt)) = nodes_by_id.get(&link.to_instance) else {
        return PortLinkValidation {
            link: link.clone(),
            valid: false,
            port_type: None,
            error: Some(PortLinkError::UnknownInstance {
                instance_id: link.to_instance.clone(),
            }),
        };
    };

    if link.from_instance == link.to_instance && link.from_port == link.to_port {
        return PortLinkValidation {
            link: link.clone(),
            valid: false,
            port_type: None,
            error: Some(PortLinkError::SelfLink {
                instance_id: link.from_instance.clone(),
                port_id: link.from_port.clone(),
            }),
        };
    }

    let Some(from_port) = from_item_opt
        .and_then(|item| item.port_anchors.iter().find(|p| p.port_id == link.from_port))
    else {
        return PortLinkValidation {
            link: link.clone(),
            valid: false,
            port_type: None,
            error: Some(PortLinkError::UnknownPort {
                instance_id: link.from_instance.clone(),
                port_id: link.from_port.clone(),
            }),
        };
    };
    let Some(to_port) = to_item_opt
        .and_then(|item| item.port_anchors.iter().find(|p| p.port_id == link.to_port))
    else {
        return PortLinkValidation {
            link: link.clone(),
            valid: false,
            port_type: None,
            error: Some(PortLinkError::UnknownPort {
                instance_id: link.to_instance.clone(),
                port_id: link.to_port.clone(),
            }),
        };
    };

    if from_port.port_type != to_port.port_type {
        return PortLinkValidation {
            link: link.clone(),
            valid: false,
            port_type: None,
            error: Some(PortLinkError::PortTypeMismatch {
                from_type: from_port.port_type,
                to_type: to_port.port_type,
            }),
        };
    }

    let direction_ok = matches!(
        from_port.direction,
        PortDirection::Out | PortDirection::Bidirectional
    ) && matches!(
        to_port.direction,
        PortDirection::In | PortDirection::Bidirectional
    );
    if !direction_ok {
        return PortLinkValidation {
            link: link.clone(),
            valid: false,
            port_type: Some(from_port.port_type),
            error: Some(PortLinkError::IncompatibleDirection {
                from_direction: from_port.direction,
                to_direction: to_port.direction,
            }),
        };
    }

    PortLinkValidation {
        link: link.clone(),
        valid: true,
        port_type: Some(from_port.port_type),
        error: None,
    }
}

// --- Full build evaluation & single-placement validation --------------------

/// Evaluation telemetry for a single [`BuildNode`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NodeEvaluationV5 {
    /// Node instance id.
    pub instance_id: String,
    /// Item SKU id.
    pub sku_id: String,
    /// Whether this node placed cleanly without fatal errors.
    pub valid: bool,
    /// Resolved parent node instance id (`None` for root platforms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_instance_id: Option<String>,
    /// Target zone empty on parent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_zone_empty: Option<String>,
    /// Whether interfaces matched natively (or wrap child attached natively).
    pub native_fit: bool,
    /// Suggested <= 4-hop adapter paths when a direct interface mismatch occurred.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adapter_suggestions: Vec<AdapterSuggestion>,
    /// PALS grid check outcome when mounted on a gridded PALS zone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pals_check: Option<PalsPlacementCheck>,
    /// sUAS `InternalBay` fitment outcome when mounted inside an internal bay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suas_fitment: Option<SuasFitmentStatus>,
    /// Whether this node is effectively NIR-compliant (considering wrap children).
    pub effective_nir_compliant: bool,
    /// Instance id of the NIR wrap child that satisfied `RequiresWrap`, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrapped_by_instance_id: Option<String>,
    /// Node-scoped non-fatal warnings.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// Node-scoped fatal placement/validation errors.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
}

/// One aggregated bill-of-materials line in a Spec 05 build evaluation.
///
/// Grouped deterministically by `(sku_id, vendor_pin)` so items with distinct
/// vendor pins remain independently priced and auditable.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BomLineItemV5 {
    /// Instance ids contributing to this line.
    pub instance_ids: Vec<String>,
    /// Catalog SKU identifier.
    pub sku_id: String,
    /// Product display name.
    pub name: String,
    /// Quantity across instances sharing `(sku_id, vendor_pin)`.
    pub quantity: u32,
    /// Whether this item is adapter hardware.
    pub is_adapter: bool,
    /// Rig zone of the item.
    pub rig_zone: RigZone,
    /// Trade compliance tier.
    pub compliance_tier: ComplianceTier,
    /// Raw NIR status of the item.
    pub nir_status: NirStatus,
    /// Per-unit weight in grams.
    pub weight_grams: u32,
    /// Per-unit battery capacity in Watt-hours.
    pub battery_wh: f32,
    /// Per-unit MSRP in integer US cents (`i64`).
    pub msrp_cents: i64,
    /// Requested vendor pricing pin (`auto_lowest` or `pinned(vendor_id)`).
    pub vendor_pin: VendorPin,
    /// Selected allowlisted vendor id, when a quote resolved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_vendor_id: Option<String>,
    /// Selected allowlisted vendor display name, when a quote resolved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_vendor_name: Option<String>,
    /// Resolved live unit price in integer US cents, when a quote was available.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_unit_price_cents: Option<i64>,
    /// Quantity-weighted MSRP baseline (`msrp_cents * quantity`).
    pub line_msrp_cents: i64,
    /// Quantity-weighted live cost (`live_unit_price_cents * quantity`) when quoted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_live_cents: Option<i64>,
    /// Quantity-weighted savings vs MSRP (`max(0, line_msrp - line_live)`), when quoted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line_savings_cents: Option<i64>,
    /// Stock status of the selected quote.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub in_stock: Option<bool>,
    /// Whether the selected quote is stale (retained after upstream poll failure).
    pub stale: bool,
    /// Shipping note from the selected vendor quote.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shipping_note: Option<String>,
    /// True when fewer than 3 allowlisted vendor sources exist for this SKU.
    pub direct_only_limited: bool,
}

/// Complete deterministic Spec 05 build evaluation result.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BuildEvaluationV5 {
    /// Schema version (`5`).
    pub schema_version: u32,
    /// True when schema, placements, sUAS envelopes, and port links are valid.
    pub valid: bool,
    /// Root platform SKU, if present.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub platform_sku: Option<String>,
    /// Per-node placement, fitment, adapter, and NIR diagnostics.
    pub node_results: Vec<NodeEvaluationV5>,
    /// Logical `PortLink` validation results.
    pub port_link_results: Vec<PortLinkValidation>,
    /// Deterministic bill of materials.
    pub bom: Vec<BomLineItemV5>,
    /// Total build weight in grams.
    pub total_weight_grams: u32,
    /// Total battery energy capacity in Watt-hours.
    pub total_battery_wh: f32,
    /// Total MSRP baseline across all items in integer US cents (`i64`).
    pub total_msrp_cents: i64,
    /// Total live market cost in integer US cents (`i64`) when live quotes
    /// were supplied for at least one SKU (items without quotes fall back to MSRP).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_market_total_cents: Option<i64>,
    /// Total savings vs. MSRP in integer US cents (`>= 0`) when live quotes
    /// were supplied.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub savings_vs_msrp_cents: Option<i64>,
    /// Total count of nodes using `field_expedient_override`.
    pub override_count: u8,
    /// True if any quoted SKU has fewer than 3 allowlisted sources.
    pub direct_only_limited: bool,
    /// Typed compliance & SOP report.
    pub compliance: ComplianceReport,
    /// Non-fatal build warnings.
    pub warnings: Vec<String>,
    /// Fatal build/placement errors.
    pub errors: Vec<String>,
}

/// Request/response result for single-node candidate placement validation.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PlacementValidationV5 {
    /// Whether placing the candidate node onto the build is valid.
    pub valid: bool,
    /// Whether parent zone and candidate interfaces match natively.
    pub native_fit: bool,
    /// Suggested <= 4-hop adapter paths if interfaces mismatch.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adapter_suggestions: Vec<AdapterSuggestion>,
    /// PALS bitmask check if mounted onto a gridded zone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pals_check: Option<PalsPlacementCheck>,
    /// sUAS `InternalBay` fitment result if mounted into an internal bay.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suas_fitment: Option<SuasFitmentStatus>,
    /// Non-fatal warnings (e.g. tight sUAS fit, PALS override).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// Fatal placement errors.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub errors: Vec<String>,
}

/// Validate placing a candidate [`BuildNode`] into an existing [`BuildTreeV5`].
pub fn validate_placement_v5(
    catalog: &CatalogV5,
    build: &BuildTreeV5,
    candidate: &BuildNode,
) -> PlacementValidationV5 {
    let mut augmented = build.clone();
    augmented.nodes.push(candidate.clone());
    let eval = evaluate_build_v5(catalog, &augmented, &BTreeMap::new());
    if let Some(node_eval) = eval
        .node_results
        .iter()
        .find(|n| n.instance_id == candidate.instance_id)
    {
        PlacementValidationV5 {
            valid: node_eval.valid && eval.errors.is_empty(),
            native_fit: node_eval.native_fit,
            adapter_suggestions: node_eval.adapter_suggestions.clone(),
            pals_check: node_eval.pals_check.clone(),
            suas_fitment: node_eval.suas_fitment.clone(),
            warnings: node_eval.warnings.clone(),
            errors: if node_eval.errors.is_empty() {
                eval.errors.clone()
            } else {
                node_eval.errors.clone()
            },
        }
    } else {
        PlacementValidationV5 {
            valid: false,
            native_fit: false,
            adapter_suggestions: Vec::new(),
            pals_check: None,
            suas_fitment: None,
            warnings: eval.warnings,
            errors: eval.errors,
        }
    }
}

/// Flattened node record with resolved parent reference.
struct FlatNode<'a> {
    node: &'a BuildNode,
    parent_id: Option<String>,
}

fn flatten_nodes<'a>(
    nodes: &'a [BuildNode],
    implicit_parent: Option<&str>,
    out: &mut Vec<FlatNode<'a>>,
    errors: &mut Vec<String>,
) {
    for node in nodes {
        let resolved_parent = match (implicit_parent, node.parent_instance_id.as_deref()) {
            (Some(imp), Some(exp)) => {
                if imp != exp {
                    errors.push(format!(
                        "node `{}` declares parent_instance_id `{exp}` but is nested under `{imp}`",
                        node.instance_id
                    ));
                }
                Some(imp.to_owned())
            }
            (Some(imp), None) => Some(imp.to_owned()),
            (None, Some(exp)) => Some(exp.to_owned()),
            (None, None) => None,
        };
        out.push(FlatNode {
            node,
            parent_id: resolved_parent,
        });
        flatten_nodes(&node.children, Some(&node.instance_id), out, errors);
    }
}

fn is_cn_origin_v5(country: &str) -> bool {
    let hay = country.trim().to_ascii_lowercase();
    hay == "cn" || hay == "chn" || hay.contains("china")
}

/// Order nodes topologically (parents before children) while preserving
/// declaration order; records cycle errors if any exist.
fn topological_order(flat: &[FlatNode<'_>], errors: &mut Vec<String>) -> Vec<usize> {
    let mut id_to_idx: BTreeMap<&str, usize> = BTreeMap::new();
    for (i, f) in flat.iter().enumerate() {
        id_to_idx.entry(f.node.instance_id.as_str()).or_insert(i);
    }

    let mut visited = vec![0_u8; flat.len()]; // 0=unvisited, 1=visiting, 2=done
    let mut order = Vec::with_capacity(flat.len());

    fn dfs(
        idx: usize,
        flat: &[FlatNode<'_>],
        id_to_idx: &BTreeMap<&str, usize>,
        visited: &mut [u8],
        order: &mut Vec<usize>,
        errors: &mut Vec<String>,
    ) {
        if visited[idx] == 2 {
            return;
        }
        if visited[idx] == 1 {
            errors.push(format!(
                "cycle detected involving instance `{}`",
                flat[idx].node.instance_id
            ));
            return;
        }
        visited[idx] = 1;
        if let Some(pid) = flat[idx].parent_id.as_deref() {
            if let Some(&p_idx) = id_to_idx.get(pid) {
                dfs(p_idx, flat, id_to_idx, visited, order, errors);
            }
        }
        visited[idx] = 2;
        order.push(idx);
    }

    for i in 0..flat.len() {
        dfs(i, flat, &id_to_idx, &mut visited, &mut order, errors);
    }
    order
}

/// Pure-Rust Spec 05 build evaluator: validates schema, origin, placements,
/// 2D PALS bitmask occupancy, bounded BFS multi-hop adapter suggestions,
/// sUAS `InternalBay` axis-sorted fitment, `PortLink` connectivity,
/// deterministic rollups, and Spec 04 + Spec 05 typed compliance rules.
pub fn evaluate_build_v5(
    catalog: &CatalogV5,
    build: &BuildTreeV5,
    live_quotes_by_sku: &BTreeMap<String, Vec<VendorQuoteV5>>,
) -> BuildEvaluationV5 {
    let mut errors: Vec<String> = Vec::new();
    let mut warnings: Vec<String> = Vec::new();

    if build.schema_version != SCHEMA_VERSION_V5 {
        errors.push(format!(
            "unsupported schema_version {}: expected {SCHEMA_VERSION_V5}",
            build.schema_version
        ));
    }

    let mut flat = Vec::new();
    flatten_nodes(&build.nodes, None, &mut flat, &mut errors);

    if flat.is_empty() {
        errors.push("build contains no nodes".to_owned());
    }

    let mut seen_ids: BTreeSet<String> = BTreeSet::new();
    let mut nodes_by_id: BTreeMap<String, (&BuildNode, Option<&CatalogItemV5>)> = BTreeMap::new();
    let mut children_by_parent: BTreeMap<String, Vec<&BuildNode>> = BTreeMap::new();

    for f in &flat {
        if f.node.instance_id.trim().is_empty() {
            errors.push("build node has empty instance_id".to_owned());
            continue;
        }
        if !seen_ids.insert(f.node.instance_id.clone()) {
            errors.push(format!("duplicate instance_id `{}`", f.node.instance_id));
            continue;
        }
        let item = catalog.item(&f.node.sku_id);
        if item.is_none() {
            errors.push(format!(
                "unknown sku_id `{}` on instance `{}`",
                f.node.sku_id, f.node.instance_id
            ));
        } else if let Some(cat_item) = item {
            if is_cn_origin_v5(&cat_item.made_in_country) {
                errors.push(format!(
                    "Chinese-origin SKU `{}` ({}) rejected fail-closed",
                    cat_item.sku_id, cat_item.made_in_country
                ));
            }
        }
        nodes_by_id.insert(f.node.instance_id.clone(), (f.node, item));
        if let Some(pid) = &f.parent_id {
            children_by_parent
                .entry(pid.clone())
                .or_default()
                .push(f.node);
        }
    }

    for f in &flat {
        if let Some(pid) = &f.parent_id {
            if !nodes_by_id.contains_key(pid) {
                errors.push(format!(
                    "node `{}` references unknown parent_instance_id `{pid}`",
                    f.node.instance_id
                ));
            }
        }
    }

    let order = topological_order(&flat, &mut errors);

    // Initialize PALS bitmask grids per (instance_id, zone_empty).
    let mut zone_grids: BTreeMap<(String, String), PalsBitmaskGrid> = BTreeMap::new();
    for f in &flat {
        if let Some(item) = catalog.item(&f.node.sku_id) {
            for zone in &item.mount_zones {
                if zone.pals_cols > 0 && zone.pals_rows > 0 {
                    match PalsBitmaskGrid::new(zone.pals_cols, zone.pals_rows, &zone.blocked_cells)
                    {
                        Ok(grid) => {
                            zone_grids.insert(
                                (f.node.instance_id.clone(), zone.zone_empty.clone()),
                                grid,
                            );
                        }
                        Err(err) => errors.push(format!(
                            "invalid PALS grid on `{}`.`{}`: {err}",
                            f.node.instance_id, zone.zone_empty
                        )),
                    }
                }
            }
        }
    }

    let adapter_sku_set: BTreeSet<&str> = catalog
        .adapters
        .iter()
        .map(|a| a.sku_id.as_str())
        .collect();

    let mut node_results_by_idx: Vec<Option<NodeEvaluationV5>> = vec![None; flat.len()];
    let mut adapter_depth_by_id: BTreeMap<String, usize> = BTreeMap::new();
    let mut override_count: u8 = 0;

    let mut compliance_violations: Vec<ComplianceIssue> = Vec::new();
    let mut compliance_recommendations: Vec<ComplianceRecommendation> = Vec::new();

    for idx in order {
        let f = &flat[idx];
        let node = f.node;
        let item_opt = catalog.item(&node.sku_id);

        if node.field_expedient_override {
            override_count = override_count.saturating_add(1);
        }

        let mut node_valid = true;
        let mut native_fit = true;
        let mut adapter_suggestions = Vec::new();
        let mut pals_check: Option<PalsPlacementCheck> = None;
        let mut suas_fitment: Option<SuasFitmentStatus> = None;
        let mut node_warnings = Vec::new();
        let mut node_errors = Vec::new();

        let is_adapter_node = adapter_sku_set.contains(node.sku_id.as_str())
            || item_opt.is_some_and(|i| i.category == "adapter");

        if let Some(item) = item_opt {
            if is_cn_origin_v5(&item.made_in_country) {
                node_valid = false;
                node_errors.push(format!(
                    "Chinese origin `{}` rejected",
                    item.made_in_country
                ));
            }

            if let Some(pid) = &f.parent_id {
                let parent_item_opt = nodes_by_id.get(pid).and_then(|(_, p)| *p);
                let parent_adapter_depth = adapter_depth_by_id.get(pid).copied().unwrap_or(0);
                if is_adapter_node {
                    let next_depth = parent_adapter_depth + 1;
                    adapter_depth_by_id.insert(node.instance_id.clone(), next_depth);
                    if next_depth > MAX_ADAPTER_BFS_DEPTH {
                        node_valid = false;
                        let msg = format!(
                            "adapter chain depth {next_depth} exceeds max depth {MAX_ADAPTER_BFS_DEPTH} at `{}`",
                            node.instance_id
                        );
                        node_errors.push(msg.clone());
                        if build
                            .rules
                            .contains(&V5RegulationRule::RequireValidAdapterChains)
                        {
                            let from_iface = parent_item_opt
                                .and_then(|p| p.mount_zones.first().map(|z| z.interface))
                                .unwrap_or(InterfaceStandard::Pals1Inch);
                            let to_iface = item
                                .mount_interface
                                .unwrap_or(InterfaceStandard::Pals1Inch);
                            compliance_violations.push(ComplianceIssue {
                                code: ComplianceRuleCode::InvalidAdapterChain {
                                    instance_id: node.instance_id.clone(),
                                    sku_id: node.sku_id.clone(),
                                    from_interface: from_iface,
                                    to_interface: to_iface,
                                },
                                message: msg,
                                suggested_skus: Vec::new(),
                            });
                        }
                    }
                }

                if let Some(parent_item) = parent_item_opt {
                    let zone_opt: Option<&MountZoneDef> = match &node.target_zone_empty {
                        Some(z_name) => {
                            let found = parent_item
                                .mount_zones
                                .iter()
                                .find(|z| z.zone_empty == *z_name);
                            if found.is_none() {
                                node_valid = false;
                                node_errors.push(format!(
                                    "unknown target_zone_empty `{z_name}` on parent `{pid}` ({})",
                                    parent_item.sku_id
                                ));
                            }
                            found
                        }
                        None => {
                            if item.is_nir_wrap {
                                None
                            } else if parent_item.mount_zones.len() == 1 {
                                Some(&parent_item.mount_zones[0])
                            } else {
                                node_valid = false;
                                node_errors.push(format!(
                                    "node `{}` requires target_zone_empty to mount on `{pid}`",
                                    node.instance_id
                                ));
                                None
                            }
                        }
                    };

                    if let Some(zone) = zone_opt {
                        // Interface compatibility + bounded BFS suggestion.
                        let child_iface = item
                            .mount_interface
                            .or_else(|| {
                                if zone.interface == InterfaceStandard::InternalBay
                                    && item.suas_specs.is_some()
                                {
                                    Some(InterfaceStandard::InternalBay)
                                } else {
                                    None
                                }
                            });

                        if let Some(c_iface) = child_iface {
                            if zone.interface != c_iface {
                                native_fit = false;
                                node_valid = false;
                                adapter_suggestions = suggest_adapters_v5(
                                    zone.interface,
                                    c_iface,
                                    &catalog.adapters,
                                    MAX_ADAPTER_BFS_DEPTH,
                                );
                                let msg = if adapter_suggestions.is_empty() {
                                    format!(
                                        "interface mismatch on `{}`: zone `{}` expects {:?}, item `{}` requires {:?} (no <= {MAX_ADAPTER_BFS_DEPTH}-hop adapter path found)",
                                        node.instance_id,
                                        zone.zone_empty,
                                        zone.interface,
                                        item.sku_id,
                                        c_iface
                                    )
                                } else {
                                    format!(
                                        "interface mismatch on `{}`: zone `{}` expects {:?}, item `{}` requires {:?} ({} adapter path(s) available)",
                                        node.instance_id,
                                        zone.zone_empty,
                                        zone.interface,
                                        item.sku_id,
                                        c_iface,
                                        adapter_suggestions.len()
                                    )
                                };
                                node_errors.push(msg.clone());
                                if build
                                    .rules
                                    .contains(&V5RegulationRule::RequireValidAdapterChains)
                                {
                                    let suggested_skus = adapter_suggestions
                                        .first()
                                        .map(|s| {
                                            s.hops.iter().map(|h| h.sku_id.clone()).collect()
                                        })
                                        .unwrap_or_default();
                                    compliance_violations.push(ComplianceIssue {
                                        code: ComplianceRuleCode::InvalidAdapterChain {
                                            instance_id: node.instance_id.clone(),
                                            sku_id: node.sku_id.clone(),
                                            from_interface: zone.interface,
                                            to_interface: c_iface,
                                        },
                                        message: msg,
                                        suggested_skus,
                                    });
                                }
                            }
                        }

                        // sUAS InternalBay fitment check.
                        if zone.interface == InterfaceStandard::InternalBay {
                            let bay_dims = zone
                                .internal_bay_mm
                                .or_else(|| parent_item.suas_specs.as_ref().and_then(|s| s.internal_bay_mm));
                            if let (Some(bay), Some(suas)) = (bay_dims, item.suas_specs.as_ref()) {
                                if let Some(fit) = evaluate_suas_specs_fitment(suas, bay) {
                                    match &fit {
                                        SuasFitmentStatus::ExactFit { .. } => {}
                                        SuasFitmentStatus::TightFit { min_clearance_mm, .. } => {
                                            let msg = format!(
                                                "sUAS `{}` has tight fit in bay `{}` (min clearance {min_clearance_mm} mm < {TIGHT_FIT_CLEARANCE_THRESHOLD_MM} mm)",
                                                node.sku_id, zone.zone_empty
                                            );
                                            node_warnings.push(msg.clone());
                                            compliance_recommendations.push(
                                                ComplianceRecommendation {
                                                    code: ComplianceRuleCode::SuasTightFit {
                                                        instance_id: node.instance_id.clone(),
                                                        sku_id: node.sku_id.clone(),
                                                        min_clearance_mm: *min_clearance_mm,
                                                    },
                                                    message: msg,
                                                    suggested_skus: Vec::new(),
                                                },
                                            );
                                        }
                                        SuasFitmentStatus::ExceedsEnvelope { overflow_mm, .. } => {
                                            node_valid = false;
                                            let msg = format!(
                                                "sUAS `{}` exceeds internal bay `{}` envelope by {overflow_mm:?} mm",
                                                node.sku_id, zone.zone_empty
                                            );
                                            node_errors.push(msg.clone());
                                            compliance_violations.push(ComplianceIssue {
                                                code: ComplianceRuleCode::SuasEnvelopeExceeded {
                                                    instance_id: node.instance_id.clone(),
                                                    sku_id: node.sku_id.clone(),
                                                    overflow_mm: *overflow_mm,
                                                },
                                                message: msg,
                                                suggested_skus: Vec::new(),
                                            });
                                        }
                                    }
                                    suas_fitment = Some(fit);
                                }
                            }
                        }

                        // PALS 2D bitmask occupancy check.
                        if zone.pals_cols > 0 && zone.pals_rows > 0 {
                            if let Some(footprint) = item.pals_footprint {
                                match node.grid_anchor {
                                    None => {
                                        node_valid = false;
                                        node_errors.push(format!(
                                            "node `{}` requires grid_anchor for PALS zone `{}`",
                                            node.instance_id, zone.zone_empty
                                        ));
                                    }
                                    Some((col, row)) => {
                                        if let Some(grid) = zone_grids
                                            .get_mut(&(pid.clone(), zone.zone_empty.clone()))
                                        {
                                            match grid.place(
                                                col,
                                                row,
                                                footprint,
                                                item.material_coverage,
                                                node.field_expedient_override,
                                            ) {
                                                Ok(check) => {
                                                    if !check.valid {
                                                        node_valid = false;
                                                        let msg = format!(
                                                            "PALS placement collision for `{}` at ({col}, {row}) on `{pid}`.`{}`: colliding {:?}, oob {:?}",
                                                            node.instance_id,
                                                            zone.zone_empty,
                                                            check.colliding_cells,
                                                            check.out_of_bounds_cells
                                                        );
                                                        node_errors.push(msg.clone());
                                                        compliance_violations.push(
                                                            ComplianceIssue {
                                                                code: ComplianceRuleCode::PalsPlacementCollision {
                                                                    instance_id: node.instance_id.clone(),
                                                                    sku_id: node.sku_id.clone(),
                                                                    colliding_cells: check.colliding_cells.clone(),
                                                                },
                                                                message: msg,
                                                                suggested_skus: Vec::new(),
                                                            },
                                                        );
                                                    } else if check.override_used {
                                                        node_warnings.push(format!(
                                                            "field_expedient_override bypassed PALS conflict at {:?} on `{pid}`.`{}`",
                                                            check.colliding_cells,
                                                            zone.zone_empty
                                                        ));
                                                    }
                                                    pals_check = Some(check);
                                                }
                                                Err(err) => {
                                                    node_valid = false;
                                                    node_errors.push(err.to_string());
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        } else {
            node_valid = false;
            node_errors.push(format!("unknown sku_id `{}`", node.sku_id));
        }

        // NIR compliance (including wrap-child resolution).
        let (effective_nir_compliant, wrapped_by_instance_id) =
            resolve_node_nir(node, item_opt, &children_by_parent, catalog);

        if !node_valid {
            errors.extend(node_errors.iter().cloned());
        }
        warnings.extend(node_warnings.iter().cloned());

        node_results_by_idx[idx] = Some(NodeEvaluationV5 {
            instance_id: node.instance_id.clone(),
            sku_id: node.sku_id.clone(),
            valid: node_valid,
            parent_instance_id: f.parent_id.clone(),
            target_zone_empty: node.target_zone_empty.clone(),
            native_fit,
            adapter_suggestions,
            pals_check,
            suas_fitment,
            effective_nir_compliant,
            wrapped_by_instance_id,
            warnings: node_warnings,
            errors: node_errors,
        });
    }

    let node_results: Vec<NodeEvaluationV5> = node_results_by_idx
        .into_iter()
        .flatten()
        .collect();

    // Validate logical PortLinks.
    let port_link_results = validate_port_links(&nodes_by_id, &build.port_links);
    for plr in &port_link_results {
        if !plr.valid {
            let reason = format!("{:?}", plr.error);
            let msg = format!(
                "invalid port link `{}.{}` -> `{}.{}`: {reason}",
                plr.link.from_instance,
                plr.link.from_port,
                plr.link.to_instance,
                plr.link.to_port
            );
            errors.push(msg.clone());
            compliance_violations.push(ComplianceIssue {
                code: ComplianceRuleCode::InvalidPortLink {
                    from_instance: plr.link.from_instance.clone(),
                    from_port: plr.link.from_port.clone(),
                    to_instance: plr.link.to_instance.clone(),
                    to_port: plr.link.to_port.clone(),
                    reason,
                },
                message: msg,
                suggested_skus: Vec::new(),
            });
        }
    }

    // Aggregate deterministic BOM, weight, battery Wh, and pricing rollups.
    let mut bom: Vec<BomLineItemV5> = Vec::new();
    let mut total_weight_grams: u32 = 0;
    let mut total_battery_wh: f32 = 0.0;
    let mut any_live_quote = false;
    let mut direct_only_limited = false;

    for f in &flat {
        let node = f.node;
        let Some(item) = catalog.item(&node.sku_id) else {
            continue;
        };

        let unit_weight = item
            .suas_specs
            .as_ref()
            .and_then(|s| s.weight_grams)
            .unwrap_or(item.weight_grams);
        let unit_wh = item
            .suas_specs
            .as_ref()
            .map_or(0.0, |s| s.battery_wh);

        total_weight_grams = total_weight_grams.saturating_add(unit_weight);
        total_battery_wh += unit_wh;

        let quotes: &[VendorQuoteV5] = live_quotes_by_sku
            .get(&item.sku_id)
            .map(Vec::as_slice)
            .filter(|q| !q.is_empty())
            .unwrap_or(item.vendor_offers.as_slice());

        if !quotes.is_empty() && quotes.len() < 3 {
            direct_only_limited = true;
        }

        let selected_quote = resolve_quote_for_pin(quotes, &node.vendor_pin);
        if let VendorPin::Pinned(ref pinned_vendor) = node.vendor_pin {
            if selected_quote.is_none() {
                warnings.push(format!(
                    "instance `{}` ({}) pinned to `{pinned_vendor}` but no quote available; falling back to MSRP",
                    node.instance_id, item.sku_id
                ));
            }
        }
        if selected_quote.is_some() {
            any_live_quote = true;
        }

        if let Some(existing) = bom
            .iter_mut()
            .find(|line| line.sku_id == item.sku_id && line.vendor_pin == node.vendor_pin)
        {
            existing.instance_ids.push(node.instance_id.clone());
            existing.quantity += 1;
            existing.line_msrp_cents = existing
                .msrp_cents
                .saturating_mul(i64::from(existing.quantity));
            if let Some(live_unit) = existing.live_unit_price_cents {
                let line_live = live_unit.saturating_mul(i64::from(existing.quantity));
                existing.line_live_cents = Some(line_live);
                existing.line_savings_cents =
                    Some((existing.line_msrp_cents - line_live).max(0));
            }
        } else {
            let is_adapter = adapter_sku_set.contains(item.sku_id.as_str())
                || item.category == "adapter";
            let live_unit = selected_quote.map(|q| q.price_cents);
            let line_msrp_cents = item.msrp_cents;
            let line_live_cents = live_unit;
            let line_savings_cents =
                line_live_cents.map(|live| (line_msrp_cents - live).max(0));

            bom.push(BomLineItemV5 {
                instance_ids: vec![node.instance_id.clone()],
                sku_id: item.sku_id.clone(),
                name: item.name.clone(),
                quantity: 1,
                is_adapter,
                rig_zone: item.rig_zone,
                compliance_tier: item.compliance_tier,
                nir_status: item.nir_status,
                weight_grams: unit_weight,
                battery_wh: unit_wh,
                msrp_cents: item.msrp_cents,
                vendor_pin: node.vendor_pin.clone(),
                resolved_vendor_id: selected_quote.map(|q| q.vendor_id.clone()),
                resolved_vendor_name: selected_quote.map(|q| q.vendor_name.clone()),
                live_unit_price_cents: live_unit,
                line_msrp_cents,
                line_live_cents,
                line_savings_cents,
                in_stock: selected_quote.map(|q| q.in_stock),
                stale: selected_quote.is_some_and(|q| q.stale),
                shipping_note: selected_quote.and_then(|q| q.shipping_note.clone()),
                direct_only_limited: !quotes.is_empty() && quotes.len() < 3,
            });
        }
    }

    let total_msrp_cents: i64 = bom
        .iter()
        .map(|l| l.line_msrp_cents)
        .fold(0_i64, i64::saturating_add);
    let (live_market_total_cents, savings_vs_msrp_cents) = if any_live_quote {
        let live_total: i64 = bom
            .iter()
            .map(|l| l.line_live_cents.unwrap_or(l.line_msrp_cents))
            .fold(0_i64, i64::saturating_add);
        let savings = (total_msrp_cents - live_total).max(0);
        (Some(live_total), Some(savings))
    } else {
        (None, None)
    };

    // Evaluate Spec 05 typed compliance rules.
    evaluate_v5_rules(
        catalog,
        build,
        &flat,
        &node_results,
        total_weight_grams,
        override_count,
        &mut compliance_violations,
        &mut compliance_recommendations,
    );

    let compliance = ComplianceReport {
        compliant: compliance_violations.is_empty(),
        violations: compliance_violations,
        recommendations: compliance_recommendations,
    };

    let platform_sku = flat
        .iter()
        .find(|f| f.parent_id.is_none())
        .map(|f| f.node.sku_id.clone());

    BuildEvaluationV5 {
        schema_version: build.schema_version,
        valid: errors.is_empty(),
        platform_sku,
        node_results,
        port_link_results,
        bom,
        total_weight_grams,
        total_battery_wh,
        total_msrp_cents,
        live_market_total_cents,
        savings_vs_msrp_cents,
        override_count,
        direct_only_limited,
        compliance,
        warnings,
        errors,
    }
}

fn resolve_quote_for_pin<'a>(
    quotes: &'a [VendorQuoteV5],
    pin: &VendorPin,
) -> Option<&'a VendorQuoteV5> {
    if quotes.is_empty() {
        return None;
    }
    match pin {
        VendorPin::Pinned(vendor_id) => quotes.iter().find(|q| q.vendor_id == *vendor_id),
        VendorPin::AutoLowest => {
            let best_in_stock = quotes
                .iter()
                .filter(|q| q.in_stock)
                .min_by(|a, b| (a.price_cents, &a.vendor_id).cmp(&(b.price_cents, &b.vendor_id)));
            best_in_stock.or_else(|| {
                quotes
                    .iter()
                    .min_by(|a, b| (a.price_cents, &a.vendor_id).cmp(&(b.price_cents, &b.vendor_id)))
            })
        }
    }
}

fn resolve_node_nir(
    node: &BuildNode,
    item_opt: Option<&CatalogItemV5>,
    children_by_parent: &BTreeMap<String, Vec<&BuildNode>>,
    catalog: &CatalogV5,
) -> (bool, Option<String>) {
    let Some(item) = item_opt else {
        return (false, None);
    };
    match item.nir_status {
        NirStatus::MilDtl32439bVerified | NirStatus::ManufacturerStatedNir => (true, None),
        NirStatus::NonNir => (false, None),
        NirStatus::RequiresWrap => {
            if let Some(children) = children_by_parent.get(&node.instance_id) {
                for child in children {
                    if let Some(child_item) = catalog.item(&child.sku_id) {
                        if child_item.is_nir_wrap && child_item.nir_status.is_natively_compliant()
                        {
                            return (true, Some(child.instance_id.clone()));
                        }
                    }
                }
            }
            (false, None)
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn evaluate_v5_rules(
    catalog: &CatalogV5,
    build: &BuildTreeV5,
    flat: &[FlatNode<'_>],
    node_results: &[NodeEvaluationV5],
    total_weight_grams: u32,
    override_count: u8,
    violations: &mut Vec<ComplianceIssue>,
    recommendations: &mut Vec<ComplianceRecommendation>,
) {
    // Spec 05 typed rules.
    for rule in &build.rules {
        match rule {
            V5RegulationRule::RequireComplianceTier(allowed) => {
                for f in flat {
                    let Some(item) = catalog.item(&f.node.sku_id) else {
                        continue;
                    };
                    if !allowed.contains(&item.compliance_tier) {
                        violations.push(ComplianceIssue {
                            code: ComplianceRuleCode::ComplianceTierViolation {
                                instance_id: f.node.instance_id.clone(),
                                sku_id: item.sku_id.clone(),
                                found: item.compliance_tier,
                                allowed: allowed.clone(),
                            },
                            message: format!(
                                "item `{}` ({}) has compliance tier {:?}, allowed: {:?}",
                                item.sku_id, f.node.instance_id, item.compliance_tier, allowed
                            ),
                            suggested_skus: Vec::new(),
                        });
                    }
                }
            }
            V5RegulationRule::RequireNirCompliant { allow_wrapped } => {
                for f in flat {
                    let Some(item) = catalog.item(&f.node.sku_id) else {
                        continue;
                    };
                    let eval = node_results
                        .iter()
                        .find(|n| n.instance_id == f.node.instance_id);
                    let wrapped_ok = eval.is_some_and(|e| e.wrapped_by_instance_id.is_some());
                    let passes = match item.nir_status {
                        NirStatus::MilDtl32439bVerified | NirStatus::ManufacturerStatedNir => true,
                        NirStatus::RequiresWrap => *allow_wrapped && wrapped_ok,
                        NirStatus::NonNir => false,
                    };
                    if !passes {
                        let suggested_skus = if item.nir_status == NirStatus::RequiresWrap
                            && *allow_wrapped
                        {
                            catalog
                                .items
                                .iter()
                                .filter(|c| c.is_nir_wrap && c.nir_status.is_natively_compliant())
                                .map(|c| c.sku_id.clone())
                                .collect()
                        } else {
                            Vec::new()
                        };
                        violations.push(ComplianceIssue {
                            code: ComplianceRuleCode::NirComplianceViolation {
                                instance_id: f.node.instance_id.clone(),
                                sku_id: item.sku_id.clone(),
                                status: item.nir_status,
                                allow_wrapped: *allow_wrapped,
                            },
                            message: format!(
                                "item `{}` ({}) failed NIR audit (status: {:?}, allow_wrapped: {allow_wrapped})",
                                item.sku_id, f.node.instance_id, item.nir_status
                            ),
                            suggested_skus,
                        });
                    }
                }
            }
            V5RegulationRule::MaxTotalWeightGrams(max_grams) => {
                if total_weight_grams > *max_grams {
                    violations.push(ComplianceIssue {
                        code: ComplianceRuleCode::MaxTotalWeightExceeded {
                            max_grams: *max_grams,
                            actual_grams: total_weight_grams,
                        },
                        message: format!(
                            "total build weight {total_weight_grams} g exceeds maximum {max_grams} g"
                        ),
                        suggested_skus: Vec::new(),
                    });
                }
            }
            V5RegulationRule::MaxOverridePlacements(max_overrides) => {
                if override_count > *max_overrides {
                    violations.push(ComplianceIssue {
                        code: ComplianceRuleCode::MaxOverridePlacementsExceeded {
                            max_overrides: *max_overrides,
                            actual_overrides: override_count,
                        },
                        message: format!(
                            "build uses {override_count} field_expedient_override placement(s), maximum allowed is {max_overrides}"
                        ),
                        suggested_skus: Vec::new(),
                    });
                }
            }
            V5RegulationRule::RequireValidAdapterChains => {
                // Handled inline per node during traversal.
            }
        }
    }

    // Optional Spec 04 policy/role checks over Spec 05 capabilities/colorways.
    if build.regulation_policy.is_some() || build.operational_role.is_some() {
        let mut caps: Vec<CapabilityTag> = Vec::new();
        for f in flat {
            if let Some(item) = catalog.item(&f.node.sku_id) {
                caps.extend(item.capabilities.iter().copied());
            }
        }
        let chosen_colorway = build.colorway.unwrap_or(Colorway::Multicam);

        if let Some(policy) = build.regulation_policy {
            let allowed_colorways = match policy {
                RegulationPolicy::UsArmyAr670_1 => vec![Colorway::Multicam, Colorway::CoyoteBrown],
                RegulationPolicy::UsmcMaradmin => vec![Colorway::CoyoteBrown],
                RegulationPolicy::LawEnforcementPatrol => {
                    vec![Colorway::Black, Colorway::RangerGreen, Colorway::WolfGrey]
                }
                RegulationPolicy::LawEnforcementSwat => vec![
                    Colorway::RangerGreen,
                    Colorway::Multicam,
                    Colorway::Black,
                    Colorway::WolfGrey,
                ],
            };
            if !allowed_colorways.contains(&chosen_colorway) {
                violations.push(ComplianceIssue {
                    code: ComplianceRuleCode::DisallowedColorway {
                        chosen: chosen_colorway,
                        allowed: allowed_colorways,
                    },
                    message: format!(
                        "{chosen_colorway:?} colorway prohibited under {}",
                        policy.display_name()
                    ),
                    suggested_skus: Vec::new(),
                });
            }
            if matches!(
                policy,
                RegulationPolicy::UsArmyAr670_1
                    | RegulationPolicy::UsmcMaradmin
                    | RegulationPolicy::LawEnforcementSwat
            ) && !caps.contains(&CapabilityTag::MedicalIfak)
            {
                recommendations.push(ComplianceRecommendation {
                    code: ComplianceRuleCode::MissingCapability {
                        capability: CapabilityTag::MedicalIfak,
                    },
                    message: format!("{} recommends an IFAK", policy.display_name()),
                    suggested_skus: catalog
                        .items
                        .iter()
                        .filter(|i| i.capabilities.contains(&CapabilityTag::MedicalIfak))
                        .map(|i| i.sku_id.clone())
                        .collect(),
                });
            }
        }

        if let Some(role) = build.operational_role {
            if role == OperationalRole::SniperDm {
                for f in flat {
                    if f.node
                        .target_zone_empty
                        .as_deref()
                        .is_some_and(|z| z.contains("placard"))
                        && f.parent_id.is_some()
                    {
                        let parent_has_parent = flat
                            .iter()
                            .find(|p| Some(&p.node.instance_id) == f.parent_id.as_ref())
                            .is_some_and(|p| p.parent_id.is_some());
                        if parent_has_parent {
                            recommendations.push(ComplianceRecommendation {
                                code: ComplianceRuleCode::ProneProfileStacking {
                                    slot_id: f
                                        .node
                                        .target_zone_empty
                                        .clone()
                                        .unwrap_or_default(),
                                },
                                message: format!(
                                    "{} prone warning: stacked pouch on placard",
                                    role.display_name()
                                ),
                                suggested_skus: Vec::new(),
                            });
                        }
                    }
                }
            }
        }
    }
}

// --- Deterministic Markdown & CSV BOM exporters -----------------------------

/// Format integer US cents (`i64`) deterministically as `$D.CC` (or `-$D.CC`).
pub fn format_cents_usd(cents: i64) -> String {
    let neg = cents < 0;
    let abs = cents.unsigned_abs();
    let dollars = abs / 100;
    let rem = abs % 100;
    if neg {
        format!("-${dollars}.{rem:02}")
    } else {
        format!("${dollars}.{rem:02}")
    }
}

fn format_vendor_pin(pin: &VendorPin) -> String {
    match pin {
        VendorPin::AutoLowest => "auto_lowest".to_owned(),
        VendorPin::Pinned(vendor) => format!("pinned:{vendor}"),
    }
}

/// Export a deterministic Markdown bill-of-materials + telemetry + compliance
/// diagnostics report from a [`BuildEvaluationV5`].
pub fn export_bom_markdown_v5(eval: &BuildEvaluationV5, build_name: Option<&str>) -> String {
    let mut out = String::new();
    let title = build_name.unwrap_or("Spec 05 Tactical Build");
    out.push_str(&format!("# {title} — Bill of Materials\n\n"));
    out.push_str(&format!(
        "- **Schema Version:** v{}\n",
        eval.schema_version
    ));
    if let Some(platform) = &eval.platform_sku {
        out.push_str(&format!("- **Platform:** `{platform}`\n"));
    }
    out.push_str(&format!(
        "- **Build Valid:** {}\n",
        if eval.valid { "YES" } else { "NO" }
    ));
    out.push_str(&format!(
        "- **Compliance:** {}\n",
        if eval.compliance.compliant {
            "PASS"
        } else {
            "FAIL"
        }
    ));
    out.push_str(&format!(
        "- **Total Weight:** {} g\n",
        eval.total_weight_grams
    ));
    out.push_str(&format!(
        "- **Total Battery:** {:.1} Wh\n",
        eval.total_battery_wh
    ));
    out.push_str(&format!(
        "- **MSRP Baseline:** {}\n",
        format_cents_usd(eval.total_msrp_cents)
    ));
    if let Some(live) = eval.live_market_total_cents {
        let delta = eval.total_msrp_cents - live;
        let savings = eval.savings_vs_msrp_cents.unwrap_or(0);
        out.push_str(&format!(
            "- **Live Market Total:** {}\n",
            format_cents_usd(live)
        ));
        out.push_str(&format!(
            "- **Live Market Delta vs MSRP:** {} (savings {})\n",
            format_cents_usd(-delta),
            format_cents_usd(savings)
        ));
    } else {
        out.push_str("- **Live Market Total:** N/A (offline MSRP baseline)\n");
    }
    out.push_str(&format!(
        "- **Field-Expedient Overrides:** {}\n",
        eval.override_count
    ));
    if eval.direct_only_limited {
        out.push_str("- **Sourcing Notice:** `direct_only_limited` (< 3 allowlisted sources)\n");
    }

    out.push_str("\n## Line Items\n\n");
    out.push_str(
        "| SKU | Name | Qty | Rig Zone | Tier | NIR | Vendor Pin | Resolved Vendor | Unit MSRP | Unit Live | Line MSRP | Line Live | Weight (g) | Battery (Wh) |\n",
    );
    out.push_str(
        "| --- | --- | ---: | --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |\n",
    );
    for line in &eval.bom {
        let pin_str = format_vendor_pin(&line.vendor_pin);
        let resolved_vendor = line
            .resolved_vendor_id
            .as_deref()
            .unwrap_or("msrp_baseline");
        let unit_live = line
            .live_unit_price_cents
            .map_or_else(|| "-".to_owned(), format_cents_usd);
        let line_live = line
            .line_live_cents
            .map_or_else(|| "-".to_owned(), format_cents_usd);
        let unit_weight = line.weight_grams.saturating_mul(line.quantity);
        let line_wh = line.battery_wh * (line.quantity as f32);
        out.push_str(&format!(
            "| `{}` | {} | {} | `{}` | `{}` | `{}` | `{}` | `{}` | {} | {} | {} | {} | {} | {:.1} |\n",
            line.sku_id,
            line.name.replace('|', "\\|"),
            line.quantity,
            line.rig_zone.as_str(),
            line.compliance_tier.as_str(),
            line.nir_status.as_str(),
            pin_str,
            resolved_vendor,
            format_cents_usd(line.msrp_cents),
            unit_live,
            format_cents_usd(line.line_msrp_cents),
            line_live,
            unit_weight,
            line_wh,
        ));
    }

    if !eval.port_link_results.is_empty() {
        out.push_str("\n## Port Links\n\n");
        for plr in &eval.port_link_results {
            let status = if plr.valid { "VALID" } else { "INVALID" };
            out.push_str(&format!(
                "- `{}.{}` -> `{}.{}`: **{status}**\n",
                plr.link.from_instance,
                plr.link.from_port,
                plr.link.to_instance,
                plr.link.to_port
            ));
        }
    }

    out.push_str("\n## Compliance & Diagnostics\n\n");
    if eval.compliance.violations.is_empty() && eval.errors.is_empty() {
        out.push_str("- Violations: None\n");
    } else {
        for err in &eval.errors {
            out.push_str(&format!("- [ERROR] {err}\n"));
        }
        for issue in &eval.compliance.violations {
            out.push_str(&format!("- [VIOLATION] {}\n", issue.message));
        }
    }
    for rec in &eval.compliance.recommendations {
        out.push_str(&format!("- [RECOMMENDATION] {}\n", rec.message));
    }
    for warn in &eval.warnings {
        out.push_str(&format!("- [WARNING] {warn}\n"));
    }

    out
}

fn csv_escape(field: &str) -> String {
    if field.contains([',', '"', '\n', '\r']) {
        format!("\"{}\"", field.replace('"', "\"\""))
    } else {
        field.to_owned()
    }
}

/// Export a deterministic RFC-4180 CSV bill of materials including MSRP
/// baseline, live market delta, `vendor_pin` state, weight/Wh telemetry, and
/// compliance diagnostics.
pub fn export_bom_csv_v5(eval: &BuildEvaluationV5) -> String {
    let mut out = String::new();
    out.push_str(
        "row_type,sku_id,name,quantity,is_adapter,rig_zone,compliance_tier,nir_status,vendor_pin,resolved_vendor_id,unit_msrp_cents,unit_msrp_usd,unit_live_cents,unit_live_usd,line_msrp_cents,line_live_cents,line_savings_cents,weight_grams,battery_wh,in_stock,stale,diagnostic\n",
    );

    for line in &eval.bom {
        let pin_str = format_vendor_pin(&line.vendor_pin);
        let resolved_vendor = line.resolved_vendor_id.as_deref().unwrap_or("");
        let unit_live_cents = line
            .live_unit_price_cents
            .map_or_else(String::new, |c| c.to_string());
        let unit_live_usd = line
            .live_unit_price_cents
            .map_or_else(String::new, format_cents_usd);
        let line_live_cents = line
            .line_live_cents
            .map_or_else(String::new, |c| c.to_string());
        let line_savings_cents = line
            .line_savings_cents
            .map_or_else(String::new, |c| c.to_string());
        let in_stock = line
            .in_stock
            .map_or_else(String::new, |b| b.to_string());
        let line_weight = line.weight_grams.saturating_mul(line.quantity);
        let line_wh = line.battery_wh * (line.quantity as f32);

        out.push_str(&format!(
            "item,{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{},{:.1},{},{},\n",
            csv_escape(&line.sku_id),
            csv_escape(&line.name),
            line.quantity,
            line.is_adapter,
            line.rig_zone.as_str(),
            line.compliance_tier.as_str(),
            line.nir_status.as_str(),
            csv_escape(&pin_str),
            csv_escape(resolved_vendor),
            line.msrp_cents,
            csv_escape(&format_cents_usd(line.msrp_cents)),
            unit_live_cents,
            csv_escape(&unit_live_usd),
            line.line_msrp_cents,
            line_live_cents,
            line_savings_cents,
            line_weight,
            line_wh,
            in_stock,
            line.stale,
        ));
    }

    let live_total_str = eval
        .live_market_total_cents
        .map_or_else(String::new, |c| c.to_string());
    let live_total_usd = eval
        .live_market_total_cents
        .map_or_else(String::new, format_cents_usd);
    let savings_str = eval
        .savings_vs_msrp_cents
        .map_or_else(String::new, |c| c.to_string());
    let delta_str = eval
        .live_market_total_cents
        .map_or_else(String::new, |live| {
            format_cents_usd(live - eval.total_msrp_cents)
        });
    let summary_diag = format!(
        "valid={};compliant={};overrides={};direct_only_limited={};market_delta={}",
        eval.valid,
        eval.compliance.compliant,
        eval.override_count,
        eval.direct_only_limited,
        if delta_str.is_empty() { "N/A" } else { &delta_str }
    );
    out.push_str(&format!(
        "summary,TOTAL,Build Totals,,,{},,,,,{}, {},{},{},{},{},{},{},{:.1},,,{}\n",
        eval.platform_sku.as_deref().unwrap_or(""),
        eval.total_msrp_cents,
        csv_escape(&format_cents_usd(eval.total_msrp_cents)),
        live_total_str,
        csv_escape(&live_total_usd),
        eval.total_msrp_cents,
        live_total_str,
        savings_str,
        eval.total_weight_grams,
        eval.total_battery_wh,
        csv_escape(&summary_diag),
    )
    .replace(", ,", ",,"));

    for issue in &eval.compliance.violations {
        out.push_str(&format!(
            "violation,,,,,,,,,,,,,,,,,,,,,{}\n",
            csv_escape(&issue.message)
        ));
    }
    for rec in &eval.compliance.recommendations {
        out.push_str(&format!(
            "recommendation,,,,,,,,,,,,,,,,,,,,,{}\n",
            csv_escape(&rec.message)
        ));
    }
    for err in &eval.errors {
        out.push_str(&format!(
            "error,,,,,,,,,,,,,,,,,,,,,{}\n",
            csv_escape(err)
        ));
    }
    for warn in &eval.warnings {
        out.push_str(&format!(
            "warning,,,,,,,,,,,,,,,,,,,,,{}\n",
            csv_escape(warn)
        ));
    }

    out
}

// --- Built-in Spec 05 adapters, catalog seed, and SOP presets ---------------

/// Built-in Spec 05 multi-hop adapter graph bridging `CryeZip8`, `UcasZip10`,
/// `SpiritusLv119Zip`, `SwiftClip1Inch`, `FirstSpearTubes`, `Pals1Inch`, and
/// Velcro fields.
pub fn default_v5_adapters() -> Vec<AdapterDefV5> {
    vec![
        AdapterDefV5 {
            sku_id: "crye-zip8-to-pals-adapter".to_owned(),
            name: "Crye Zip #8 to 1\" PALS Back Plate".to_owned(),
            from_interface: InterfaceStandard::CryeZip8,
            to_interface: InterfaceStandard::Pals1Inch,
            bidirectional: true,
            weight_grams: 68,
            msrp_cents: 4500,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::MilDtl32439bVerified),
        },
        AdapterDefV5 {
            sku_id: "pals-to-swiftclip-adapter".to_owned(),
            name: "AXL 1\" PALS to SwiftClip QASM Kit".to_owned(),
            from_interface: InterfaceStandard::Pals1Inch,
            to_interface: InterfaceStandard::SwiftClip1Inch,
            bidirectional: true,
            weight_grams: 42,
            msrp_cents: 3200,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::MilDtl32439bVerified),
        },
        AdapterDefV5 {
            sku_id: "swiftclip-to-velcro-hook-adapter".to_owned(),
            name: "SwiftClip to Velcro Hook Placard Bridge".to_owned(),
            from_interface: InterfaceStandard::SwiftClip1Inch,
            to_interface: InterfaceStandard::VelcroHookField,
            bidirectional: true,
            weight_grams: 35,
            msrp_cents: 2900,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::MilDtl32439bVerified),
        },
        AdapterDefV5 {
            sku_id: "velcro-hook-to-loop-adapter".to_owned(),
            name: "Double-Sided Hook/Loop Field Converter".to_owned(),
            from_interface: InterfaceStandard::VelcroHookField,
            to_interface: InterfaceStandard::VelcroLoopField,
            bidirectional: true,
            weight_grams: 28,
            msrp_cents: 1800,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::MilDtl32439bVerified),
        },
        AdapterDefV5 {
            sku_id: "velcro-hook-to-lv119-zip-adapter".to_owned(),
            name: "LV-119 Back Panel Zip-to-Hook Adapter".to_owned(),
            from_interface: InterfaceStandard::VelcroHookField,
            to_interface: InterfaceStandard::SpiritusLv119Zip,
            bidirectional: true,
            weight_grams: 54,
            msrp_cents: 4900,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::MilDtl32439bVerified),
        },
        AdapterDefV5 {
            sku_id: "ucas-zip10-to-pals-adapter".to_owned(),
            name: "UCAS #10 Zip to 1\" PALS Panel".to_owned(),
            from_interface: InterfaceStandard::UcasZip10,
            to_interface: InterfaceStandard::Pals1Inch,
            bidirectional: true,
            weight_grams: 74,
            msrp_cents: 4800,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::MilDtl32439bVerified),
        },
        AdapterDefV5 {
            sku_id: "pals-to-tubes-adapter".to_owned(),
            name: "FirstSpear Tubes 1\" PALS Retrofit Kit".to_owned(),
            from_interface: InterfaceStandard::Pals1Inch,
            to_interface: InterfaceStandard::FirstSpearTubes,
            bidirectional: true,
            weight_grams: 64,
            msrp_cents: 5500,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::ManufacturerStatedNir),
        },
        AdapterDefV5 {
            sku_id: "axl-avp-ktar-3s".to_owned(),
            name: "AXL Advanced AVP KTAR 3-Strap Adapter".to_owned(),
            from_interface: InterfaceStandard::VelcroLoopField,
            to_interface: InterfaceStandard::SwiftClip1Inch,
            bidirectional: true,
            weight_grams: 57,
            msrp_cents: 5700,
            compliance_tier: Some(ComplianceTier::UsBerry),
            nir_status: Some(NirStatus::NonNir),
        },
    ]
}

#[allow(clippy::too_many_arguments)]
fn platform_item(
    sku_id: &str,
    name: &str,
    brand: &str,
    rig_zone: RigZone,
    compliance_tier: ComplianceTier,
    made_in_country: &str,
    nir_status: NirStatus,
    weight_grams: u32,
    msrp_cents: i64,
    zipper_iface: InterfaceStandard,
    pals_cols: u8,
    pals_rows: u8,
) -> CatalogItemV5 {
    CatalogItemV5 {
        sku_id: sku_id.to_owned(),
        name: name.to_owned(),
        brand: brand.to_owned(),
        category: rig_zone.as_str().to_owned(),
        rig_zone,
        compliance_tier,
        berry_compliant: compliance_tier == ComplianceTier::UsBerry,
        made_in_country: made_in_country.to_owned(),
        nir_status,
        default_nir_reflectance: if nir_status.is_natively_compliant() {
            0.65
        } else {
            0.15
        },
        material_rigidity: MaterialRigidity::SoftGoods,
        weight_grams,
        msrp_cents,
        mount_interface: None,
        pals_footprint: None,
        material_coverage: None,
        mount_zones: vec![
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
            MountZoneDef {
                zone_empty: "port_zipper_rear".to_owned(),
                interface: zipper_iface,
                pals_cols: 0,
                pals_rows: 0,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            },
            MountZoneDef {
                zone_empty: "zone_cummerbund_left".to_owned(),
                interface: InterfaceStandard::FirstSpearTubes,
                pals_cols: 0,
                pals_rows: 0,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            },
        ],
        port_anchors: Vec::new(),
        suas_specs: None,
        manifest: None,
        is_nir_wrap: false,
        capabilities: Vec::new(),
        allowed_colorways: Vec::new(),
        vendor_offers: Vec::new(),
    }
}

#[allow(clippy::too_many_arguments)]
fn pals_pouch_item(
    sku_id: &str,
    name: &str,
    brand: &str,
    compliance_tier: ComplianceTier,
    made_in_country: &str,
    nir_status: NirStatus,
    weight_grams: u32,
    msrp_cents: i64,
    cols: u8,
    rows: u8,
    capabilities: Vec<CapabilityTag>,
) -> CatalogItemV5 {
    CatalogItemV5 {
        sku_id: sku_id.to_owned(),
        name: name.to_owned(),
        brand: brand.to_owned(),
        category: "pouch".to_owned(),
        rig_zone: RigZone::PlateCarrier,
        compliance_tier,
        berry_compliant: compliance_tier == ComplianceTier::UsBerry,
        made_in_country: made_in_country.to_owned(),
        nir_status,
        default_nir_reflectance: if nir_status.is_natively_compliant() {
            0.65
        } else {
            0.05
        },
        material_rigidity: MaterialRigidity::SoftGoods,
        weight_grams,
        msrp_cents,
        mount_interface: Some(InterfaceStandard::Pals1Inch),
        pals_footprint: Some(PalsFootprint { cols, rows }),
        material_coverage: None,
        mount_zones: Vec::new(),
        port_anchors: Vec::new(),
        suas_specs: None,
        manifest: None,
        is_nir_wrap: false,
        capabilities,
        allowed_colorways: Vec::new(),
        vendor_offers: Vec::new(),
    }
}

/// Built-in Spec 05 catalog seed combining canonical `catalog_skus.csv` SKUs,
/// sUAS operator equipment, an NIR wrap child, and the multi-hop adapter graph.
pub fn default_v5_catalog() -> CatalogV5 {
    let mut items = vec![
        platform_item(
            "crye-jpc-2-0",
            "Crye Precision JPC 2.0",
            "Crye Precision",
            RigZone::PlateCarrier,
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            581,
            24100,
            InterfaceStandard::CryeZip8,
            6,
            6,
        ),
        platform_item(
            "crye-avs-plate-carrier",
            "Crye Precision AVS Plate Carrier",
            "Crye Precision",
            RigZone::PlateCarrier,
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            1021,
            32000,
            InterfaceStandard::UcasZip10,
            6,
            6,
        ),
        platform_item(
            "spiritus-lv119-overt",
            "Spiritus Systems LV-119 Overt",
            "Spiritus Systems",
            RigZone::PlateCarrier,
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            624,
            19850,
            InterfaceStandard::SpiritusLv119Zip,
            6,
            6,
        ),
        platform_item(
            "ferro-fcpc-v5",
            "Ferro Concepts FCPC V5",
            "Ferro Concepts",
            RigZone::PlateCarrier,
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            680,
            25200,
            InterfaceStandard::UcasZip10,
            6,
            6,
        ),
        platform_item(
            "direct-action-spitfire-mk2",
            "Direct Action Spitfire MK2 Plate Carrier",
            "Direct Action",
            RigZone::PlateCarrier,
            ComplianceTier::NatoAllied,
            "PL",
            NirStatus::MilDtl32439bVerified,
            850,
            32900,
            InterfaceStandard::UcasZip10,
            6,
            6,
        ),
        platform_item(
            "spiritus-mk4-micro-fight",
            "Spiritus Systems Micro Fight Mk4 Chest Rig",
            "Spiritus Systems",
            RigZone::ChestRig,
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            340,
            11600,
            InterfaceStandard::SwiftClip1Inch,
            4,
            4,
        ),
        pals_pouch_item(
            "esstac-kywi-556-double",
            "Esstac 5.56 Double KYWI Pouch",
            "Esstac",
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            119,
            5500,
            2,
            2,
            vec![CapabilityTag::RifleMagCapacity(2)],
        ),
        pals_pouch_item(
            "esstac-kywi-9mm-double",
            "Esstac 9mm Double KYWI Pouch",
            "Esstac",
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            68,
            3900,
            2,
            2,
            Vec::new(),
        ),
        pals_pouch_item(
            "spiritus-556-single-kywi",
            "Spiritus Systems 5.56 Single KYWI Insert",
            "Spiritus Systems",
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            34,
            1800,
            1,
            2,
            vec![CapabilityTag::RifleMagCapacity(1)],
        ),
        pals_pouch_item(
            "bcs-smg-double-pouch",
            "Beez Combat Systems SMG Double Pouch",
            "Beez Combat Systems",
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            108,
            4200,
            2,
            3,
            vec![CapabilityTag::AdminAtakUtility],
        ),
        pals_pouch_item(
            "bfg-micro-trauma-now",
            "Blue Force Gear Micro Trauma Kit NOW!",
            "Blue Force Gear",
            ComplianceTier::UsBerry,
            "US",
            NirStatus::MilDtl32439bVerified,
            135,
            8900,
            2,
            2,
            vec![CapabilityTag::MedicalIfak],
        ),
        // SwiftClip placard
        CatalogItemV5 {
            sku_id: "esstac-556-triple-kywi-placard".to_owned(),
            name: "Esstac 5.56 Triple KYWI Placard".to_owned(),
            brand: "Esstac".to_owned(),
            category: "placard".to_owned(),
            rig_zone: RigZone::PlateCarrier,
            compliance_tier: ComplianceTier::UsBerry,
            berry_compliant: true,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::MilDtl32439bVerified,
            default_nir_reflectance: 0.65,
            material_rigidity: MaterialRigidity::SoftGoods,
            weight_grams: 181,
            msrp_cents: 6900,
            mount_interface: Some(InterfaceStandard::SwiftClip1Inch),
            pals_footprint: None,
            material_coverage: None,
            mount_zones: vec![MountZoneDef {
                zone_empty: "zone_placard_front".to_owned(),
                interface: InterfaceStandard::Pals1Inch,
                pals_cols: 6,
                pals_rows: 3,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            }],
            port_anchors: Vec::new(),
            suas_specs: None,
            manifest: None,
            is_nir_wrap: false,
            capabilities: vec![CapabilityTag::RifleMagCapacity(3)],
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        // Zip-on back panels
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
            sku_id: "ferro-back-panel-banger".to_owned(),
            name: "Ferro Concepts Back Panel Banger".to_owned(),
            brand: "Ferro Concepts".to_owned(),
            category: "back_panel".to_owned(),
            rig_zone: RigZone::PlateCarrier,
            compliance_tier: ComplianceTier::UsBerry,
            berry_compliant: true,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::MilDtl32439bVerified,
            default_nir_reflectance: 0.65,
            material_rigidity: MaterialRigidity::SoftGoods,
            weight_grams: 227,
            msrp_cents: 9900,
            mount_interface: Some(InterfaceStandard::UcasZip10),
            pals_footprint: None,
            material_coverage: None,
            mount_zones: Vec::new(),
            port_anchors: Vec::new(),
            suas_specs: None,
            manifest: None,
            is_nir_wrap: false,
            capabilities: vec![CapabilityTag::BreachingOrOrdnance],
            allowed_colorways: Vec::new(),
            vendor_offers: Vec::new(),
        },
        // Non-NIR / RequiresWrap rigid accessory + Beez Combat Systems NIR Wrap
        CatalogItemV5 {
            sku_id: "hsgi-taco-556".to_owned(),
            name: "HSGI Polymer TACO 5.56".to_owned(),
            brand: "HSGI".to_owned(),
            category: "pouch".to_owned(),
            rig_zone: RigZone::PlateCarrier,
            compliance_tier: ComplianceTier::UsBerry,
            berry_compliant: true,
            made_in_country: "US".to_owned(),
            nir_status: NirStatus::RequiresWrap,
            default_nir_reflectance: 0.10,
            material_rigidity: MaterialRigidity::Rigid,
            weight_grams: 79,
            msrp_cents: 4700,
            mount_interface: Some(InterfaceStandard::Pals1Inch),
            pals_footprint: Some(PalsFootprint { cols: 1, rows: 2 }),
            material_coverage: None,
            mount_zones: vec![MountZoneDef {
                zone_empty: "zone_wrap".to_owned(),
                interface: InterfaceStandard::VelcroLoopField,
                pals_cols: 0,
                pals_rows: 0,
                blocked_cells: Vec::new(),
                internal_bay_mm: None,
            }],
            port_anchors: Vec::new(),
            suas_specs: None,
            manifest: None,
            is_nir_wrap: false,
            capabilities: vec![CapabilityTag::RifleMagCapacity(1)],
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
        // sUAS bay pouch, foldable airframe, GCS controller, and LiPo battery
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
    ];

    let adapters = default_v5_adapters();
    for adapter in &adapters {
        if !items.iter().any(|i| i.sku_id == adapter.sku_id) {
            items.push(CatalogItemV5 {
                sku_id: adapter.sku_id.clone(),
                name: adapter.name.clone(),
                brand: "Spec 05 Adapter".to_owned(),
                category: "adapter".to_owned(),
                rig_zone: RigZone::PlateCarrier,
                compliance_tier: adapter
                    .compliance_tier
                    .unwrap_or(ComplianceTier::UsBerry),
                berry_compliant: adapter.compliance_tier == Some(ComplianceTier::UsBerry),
                made_in_country: "US".to_owned(),
                nir_status: adapter.nir_status.unwrap_or(NirStatus::NonNir),
                default_nir_reflectance: 0.65,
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

    CatalogV5 {
        items,
        adapters,
        presets: built_in_sop_presets_v5(),
    }
}

/// Seeded built-in Spec 05 SOP presets (`Strict Berry SOP`, `Night/NIR Recce`,
/// and `sUAS Operator`).
pub fn built_in_sop_presets_v5() -> Vec<SopPresetV5> {
    vec![
        SopPresetV5 {
            preset_id: "strict-berry-sop".to_owned(),
            name: "Strict Berry SOP".to_owned(),
            description: "100% US Berry Amendment compliant rig with zero field-expedient overrides and valid adapter chains.".to_owned(),
            build: BuildTreeV5 {
                schema_version: SCHEMA_VERSION_V5,
                name: Some("Strict Berry SOP".to_owned()),
                colorway: Some(Colorway::Multicam),
                regulation_policy: Some(RegulationPolicy::UsArmyAr670_1),
                operational_role: None,
                rules: vec![
                    V5RegulationRule::RequireComplianceTier(vec![ComplianceTier::UsBerry]),
                    V5RegulationRule::MaxOverridePlacements(0),
                    V5RegulationRule::RequireValidAdapterChains,
                ],
                nodes: vec![BuildNode {
                    instance_id: "carrier-1".to_owned(),
                    sku_id: "crye-jpc-2-0".to_owned(),
                    colorway: Some(Colorway::Multicam),
                    rig_zone: RigZone::PlateCarrier,
                    parent_instance_id: None,
                    target_zone_empty: None,
                    grid_anchor: None,
                    field_expedient_override: false,
                    override_transform: None,
                    vendor_pin: VendorPin::AutoLowest,
                    children: vec![
                        BuildNode {
                            instance_id: "placard-1".to_owned(),
                            sku_id: "esstac-556-triple-kywi-placard".to_owned(),
                            colorway: Some(Colorway::Multicam),
                            rig_zone: RigZone::PlateCarrier,
                            parent_instance_id: Some("carrier-1".to_owned()),
                            target_zone_empty: Some("sock_placard".to_owned()),
                            grid_anchor: None,
                            field_expedient_override: false,
                            override_transform: None,
                            vendor_pin: VendorPin::AutoLowest,
                            children: Vec::new(),
                        },
                        BuildNode {
                            instance_id: "ifak-1".to_owned(),
                            sku_id: "bfg-micro-trauma-now".to_owned(),
                            colorway: Some(Colorway::Multicam),
                            rig_zone: RigZone::PlateCarrier,
                            parent_instance_id: Some("carrier-1".to_owned()),
                            target_zone_empty: Some("zone_front".to_owned()),
                            grid_anchor: Some((0, 0)),
                            field_expedient_override: false,
                            override_transform: None,
                            vendor_pin: VendorPin::AutoLowest,
                            children: Vec::new(),
                        },
                    ],
                }],
                port_links: Vec::new(),
            },
        },
        SopPresetV5 {
            preset_id: "night-nir-recce".to_owned(),
            name: "Night/NIR Recce".to_owned(),
            description: "White-Phosphor NIR-compliant recce kit allowing wrapped rigid components under strict weight cap.".to_owned(),
            build: BuildTreeV5 {
                schema_version: SCHEMA_VERSION_V5,
                name: Some("Night/NIR Recce".to_owned()),
                colorway: Some(Colorway::Multicam),
                regulation_policy: None,
                operational_role: Some(OperationalRole::Recce),
                rules: vec![
                    V5RegulationRule::RequireNirCompliant { allow_wrapped: true },
                    V5RegulationRule::RequireComplianceTier(vec![
                        ComplianceTier::UsBerry,
                        ComplianceTier::NatoAllied,
                    ]),
                    V5RegulationRule::MaxTotalWeightGrams(3500),
                    V5RegulationRule::RequireValidAdapterChains,
                ],
                nodes: vec![BuildNode {
                    instance_id: "carrier-1".to_owned(),
                    sku_id: "spiritus-lv119-overt".to_owned(),
                    colorway: Some(Colorway::Multicam),
                    rig_zone: RigZone::PlateCarrier,
                    parent_instance_id: None,
                    target_zone_empty: None,
                    grid_anchor: None,
                    field_expedient_override: false,
                    override_transform: None,
                    vendor_pin: VendorPin::AutoLowest,
                    children: vec![
                        BuildNode {
                            instance_id: "back-1".to_owned(),
                            sku_id: "spiritus-lv119-back-panel".to_owned(),
                            colorway: Some(Colorway::Multicam),
                            rig_zone: RigZone::PlateCarrier,
                            parent_instance_id: Some("carrier-1".to_owned()),
                            target_zone_empty: Some("port_zipper_rear".to_owned()),
                            grid_anchor: None,
                            field_expedient_override: false,
                            override_transform: None,
                            vendor_pin: VendorPin::AutoLowest,
                            children: Vec::new(),
                        },
                        BuildNode {
                            instance_id: "taco-1".to_owned(),
                            sku_id: "hsgi-taco-556".to_owned(),
                            colorway: Some(Colorway::Multicam),
                            rig_zone: RigZone::PlateCarrier,
                            parent_instance_id: Some("carrier-1".to_owned()),
                            target_zone_empty: Some("zone_front".to_owned()),
                            grid_anchor: Some((0, 0)),
                            field_expedient_override: false,
                            override_transform: None,
                            vendor_pin: VendorPin::AutoLowest,
                            children: vec![BuildNode {
                                instance_id: "wrap-1".to_owned(),
                                sku_id: "beez-nir-wrap".to_owned(),
                                colorway: Some(Colorway::Multicam),
                                rig_zone: RigZone::PlateCarrier,
                                parent_instance_id: Some("taco-1".to_owned()),
                                target_zone_empty: Some("zone_wrap".to_owned()),
                                grid_anchor: None,
                                field_expedient_override: false,
                                override_transform: None,
                                vendor_pin: VendorPin::AutoLowest,
                                children: Vec::new(),
                            }],
                        },
                    ],
                }],
                port_links: Vec::new(),
            },
        },
        SopPresetV5 {
            preset_id: "suas-operator".to_owned(),
            name: "sUAS Operator".to_owned(),
            description: "NDAA-compliant sUAS airframe stowage, ground control station, LiPo power link, and RF validation.".to_owned(),
            build: BuildTreeV5 {
                schema_version: SCHEMA_VERSION_V5,
                name: Some("sUAS Operator".to_owned()),
                colorway: Some(Colorway::Multicam),
                regulation_policy: None,
                operational_role: Some(OperationalRole::DroneOperator),
                rules: vec![
                    V5RegulationRule::RequireComplianceTier(vec![
                        ComplianceTier::UsBerry,
                        ComplianceTier::UsUsmca,
                    ]),
                    V5RegulationRule::MaxTotalWeightGrams(5000),
                    V5RegulationRule::RequireValidAdapterChains,
                ],
                nodes: vec![BuildNode {
                    instance_id: "carrier-1".to_owned(),
                    sku_id: "crye-avs-plate-carrier".to_owned(),
                    colorway: Some(Colorway::Multicam),
                    rig_zone: RigZone::PlateCarrier,
                    parent_instance_id: None,
                    target_zone_empty: None,
                    grid_anchor: None,
                    field_expedient_override: false,
                    override_transform: None,
                    vendor_pin: VendorPin::AutoLowest,
                    children: vec![
                        BuildNode {
                            instance_id: "bay-1".to_owned(),
                            sku_id: "suas-pack-bay".to_owned(),
                            colorway: Some(Colorway::Multicam),
                            rig_zone: RigZone::Pack,
                            parent_instance_id: Some("carrier-1".to_owned()),
                            target_zone_empty: Some("zone_front".to_owned()),
                            grid_anchor: Some((0, 0)),
                            field_expedient_override: false,
                            override_transform: None,
                            vendor_pin: VendorPin::AutoLowest,
                            children: vec![BuildNode {
                                instance_id: "quad-1".to_owned(),
                                sku_id: "suas-micro-quad".to_owned(),
                                colorway: None,
                                rig_zone: RigZone::Pack,
                                parent_instance_id: Some("bay-1".to_owned()),
                                target_zone_empty: Some("sock_internal_bay".to_owned()),
                                grid_anchor: None,
                                field_expedient_override: false,
                                override_transform: None,
                                vendor_pin: VendorPin::AutoLowest,
                                children: Vec::new(),
                            }],
                        },
                        BuildNode {
                            instance_id: "gcs-1".to_owned(),
                            sku_id: "suas-gcs-controller".to_owned(),
                            colorway: None,
                            rig_zone: RigZone::PlateCarrier,
                            parent_instance_id: Some("carrier-1".to_owned()),
                            target_zone_empty: Some("zone_front".to_owned()),
                            grid_anchor: Some((4, 0)),
                            field_expedient_override: false,
                            override_transform: None,
                            vendor_pin: VendorPin::AutoLowest,
                            children: Vec::new(),
                        },
                        BuildNode {
                            instance_id: "bat-1".to_owned(),
                            sku_id: "suas-lipo-6s".to_owned(),
                            colorway: None,
                            rig_zone: RigZone::Pack,
                            parent_instance_id: Some("carrier-1".to_owned()),
                            target_zone_empty: Some("zone_front".to_owned()),
                            grid_anchor: Some((4, 2)),
                            field_expedient_override: false,
                            override_transform: None,
                            vendor_pin: VendorPin::AutoLowest,
                            children: Vec::new(),
                        },
                    ],
                }],
                port_links: vec![
                    PortLink {
                        from_instance: "bat-1".to_owned(),
                        from_port: "port_xt60_out".to_owned(),
                        to_instance: "quad-1".to_owned(),
                        to_port: "port_xt60_in".to_owned(),
                    },
                    PortLink {
                        from_instance: "gcs-1".to_owned(),
                        from_port: "port_sma_rf".to_owned(),
                        to_instance: "quad-1".to_owned(),
                        to_port: "port_sma_rf".to_owned(),
                    },
                ],
            },
        },
    ]
}
