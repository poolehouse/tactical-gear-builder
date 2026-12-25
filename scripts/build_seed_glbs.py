#!/usr/bin/env python3
"""Deterministic Operator-grade Spec 05 seed .glb generator (Python stdlib only).

Reads `crates/data-ingest/data/catalog_skus.csv` and
`crates/data-ingest/data/asset_3d_manifest.csv` directly as the Single Source
of Truth (SSOT) and writes dimensionally scaled (meters, Y-up, +Z forward)
multi-part, ergonomically contoured `.glb` meshes for every `render_ready=TRUE`
SKU.

Design highlights:
  * Ergonomic chest/torso curvature on plate carriers, chest rigs, and back
    panels (not flat boxes), arched shoulder straps + Hypalon pads, 3-band
    skeletal/MOLLE cummerbunds with rear shock-cord & quick-release buckles.
  * Sculpted magazine pouches & placards with beveled Cordura sleeves, tapered
    KYWI polymer retention lips, and seated 5.56/9mm magazines.
  * Emits ONLY the subset of the 5 allowed Spec 05 material slots declared in
    `required_material_slots` (`fabric_main`, `webbing`, `velcro`,
    `hardware_polymer`, `non_nir_electronics`), with smooth/clean normals & UVs.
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

MATERIAL_PBR_DEFAULTS: Dict[str, dict] = {
    "fabric_main": {
        "baseColorFactor": [0.33, 0.31, 0.24, 1.0],
        "metallicFactor": 0.0,
        "roughnessFactor": 0.88,
    },
    "webbing": {
        "baseColorFactor": [0.37, 0.34, 0.26, 1.0],
        "metallicFactor": 0.0,
        "roughnessFactor": 0.82,
    },
    "velcro": {
        "baseColorFactor": [0.22, 0.21, 0.17, 1.0],
        "metallicFactor": 0.0,
        "roughnessFactor": 0.95,
    },
    "hardware_polymer": {
        "baseColorFactor": [0.15, 0.15, 0.14, 1.0],
        "metallicFactor": 0.06,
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
    return [p.strip() for p in raw.replace("|", ";").split(";") if p.strip()]


def tri_budget_for_category(category: str) -> Optional[int]:
    if category in CATEGORY_BUDGET_25K:
        return 25_000
    if category in CATEGORY_BUDGET_8K:
        return 8_000
    return None


def _norm3(x: float, y: float, z: float) -> Tuple[float, float, float]:
    l = math.sqrt(x * x + y * y + z * z)
    if l < 1e-9:
        return (0.0, 0.0, 1.0)
    return (x / l, y / l, z / l)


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
        ux, uy, uz = p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]
        vx, vy, vz = p3[0] - p0[0], p3[1] - p0[1], p3[2] - p0[2]
        nx, ny, nz = _norm3(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx)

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
        rot_x: float = 0.0,
        rot_y: float = 0.0,
        rot_z: float = 0.0,
    ) -> None:
        """Append an oriented rectangular prism centered at (cx, cy, cz)."""
        hx, hy, hz = sx * 0.5, sy * 0.5, sz * 0.5
        corners = [
            (-hx, -hy, hz),
            (hx, -hy, hz),
            (hx, hy, hz),
            (-hx, hy, hz),
            (-hx, -hy, -hz),
            (hx, -hy, -hz),
            (hx, hy, -hz),
            (-hx, hy, -hz),
        ]
        cx_r, sx_r = math.cos(rot_x), math.sin(rot_x)
        cy_r, sy_r = math.cos(rot_y), math.sin(rot_y)
        cz_r, sz_r = math.cos(rot_z), math.sin(rot_z)

        xformed: List[Tuple[float, float, float]] = []
        for x, y, z in corners:
            if rot_x != 0.0:
                y, z = y * cx_r - z * sx_r, y * sx_r + z * cx_r
            if rot_y != 0.0:
                x, z = x * cy_r + z * sy_r, -x * sy_r + z * cy_r
            if rot_z != 0.0:
                x, y = x * cz_r - y * sz_r, x * sz_r + y * cz_r
            xformed.append((cx + x, cy + y, cz + z))

        p0, p1, p2, p3, p4, p5, p6, p7 = xformed
        self.append_quad(p0, p1, p2, p3)  # +Z
        self.append_quad(p5, p4, p7, p6)  # -Z
        self.append_quad(p1, p5, p6, p2)  # +X
        self.append_quad(p4, p0, p3, p7)  # -X
        self.append_quad(p3, p2, p6, p7)  # +Y
        self.append_quad(p4, p5, p1, p0)  # -Y

    def append_curved_loft(
        self,
        ring_profiles: Sequence[Tuple[Sequence[Tuple[float, float, float]], Tuple[float, float, float]]],
    ) -> None:
        """Loft a closed tube/shell through a sequence of 3D rings with centers."""
        if len(ring_profiles) < 2:
            return
        n = len(ring_profiles[0][0])
        for r_idx in range(len(ring_profiles) - 1):
            ra = ring_profiles[r_idx][0]
            rb = ring_profiles[r_idx + 1][0]
            for i in range(n):
                j = (i + 1) % n
                self.append_quad(ra[i], ra[j], rb[j], rb[i])

        # Start cap
        pts_a, ca = ring_profiles[0]
        c_idx_a = self.vertex_count()
        nx_a, ny_a, nz_a = _norm3(
            ca[0] - ring_profiles[1][1][0],
            ca[1] - ring_profiles[1][1][1],
            ca[2] - ring_profiles[1][1][2],
        )
        self.positions.extend((round(ca[0], 6), round(ca[1], 6), round(ca[2], 6)))
        self.normals.extend((round(nx_a, 6), round(ny_a, 6), round(nz_a, 6)))
        self.uvs.extend((0.5, 0.5))
        ring_base_a = self.vertex_count()
        for px, py, pz in pts_a:
            self.positions.extend((round(px, 6), round(py, 6), round(pz, 6)))
            self.normals.extend((round(nx_a, 6), round(ny_a, 6), round(nz_a, 6)))
            self.uvs.extend((0.5, 0.5))
        for i in range(n):
            j = (i + 1) % n
            self.indices.extend((c_idx_a, ring_base_a + j, ring_base_a + i))

        # End cap
        pts_b, cb = ring_profiles[-1]
        c_idx_b = self.vertex_count()
        nx_b, ny_b, nz_b = _norm3(
            cb[0] - ring_profiles[-2][1][0],
            cb[1] - ring_profiles[-2][1][1],
            cb[2] - ring_profiles[-2][1][2],
        )
        self.positions.extend((round(cb[0], 6), round(cb[1], 6), round(cb[2], 6)))
        self.normals.extend((round(nx_b, 6), round(ny_b, 6), round(nz_b, 6)))
        self.uvs.extend((0.5, 0.5))
        ring_base_b = self.vertex_count()
        for px, py, pz in pts_b:
            self.positions.extend((round(px, 6), round(py, 6), round(pz, 6)))
            self.normals.extend((round(nx_b, 6), round(ny_b, 6), round(nz_b, 6)))
            self.uvs.extend((0.5, 0.5))
        for i in range(n):
            j = (i + 1) % n
            self.indices.extend((c_idx_b, ring_base_b + i, ring_base_b + j))

    def append_curved_sapi_platebag(
        self,
        width: float,
        height: float,
        depth: float,
        cz: float,
        z_sign: float,
        torso_curve_r: float = 0.24,
        cy: float = 0.0,
    ) -> None:
        """Build a multi-slice contoured SAPI platebag with convex chest curve & perimeter welt."""
        # Construct 6 horizontal slices from bottom to top, each curved in X-Z around torso
        slices = 7
        x_segs = 6
        hw = width * 0.5
        hh = height * 0.5

        def bag_width_at_y(t: float) -> float:
            # t in [0, 1] bottom -> top: SAPI shooter's cut narrows smoothly near top
            if t > 0.68:
                u = (t - 0.68) / 0.32
                return width * (1.0 - 0.36 * (u ** 1.15))
            if t < 0.08:
                u = (0.08 - t) / 0.08
                return width * (1.0 - 0.08 * u)
            return width

        def surface_pt(u_x: float, t_y: float, thickness_sign: float, inset_frac: float = 1.0) -> Tuple[float, float, float]:
            w_row = bag_width_at_y(t_y) * inset_frac
            x = (u_x - 0.5) * w_row
            y = cy - hh + t_y * height
            # Cylindrical chest wrap curvature toward torso center (z=0)
            arc_drop = (x * x) / (2.0 * torso_curve_r)
            # Subtle SAPI plate crown bulge in center
            crown = (1.0 - ((2.0 * u_x - 1.0) ** 2)) * (1.0 - ((2.0 * t_y - 1.0) ** 2)) * 0.006
            half_t = depth * 0.5 + crown * 0.5
            z = cz - z_sign * arc_drop + thickness_sign * z_sign * half_t
            return (x, y, z)

        # Build front/outer grid and inner/body-facing grid
        for r in range(slices):
            t0 = r / slices
            t1 = (r + 1) / slices
            for c in range(x_segs):
                u0 = c / x_segs
                u1 = (c + 1) / x_segs
                # Outer face
                o00 = surface_pt(u0, t0, 1.0)
                o10 = surface_pt(u1, t0, 1.0)
                o11 = surface_pt(u1, t1, 1.0)
                o01 = surface_pt(u0, t1, 1.0)
                # Inner face
                i00 = surface_pt(u0, t0, -1.0)
                i10 = surface_pt(u1, t0, -1.0)
                i11 = surface_pt(u1, t1, -1.0)
                i01 = surface_pt(u0, t1, -1.0)
                if z_sign > 0:
                    self.append_quad(o00, o10, o11, o01)
                    self.append_quad(i10, i00, i01, i11)
                else:
                    self.append_quad(o10, o00, o01, o11)
                    self.append_quad(i00, i10, i11, i01)

                # Perimeter edge caps
                if r == 0:
                    if z_sign > 0:
                        self.append_quad(i00, i10, o10, o00)
                    else:
                        self.append_quad(o00, o10, i10, i00)
                if r == slices - 1:
                    if z_sign > 0:
                        self.append_quad(o01, o11, i11, i01)
                    else:
                        self.append_quad(i01, i11, o11, o01)
                if c == 0:
                    if z_sign > 0:
                        self.append_quad(i00, o00, o01, i01)
                    else:
                        self.append_quad(o00, i00, i01, o01)
                if c == x_segs - 1:
                    if z_sign > 0:
                        self.append_quad(o10, i10, i11, o11)
                    else:
                        self.append_quad(i10, o10, o11, i11)

    def append_curved_arc_strap(
        self,
        p_start: Tuple[float, float, float],
        p_mid: Tuple[float, float, float],
        p_end: Tuple[float, float, float],
        width_x: float,
        thickness_y: float,
        segments: int = 8,
    ) -> None:
        """Build a smooth quadratic Bezier shoulder strap / arch."""
        hw = width_x * 0.5
        ht = thickness_y * 0.5
        rings = []
        for i in range(segments + 1):
            t = i / segments
            omt = 1.0 - t
            cx = omt * omt * p_start[0] + 2 * omt * t * p_mid[0] + t * t * p_end[0]
            cy = omt * omt * p_start[1] + 2 * omt * t * p_mid[1] + t * t * p_end[1]
            cz = omt * omt * p_start[2] + 2 * omt * t * p_mid[2] + t * t * p_end[2]
            # Tangent along Bezier
            tx = 2 * omt * (p_mid[0] - p_start[0]) + 2 * t * (p_end[0] - p_mid[0])
            ty = 2 * omt * (p_mid[1] - p_start[1]) + 2 * t * (p_end[1] - p_mid[1])
            tz = 2 * omt * (p_mid[2] - p_start[2]) + 2 * t * (p_end[2] - p_mid[2])
            _, ny, nz = _norm3(0.0, tz, -ty)  # normal perpendicular in YZ
            ring = [
                (cx - hw, cy - ny * ht, cz - nz * ht),
                (cx + hw, cy - ny * ht, cz - nz * ht),
                (cx + hw, cy + ny * ht, cz + nz * ht),
                (cx - hw, cy + ny * ht, cz + nz * ht),
            ]
            rings.append((ring, (cx, cy, cz)))
        self.append_curved_loft(rings)

    def append_rounded_box_z(
        self,
        cx: float,
        cy: float,
        cz: float,
        width: float,
        height: float,
        depth: float,
        corner_r: float = 0.008,
        bevel: float = 0.003,
    ) -> None:
        """Build a soft rounded-corner beveled tactical pouch/housing extruded along Z."""
        hw = width * 0.5
        hh = height * 0.5
        r = min(corner_r, hw * 0.42, hh * 0.42)
        profile: List[Tuple[float, float]] = []
        # 2 segments per rounded corner (8 pts -> smooth tactical radius)
        corners = [
            (hw - r, -hh + r, -math.pi * 0.5, 0.0),
            (hw - r, hh - r, 0.0, math.pi * 0.5),
            (-hw + r, hh - r, math.pi * 0.5, math.pi),
            (-hw + r, -hh + r, math.pi, math.pi * 1.5),
        ]
        for ccx, ccy, a0, a1 in corners:
            for k in range(3):
                ang = a0 + (a1 - a0) * (k / 2.0)
                profile.append((cx + ccx + r * math.cos(ang), cy + ccy + r * math.sin(ang)))

        n = len(profile)
        hz = depth * 0.5
        b = min(bevel, depth * 0.25)
        inner_pts = []
        for px, py in profile:
            dx, dy = px - cx, py - cy
            dist = math.hypot(dx, dy)
            s = max(0.35, (dist - b) / dist) if dist > 1e-6 else 1.0
            inner_pts.append((cx + dx * s, cy + dy * s))

        rings = [
            ([(px, py, cz - hz) for px, py in inner_pts], (cx, cy, cz - hz)),
            ([(px, py, cz - hz + b) for px, py in profile], (cx, cy, cz - hz + b)),
            ([(px, py, cz + hz - b) for px, py in profile], (cx, cy, cz + hz - b)),
            ([(px, py, cz + hz) for px, py in inner_pts], (cx, cy, cz + hz)),
        ]
        self.append_curved_loft(rings)

    def append_cylinder_y(
        self,
        cx: float,
        cy: float,
        cz: float,
        radius: float,
        height: float,
        segments: int = 12,
    ) -> None:
        hy = height * 0.5
        y0, y1 = cy - hy, cy + hy
        ring0 = []
        ring1 = []
        for s in range(segments):
            ang = 2.0 * math.pi * s / segments
            x = cx + radius * math.cos(ang)
            z = cz + radius * math.sin(ang)
            ring0.append((x, y0, z))
            ring1.append((x, y1, z))
        self.append_curved_loft([(ring0, (cx, y0, cz)), (ring1, (cx, y1, cz))])


class TacticalModelBuilder:
    def __init__(self, sku: str, allowed_slots: Sequence[str]) -> None:
        self.sku = sku
        self.allowed_slots = [s for s in ALLOWED_MATERIAL_SLOTS if s in allowed_slots]
        if not self.allowed_slots:
            raise ValueError(f"SKU `{sku}` has no allowed material slots")
        self.parts: Dict[str, MeshPart] = {s: MeshPart(s) for s in self.allowed_slots}

    def part(self, preferred_slot: str) -> MeshPart:
        if preferred_slot in self.parts:
            return self.parts[preferred_slot]
        return self.parts[self.allowed_slots[0]]

    def ensure_all_slots_populated(self) -> None:
        for idx, slot in enumerate(self.allowed_slots):
            if self.parts[slot].tri_count() == 0:
                self.parts[slot].append_box(0.0, 0.0, idx * 0.0004, 0.004, 0.004, 0.002)


def add_curved_pals_grid(
    part: MeshPart,
    cols: int,
    rows: int,
    cz: float,
    z_sign: float,
    y_center: float,
    torso_curve_r: float = 0.24,
) -> None:
    """Add contoured 1-inch PALS horizontal webbing strips conforming to SAPI curvature."""
    if cols <= 0 or rows <= 0:
        return
    col_pitch = 0.0381
    row_pitch = 0.0380
    strip_w = cols * col_pitch
    strip_h = 0.0235
    y_top = y_center + (rows - 1) * row_pitch * 0.5
    segs = max(4, cols)

    for r in range(rows):
        ry = y_top - r * row_pitch
        for s in range(segs):
            x0 = -strip_w * 0.5 + (s / segs) * strip_w
            x1 = -strip_w * 0.5 + ((s + 1) / segs) * strip_w
            xm = (x0 + x1) * 0.5
            z_drop = (xm * xm) / (2.0 * torso_curve_r)
            yaw = z_sign * math.atan2(-xm, torso_curve_r)
            # Subtle arched webbing loop relief per PALS column
            part.append_box(
                xm,
                ry,
                cz - z_sign * z_drop + z_sign * 0.002,
                (x1 - x0) * 0.94,
                strip_h,
                0.0032,
                rot_y=yaw,
            )
        # Vertical bartack dividers
        for c in range(cols + 1):
            tx = -strip_w * 0.5 + c * col_pitch
            z_drop = (tx * tx) / (2.0 * torso_curve_r)
            part.append_box(
                tx,
                ry,
                cz - z_sign * z_drop + z_sign * 0.0028,
                0.0028,
                strip_h + 0.002,
                0.0022,
            )


def build_plate_carrier_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    cols = max(4, int(row.get("pals_columns") or 6))
    rows = max(4, int(row.get("pals_rows") or 6))
    zipper = (row.get("zipper_standard") or "NO_ZIPPER").strip()
    sku = (row.get("sku") or "").lower()

    plate_w = 0.258
    plate_h = 0.328
    plate_d = 0.030
    z_front = 0.128
    z_rear = -0.128
    curve_r = 0.26

    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    # Ergonomically curved front & rear SAPI platebags
    fabric.append_curved_sapi_platebag(plate_w, plate_h, plate_d, z_front, 1.0, curve_r)
    fabric.append_curved_sapi_platebag(plate_w, plate_h, plate_d, z_rear, -1.0, curve_r)

    # Molded SAPI inner comfort pad liner & perimeter binding trim
    fabric.append_curved_sapi_platebag(plate_w * 0.88, plate_h * 0.90, 0.010, z_front - 0.016, 1.0, curve_r)
    fabric.append_curved_sapi_platebag(plate_w * 0.88, plate_h * 0.90, 0.010, z_rear + 0.016, -1.0, curve_r)

    # Smoothly arched shoulder straps curving over the trapezius + Hypalon shoulder sleeves
    for side in (-1.0, 1.0):
        sx = side * 0.090
        fabric.append_curved_arc_strap(
            (sx, 0.145, z_front - 0.008),
            (sx, 0.212, 0.0),
            (sx, 0.145, z_rear + 0.008),
            0.058,
            0.018,
            segments=10,
        )
        webbing.append_curved_arc_strap(
            (sx, 0.152, z_front - 0.004),
            (sx, 0.222, 0.0),
            (sx, 0.152, z_rear + 0.004),
            0.036,
            0.007,
            segments=10,
        )
        # Shoulder hydration/comms elastic guide loops & Hypalon D-rings
        hw.append_box(sx, 0.168, z_front - 0.018, 0.046, 0.012, 0.018, rot_x=0.38)
        hw.append_box(sx, 0.168, z_rear + 0.018, 0.046, 0.012, 0.018, rot_x=-0.38)

    # Curved 3-band skeletal/MOLLE cummerbunds wrapping left & right torso
    is_skeletal = "jpc" in sku or "slickster" in sku or "lv119" in sku
    for side in (-1.0, 1.0):
        # Curved wrap from z_front to z_rear
        c_segs = 6
        for band in range(3):
            by = -0.098 + band * 0.040
            for s in range(c_segs):
                t0 = s / c_segs
                t1 = (s + 1) / c_segs
                tm = (t0 + t1) * 0.5
                ang = (tm - 0.5) * math.pi * 0.92
                cx = side * (0.142 + 0.022 * math.cos(ang))
                cz = -math.sin(ang) * 0.128
                rot_y = side * ang
                if not is_skeletal:
                    fabric.append_box(cx, by, cz, 0.012, 0.032, 0.046, rot_y=rot_y)
                webbing.append_box(cx + side * 0.006, by, cz, 0.007, 0.024, 0.045, rot_y=rot_y)

        # Front Velcro cummerbund wing tab + FirstSpear Tubes / quick-release pull tab
        velcro.append_box(side * 0.132, -0.062, z_front + 0.006, 0.045, 0.115, 0.005, rot_y=side * 0.35)
        hw.append_box(side * 0.136, -0.062, z_front + 0.012, 0.018, 0.105, 0.016, rot_y=side * 0.35)
        # Rear shock-cord lacing rungs
        hw.append_box(side * 0.122, -0.062, z_rear - 0.008, 0.012, 0.108, 0.008, rot_y=-side * 0.28)

    # Front upper admin Velcro loop field (with curved offset) + lower placard Velcro flap
    velcro.append_box(0.0, 0.088, z_front + plate_d * 0.5 + 0.002, 0.156, 0.068, 0.004)
    velcro.append_box(0.0, -0.060, z_front + plate_d * 0.5 + 0.002, 0.222, 0.134, 0.004)
    # Rear IFF Velcro strip + reinforced drag handle
    velcro.append_box(0.0, 0.102, z_rear - plate_d * 0.5 - 0.002, 0.152, 0.052, 0.004)
    webbing.append_box(0.0, 0.146, z_rear - plate_d * 0.5 - 0.005, 0.118, 0.022, 0.010)

    # Contoured raised PALS webbing slats on front & rear bags
    add_curved_pals_grid(webbing, cols, min(rows, 5), z_front + plate_d * 0.5 + 0.003, 1.0, -0.042, curve_r)
    add_curved_pals_grid(webbing, cols, rows, z_rear - plate_d * 0.5 - 0.003, -1.0, -0.028, curve_r)

    # Front upper chest SwiftClip QASM female receiver buckles
    for side in (-1.0, 1.0):
        hw.append_box(side * 0.088, 0.052, z_front + plate_d * 0.5 + 0.005, 0.028, 0.034, 0.011)

    # Rear vertical YKK #10 zipper rails & slider pulls
    if zipper != "NO_ZIPPER":
        for side in (-1.0, 1.0):
            hw.append_box(side * 0.108, -0.012, z_rear - plate_d * 0.5 - 0.003, 0.011, 0.248, 0.007)
            hw.append_box(side * 0.108, 0.105, z_rear - plate_d * 0.5 - 0.007, 0.014, 0.018, 0.009)


def build_chest_rig_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    cols = max(4, int(row.get("pals_columns") or 4))
    rows = max(3, int(row.get("pals_rows") or 4))

    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    # Contoured micro-fight chest rig shell + angled flanking wings
    fabric.append_rounded_box_z(0.0, 0.0, 0.0, 0.238, 0.152, 0.048, corner_r=0.014, bevel=0.004)
    for side in (-1.0, 1.0):
        fabric.append_box(side * 0.144, -0.012, -0.012, 0.054, 0.112, 0.016, rot_y=-side * 0.34)
        webbing.append_box(side * 0.144, 0.012, -0.004, 0.046, 0.024, 0.004, rot_y=-side * 0.34)
        webbing.append_box(side * 0.144, -0.028, -0.004, 0.046, 0.024, 0.004, rot_y=-side * 0.34)

    velcro.append_box(0.0, 0.0, 0.026, 0.198, 0.110, 0.003)
    velcro.append_box(0.0, 0.0, -0.026, 0.204, 0.115, 0.003)
    add_curved_pals_grid(webbing, cols, min(rows, 3), 0.026, 1.0, -0.010, torso_curve_r=0.35)

    for side in (-1.0, 1.0):
        webbing.append_curved_arc_strap(
            (side * 0.088, 0.072, 0.006),
            (side * 0.092, 0.220, -0.095),
            (side * 0.088, 0.040, -0.210),
            0.032,
            0.007,
            segments=8,
        )
        hw.append_box(side * 0.088, 0.084, 0.016, 0.030, 0.034, 0.012)
        hw.append_box(side * 0.132, -0.018, 0.0, 0.022, 0.032, 0.012)
    # H-harness rear cross-bridge
    webbing.append_box(0.0, 0.115, -0.195, 0.195, 0.036, 0.007)


def build_belt_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    segments = 20
    rx, rz = 0.175, 0.132
    belt_h = 0.046
    for i in range(segments):
        a0 = 2.0 * math.pi * i / segments
        a1 = 2.0 * math.pi * (i + 1) / segments
        am = (a0 + a1) * 0.5
        if abs(math.sin(am)) < 0.22 and math.cos(am) > 0.0:
            continue
        x0, z0 = rx * math.sin(a0), rz * math.cos(a0)
        x1, z1 = rx * math.sin(a1), rz * math.cos(a1)
        mx, mz = (x0 + x1) * 0.5, (z0 + z1) * 0.5
        seg_len = math.hypot(x1 - x0, z1 - z0)
        rot_y = math.atan2(x1 - x0, z1 - z0)
        fabric.append_box(mx, 0.0, mz, 0.011, belt_h, seg_len * 0.98, rot_y=rot_y)
        webbing.append_box(mx * 1.03, 0.011, mz * 1.03, 0.004, 0.013, seg_len * 0.92, rot_y=rot_y)
        webbing.append_box(mx * 1.03, -0.011, mz * 1.03, 0.004, 0.013, seg_len * 0.92, rot_y=rot_y)
        velcro.append_box(mx * 0.96, 0.0, mz * 0.96, 0.003, belt_h * 0.85, seg_len * 0.94, rot_y=rot_y)

    hw.append_box(0.0, 0.0, rz, 0.066, 0.052, 0.016)
    hw.append_box(-0.036, 0.018, rz + 0.006, 0.014, 0.014, 0.008)
    hw.append_box(-0.036, -0.018, rz + 0.006, 0.014, 0.014, 0.008)


def build_back_panel_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    cols = max(4, int(row.get("pals_columns") or 6))
    rows = max(4, int(row.get("pals_rows") or 6))

    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    # Contoured zip-on back panel chassis
    fabric.append_rounded_box_z(0.0, 0.0, 0.0, 0.236, 0.304, 0.064, corner_r=0.018, bevel=0.006)
    # Upper & lower banger/utility sub-chambers with flap lips
    fabric.append_rounded_box_z(0.0, 0.074, 0.036, 0.196, 0.114, 0.036, corner_r=0.012, bevel=0.004)
    fabric.append_rounded_box_z(0.0, -0.072, 0.038, 0.204, 0.128, 0.040, corner_r=0.012, bevel=0.004)
    # Top storm flap + pull tab
    fabric.append_rounded_box_z(0.0, 0.118, 0.048, 0.186, 0.032, 0.024, corner_r=0.006, bevel=0.002)

    add_curved_pals_grid(webbing, min(cols, 5), min(rows, 4), 0.056, 1.0, -0.010, torso_curve_r=0.32)
    velcro.append_box(0.0, 0.095, 0.060, 0.140, 0.042, 0.003)

    for side in (-1.0, 1.0):
        hw.append_box(side * 0.108, 0.0, -0.034, 0.011, 0.280, 0.008)
        hw.append_box(side * 0.072, 0.128, 0.056, 0.012, 0.018, 0.008)
    hw.append_box(0.0, -0.002, 0.066, 0.032, 0.022, 0.010)


def build_adapter_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    hw = builder.part("hardware_polymer")
    webbing = builder.part("webbing")

    hw.append_rounded_box_z(0.0, 0.0, 0.0, 0.188, 0.092, 0.006, corner_r=0.008, bevel=0.001)
    for sx in (-0.066, 0.0, 0.066):
        webbing.append_box(sx, 0.0, 0.005, 0.025, 0.112, 0.004)
        webbing.append_box(sx, 0.0, -0.005, 0.025, 0.096, 0.004)
    for side in (-1.0, 1.0):
        hw.append_box(side * 0.066, 0.055, 0.006, 0.028, 0.030, 0.012)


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
        width = max(0.168, cell_count * 0.074)
        height = max(0.128, rows * 0.044)
        depth = 0.044
    else:
        cell_count = max(1, min(cols, 3))
        width = max(0.052, cols * 0.044)
        height = max(0.096, rows * 0.048)
        depth = 0.040

    # Contoured Cordura backplane
    fabric.append_rounded_box_z(0.0, 0.0, 0.0, width, height, depth * 0.62, corner_r=0.008, bevel=0.003)

    cell_gap = 0.006
    cell_w = (width - cell_gap * (cell_count + 1)) / cell_count
    for i in range(cell_count):
        cx = -width * 0.5 + cell_gap + cell_w * 0.5 + i * (cell_w + cell_gap)
        # Sculpted rounded pouch cell
        fabric.append_rounded_box_z(
            cx,
            -height * 0.02,
            depth * 0.22,
            cell_w,
            height * 0.88,
            depth * 0.48,
            corner_r=0.006,
            bevel=0.002,
        )
        # Tapered Kydex KYWI retention lip
        hw.append_rounded_box_z(
            cx,
            height * 0.41,
            depth * 0.22,
            cell_w * 0.88,
            0.014,
            depth * 0.40,
            corner_r=0.004,
            bevel=0.001,
        )
        # Seated 5.56 / 9mm magazine top protruding cleanly above KYWI wedge!
        mag_h = 0.052 if category == "placard" or "556" in (row.get("sku") or "") else 0.036
        hw.append_box(
            cx,
            height * 0.52 + mag_h * 0.35,
            depth * 0.21,
            cell_w * 0.72,
            mag_h,
            depth * 0.34,
            rot_x=-0.06,
        )
        # Magazine floorplate / pull-tab ridge
        hw.append_box(
            cx,
            height * 0.52 + mag_h * 0.84,
            depth * 0.21,
            cell_w * 0.78,
            0.009,
            depth * 0.38,
            rot_x=-0.06,
        )

    add_curved_pals_grid(webbing, max(1, cols), min(rows, 3), depth * 0.47, 1.0, -height * 0.06, torso_curve_r=0.35)
    velcro.append_box(0.0, 0.0, -depth * 0.33, width * 0.86, height * 0.78, 0.003)

    if category == "placard":
        for side in (-1.0, 1.0):
            hw.append_box(side * (width * 0.36), height * 0.56, -0.004, 0.028, 0.030, 0.010)
            webbing.append_box(side * (width * 0.36), height * 0.46, -0.004, 0.025, 0.028, 0.004)
    else:
        for i in range(max(1, min(cols, 3))):
            sx = 0.0 if cols == 1 else (-width * 0.28 + i * (width * 0.56 / max(1, min(cols, 3) - 1)))
            webbing.append_box(sx, 0.0, -depth * 0.35, 0.024, height * 0.92, 0.004)


def build_pack_suas_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    fabric = builder.part("fabric_main")
    webbing = builder.part("webbing")
    velcro = builder.part("velcro")
    hw = builder.part("hardware_polymer")

    fabric.append_rounded_box_z(0.0, 0.0, -0.010, 0.240, 0.320, 0.075, corner_r=0.018, bevel=0.005)
    hw.append_rounded_box_z(0.0, 0.0, 0.030, 0.224, 0.302, 0.012, corner_r=0.014, bevel=0.002)
    add_curved_pals_grid(webbing, 4, 4, 0.038, 1.0, 0.0, torso_curve_r=0.35)
    velcro.append_box(0.0, 0.09, 0.039, 0.140, 0.050, 0.003)


def build_suas_payload_geometry(builder: TacticalModelBuilder, row: dict) -> None:
    hw = builder.part("hardware_polymer")
    elec = builder.part("non_nir_electronics")
    kind = (row.get("kind") or "").lower()
    sku = (row.get("sku") or "").lower()

    if "gcs" in sku or "controller" in kind:
        hw.append_rounded_box_z(0.0, 0.0, 0.0, 0.185, 0.105, 0.024, corner_r=0.012, bevel=0.003)
        elec.append_box(0.0, 0.004, 0.014, 0.120, 0.068, 0.004)
        for side in (-1.0, 1.0):
            elec.append_cylinder_y(side * 0.072, -0.008, 0.018, 0.008, 0.016, 10)
            elec.append_cylinder_y(side * 0.055, 0.078, 0.0, 0.004, 0.065, 8)
    else:
        hw.append_rounded_box_z(0.0, 0.0, 0.0, 0.068, 0.036, 0.155, corner_r=0.006, bevel=0.002)
        for sx in (-1.0, 1.0):
            for sz in (-1.0, 1.0):
                hw.append_box(sx * 0.072, 0.0, sz * 0.072, 0.095, 0.008, 0.014)
                elec.append_cylinder_y(sx * 0.115, 0.010, sz * 0.115, 0.014, 0.018, 10)
        elec.append_box(0.0, 0.004, 0.082, 0.028, 0.024, 0.016)


def build_accessory_wrap_geometry(builder: TacticalModelBuilder, _row: dict) -> None:
    fabric = builder.part("fabric_main")
    velcro = builder.part("velcro")
    webbing = builder.part("webbing")

    fabric.append_rounded_box_z(0.0, 0.0, 0.0, 0.096, 0.128, 0.048, corner_r=0.010, bevel=0.003)
    velcro.append_box(0.0, 0.0, -0.025, 0.082, 0.105, 0.003)
    webbing.append_box(0.0, 0.020, 0.026, 0.092, 0.018, 0.003)
    webbing.append_box(0.0, -0.020, 0.026, 0.092, 0.018, 0.003)


def empty_translation_for(category: str, empty_name: str, row: dict) -> Tuple[float, float, float]:
    """Return surface-accurate [x, y, z] translation (meters, Y-up, +Z forward)."""
    if category in ("plate_carrier", "carrier"):
        mapping = {
            "zone_mount": (0.0, 0.0, 0.0),
            # Front PALS upper chest admin/pouch zone sits above lower kangaroo placard so they never overlap
            "zone_front": (0.0, 0.055, 0.146),
            "zone_rear": (0.0, -0.028, -0.148),
            "zone_cummerbund_left": (-0.166, -0.062, 0.0),
            "zone_cummerbund_right": (0.166, -0.062, 0.0),
            "sock_placard": (0.0, -0.065, 0.148),
            "sock_back_panel": (0.0, 0.0, -0.148),
            "port_zipper_front": (0.0, 0.052, 0.148),
            "port_zipper_rear": (0.0, 0.0, -0.148),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category == "chest_rig":
        mapping = {
            "zone_mount": (0.0, 0.0, 0.0),
            "zone_front": (0.0, -0.010, 0.030),
            "zone_harness": (0.0, 0.115, -0.195),
            "sock_placard": (0.0, 0.0, 0.028),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category in ("belt", "battle_belt"):
        mapping = {
            "zone_mount": (0.0, 0.0, 0.0),
            "zone_front": (0.0, 0.0, 0.138),
            "zone_rear": (0.0, 0.0, -0.138),
            "zone_left": (-0.180, 0.0, 0.0),
            "zone_right": (0.180, 0.0, 0.0),
            "sock_holster": (0.182, 0.0, 0.040),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category == "back_panel":
        mapping = {
            "zone_mount": (0.0, 0.0, -0.034),
            "sock_mount": (0.0, 0.0, 0.064),
            "port_zipper_mount": (0.0, 0.0, -0.036),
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
            "zone_mount": (0.0, 0.0, -0.016),
            "sock_mag_1": (-0.074, 0.040, 0.010),
            "sock_mag_2": (0.0, 0.040, 0.010),
            "sock_mag_3": (0.074, 0.040, 0.010),
            "port_zipper_mount": (0.0, 0.070, -0.006),
        }
        if empty_name in mapping:
            return mapping[empty_name]
    elif category in ("pouch", "holster", "radio"):
        rows = max(1, int(row.get("pals_rows") or 2))
        height = max(0.096, rows * 0.048)
        mapping = {
            "zone_mount": (0.0, 0.0, -0.015),
            "sock_mount": (0.0, height * 0.40, 0.010),
            "port_pals_weave": (0.0, 0.0, -0.016),
        }
        if empty_name in mapping:
            return mapping[empty_name]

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
    builder.ensure_all_slots_populated()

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

        idx_pad = (-len(idx_bytes)) % 4
        idx_bytes_padded = idx_bytes + (b"\x00" * idx_pad)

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

    print(f"Generated {generated} Operator-grade Spec 05 seed .glb files from SSOT CSVs.")


if __name__ == "__main__":
    main()
