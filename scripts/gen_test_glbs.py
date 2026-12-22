#!/usr/bin/env python3
"""Emit minimal valid binary .glb test fixtures (stdlib only, no Blender).

Writes Spec 05 test fixtures into
`crates/data-ingest/tests/fixtures/`:

  * valid_carrier.glb   - declared empty nodes + allowed materials, in budget
  * bad_missing_empty.glb - missing declared `zone_front_pals` empty node
  * bad_material_slot.glb - contains illegal material `Material.001`
  * bad_missing_port.glb  - missing declared `port_usb_c_internal` node

Usage:
    python3 scripts/gen_test_glbs.py
"""

import json
import struct
from pathlib import Path

FIXTURES_DIR = Path(__file__).resolve().parents[1] / "crates" / "data-ingest" / "tests" / "fixtures"

ALLOWED_MATERIALS = ["fabric_main", "webbing", "velcro", "hardware_polymer", "non_nir_electronics"]


def _chunk(chunk_type: bytes, payload: bytes) -> bytes:
    return struct.pack("<I", len(payload)) + chunk_type + payload


def build_glb(nodes, materials, positions, indices) -> bytes:
    """Build a minimal valid glTF 2.0 .glb binary.

    `nodes`      -> list of node dicts (each at least {"name": ...})
    `materials`  -> list of material names (strings)
    `positions`  -> flat list of floats (XYZXYZ...)
    `indices`    -> list of int triangle indices
    """
    # JSON payload.
    num_vertices = len(positions) // 3
    pos_bytes = struct.pack("<" + "f" * len(positions), *positions)
    idx_bytes = struct.pack("<" + "H" * len(indices), *indices)
    bin_data = pos_bytes + idx_bytes

    pos_view = 0
    idx_view = 1
    pos_accessor = 0
    idx_accessor = 1

    json_doc = {
        "asset": {"version": "2.0", "generator": "scripts/gen_test_glbs.py"},
        "scene": 0,
        "scenes": [{"nodes": list(range(len(nodes)))}],
        "nodes": nodes,
        "materials": [{"name": m, "pbrMetallicRoughness": {}} for m in materials],
        "meshes": [
            {
                "primitives": [
                    {
                        "attributes": {"POSITION": pos_accessor},
                        "indices": idx_accessor,
                        "material": 0 if materials else None,
                    }
                ]
            }
        ],
        "buffers": [{"byteLength": len(bin_data)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": 0, "byteLength": len(pos_bytes), "target": 34962},
            {"buffer": 0, "byteOffset": len(pos_bytes), "byteLength": len(idx_bytes), "target": 34963},
        ],
        "accessors": [
            {
                "bufferView": pos_view,
                "byteOffset": 0,
                "componentType": 5126,  # FLOAT
                "count": num_vertices,
                "type": "VEC3",
                "max": [max(positions[i::3])] if positions else [0],
                "min": [min(positions[i::3])] if positions else [0],
            },
            {
                "bufferView": idx_view,
                "byteOffset": len(pos_bytes),
                "componentType": 5123,  # UNSIGNED_SHORT
                "count": len(indices),
                "type": "SCALAR",
            },
        ],
    }
    # Drop material index when there are no materials (null is fine for glTF).
    if not materials:
        json_doc["meshes"][0]["primitives"][0].pop("material", None)

    json_bytes = json.dumps(json_doc).encode("utf-8")

    header = b"glTF" + struct.pack("<II", 2, 0)  # version, length patched below
    chunks = _chunk(b"JSON", json_bytes) + _chunk(b"BIN\x00", bin_data)
    total = 12 + len(chunks)
    header = b"glTF" + struct.pack("<II", 2, total)
    return header + chunks


def write_fixture(name: str, glb: bytes) -> None:
    FIXTURES_DIR.mkdir(parents=True, exist_ok=True)
    out = FIXTURES_DIR / name
    out.write_bytes(glb)
    print(f"wrote {out} ({len(glb)} bytes)")


def empty_node(name: str) -> dict:
    return {"name": name}


def main() -> None:
    # A tiny in-budget mesh: 4 vertices, 2 triangles (6 tris? no, 2 triangles).
    positions = [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0]
    indices = [0, 1, 2, 0, 2, 3]  # 2 triangles => 6 indices => 2 tris

    carrier_nodes = [
        empty_node("zone_front_pals"),
        empty_node("sock_crye_zip_rear"),
        empty_node("port_usb_c_internal"),
        {"name": "carrier_mesh", "mesh": 0},
    ]

    # 1. valid_carrier.glb : declared nodes present, allowed materials, 2 tris <= 25_000.
    write_fixture(
        "valid_carrier.glb",
        build_glb(carrier_nodes, ALLOWED_MATERIALS[:4], positions, indices),
    )

    # 2. bad_missing_empty.glb : missing declared `zone_front_pals`.
    missing_empty_nodes = [
        empty_node("sock_crye_zip_rear"),
        empty_node("port_usb_c_internal"),
        {"name": "carrier_mesh", "mesh": 0},
    ]
    write_fixture(
        "bad_missing_empty.glb",
        build_glb(missing_empty_nodes, ALLOWED_MATERIALS[:2], positions, indices),
    )

    # 3. bad_material_slot.glb : illegal material `Material.001`.
    write_fixture(
        "bad_material_slot.glb",
        build_glb(carrier_nodes, ["fabric_main", "Material.001"], positions, indices),
    )

    # 4. bad_missing_port.glb : missing declared `port_usb_c_internal`.
    missing_port_nodes = [
        empty_node("zone_front_pals"),
        empty_node("sock_crye_zip_rear"),
        {"name": "carrier_mesh", "mesh": 0},
    ]
    write_fixture(
        "bad_missing_port.glb",
        build_glb(missing_port_nodes, ALLOWED_MATERIALS[:2], positions, indices),
    )

    print("done")


if __name__ == "__main__":
    main()
