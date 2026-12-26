#!/usr/bin/env python3
"""Headless Blender Spec 05 rigging & GLB export template.

Takes any raw high-detail mesh (hand-modeled or exported from TRELLIS.2),
reads target SKU metadata from `crates/data-ingest/data/catalog_skus.csv` and
`asset_3d_manifest.csv`, normalizes scale/origin to meters Y-up, scaffolds all
SSOT-declared `zone_*`, `sock_*`, and `port_*` Empties plus the 5 standardized
Spec 05 material slots, validates the category triangle budget, and exports a
spec-compliant `.glb`.

Usage:
    blender --background --python scripts/blender_rig_template.py -- \\
        --sku crye-jpc-2-0 \\
        --input /path/to/raw_mesh.glb \\
        [--output frontend/public/models/crye_jpc_2_0.glb] \\
        [--target-height 0.324]
"""

from __future__ import annotations

import argparse
import csv
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parents[1]
DATA_DIR = REPO_ROOT / "crates" / "data-ingest" / "data"
CATALOG_CSV = DATA_DIR / "catalog_skus.csv"
MANIFEST_CSV = DATA_DIR / "asset_3d_manifest.csv"

ALLOWED_MATERIAL_SLOTS = (
    "fabric_main",
    "webbing",
    "velcro",
    "hardware_polymer",
    "non_nir_electronics",
)

MATERIAL_DEFAULTS: Dict[str, Tuple[float, float, float, float, float, float]] = {
    # (r, g, b, a, metallic, roughness)
    "fabric_main": (0.32, 0.31, 0.24, 1.0, 0.0, 0.88),
    "webbing": (0.36, 0.34, 0.26, 1.0, 0.0, 0.82),
    "velcro": (0.22, 0.21, 0.17, 1.0, 0.0, 0.95),
    "hardware_polymer": (0.14, 0.14, 0.13, 1.0, 0.05, 0.42),
    "non_nir_electronics": (0.07, 0.08, 0.10, 1.0, 0.35, 0.22),
}

CATEGORY_BUDGET_25K = {
    "carrier",
    "belt",
    "pack",
    "plate_carrier",
    "chest_rig",
    "back_panel",
    "cummerbund",
    "helmet",
}
CATEGORY_BUDGET_8K = {
    "pouch",
    "adapter",
    "payload",
    "placard",
    "holster",
    "accessory",
    "radio",
}


def split_list(cell: Optional[str]) -> List[str]:
    if not cell:
        return []
    return [t.strip() for t in cell.strip().replace("|", ";").split(";") if t.strip()]


def tri_budget_for_category(category: str) -> Optional[int]:
    if category in CATEGORY_BUDGET_25K:
        return 25_000
    if category in CATEGORY_BUDGET_8K:
        return 8_000
    return None


def load_sku_ssot(sku: str) -> Tuple[dict, Optional[dict]]:
    if not CATALOG_CSV.is_file():
        raise FileNotFoundError(f"Missing {CATALOG_CSV}")
    with CATALOG_CSV.open(newline="", encoding="utf-8") as f:
        rows = {r["sku"].strip(): r for r in csv.DictReader(f)}
    if sku not in rows:
        raise KeyError(f"SKU `{sku}` not found in {CATALOG_CSV}")

    manifest_row: Optional[dict] = None
    if MANIFEST_CSV.is_file():
        with MANIFEST_CSV.open(newline="", encoding="utf-8") as f:
            manifests = {m["sku"].strip(): m for m in csv.DictReader(f)}
            manifest_row = manifests.get(sku)

    return rows[sku], manifest_row


def parse_args(argv: List[str]) -> argparse.Namespace:
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = argv[1:]
    parser = argparse.ArgumentParser(description="Headless Blender Spec 05 rigging & GLB export template")
    parser.add_argument("--sku", required=True, help="Target SKU in catalog_skus.csv")
    parser.add_argument("--input", required=True, help="Path to raw mesh (.glb, .gltf, .fbx, .obj)")
    parser.add_argument("--output", default=None, help="Output .glb path (defaults to SSOT glb_path)")
    parser.add_argument(
        "--target-height",
        type=float,
        default=None,
        help="Optional target height in meters (auto-derived from category if omitted)",
    )
    return parser.parse_args(argv)


def default_target_height(category: str) -> float:
    if category in ("plate_carrier", "carrier", "back_panel"):
        return 0.324
    if category == "chest_rig":
        return 0.155
    if category in ("belt", "battle_belt"):
        return 0.052
    if category == "adapter":
        return 0.092
    if category in ("placard", "pouch"):
        return 0.145
    if category == "pack":
        return 0.320
    return 0.200


def empty_offset_blender_zup(category: str, empty_name: str) -> Tuple[float, float, float]:
    """Return Blender Z-up coordinates (X right, Y depth/+forward, Z up) for scaffolded Empties.

    Note: glTF exporter with `export_yup=True` converts Blender Z-up -> glTF Y-up.
    """
    if category in ("plate_carrier", "carrier"):
        mapping = {
            "zone_mount": (0.0, 0.0, 0.0),
            "zone_front": (0.0, 0.150, -0.035),
            "zone_rear": (0.0, -0.150, -0.025),
            "zone_cummerbund_left": (0.172, 0.0, -0.055),
            "zone_cummerbund_right": (-0.172, 0.0, -0.055),
            "sock_placard": (0.0, 0.150, -0.055),
            "sock_back_panel": (0.0, -0.150, 0.0),
            "port_zipper_front": (0.0, 0.152, 0.062),
            "port_zipper_rear": (0.0, -0.150, 0.0),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    if empty_name.startswith("zone_"):
        return (0.0, 0.030, 0.0)
    if empty_name.startswith("sock_"):
        return (0.0, 0.025, 0.030)
    if empty_name.startswith("port_"):
        return (0.0, -0.025, 0.0)
    return (0.0, 0.0, 0.0)


def run_in_blender(args: argparse.Namespace) -> None:
    import bpy  # type: ignore
    from mathutils import Vector  # type: ignore

    sku_row, manifest_row = load_sku_ssot(args.sku)
    category = sku_row["category"].strip()
    required_empties = split_list((manifest_row or {}).get("required_empties")) or split_list(
        sku_row.get("required_empties")
    )
    required_slots = split_list((manifest_row or {}).get("required_material_slots")) or split_list(
        sku_row.get("required_material_slots")
    )
    if not required_slots:
        raise RuntimeError(f"SKU `{args.sku}` declares no required_material_slots")

    out_rel = args.output or (manifest_row or {}).get("glb_path") or sku_row.get("glb_path")
    if not out_rel:
        raise RuntimeError(f"SKU `{args.sku}` has no output path or SSOT glb_path")
    out_path = Path(out_rel) if Path(out_rel).is_absolute() else (REPO_ROOT / out_rel)

    in_path = Path(args.input).resolve()
    if not in_path.is_file():
        raise FileNotFoundError(f"Input mesh not found: {in_path}")

    # Clear default scene
    bpy.ops.wm.read_factory_settings(use_empty=True)

    ext = in_path.suffix.lower()
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=str(in_path))
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(in_path))
    elif ext == ".obj":
        bpy.ops.wm.obj_import(filepath=str(in_path))
    else:
        raise RuntimeError(f"Unsupported mesh extension `{ext}`")

    mesh_objs = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not mesh_objs:
        raise RuntimeError(f"No mesh objects found after importing {in_path}")

    # Create or normalize Spec 05 allowed materials only
    spec_materials: Dict[str, object] = {}
    for slot in required_slots:
        if slot not in ALLOWED_MATERIAL_SLOTS:
            raise RuntimeError(f"Illegal SSOT material slot `{slot}`")
        mat = bpy.data.materials.new(name=slot)
        mat.use_nodes = True
        bsdf = mat.node_tree.nodes.get("Principled BSDF")
        if bsdf is not None:
            r, g, b, a, met, rough = MATERIAL_DEFAULTS[slot]
            bsdf.inputs["Base Color"].default_value = (r, g, b, a)
            bsdf.inputs["Metallic"].default_value = met
            bsdf.inputs["Roughness"].default_value = rough
        spec_materials[slot] = mat

    default_mat = spec_materials[required_slots[0]]

    # Normalize material slots on every imported mesh object (reject/remap illegal names)
    for obj in mesh_objs:
        if len(obj.data.materials) == 0:
            obj.data.materials.append(default_mat)
        else:
            for idx, existing in enumerate(list(obj.data.materials)):
                name = existing.name if existing else ""
                if name in spec_materials:
                    obj.data.materials[idx] = spec_materials[name]
                else:
                    obj.data.materials[idx] = default_mat

    # Compute combined world bounding box and normalize to target height centered at origin
    bpy.context.view_layer.update()
    corners = []
    for obj in mesh_objs:
        for c in obj.bound_box:
            corners.append(obj.matrix_world @ Vector(c))
    min_v = Vector((min(v.x for v in corners), min(v.y for v in corners), min(v.z for v in corners)))
    max_v = Vector((max(v.x for v in corners), max(v.y for v in corners), max(v.z for v in corners)))
    center = (min_v + max_v) * 0.5
    cur_height = max(1e-5, max_v.z - min_v.z)
    target_h = args.target_height or default_target_height(category)
    scale_factor = target_h / cur_height

    root_empty = bpy.data.objects.new(args.sku, None)
    root_empty.empty_display_type = "PLAIN_AXES"
    bpy.context.scene.collection.objects.link(root_empty)

    for obj in mesh_objs:
        obj.parent = root_empty
        obj.location = (obj.location - center) * scale_factor
        obj.scale = obj.scale * scale_factor

    bpy.ops.object.select_all(action="DESELECT")
    for obj in mesh_objs:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = mesh_objs[0]
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # Scaffold all SSOT-declared zone_*, sock_*, port_* Empties
    existing_names = {obj.name for obj in bpy.context.scene.objects}
    for empty_name in required_empties:
        if empty_name in existing_names:
            continue
        emp = bpy.data.objects.new(empty_name, None)
        emp.empty_display_type = "PLAIN_AXES"
        emp.empty_display_size = 0.025
        emp.location = empty_offset_blender_zup(category, empty_name)
        emp.parent = root_empty
        bpy.context.scene.collection.objects.link(emp)

    # Validate triangle budget before export
    depsgraph = bpy.context.evaluated_depsgraph_get()
    total_tris = 0
    for obj in mesh_objs:
        eval_obj = obj.evaluated_get(depsgraph)
        mesh = eval_obj.to_mesh()
        mesh.calc_loop_triangles()
        total_tris += len(mesh.loop_triangles)
        eval_obj.to_mesh_clear()

    budget = tri_budget_for_category(category)
    if budget is not None and total_tris > budget:
        raise RuntimeError(
            f"Mesh exceeds Spec 05 triangle budget for `{category}`: {total_tris} > {budget}. "
            "Decimate in Blender before exporting."
        )

    out_path.parent.mkdir(parents=True, exist_ok=True)
    bpy.ops.export_scene.gltf(
        filepath=str(out_path),
        export_format="GLB",
        export_yup=True,
        export_normals=True,
        export_texcoords=True,
        export_apply=True,
        export_materials="EXPORT",
    )
    print(f"Exported Spec 05 rigged GLB: {out_path} ({total_tris} tris, slots={required_slots})")


def main() -> None:
    args = parse_args(sys.argv)
    try:
        import bpy  # type: ignore  # noqa: F401
    except ImportError:
        sku_row, manifest_row = load_sku_ssot(args.sku)
        print(
            "Note: `bpy` not available (must run via `blender --background --python scripts/blender_rig_template.py -- ...`).\n"
            f"SSOT verified for `{args.sku}` (category={sku_row['category']}, "
            f"slots={manifest_row.get('required_material_slots') if manifest_row else sku_row.get('required_material_slots')})."
        )
        return
    run_in_blender(args)


if __name__ == "__main__":
    main()
