#!/usr/bin/env python3
"""Emit minimal valid binary .glb test fixtures (stdlib only, no Blender).

Writes Spec 05 test fixtures into `crates/data-ingest/tests/fixtures/`:

  * valid_carrier.glb      - declared empty nodes + allowed materials, in budget
  * bad_missing_empty.glb  - missing declared `zone_front` empty node
  * bad_material_slot.glb  - contains illegal material `Material.001`
  * bad_missing_port.glb   - missing declared `port_zipper_mount` node

Usage:
    python3 scripts/gen_test_glbs.py
"""

from __future__ import annotations

import json
import struct
from pathlib import Path

FIXTURES_DIR = Path(__file__).resolve().parents[1] / "crates" / "data-ingest" / "tests" / "fixtures"

ALLOWED_MATERIALS = [
    "fabric_main",
    "webbing",
    "velcro",
    "hardware_polymer",
    "non_nir_electronics",
]


def _chunk(chunk_type: bytes, payload: bytes) -> bytes:
    # GLB chunks must be 4-byte aligned.
    pad = (-len(payload)) % 4
    if pad:
        payload = payload + (b" " if chunk_type == b"JSON" else b"\x00") * pad
    return struct.pack("<I", len(payload)) + chunk_type + payload


def build_glb(nodes: list[dict], materials: list[str], positions: list[float], indices: list[int]) -> bytes:
    """Build a minimal valid glTF 2.0 .glb binary."""
    pos_bytes = struct.pack("<" + "f" * len(positions), *positions)
    idx_bytes = struct.pack("<" + "H" * len(indices), *indices)
    # pad bin to 4-byte alignment
    pad = (-len(pos_bytes + idx_bytes)) % 4
    bin_data = pos_bytes + idx_bytes + (b"\x00" * pad)

    num_vertices = len(positions) // 3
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
                        "attributes": {"POSITION": 0},
                        "indices": 1,
                        **({"material": 0} if materials else {}),
                        "mode": 4,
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
                "bufferView": 0,
                "byteOffset": 0,
                "componentType": 5126,  # FLOAT
                "count": num_vertices,
                "type": "VEC3",
                "max": [max(positions[0::3]), max(positions[1::3]), max(positions[2::3])],
                "min": [min(positions[0::3]), min(positions[1::3]), min(positions[2::3])],
            },
            {
                "bufferView": 1,
                "byteOffset": 0,
                "componentType": 5123,  # UNSIGNED_SHORT
                "count": len(indices),
                "type": "SCALAR",
            },
        ],
    }

    json_bytes = json.dumps(json_doc, separators=(",", ":")).encode("utf-8")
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
    # Tiny in-budget mesh: 2 triangles.
    positions = [0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 1.0, 0.0]
    indices = [0, 1, 2, 0, 2, 3]

    # Canonical names align with reconciled manifest/csv empty naming.
    carrier_nodes = [
        empty_node("zone_mount"),
        empty_node("zone_front"),
        empty_node("sock_placard"),
        empty_node("port_zipper_mount"),
        {"name": "carrier_mesh", "mesh": 0},
    ]

    # 1. valid_carrier.glb
    write_fixture(
        "valid_carrier.glb",
        build_glb(carrier_nodes, ["fabric_main", "webbing", "velcro", "hardware_polymer"], positions, indices),
    )

    # 2. bad_missing_empty.glb : missing declared `zone_front`.
    missing_empty_nodes = [
        empty_node("zone_mount"),
        empty_node("sock_placard"),
        empty_node("port_zipper_mount"),
        {"name": "carrier_mesh", "mesh": 0},
    ]
    write_fixture(
        "bad_missing_empty.glb",
        build_glb(missing_empty_nodes, ["fabric_main", "webbing"], positions, indices),
    )

    # 3. bad_material_slot.glb : illegal material `Material.001`.
    write_fixture(
        "bad_material_slot.glb",
        build_glb(carrier_nodes, ["fabric_main", "Material.001"], positions, indices),
    )

    # 4. bad_missing_port.glb : missing declared `port_zipper_mount`.
    missing_port_nodes = [
        empty_node("zone_mount"),
        empty_node("zone_front"),
        empty_node("sock_placard"),
        {"name": "carrier_mesh", "mesh": 0},
    ]
    write_fixture(
        "bad_missing_port.glb",
        build_glb(missing_port_nodes, ["fabric_main", "webbing"], positions, indices),
    )

    print("done")


if __name__ == "__main__":
    main()
