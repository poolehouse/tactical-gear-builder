#!/usr/bin/env python3
"""Deterministic Spec 05 seed .glb generator (Python stdlib only).

Reads `crates/data-ingest/data/catalog_skus.csv` and
`crates/data-ingest/data/asset_3d_manifest.csv` directly as the Single Source
of Truth (SSOT) and writes dimensionally scaled (meters, Y-up, +Z forward)
multi-part `.glb` seed meshes for every `render_ready=TRUE` SKU.

Each generated asset:
  * Uses distinct multi-part tactical sub-geometry per category (no bare boxes).
  * Emits ONLY the subset of the 5 allowed Spec 05 material slots declared in
    `required_material_slots` (`fabric_main`, `webbing`, `velcro`,
    `hardware_polymer`, `non_nir_electronics`), with clean normals and UVs.
  * Emits every SSOT-declared `zone_*`, `sock_*`, and `port_*` node as an
    accurately positioned glTF Empty node on the corresponding mounting surface.
  * Stays well under Spec 05 triangle budgets (<= 25,000 tris for carriers /
    belts / packs / back panels; <= 8,000 tris for pouches / placards /
    adapters / payloads).

Usage:
    python3 scripts/build_seed_glbs.py
"""

from __future__ import annotations

import csv
import json
import math
import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Dict, List, Optional, Sequence, Tuple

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

# Neutral Spec 05 base material defaults (runtime colorways/TSL override tints).
MATERIAL_PBR_DEFAULTS: Dict[str, dict] = {
    "fabric_main": {
        "baseColorFactor": [0.32, 0.31, 0.24, 1.0],
        "metallicFactor": 0.0,
        "roughnessFactor": 0.88,
    },
    "webbing": {
        "baseColorFactor": [0.36, 0.34, 0.26, 1.0],
        "metallicFactor": 0.0,
        "roughnessFactor": 0.82,
    },
    "velcro": {
        "baseColorFactor": [0.22, 0.21, 0.17, 1.0],
        "metallicFactor": 0.0,
        "roughnessFactor": 0.95,
    },
    "hardware_polymer": {
        "baseColorFactor": [0.14, 0.14, 0.13, 1.0],
        "metallicFactor": 0.05,
        "roughnessFactor": 0.42,
    },
    "non_nir_electronics": {
        "baseColorFactor": [0.07, 0.08, 0.10, 1.0],
        "metallicFactor": 0.35,
        "roughnessFactor": 0.22,
    },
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
    raw = cell.strip()
    if not raw:
        return []
    tokens: List[str] = []
    for part in raw.replace("|", ";").split(";"):
        t = part.strip()
        if t:
            tokens.append(t)
    return tokens


def tri_budget_for_category(category: str) -> Optional[int]:
    if category in CATEGORY_BUDGET_25K:
        return 25_000
    if category in CATEGORY_BUDGET_8K:
        return 8_000
    return None


@dataclass
class MeshPart:
    """Indexed triangle geometry tagged with a Spec 05 material slot."""

    slot: str
    positions: List[float] = field(default_factory=list)
    normals: List[float] = field(default_factory=list)
    uvs: List[float] = field(default_factory=list)
    indices: List[int] = field(default_factory=list)

    def vertex_count(self) -> int:
        return len(self.positions) // 3

    def tri_count(self) -> int:
        return len(self.indices) // 3

    def append_quad(
        self,
        p0: Tuple[float, float, float],
        p1: Tuple[float, float, float],
        p2: Tuple[float, float, float],
        p3: Tuple[float, float, float],
        uv_scale: Tuple[float, float] = (1.0, 1.0),
    ) -> None:
        """Append a counter-clockwise quad (p0->p1->p2->p3) as 2 triangles."""
        ux, uy, uz = p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]
        vx, vy, vz = p3[0] - p0[0], p3[1] - p0[1], p3[2] - p0[2]
        nx = uy * vz - uz * vy
        ny = uz * vx - ux * vz
        nz = ux * vy - uy * vx
        nlen = math.sqrt(nx * nx + ny * ny + nz * nz)
        if nlen > 1e-9:
            nx, ny, nz = nx / nlen, ny / nlen, nz / nlen
        else:
            nx, ny, nz = 0.0, 0.0, 1.0

        base = self.vertex_count()
        su, sv = uv_scale
        pts = (p0, p1, p2, p3)
        coords = ((0.0, 0.0), (su, 0.0), (su, sv), (0.0, sv))
        for p, (u, v) in zip(pts, coords):
            self.positions.extend((round(p[0], 6), round(p[1], 6), round(p[2], 6)))
            self.normals.extend((round(nx, 6), round(ny, 6), round(nz, 6)))
            self.uvs.extend((round(u, 6), round(v, 6)))
        self.indices.extend((base, base + 1, base + 2, base, base + 2, base + 3))

    def append_box(
        self,
        cx: float,
        cy: float,
        cz: float,
        sx: float,
        sy: float,
        sz: float,
    ) -> None:
        """Append an axis-aligned rectangular prism centered at (cx, cy, cz)."""
        hx, hy, hz = sx * 0.5, sy * 0.5, sz * 0.5
        x0, x1 = cx - hx, cx + hx
        y0, y1 = cy - hy, cy + hy
        z0, z1 = cz - hz, cz + hz

        # +Z front, -Z back, +X right, -X left, +Y top, -Y bottom
        self.append_quad((x0, y0, z1), (x1, y0, z1), (x1, y1, z1), (x0, y1, z1))
        self.append_quad((x1, y0, z0), (x0, y0, z0), (x0, y1, z0), (x1, y1, z0))
        self.append_quad((x1, y0, z1), (x1, y0, z0), (x1, y1, z0), (x1, y1, z1))
        self.append_quad((x0, y0, z0), (x0, y0, z1), (x0, y1, z1), (x0, y1, z0))
        self.append_quad((x0, y1, z1), (x1, y1, z1), (x1, y1, z0), (x0, y1, z0))
        self.append_quad((x0, y0, z0), (x1, y0, z0), (x1, y0, z1), (x0, y0, z1))

    def append_extruded_polygon_z(
        self,
        profile_xy: Sequence[Tuple[float, float]],
        cz: float,
        depth: float,
        bevel_inset: float = 0.0,
        bevel_depth: float = 0.0,
        offset_xy: Tuple[float, float] = (0.0, 0.0),
    ) -> None:
        """Extrude a CCW 2D XY polygon along Z with optional front/rear bevel."""
        ox, oy = offset_xy
        pts = [(x + ox, y + oy) for (x, y) in profile_xy]
        n = len(pts)
        if n < 3:
            return

        hz = depth * 0.5
        z_back = cz - hz
        z_front = cz + hz

        if bevel_inset > 0.0 and bevel_depth > 0.0 and depth > 2.0 * bevel_depth:
            # Compute centroid for clean inward bevel inset.
            mx = sum(p[0] for p in pts) / n
            my = sum(p[1] for p in pts) / n
            inner_pts = []
            for px, py in pts:
                dx, dy = px - mx, py - my
                dist = math.hypot(dx, dy)
                scale = max(0.25, (dist - bevel_inset) / dist) if dist > 1e-6 else 1.0
                inner_pts.append((mx + dx * scale, my + dy * scale))
            zb_outer = z_back + bevel_depth
            zf_outer = z_front - bevel_depth
            rings = [
                (z_back, inner_pts),
                (zb_outer, pts),
                (zf_outer, pts),
                (z_front, inner_pts),
            ]
        else:
            rings = [(z_back, pts), (z_front, pts)]

        # Side walls between consecutive rings
        for r_idx in range(len(rings) - 1):
            za, pa = rings[r_idx]
            zb, pb = rings[r_idx + 1]
            for i in range(n):
                j = (i + 1) % n
                self.append_quad(
                    (pa[i][0], pa[i][1], za),
                    (pa[j][0], pa[j][1], za),
                    (pb[j][0], pb[j][1], zb),
                    (pb[i][0], pb[i][1], zb),
                )

        # Front (+Z) cap fan
        zf, pf = rings[-1]
        cx_f = sum(p[0] for p in pf) / n
        cy_f = sum(p[1] for p in pf) / n
        c_idx_f = self.vertex_count()
        self.positions.extend((round(cx_f, 6), round(cy_f, 6), round(zf, 6)))
        self.normals.extend((0.0, 0.0, 1.0))
        self.uvs.extend((0.5, 0.5))
        ring_base_f = self.vertex_count()
        for px, py in pf:
            self.positions.extend((round(px, 6), round(py, 6), round(zf, 6)))
            self.normals.extend((0.0, 0.0, 1.0))
            self.uvs.extend((round(0.5 + (px - cx_f) * 2.0, 6), round(0.5 + (py - cy_f) * 2.0, 6)))
        for i in range(n):
            j = (i + 1) % n
            self.indices.extend((c_idx_f, ring_base_f + i, ring_base_f + j))

        # Back (-Z) cap fan (reversed winding)
        zb, pb = rings[0]
        cx_b = sum(p[0] for p in pb) / n
        cy_b = sum(p[1] for p in pb) / n
        c_idx_b = self.vertex_count()
        self.positions.extend((round(cx_b, 6), round(cy_b, 6), round(zb, 6)))
        self.normals.extend((0.0, 0.0, -1.0))
        self.uvs.extend((0.5, 0.5))
        ring_base_b = self.vertex_count()
        for px, py in pb:
            self.positions.extend((round(px, 6), round(py, 6), round(zb, 6)))
            self.normals.extend((0.0, 0.0, -1.0))
            self.uvs.extend((round(0.5 + (px - cx_b) * 2.0, 6), round(0.5 + (py - cy_b) * 2.0, 6)))
        for i in range(n):
            j = (i + 1) % n
            self.indices.extend((c_idx_b, ring_base_b + j, ring_base_b + i))

    def append_cylinder_y(
        self,
        cx: float,
        cy: float,
        cz: float,
        radius: float,
        height: float,
        segments: int = 12,
    ) -> None:
        """Append a Y-axis cylinder centered at (cx, cy, cz)."""
        hy = height * 0.5
        y0, y1 = cy - hy, cy + hy
        ring0: List[Tuple[float, float]] = []
        ring1: List[Tuple[float, float]] = []
        for s in range(segments):
            ang = 2.0 * math.pi * s / segments
            x = cx + radius * math.cos(ang)
            z = cz + radius * math.sin(ang)
            ring0.append((x, z))
            ring1.append((x, z))
        for s in range(segments):
            sn = (s + 1) % segments
            self.append_quad(
                (ring0[s][0], y0, ring0[s][1]),
                (ring0[sn][0], y0, ring0[sn][1]),
                (ring1[sn][0], y1, ring1[sn][1]),
                (ring1[s][0], y1, ring1[s][1]),
            )
        # Caps
        c_top = self.vertex_count()
        self.positions.extend((round(cx, 6), round(y1, 6), round(cz, 6)))
        self.normals.extend((0.0, 1.0, 0.0))
        self.uvs.extend((0.5, 0.5))
        base_top = self.vertex_count()
        for x, z in ring1:
            self.positions.extend((round(x, 6), round(y1, 6), round(z, 6)))
            self.normals.extend((0.0, 1.0, 0.0))
            self.uvs.extend((0.5, 0.5))
        for s in range(segments):
            sn = (s + 1) % segments
            self.indices.extend((c_top, base_top + sn, base_top + s))

        c_bot = self.vertex_count()
        self.positions.extend((round(cx, 6), round(y0, 6), round(cz, 6)))
        self.normals.extend((0.0, -1.0, 0.0))
        self.uvs.extend((0.5, 0.5))
        base_bot = self.vertex_count()
        for x, z in ring0:
            self.positions.extend((round(x, 6), round(y0, 6), round(z, 6)))
            self.normals.extend((0.0, -1.0, 0.0))
            self.uvs.extend((0.5, 0.5))
        for s in range(segments):
            sn = (s + 1) % segments
            self.indices.extend((c_bot, base_bot + s, base_bot + sn))


class TacticalModelBuilder:
    """Collects geometry partitioned strictly into the SKU's allowed slots."""

    def __init__(self, sku: str, allowed_slots: Sequence[str]) -> None:
        self.sku = sku
        self.allowed_slots = [s for s in ALLOWED_MATERIAL_SLOTS if s in allowed_slots]
        if not self.allowed_slots:
            raise ValueError(f"SKU `{sku}` has no allowed material slots")
        self.parts: Dict[str, MeshPart] = {s: MeshPart(s) for s in self.allowed_slots}

    def part(self, preferred_slot: str) -> MeshPart:
        if preferred_slot in self.parts:
            return self.parts[preferred_slot]
        # Deterministic fallback to first declared slot when a category builder
        # touches an optional detail slot not listed for that SKU.
        return self.parts[self.allowed_slots[0]]

    def ensure_all_slots_populated(self) -> None:
        """Ensure every declared required material slot has at least one primitive."""
        for idx, slot in enumerate(self.allowed_slots):
            if self.parts[slot].tri_count() == 0:
                self.parts[slot].append_box(0.0, 0.0, 0.0 + idx * 0.0005, 0.004, 0.004, 0.002)


def sapi_profile_xy(width: float, height: float) -> List[Tuple[float, float]]:
    """CCW shooter's-cut SAPI plate silhouette centered at (0, 0)."""
    hw = width * 0.5
    hh = height * 0.5
    chamfer_x = width * 0.20
    chamfer_y = height * 0.16
    bot_chamfer = width * 0.05
    return [
        (-hw + bot_chamfer, -hh),
        (hw - bot_chamfer, -hh),
        (hw, -hh + bot_chamfer),
        (hw, hh - chamfer_y),
        (hw - chamfer_x, hh),
        (-hw + chamfer_x, hh),
        (-hw, hh - chamfer_y),
        (-hw, -hh + bot_chamfer),
    ]


def chamfer_rect_xy(width: float, height: float, chamfer: float) -> List[Tuple[float, float]]:
    hw = width * 0.5
    hh = height * 0.5
    c = min(chamfer, hw * 0.4, hh * 0.4)
    return [
        (-hw + c, -hh),
        (hw - c, -hh),
        (hw, -hh + c),
        (hw, hh - c),
        (hw - c, hh),
        (-hw + c, hh),
        (-hw, hh - c),
        (-hw, -hh + c),
    ]


def add_pals_webbing_grid(
    part: MeshPart,
    cols: int,
    rows: int,
    cz: float,
    z_sign: float,
    y_center: float,
    strip_thickness: float = 0.003,
) -> None:
    """Add raised 1-inch PALS horizontal webbing strips + vertical bar tacks."""
    if cols <= 0 or rows <= 0:
        return
    col_pitch = 0.0381  # 1.5 in stitch spacing
    row_pitch = 0.0380  # 1.0 in webbing + channel spacing
    strip_w = cols * col_pitch
    strip_h = 0.0245
    z_pos = cz + z_sign * (strip_thickness * 0.5)
    y_top = y_center + (rows - 1) * row_pitch * 0.5

    for r in range(rows):
        ry = y_top - r * row_pitch
        part.append_box(0.0, ry, z_pos, strip_w, strip_h, strip_thickness)
        # Vertical bar-tack seam dividers per column
        for c in range(cols + 1):
            tx = -strip_w * 0.5 + c * col_pitch
            part.append_box(tx, ry, z_pos + z_sign * 0.0008, 0.0025, strip_h + 0.001, 0.0016)


def build_plate_carrier_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    cols = max(4, int(row.get("pals_columns") or 6))
    rows = max(4, int(row.get("pals_rows") or 6))
    zipper = (row.get("zipper_standard") or "NO_ZIPPER").strip()

    plate_w = 0.254  # Medium SAPI carrier width (m)
    plate_h = 0.324  # Medium SAPI carrier height (m)
    plate_d = 0.028  # Platebag + pad depth (m)
    z_front = 0.132
    z_rear = -0.132
    profile = sapi_profile_xy(plate_w, plate_h)

    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    # Front & rear beveled SAPI platebags
    fabric.append_extruded_polygon_z(profile, z_front, plate_d, bevel_inset=0.012, bevel_depth=0.006)
    fabric.append_extruded_polygon_z(profile, z_rear, plate_d, bevel_inset=0.012, bevel_depth=0.006)

    # Contoured shoulder straps + padded sleeves
    for side in (-1.0, 1.0):
        sx = side * 0.088
        fabric.append_box(sx, 0.184, 0.0, 0.056, 0.022, 0.260)
        webbing.append_box(sx, 0.196, 0.0, 0.038, 0.005, 0.240)
        # Shoulder D-ring / buckle triglide
        hw.append_box(sx, 0.178, 0.115, 0.044, 0.014, 0.022)
        hw.append_box(sx, 0.178, -0.115, 0.044, 0.014, 0.022)

    # Skeletal / solid cummerbund sides (left + right)
    for side in (-1.0, 1.0):
        cx = side * 0.158
        fabric.append_box(cx, -0.055, 0.0, 0.022, 0.128, 0.240)
        for r in range(3):
            wy = -0.095 + r * 0.040
            webbing.append_box(cx + side * 0.012, wy, 0.0, 0.004, 0.024, 0.228)
        # Cummerbund rear shock-cord / quick-release tab
        hw.append_box(cx + side * 0.006, -0.055, 0.112, 0.018, 0.090, 0.020)

    # Front admin Velcro loop field + lower placard Velcro flap
    velcro.append_box(0.0, 0.092, z_front + plate_d * 0.5 + 0.002, 0.152, 0.068, 0.003)
    velcro.append_box(0.0, -0.055, z_front + plate_d * 0.5 + 0.002, 0.224, 0.140, 0.003)
    # Rear IFF Velcro strip
    velcro.append_box(0.0, 0.105, z_rear - plate_d * 0.5 - 0.002, 0.150, 0.052, 0.003)

    # Raised PALS webbing strips on front & rear platebags
    add_pals_webbing_grid(webbing, cols, min(rows, 5), z_front + plate_d * 0.5 + 0.004, 1.0, -0.035)
    add_pals_webbing_grid(webbing, cols, rows, z_rear - plate_d * 0.5 - 0.004, -1.0, -0.025)

    # Upper chest SwiftClip QASM female buckles
    for side in (-1.0, 1.0):
        hw.append_box(side * 0.088, 0.062, z_front + plate_d * 0.5 + 0.006, 0.030, 0.036, 0.012)

    # Rear zipper rails if platform supports zip-on back panels
    if zipper != "NO_ZIPPER":
        for side in (-1.0, 1.0):
            hw.append_box(side * 0.110, -0.010, z_rear - plate_d * 0.5 - 0.004, 0.012, 0.250, 0.008)
            # Zipper slider tab
            hw.append_box(side * 0.110, 0.110, z_rear - plate_d * 0.5 - 0.008, 0.014, 0.020, 0.010)


def build_chest_rig_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    cols = max(4, int(row.get("pals_columns") or 4))
    rows = max(3, int(row.get("pals_rows") or 4))

    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    chassis_w, chassis_h, chassis_d = 0.242, 0.155, 0.052
    profile = chamfer_rect_xy(chassis_w, chassis_h, 0.014)
    fabric.append_extruded_polygon_z(profile, 0.0, chassis_d, bevel_inset=0.006, bevel_depth=0.004)

    # Interior elastic kangaroo pocket divider & side wings
    for side in (-1.0, 1.0):
        fabric.append_box(side * 0.145, -0.015, -0.004, 0.050, 0.110, 0.018)
        webbing.append_box(side * 0.145, 0.010, 0.006, 0.044, 0.024, 0.003)
        webbing.append_box(side * 0.145, -0.032, 0.006, 0.044, 0.024, 0.003)

    # Front Velcro loop field + rear hook flap
    velcro.append_box(0.0, 0.0, chassis_d * 0.5 + 0.002, 0.200, 0.110, 0.003)
    velcro.append_box(0.0, 0.0, -chassis_d * 0.5 - 0.002, 0.205, 0.115, 0.003)

    # Front PALS webbing slats
    add_pals_webbing_grid(webbing, cols, min(rows, 3), chassis_d * 0.5 + 0.004, 1.0, -0.010)

    # H-harness shoulder straps + waist strap + 4x ITW SwiftClip buckles
    for side in (-1.0, 1.0):
        webbing.append_box(side * 0.088, 0.130, -0.022, 0.032, 0.125, 0.006)
        hw.append_box(side * 0.088, 0.088, 0.018, 0.032, 0.036, 0.012)
        hw.append_box(side * 0.132, -0.020, 0.0, 0.022, 0.034, 0.012)


def build_belt_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    segments = 16
    rx, rz = 0.175, 0.130
    belt_h = 0.046
    for i in range(segments):
        a0 = 2.0 * math.pi * i / segments
        a1 = 2.0 * math.pi * (i + 1) / segments
        am = (a0 + a1) * 0.5
        if abs(math.sin(am)) < 0.22 and math.cos(am) > 0.0:
            # Leave front gap for Cobra buckle
            continue
        x0, z0 = rx * math.cos(a0), rz * math.sin(a0)
        x1, z1 = rx * math.cos(a1), rz * math.sin(a1)
        mx, mz = (x0 + x1) * 0.5, (z0 + z1) * 0.5
        seg_len = math.hypot(x1 - x0, z1 - z0)
        fabric.append_box(mx, 0.0, mz, seg_len * 0.96, belt_h, 0.010)
        webbing.append_box(mx, 0.011, mz + 0.006, seg_len * 0.90, 0.013, 0.003)
        webbing.append_box(mx, -0.011, mz + 0.006, seg_len * 0.90, 0.013, 0.003)
        velcro.append_box(mx, 0.0, mz - 0.006, seg_len * 0.92, belt_h * 0.85, 0.003)

    # AustriAlpin Cobra quick-release buckle at front (+Z)
    hw.append_box(0.0, 0.0, rz, 0.064, 0.052, 0.016)
    hw.append_box(-0.036, 0.018, rz + 0.006, 0.014, 0.014, 0.008)
    hw.append_box(-0.036, -0.018, rz + 0.006, 0.014, 0.014, 0.008)


def build_back_panel_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    cols = max(4, int(row.get("pals_columns") or 6))
    rows = max(4, int(row.get("pals_rows") or 6))

    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    # Main zip-on pack chassis
    body_profile = chamfer_rect_xy(0.236, 0.305, 0.016)
    fabric.append_extruded_polygon_z(body_profile, 0.0, 0.068, bevel_inset=0.010, bevel_depth=0.006)

    # Upper GP/banger pocket & lower dump/hydration pocket (tiered tactical silhouette)
    upper_profile = chamfer_rect_xy(0.200, 0.120, 0.012)
    fabric.append_extruded_polygon_z(
        upper_profile, 0.044, 0.032, bevel_inset=0.006, bevel_depth=0.004, offset_xy=(0.0, 0.072)
    )
    lower_profile = chamfer_rect_xy(0.204, 0.132, 0.012)
    fabric.append_extruded_polygon_z(
        lower_profile, 0.046, 0.036, bevel_inset=0.006, bevel_depth=0.004, offset_xy=(0.0, -0.072)
    )

    # PALS webbing slats across face
    add_pals_webbing_grid(webbing, min(cols, 5), min(rows, 4), 0.064, 1.0, 0.0)

    # Top IFF Velcro loop field
    velcro.append_box(0.0, 0.095, 0.061, 0.145, 0.044, 0.003)

    # Twin YKK #10 zipper rails on mounting back face (-Z) + pocket zipper pulls
    for side in (-1.0, 1.0):
        hw.append_box(side * 0.110, 0.0, -0.036, 0.012, 0.285, 0.008)
        hw.append_box(side * 0.072, 0.128, 0.056, 0.012, 0.018, 0.008)
    # Retention shock-cord toggle / buckle
    hw.append_box(0.0, -0.002, 0.066, 0.032, 0.022, 0.010)


def build_adapter_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    hw = builder.part("hardware_polymer")
    webbing = builder.part("webbing")

    # Slotted Tegris/CURV rigid adapter bridge plate
    plate = chamfer_rect_xy(0.185, 0.092, 0.008)
    hw.append_extruded_polygon_z(plate, 0.0, 0.006, bevel_inset=0.002, bevel_depth=0.001)

    # Three vertical KTAR/AVP strap bridges + QASM SwiftClip buckle receivers
    for sx in (-0.065, 0.0, 0.065):
        webbing.append_box(sx, 0.0, 0.005, 0.025, 0.110, 0.004)
        webbing.append_box(sx, 0.0, -0.005, 0.025, 0.095, 0.004)
    for side in (-1.0, 1.0):
        hw.append_box(side * 0.065, 0.054, 0.006, 0.028, 0.030, 0.012)


def build_pouch_or_placard_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    category = row.get("category", "pouch")
    cols = max(1, int(row.get("pals_columns") or 2))
    rows = max(1, int(row.get("pals_rows") or 2))
    empties = split_list(row.get("required_empties"))
    mag_count = sum(1 for e in empties if e.startswith("sock_mag_"))

    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    if category == "placard":
        cell_count = max(2, mag_count or cols)
        width = max(0.165, cell_count * 0.074)
        height = max(0.125, rows * 0.044)
        depth = 0.046
    else:
        cell_count = max(1, min(cols, 3))
        width = max(0.052, cols * 0.044)
        height = max(0.095, rows * 0.048)
        depth = 0.042

    # Base gusseted chassis
    chassis = chamfer_rect_xy(width, height, 0.008)
    fabric.append_extruded_polygon_z(chassis, 0.0, depth * 0.70, bevel_inset=0.004, bevel_depth=0.003)

    # Distinct sculpted magazine cells along X
    cell_gap = 0.005
    cell_w = (width - cell_gap * (cell_count + 1)) / cell_count
    for i in range(cell_count):
        cx = -width * 0.5 + cell_gap + cell_w * 0.5 + i * (cell_w + cell_gap)
        cell_profile = chamfer_rect_xy(cell_w, height * 0.90, 0.005)
        fabric.append_extruded_polygon_z(
            cell_profile,
            depth * 0.22,
            depth * 0.52,
            bevel_inset=0.003,
            bevel_depth=0.002,
            offset_xy=(cx, -height * 0.02),
        )
        # KYWI polymer kydex wedge / retention lip protruding slightly at top
        hw.append_box(cx, height * 0.44, depth * 0.20, cell_w * 0.84, 0.012, depth * 0.44)

    # Front raised PALS webbing slats & Velcro backing
    add_pals_webbing_grid(webbing, max(1, cols), min(rows, 3), depth * 0.50, 1.0, -height * 0.06)
    velcro.append_box(0.0, 0.0, -depth * 0.37, width * 0.86, height * 0.78, 0.003)

    if category == "placard":
        # Upper SwiftClip male/female placard mounting buckles
        for side in (-1.0, 1.0):
            hw.append_box(side * (width * 0.36), height * 0.56, -0.004, 0.028, 0.030, 0.010)
            webbing.append_box(side * (width * 0.36), height * 0.46, -0.004, 0.025, 0.028, 0.004)
    else:
        # Rear vertical MALICE/MOLLE PALS weave straps
        for i in range(max(1, min(cols, 3))):
            sx = 0.0 if cols == 1 else (-width * 0.28 + i * (width * 0.56 / max(1, min(cols, 3) - 1)))
            webbing.append_box(sx, 0.0, -depth * 0.39, 0.024, height * 0.92, 0.004)


def build_pack_suas_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    # Outer Cordura shell + rigid CURV frame + recessed sUAS bay
    shell = chamfer_rect_xy(0.240, 0.320, 0.016)
    fabric.append_extruded_polygon_z(shell, -0.010, 0.075, bevel_inset=0.008, bevel_depth=0.005)
    hw.append_box(0.0, 0.0, 0.030, 0.228, 0.305, 0.012)
    add_pals_webbing_grid(webbing, 4, 4, 0.038, 1.0, 0.0)
    velcro.append_box(0.0, 0.09, 0.039, 0.140, 0.050, 0.003)


def build_suas_payload_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    hw = builder.part("hardware_polymer")
    elec = builder.part("non_nir_electronics")
    kind = (row.get("kind") or "").lower()
    sku = (row.get("sku") or "").lower()

    if "gcs" in sku or "controller" in kind:
        # Twin-stick ruggedized Ground Control Station + recessed display
        hw.append_extruded_polygon_z(chamfer_rect_xy(0.185, 0.105, 0.010), 0.0, 0.024, 0.004, 0.003)
        elec.append_box(0.0, 0.004, 0.014, 0.120, 0.068, 0.004)
        for side in (-1.0, 1.0):
            elec.append_cylinder_y(side * 0.072, -0.008, 0.018, 0.008, 0.016, 10)
            elec.append_cylinder_y(side * 0.055, 0.078, 0.0, 0.004, 0.065, 8)
    else:
        # 5-inch foldable tactical quadcopter silhouette
        hw.append_extruded_polygon_z(chamfer_rect_xy(0.068, 0.036, 0.006), 0.0, 0.155, 0.003, 0.002)
        for sx in (-1.0, 1.0):
            for sz in (-1.0, 1.0):
                hw.append_box(sx * 0.072, 0.0, sz * 0.072, 0.095, 0.008, 0.014)
                elec.append_cylinder_y(sx * 0.115, 0.010, sz * 0.115, 0.014, 0.018, 10)
        elec.append_box(0.0, 0.004, 0.082, 0.028, 0.024, 0.016)


def build_accessory_wrap_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    fabric = builder.part("fabric_main")
    velcro = builder.part("velcro")
    webbing = builder.part("webbing")

    shroud = chamfer_rect_xy(0.096, 0.128, 0.008)
    fabric.append_extruded_polygon_z(shroud, 0.0, 0.048, bevel_inset=0.004, bevel_depth=0.003)
    velcro.append_box(0.0, 0.0, -0.025, 0.082, 0.105, 0.003)
    webbing.append_box(0.0, 0.020, 0.026, 0.092, 0.018, 0.003)
    webbing.append_box(0.0, -0.020, 0.026, 0.092, 0.018, 0.003)


def empty_translation_for(category: str, empty_name: str, row: dict) -> Tuple[float, float, float]:
    """Return surface-accurate [x, y, z] translation (meters, Y-up, +Z forward)."""
    if category in ("plate_carrier", "carrier"):
        mapping = {
            "zone_mount": (0.0, 0.0, 0.0),
            "zone_front": (0.0, -0.035, 0.150),
            "zone_rear": (0.0, -0.025, -0.150),
            "zone_cummerbund_left": (0.172, -0.055, 0.0),
            "zone_cummerbund_right": (-0.172, -0.055, 0.0),
            "sock_placard": (0.0, -0.055, 0.150),
            "sock_back_panel": (0.0, 0.0, -0.150),
            "port_zipper_front": (0.0, 0.062, 0.152),
            "port_zipper_rear": (0.0, 0.0, -0.150),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category == "chest_rig":
        mapping = {
            "zone_mount": (0.0, 0.0, 0.0),
            "zone_front": (0.0, -0.010, 0.032),
            "zone_harness": (0.0, 0.110, -0.024),
            "sock_placard": (0.0, 0.0, 0.028),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category in ("belt", "battle_belt"):
        mapping = {
            "zone_mount": (0.0, 0.0, 0.0),
            "zone_front": (0.0, 0.0, 0.138),
            "zone_rear": (0.0, 0.0, -0.138),
            "zone_left": (0.180, 0.0, 0.0),
            "zone_right": (-0.180, 0.0, 0.0),
            "sock_holster": (-0.182, 0.0, 0.040),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category == "back_panel":
        mapping = {
            "zone_mount": (0.0, 0.0, -0.036),
            "sock_mount": (0.0, 0.0, 0.068),
            "port_zipper_mount": (0.0, 0.0, -0.038),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category == "adapter":
        mapping = {
            "zone_mount": (0.0, 0.0, -0.005),
            "sock_mount": (0.0, 0.0, 0.008),
            "port_interface": (0.0, 0.054, 0.008),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category == "placard":
        mapping = {
            "zone_mount": (0.0, 0.0, -0.018),
            "sock_mag_1": (-0.074, 0.040, 0.010),
            "sock_mag_2": (0.0, 0.040, 0.010),
            "sock_mag_3": (0.074, 0.040, 0.010),
            "port_zipper_mount": (0.0, 0.070, -0.006),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category in ("pouch", "holster", "radio"):
        rows = max(1, int(row.get("pals_rows") or 2))
        height = max(0.095, rows * 0.048)
        mapping = {
            "zone_mount": (0.0, 0.0, -0.017),
            "sock_mount": (0.0, height * 0.40, 0.010),
            "port_pals_weave": (0.0, 0.0, -0.018),
        }
        if empty_name in mapping:
            return mapping[empty_name]

    # Deterministic prefix fallback for any future CSV empties
    if empty_name.startswith("zone_"):
        return (0.0, 0.0, 0.025)
    if empty_name.startswith("sock_"):
        return (0.0, 0.030, 0.020)
    if empty_name.startswith("port_"):
        return (0.0, 0.0, -0.020)
    return (0.0, 0.0, 0.0)


def pack_chunk(chunk_type: bytes, payload: bytes) -> bytes:
    pad = (-len(payload)) % 4
    if pad:
        payload = payload + (b" " if chunk_type == b"JSON" else b"\x00") * pad
    return struct.pack("<I", len(payload)) + chunk_type + payload


def encode_glb(builder: TacticalModelBuilder, row: dict, empties: Sequence[str]) -> Tuple[bytes, int]:
    """Serialize `TacticalModelBuilder` + Empty nodes into a valid glTF 2.0 GLB."""
    builder.ensure_all_slots_populated()

    # Materials in exact declared slot order
    materials_json: List[dict] = []
    slot_to_mat_idx: Dict[str, int] = {}
    for slot in builder.allowed_slots:
        slot_to_mat_idx[slot] = len(materials_json)
        materials_json.append(
            {
                "name": slot,
                "pbrMetallicRoughness": dict(MATERIAL_PBR_DEFAULTS[slot]),
            }
        )

    # Pack binary buffer across primitives (POSITION, NORMAL, TEXCOORD_0, INDICES)
    bin_chunks: List[bytes] = []
    buffer_views: List[dict] = []
    accessors: List[dict] = []
    primitives: List[dict] = []
    byte_offset = 0
    total_tris = 0

    for slot in builder.allowed_slots:
        part = builder.parts[slot]
        if part.tri_count() == 0:
            continue
        total_tris += part.tri_count()
        num_verts = part.vertex_count()

        pos_bytes = struct.pack("<" + "f" * len(part.positions), *part.positions)
        norm_bytes = struct.pack("<" + "f" * len(part.normals), *part.normals)
        uv_bytes = struct.pack("<" + "f" * len(part.uvs), *part.uvs)
        idx_bytes = struct.pack("<" + "H" * len(part.indices), *part.indices)

        # Pad index buffer to 4-byte boundary so next float bufferView stays aligned.
        idx_pad = (-len(idx_bytes)) % 4
        idx_bytes_padded = idx_bytes + (b"\x00" * idx_pad)

        # POSITION
        bv_pos = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": byte_offset, "byteLength": len(pos_bytes), "target": 34962}
        )
        byte_offset += len(pos_bytes)
        acc_pos = len(accessors)
        xs, ys, zs = part.positions[0::3], part.positions[1::3], part.positions[2::3]
        accessors.append(
            {
                "bufferView": bv_pos,
                "byteOffset": 0,
                "componentType": 5126,
                "count": num_verts,
                "type": "VEC3",
                "min": [min(xs), min(ys), min(zs)],
                "max": [max(xs), max(ys), max(zs)],
            }
        )

        # NORMAL
        bv_norm = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": byte_offset, "byteLength": len(norm_bytes), "target": 34962}
        )
        byte_offset += len(norm_bytes)
        acc_norm = len(accessors)
        accessors.append(
            {
                "bufferView": bv_norm,
                "byteOffset": 0,
                "componentType": 5126,
                "count": num_verts,
                "type": "VEC3",
            }
        )

        # TEXCOORD_0
        bv_uv = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": byte_offset, "byteLength": len(uv_bytes), "target": 34962}
        )
        byte_offset += len(uv_bytes)
        acc_uv = len(accessors)
        accessors.append(
            {
                "bufferView": bv_uv,
                "byteOffset": 0,
                "componentType": 5126,
                "count": num_verts,
                "type": "VEC2",
            }
        )

        # INDICES
        bv_idx = len(buffer_views)
        buffer_views.append(
            {"buffer": 0, "byteOffset": byte_offset, "byteLength": len(idx_bytes), "target": 34963}
        )
        byte_offset += len(idx_bytes_padded)
        acc_idx = len(accessors)
        accessors.append(
            {
                "bufferView": bv_idx,
                "byteOffset": 0,
                "componentType": 5123,
                "count": len(part.indices),
                "type": "SCALAR",
            }
        )

        bin_chunks.extend((pos_bytes, norm_bytes, uv_bytes, idx_bytes_padded))
        primitives.append(
            {
                "attributes": {
                    "POSITION": acc_pos,
                    "NORMAL": acc_norm,
                    "TEXCOORD_0": acc_uv,
                },
                "indices": acc_idx,
                "material": slot_to_mat_idx[slot],
                "mode": 4,
            }
        )

    bin_data = b"".join(bin_chunks)
    category = row["category"]

    # Root mesh node + child Empty nodes (or sibling root nodes; parented under root mesh keeps hierarchy clean).
    empty_nodes: List[dict] = []
    for empty_name in empties:
        tx, ty, tz = empty_translation_for(category, empty_name, row)
        empty_nodes.append(
            {
                "name": empty_name,
                "translation": [round(tx, 6), round(ty, 6), round(tz, 6)],
            }
        )

    root_node: dict = {
        "name": builder.sku,
        "mesh": 0,
    }
    if empty_nodes:
        root_node["children"] = list(range(1, 1 + len(empty_nodes)))

    nodes = [root_node, *empty_nodes]
    gltf_doc = {
        "asset": {
            "version": "2.0",
            "generator": "scripts/build_seed_glbs.py",
        },
        "scene": 0,
        "scenes": [{"name": "Spec05SeedScene", "nodes": [0]}],
        "nodes": nodes,
        "materials": materials_json,
        "meshes": [{"name": f"{builder.sku}_mesh", "primitives": primitives}],
        "buffers": [{"byteLength": len(bin_data)}],
        "bufferViews": buffer_views,
        "accessors": accessors,
    }

    json_bytes = json.dumps(gltf_doc, separators=(",", ":")).encode("utf-8")
    chunks = pack_chunk(b"JSON", json_bytes) + pack_chunk(b"BIN\x00", bin_data)
    header = b"glTF" + struct.pack("<II", 2, 12 + len(chunks))
    return header + chunks, total_tris


def generate_sku_glb(row: dict, manifest: Optional[dict]) -> Tuple[Path, int, int]:
    sku = row["sku"].strip()
    category = row["category"].strip()

    glb_rel = (manifest or {}).get("glb_path") or row.get("glb_path") or ""
    if not glb_rel.strip():
        raise ValueError(f"render_ready=TRUE SKU `{sku}` has empty glb_path")

    empties = split_list((manifest or {}).get("required_empties")) or split_list(
        row.get("required_empties")
    )
    slots = split_list((manifest or {}).get("required_material_slots")) or split_list(
        row.get("required_material_slots")
    )

    builder = TacticalModelBuilder(sku, slots)

    if category in ("plate_carrier", "carrier"):
        build_plate_carrier_geometry(builder, row)
    elif category == "chest_rig":
        build_chest_rig_geometry(builder, row)
    elif category in ("belt", "battle_belt"):
        build_belt_geometry(builder, row)
    elif category == "back_panel":
        build_back_panel_geometry(builder, row)
    elif category == "adapter":
        build_adapter_geometry(builder, row)
    elif category in ("placard", "pouch", "holster", "radio"):
        build_pouch_or_placard_geometry(builder, row)
    elif category == "pack":
        build_pack_suas_geometry(builder, row)
    elif category == "payload":
        build_suas_payload_geometry(builder, row)
    elif category == "accessory":
        build_accessory_wrap_geometry(builder, row)
    else:
        raise ValueError(f"Unsupported category `{category}` for SKU `{sku}`")

    glb_bytes, total_tris = encode_glb(builder, row, empties)
    budget = tri_budget_for_category(category)
    if budget is not None:
        for slot, part in builder.parts.items():
            if part.tri_count() > budget:
                raise ValueError(
                    f"{sku} slot `{slot}` exceeded tri budget: {part.tri_count()} > {budget}"
                )
        if total_tris > budget:
            raise ValueError(f"{sku} total tris exceeded budget: {total_tris} > {budget}")

    out_path = REPO_ROOT / glb_rel.strip()
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_bytes(glb_bytes)
    return out_path, len(glb_bytes), total_tris


def main() -> None:
    if not CATALOG_CSV.is_file():
        raise SystemExit(f"Missing SSOT file: {CATALOG_CSV}")

    with CATALOG_CSV.open(newline="", encoding="utf-8") as f:
        sku_rows = list(csv.DictReader(f))

    manifests: Dict[str, dict] = {}
    if MANIFEST_CSV.is_file():
        with MANIFEST_CSV.open(newline="", encoding="utf-8") as f:
            for m in csv.DictReader(f):
                manifests[m["sku"].strip()] = m

    generated = 0
    for row in sku_rows:
        if row.get("render_ready", "").strip().upper() != "TRUE":
            continue
        sku = row["sku"].strip()
        out_path, byte_len, tris = generate_sku_glb(row, manifests.get(sku))
        generated += 1
        rel = out_path.relative_to(REPO_ROOT)
        print(f"[{generated:02d}] {sku:32s} -> {rel} ({byte_len:6d} B, {tris:4d} tris)")

    print(f"Generated {generated} Spec 05 seed .glb files from SSOT CSVs.")


if __name__ == "__main__":
    main()
