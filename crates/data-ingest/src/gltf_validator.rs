//! Spec 06 (formerly Spec 05B) glTF/.glb asset validation (`docs/specs/SPEC_06_3D_CONFIGURATOR.md`).
//!
//! Fail-closed structural validation of render-ready `.glb` assets. Only
//! GLB/glTF JSON node and material metadata are parsed: the `gltf` crate is
//! built without its default `import` feature (which pulls in image
//! decoding), while `names` and `utils` are kept so node/material names and
//! mesh primitives are readable.

#![allow(missing_docs)]

use crate::v5_models::{self, Asset3dManifestRow, CatalogSkuRow, V5Error};
use gltf::Gltf;
use std::collections::HashSet;
use std::path::Path;

// --- public API -------------------------------------------------------------

/// Validate a single `.glb` asset against Spec 05 rules.
///
/// - Fails closed if the file is missing or the binary is malformed.
/// - Fails closed if any SSOT-declared `zone_*`/`sock_*`/`port_*` Empty node
///   (from manifest/catalog row) is missing from the glTF scene node tree.
/// - Fails closed if any material name falls outside the 5 allowed Spec 05
///   slots, or if a slot required by SSOT is omitted.
/// - Fails closed if any triangle primitive exceeds the category budget.
pub fn validate_glb(
    glb_path: &Path,
    category: &str,
    manifest: Option<&Asset3dManifestRow>,
    catalog_row: Option<&CatalogSkuRow>,
) -> Result<(), V5Error> {
    if !glb_path.is_file() {
        return Err(V5Error::GlbMissing {
            path: glb_path.to_path_buf(),
        });
    }

    let gltf = match Gltf::open(glb_path) {
        Ok(gltf) => gltf,
        Err(err) => {
            return Err(V5Error::GlbMalformed {
                path: glb_path.to_path_buf(),
                reason: err.to_string(),
            })
        }
    };

    validate_empty_nodes(&gltf, glb_path, manifest, catalog_row)?;
    validate_materials(&gltf, glb_path, manifest, catalog_row)?;
    validate_triangle_budget(&gltf, category, glb_path)?;

    Ok(())
}

/// Recursively collect every node name reachable from a node iterator.
fn collect_node_names<'a>(nodes: impl Iterator<Item = gltf::Node<'a>>, out: &mut HashSet<String>) {
    for node in nodes {
        if let Some(name) = node.name() {
            out.insert(name.to_string());
        }
        collect_node_names(node.children(), out);
    }
}

/// Declared empty nodes come from manifest columns when present, otherwise
/// from the canonical catalog row's `required_empties` (semicolon-delimited).
fn declared_empties(
    manifest: Option<&Asset3dManifestRow>,
    catalog_row: Option<&CatalogSkuRow>,
) -> Vec<String> {
    if let Some(m) = manifest {
        let mut out = Vec::new();
        out.extend(v5_models::split_list(m.required_empties.as_deref()));
        // Back-compat: legacy split columns if they exist in old manifests.
        // (Current manifest uses required_empties only.)
        let _ = &m;
        if !out.is_empty() {
            return out;
        }
    }
    if let Some(c) = catalog_row {
        return v5_models::split_list(c.required_empties.as_deref());
    }
    Vec::new()
}

fn declared_material_slots(
    manifest: Option<&Asset3dManifestRow>,
    catalog_row: Option<&CatalogSkuRow>,
) -> Vec<String> {
    if let Some(m) = manifest {
        let slots = v5_models::split_list(m.required_material_slots.as_deref());
        if !slots.is_empty() {
            return slots;
        }
    }
    if let Some(c) = catalog_row {
        return v5_models::split_list(c.required_material_slots.as_deref());
    }
    Vec::new()
}

/// Section 3.1: SSOT-declared `zone_*`/`sock_*`/`port_*` Empty nodes must all
/// be present in the glTF scene node tree.
fn validate_empty_nodes(
    gltf: &Gltf,
    glb_path: &Path,
    manifest: Option<&Asset3dManifestRow>,
    catalog_row: Option<&CatalogSkuRow>,
) -> Result<(), V5Error> {
    let declared = declared_empties(manifest, catalog_row);
    if declared.is_empty() {
        return Ok(()); // no SSOT declaration => nothing to assert
    }

    let mut node_names = HashSet::new();
    for scene in gltf.scenes() {
        collect_node_names(scene.nodes(), &mut node_names);
    }

    for node in declared {
        if !node_names.contains(&node) {
            return Err(V5Error::GlbMissingEmptyNode {
                path: glb_path.to_path_buf(),
                node,
            });
        }
    }
    Ok(())
}

/// Section 3.2: material names must be within the 5 allowed slots and every
/// required slot must be present.
fn validate_materials(
    gltf: &Gltf,
    glb_path: &Path,
    manifest: Option<&Asset3dManifestRow>,
    catalog_row: Option<&CatalogSkuRow>,
) -> Result<(), V5Error> {
    let allowed: HashSet<&str> = v5_models::MATERIAL_SLOTS.iter().copied().collect();
    let required_slots: HashSet<String> = declared_material_slots(manifest, catalog_row)
        .into_iter()
        .collect();

    let mut present: HashSet<String> = HashSet::new();
    for material in gltf.materials() {
        if let Some(name) = material.name() {
            present.insert(name.to_string());
            if !allowed.contains(name) {
                return Err(V5Error::GlbIllegalMaterial {
                    path: glb_path.to_path_buf(),
                    material: name.to_string(),
                    allowed: v5_models::MATERIAL_SLOTS.iter().map(|s| s.to_string()).collect(),
                });
            }
        }
    }

    for slot in &required_slots {
        if !present.contains(slot) {
            return Err(V5Error::GlbMissingMaterialSlot {
                path: glb_path.to_path_buf(),
                slot: slot.clone(),
            });
        }
    }
    Ok(())
}

/// Section 3.3: triangle budget per category.
fn validate_triangle_budget(
    gltf: &Gltf,
    category: &str,
    glb_path: &Path,
) -> Result<(), V5Error> {
    let Some(budget) = v5_models::tri_budget_for_category(category) else {
        return Ok(()); // category has no Spec 05 budget
    };

    for mesh in gltf.meshes() {
        for primitive in mesh.primitives() {
            if primitive.mode() != gltf::mesh::Mode::Triangles {
                continue;
            }
            let tris = triangle_count(&primitive);
            if tris > budget {
                return Err(V5Error::GlbTriangleBudgetExceeded {
                    path: glb_path.to_path_buf(),
                    category: category.to_string(),
                    tris,
                    budget,
                });
            }
        }
    }
    Ok(())
}

/// Triangle count for a single `Triangles` primitive.
///
/// Indexed primitives: index accessor count / 3. Non-indexed: position
/// accessor count / 3.
fn triangle_count(primitive: &gltf::Primitive) -> usize {
    if let Some(indices) = primitive.indices() {
        indices.count() / 3
    } else if let Some(positions) = primitive.get(&gltf::mesh::Semantic::Positions) {
        positions.count() / 3
    } else {
        0
    }
}
