import {
  BoxGeometry,
  CylinderGeometry,
  Group,
  Mesh,
  SphereGeometry,
  TorusGeometry,
} from "three/webgpu";
import type { Colorway } from "../types";
import {
  type AllowedMaterialSlot,
  assertAllowedMaterialSlot,
  type DiagnosticTintMode,
  type NirAuditClass,
  type RigMaterialController,
} from "./materials";

export const PALS_CELL_PITCH_M = 0.0381; // 1.5" horizontal/vertical tactical PALS cell pitch

export interface GeometryBuildContext {
  materials: RigMaterialController;
  instanceId: string;
  skuId: string;
  category: string;
  rigZone: string;
  colorway: Colorway;
  nirAuditClass: NirAuditClass;
  nirReflectance: number;
  diagnosticMode: DiagnosticTintMode;
  selected: boolean;
  palsCols?: number;
  palsRows?: number;
  isNirWrap?: boolean;
  payloadClass?: string;
  foldedDimsMm?: { length_mm: number; width_mm: number; height_mm: number };
  externalDimsMm?: { length_mm: number; width_mm: number; height_mm: number };
  internalBayMm?: { length_mm: number; width_mm: number; height_mm: number };
  portIds?: string[];
}

export interface ArticulatedAssetResult {
  root: Group;
  empties: Map<string, Group>;
  boundingSize: [number, number, number];
}

function addPart(
  parent: Group,
  ctx: GeometryBuildContext,
  slot: AllowedMaterialSlot,
  geometry: BoxGeometry | CylinderGeometry | SphereGeometry | TorusGeometry,
  position: [number, number, number],
  rotation: [number, number, number] = [0, 0, 0],
  name?: string
): Mesh {
  const safeSlot = assertAllowedMaterialSlot(slot);
  const material = ctx.materials.getSlotMaterial({
    slot: safeSlot,
    colorway: ctx.colorway,
    nirAuditClass: ctx.nirAuditClass,
    nirReflectance: ctx.nirReflectance,
    diagnosticMode: ctx.diagnosticMode,
    selected: ctx.selected,
  });
  const mesh = new Mesh(geometry, material);
  mesh.position.set(position[0], position[1], position[2]);
  mesh.rotation.set(rotation[0], rotation[1], rotation[2]);
  mesh.name = name ?? `${ctx.instanceId}_${safeSlot}`;
  mesh.userData = {
    instanceId: ctx.instanceId,
    skuId: ctx.skuId,
    materialSlot: safeSlot,
    pickKind: "instance",
  };
  parent.add(mesh);
  return mesh;
}

function createEmpty(
  parent: Group,
  name: string,
  position: [number, number, number],
  rotation: [number, number, number] = [0, 0, 0]
): Group {
  const g = new Group();
  g.name = name;
  g.position.set(position[0], position[1], position[2]);
  g.rotation.set(rotation[0], rotation[1], rotation[2]);
  g.userData = { emptyName: name };
  parent.add(g);
  return g;
}

function addPalsSlats(
  parent: Group,
  ctx: GeometryBuildContext,
  width: number,
  rows: number,
  centerY: number,
  zSurface: number,
  facingSign: 1 | -1
): void {
  const rowPitch = PALS_CELL_PITCH_M;
  const totalH = (rows - 1) * rowPitch;
  const startY = centerY + totalH * 0.5;
  for (let r = 0; r < rows; r++) {
    const y = startY - r * rowPitch;
    addPart(
      parent,
      ctx,
      "webbing",
      new BoxGeometry(width * 0.92, 0.022, 0.004),
      [0, y, zSurface + facingSign * 0.002],
      [0, 0, 0],
      `${ctx.instanceId}_pals_row_${r}`
    );
  }
}

function buildPlateCarrier(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const bagW = 0.265;
  const bagH = 0.335;
  const bagD = 0.038;
  const bagY = 0.355;
  const zOffset = 0.095;

  // Front SAPI platebag + beveled upper chest panel
  addPart(root, ctx, "fabric_main", new BoxGeometry(bagW, bagH, bagD), [0, bagY, zOffset]);
  addPart(
    root,
    ctx,
    "fabric_main",
    new BoxGeometry(bagW * 0.84, 0.072, bagD * 0.86),
    [0, bagY + 0.142, zOffset - 0.002],
    [0.14, 0, 0]
  );
  // Front upper admin Velcro loop field
  addPart(
    root,
    ctx,
    "velcro",
    new BoxGeometry(0.185, 0.075, 0.004),
    [0, bagY + 0.095, zOffset + bagD * 0.5 + 0.002]
  );
  // Front lower kangaroo placard Velcro field
  addPart(
    root,
    ctx,
    "velcro",
    new BoxGeometry(0.225, 0.115, 0.004),
    [0, bagY - 0.082, zOffset + bagD * 0.5 + 0.002]
  );
  // Front PALS webbing slats (6 cols x 6 rows visual anchor)
  addPalsSlats(root, ctx, bagW * 0.88, 6, bagY - 0.015, zOffset + bagD * 0.5, 1);

  // SwiftClip female QASM buckles on front upper chest
  for (const sx of [-0.088, 0.088]) {
    addPart(
      root,
      ctx,
      "hardware_polymer",
      new BoxGeometry(0.026, 0.032, 0.012),
      [sx, bagY + 0.042, zOffset + bagD * 0.5 + 0.006]
    );
  }

  // Rear SAPI platebag + drag handle + YKK back-panel zipper tracks
  addPart(root, ctx, "fabric_main", new BoxGeometry(bagW, bagH, bagD), [0, bagY, -zOffset]);
  addPart(
    root,
    ctx,
    "fabric_main",
    new BoxGeometry(bagW * 0.84, 0.072, bagD * 0.86),
    [0, bagY + 0.142, -zOffset + 0.002],
    [-0.14, 0, 0]
  );
  addPart(
    root,
    ctx,
    "velcro",
    new BoxGeometry(0.19, 0.055, 0.004),
    [0, bagY + 0.105, -zOffset - bagD * 0.5 - 0.002]
  );
  addPalsSlats(root, ctx, bagW * 0.88, 6, bagY - 0.015, -zOffset - bagD * 0.5, -1);
  // Rear drag handle
  addPart(
    root,
    ctx,
    "webbing",
    new BoxGeometry(0.11, 0.022, 0.012),
    [0, bagY + 0.155, -zOffset - bagD * 0.5 - 0.006]
  );
  // Rear zipper tracks (Crye #8 / UCAS #10 / LV-119)
  for (const sx of [-0.115, 0.115]) {
    addPart(
      root,
      ctx,
      "hardware_polymer",
      new BoxGeometry(0.012, 0.255, 0.008),
      [sx, bagY - 0.01, -zOffset - bagD * 0.5 - 0.005]
    );
  }

  // Shoulder straps + Hypalon pads + polymer triglides
  for (const sx of [-0.095, 0.095]) {
    addPart(
      root,
      ctx,
      "fabric_main",
      new BoxGeometry(0.058, 0.022, 0.215),
      [sx, bagY + 0.195, 0]
    );
    addPart(
      root,
      ctx,
      "webbing",
      new BoxGeometry(0.044, 0.014, 0.228),
      [sx, bagY + 0.205, 0]
    );
    addPart(
      root,
      ctx,
      "hardware_polymer",
      new BoxGeometry(0.05, 0.018, 0.024),
      [sx, bagY + 0.195, 0.068]
    );
  }

  // Articulated 3-band skeletal/MOLLE cummerbunds (Left & Right) + Tubes buckles
  for (const side of [-1, 1] as const) {
    const cx = side * 0.148;
    // Vertical rear & front anchor tabs
    addPart(
      root,
      ctx,
      "fabric_main",
      new BoxGeometry(0.018, 0.138, 0.215),
      [cx, bagY - 0.065, 0]
    );
    // 3 horizontal webbing bands
    for (let band = 0; band < 3; band++) {
      const by = bagY - 0.11 + band * 0.044;
      addPart(
        root,
        ctx,
        "webbing",
        new BoxGeometry(0.006, 0.025, 0.21),
        [cx + side * 0.01, by, 0]
      );
    }
    // FirstSpear Tubes quick-release front buckle
    addPart(
      root,
      ctx,
      "hardware_polymer",
      new BoxGeometry(0.022, 0.115, 0.026),
      [cx - side * 0.006, bagY - 0.065, zOffset + 0.004]
    );
  }

  // Canonical Blender Zone-Origin Empties
  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set(
    "zone_front",
    createEmpty(root, "zone_front", [0, bagY - 0.015, zOffset + bagD * 0.5 + 0.008])
  );
  empties.set(
    "sock_placard",
    createEmpty(root, "sock_placard", [0, bagY - 0.062, zOffset + bagD * 0.5 + 0.01])
  );
  empties.set(
    "port_zipper_front",
    createEmpty(root, "port_zipper_front", [0, bagY - 0.015, zOffset + bagD * 0.5 + 0.008])
  );
  empties.set(
    "zone_rear",
    createEmpty(
      root,
      "zone_rear",
      [0, bagY - 0.015, -zOffset - bagD * 0.5 - 0.008],
      [0, Math.PI, 0]
    )
  );
  empties.set(
    "sock_back_panel",
    createEmpty(
      root,
      "sock_back_panel",
      [0, bagY - 0.01, -zOffset - bagD * 0.5 - 0.01],
      [0, Math.PI, 0]
    )
  );
  empties.set(
    "port_zipper_rear",
    createEmpty(
      root,
      "port_zipper_rear",
      [0, bagY - 0.01, -zOffset - bagD * 0.5 - 0.01],
      [0, Math.PI, 0]
    )
  );
  empties.set(
    "zone_cummerbund_left",
    createEmpty(root, "zone_cummerbund_left", [-0.162, bagY - 0.065, 0], [0, -Math.PI / 2, 0])
  );
  empties.set(
    "zone_cummerbund_right",
    createEmpty(root, "zone_cummerbund_right", [0.162, bagY - 0.065, 0], [0, Math.PI / 2, 0])
  );

  return { root, empties, boundingSize: [0.34, 0.44, 0.25] };
}

function buildChestRig(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const w = 0.245;
  const h = 0.165;
  const d = 0.042;
  const cy = 0.31;
  const cz = 0.085;

  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d), [0, cy, cz]);
  addPart(root, ctx, "velcro", new BoxGeometry(w * 0.9, h * 0.65, 0.004), [0, cy, cz + d * 0.5 + 0.002]);
  addPalsSlats(root, ctx, w * 0.88, 3, cy, cz + d * 0.5, 1);

  // H-harness straps & buckles
  for (const sx of [-0.09, 0.09]) {
    addPart(root, ctx, "webbing", new BoxGeometry(0.036, 0.24, 0.008), [sx, cy + 0.16, cz - 0.01]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.036, 0.012, 0.19), [sx, cy + 0.275, 0]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.036, 0.26, 0.008), [sx, cy + 0.15, -0.09]);
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.038, 0.03, 0.014), [sx, cy + 0.09, cz + 0.015]);
  }
  // Rear horizontal cross-strap + waist strap
  addPart(root, ctx, "webbing", new BoxGeometry(0.22, 0.032, 0.008), [0, cy + 0.15, -0.09]);
  addPart(root, ctx, "webbing", new BoxGeometry(0.26, 0.025, 0.008), [0, cy - 0.03, -0.08]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_front", createEmpty(root, "zone_front", [0, cy, cz + d * 0.5 + 0.008]));
  empties.set("sock_placard", createEmpty(root, "sock_placard", [0, cy, cz + d * 0.5 + 0.01]));
  empties.set("zone_harness", createEmpty(root, "zone_harness", [0, cy + 0.15, -0.095], [0, Math.PI, 0]));
  empties.set("port_zipper_rear", createEmpty(root, "port_zipper_rear", [0, cy + 0.1, -0.095], [0, Math.PI, 0]));

  return { root, empties, boundingSize: [0.27, 0.42, 0.22] };
}

function buildBattleBelt(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const y = 0.16;
  const rx = 0.175;
  const rz = 0.125;
  const h = 0.056;

  // Front, rear, left, right articulated belt panels
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.32, h, 0.024), [0, y, rz]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.32, h, 0.024), [0, y, -rz]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.024, h, 0.25), [-rx, y, 0]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.024, h, 0.25), [rx, y, 0]);

  // Outer PALS webbing slats around perimeter
  addPart(root, ctx, "webbing", new BoxGeometry(0.3, 0.022, 0.005), [0, y, rz + 0.014]);
  addPart(root, ctx, "webbing", new BoxGeometry(0.3, 0.022, 0.005), [0, y, -rz - 0.014]);
  addPart(root, ctx, "webbing", new BoxGeometry(0.005, 0.022, 0.23), [-rx - 0.014, y, 0]);
  addPart(root, ctx, "webbing", new BoxGeometry(0.005, 0.022, 0.23), [rx + 0.014, y, 0]);

  // Inner Velcro liner
  addPart(root, ctx, "velcro", new BoxGeometry(0.28, h * 0.85, 0.004), [0, y, -rz + 0.013]);
  // Cobra quick-release buckle at front center
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.068, h * 0.92, 0.032), [0, y, rz + 0.012]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_front", createEmpty(root, "zone_front", [0, y, rz + 0.02]));
  empties.set("zone_rear", createEmpty(root, "zone_rear", [0, y, -rz - 0.02], [0, Math.PI, 0]));
  empties.set("zone_cummerbund_left", createEmpty(root, "zone_cummerbund_left", [-rx - 0.02, y, 0], [0, -Math.PI / 2, 0]));
  empties.set("zone_cummerbund_right", createEmpty(root, "zone_cummerbund_right", [rx + 0.02, y, 0], [0, Math.PI / 2, 0]));

  return { root, empties, boundingSize: [0.38, 0.08, 0.28] };
}

function buildHelmet(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const cy = 0.36;
  // High-cut ballistic helmet dome
  addPart(root, ctx, "hardware_polymer", new SphereGeometry(0.132, 20, 14), [0, cy, 0]);
  // NVG shroud
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.048, 0.056, 0.024), [0, cy + 0.015, 0.132]);
  // ARC side rails
  for (const sx of [-1, 1] as const) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.014, 0.032, 0.16), [sx * 0.13, cy - 0.018, 0]);
    addPart(root, ctx, "velcro", new BoxGeometry(0.008, 0.055, 0.095), [sx * 0.128, cy + 0.045, 0]);
  }
  // Crown + rear Velcro loop fields
  addPart(root, ctx, "velcro", new BoxGeometry(0.085, 0.012, 0.12), [0, cy + 0.128, 0]);
  addPart(root, ctx, "velcro", new BoxGeometry(0.11, 0.065, 0.012), [0, cy - 0.01, -0.128]);
  // Chinstrap retention webbing
  addPart(root, ctx, "webbing", new BoxGeometry(0.24, 0.016, 0.02), [0, cy - 0.11, 0.02]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_front", createEmpty(root, "zone_front", [0, cy + 0.015, 0.148]));
  empties.set("zone_rear", createEmpty(root, "zone_rear", [0, cy - 0.01, -0.14], [0, Math.PI, 0]));
  empties.set("zone_cummerbund_left", createEmpty(root, "zone_cummerbund_left", [-0.14, cy + 0.02, 0], [0, -Math.PI / 2, 0]));
  empties.set("zone_cummerbund_right", createEmpty(root, "zone_cummerbund_right", [0.14, cy + 0.02, 0], [0, Math.PI / 2, 0]));

  return { root, empties, boundingSize: [0.28, 0.28, 0.28] };
}

function buildPackOrBayCase(ctx: GeometryBuildContext, isRoot: boolean): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const ext = ctx.externalDimsMm;
  const bay = ctx.internalBayMm;

  const w = ext ? Math.max(0.12, ext.width_mm / 1000) : isRoot ? 0.27 : 0.145;
  const h = ext ? Math.max(0.14, ext.length_mm / 1000) : isRoot ? 0.36 : 0.22;
  const d = ext ? Math.max(0.06, ext.height_mm / 1000) : isRoot ? 0.14 : 0.095;
  const cy = isRoot ? 0.34 : 0;
  const cz = isRoot ? 0 : d * 0.5;

  // Structured Cordura shell (slightly open outer walls if bay case so stowed sUAS reads cleanly)
  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d * 0.28), [0, cy, cz - d * 0.34]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.014, h, d), [-w * 0.48, cy, cz]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.014, h, d), [w * 0.48, cy, cz]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(w, 0.014, d), [0, cy + h * 0.48, cz]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(w, 0.014, d), [0, cy - h * 0.48, cz]);

  // Compression webbing straps + side-release buckles
  for (const sy of [-h * 0.25, h * 0.25]) {
    addPart(root, ctx, "webbing", new BoxGeometry(w * 1.03, 0.02, 0.01), [0, cy + sy, cz + d * 0.48]);
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.026, 0.026, 0.016), [0, cy + sy, cz + d * 0.5]);
  }
  addPart(root, ctx, "velcro", new BoxGeometry(w * 0.55, 0.036, 0.004), [0, cy + h * 0.35, cz + d * 0.5 + 0.002]);

  if (isRoot) {
    // Pack shoulder straps
    for (const sx of [-0.085, 0.085]) {
      addPart(root, ctx, "webbing", new BoxGeometry(0.045, 0.28, 0.014), [sx, cy + 0.04, cz - d * 0.5 - 0.012]);
    }
    empties.set("zone_front", createEmpty(root, "zone_front", [0, cy, cz + d * 0.5 + 0.008]));
    empties.set("zone_rear", createEmpty(root, "zone_rear", [0, cy, cz - d * 0.5 - 0.008], [0, Math.PI, 0]));
  }

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set(
    "sock_internal_bay",
    createEmpty(root, "sock_internal_bay", [0, cy, cz])
  );

  // If bay size exists without external dims, ensure bounds cover bay
  const bw = bay ? Math.max(w, bay.width_mm / 1000) : w;
  const bh = bay ? Math.max(h, bay.length_mm / 1000) : h;
  const bd = bay ? Math.max(d, bay.height_mm / 1000) : d;
  return { root, empties, boundingSize: [bw, bh, bd] };
}

function buildPlacard(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const w = 0.232;
  const h = 0.135;
  const d = 0.046;

  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d), [0, 0, d * 0.5]);
  // 3 KYWI mag insert cells + polymer lips
  for (const sx of [-0.072, 0, 0.072]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.062, 0.022, 0.028), [sx, h * 0.44, d * 0.52]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.06, 0.018, 0.005), [sx, 0, d + 0.003]);
  }
  // Upper SwiftClip male buckles + rear Velcro backing
  for (const sx of [-0.088, 0.088]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.024, 0.028, 0.012), [sx, h * 0.5 + 0.014, d * 0.35]);
  }
  addPart(root, ctx, "velcro", new BoxGeometry(w * 0.94, h * 0.88, 0.004), [0, 0, 0.002]);
  addPalsSlats(root, ctx, w * 0.9, 3, 0, d, 1);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_placard_front", createEmpty(root, "zone_placard_front", [0, 0, d + 0.008]));
  empties.set("sock_mag_1", createEmpty(root, "sock_mag_1", [-0.072, h * 0.5, d * 0.5]));
  empties.set("sock_mag_2", createEmpty(root, "sock_mag_2", [0, h * 0.5, d * 0.5]));
  empties.set("sock_mag_3", createEmpty(root, "sock_mag_3", [0.072, h * 0.5, d * 0.5]));

  return { root, empties, boundingSize: [w, h, d] };
}

function buildBackPanel(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const w = 0.235;
  const h = 0.295;
  const d = 0.052;

  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d * 0.65), [0, 0, d * 0.32]);
  // 3 stacked banger/GP flap pockets
  for (let i = 0; i < 3; i++) {
    const py = 0.088 - i * 0.088;
    addPart(root, ctx, "fabric_main", new BoxGeometry(w * 0.86, 0.072, d * 0.45), [0, py, d * 0.72]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.028, 0.058, 0.008), [0, py, d * 0.96]);
  }
  // YKK side zipper strips + Velcro ID field
  for (const sx of [-w * 0.49, w * 0.49]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.01, h * 0.92, 0.01), [sx, 0, 0.005]);
  }
  addPart(root, ctx, "velcro", new BoxGeometry(0.14, 0.036, 0.004), [0, h * 0.44, d * 0.96]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("sock_mount", createEmpty(root, "sock_mount", [0, 0, 0]));

  return { root, empties, boundingSize: [w, h, d] };
}

function buildPalsPouch(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const cols = Math.max(1, ctx.palsCols ?? 2);
  const rows = Math.max(1, ctx.palsRows ?? 2);
  const w = cols * PALS_CELL_PITCH_M * 0.94;
  const h = rows * PALS_CELL_PITCH_M * 0.94;
  const isRigid = ctx.skuId.includes("taco") || ctx.skuId.includes("holster");
  const isIfak = ctx.skuId.includes("trauma") || ctx.skuId.includes("ifak");
  const d = isIfak ? 0.054 : isRigid ? 0.042 : 0.044;

  // Main body
  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d), [0, 0, d * 0.5]);
  // Rear MOLLE straps
  addPart(root, ctx, "webbing", new BoxGeometry(w * 0.85, h * 0.86, 0.005), [0, 0, 0.002]);

  if (isRigid) {
    // Injection-molded polymer side brackets & shock-cord weave
    for (const sx of [-w * 0.46, w * 0.46]) {
      addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.01, h * 0.92, d * 0.92), [sx, 0, d * 0.5]);
    }
    for (const sy of [-h * 0.25, 0, h * 0.25]) {
      addPart(root, ctx, "webbing", new BoxGeometry(w * 1.04, 0.007, 0.008), [0, sy, d + 0.003]);
    }
  } else if (isIfak) {
    // Pull-out medical sled + cross badge
    addPart(root, ctx, "velcro", new BoxGeometry(0.032, 0.032, 0.005), [0, 0, d + 0.003]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.022, 0.007, 0.007), [0, 0, d + 0.005]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.007, 0.022, 0.007), [0, 0, d + 0.005]);
    for (const sx of [-w * 0.52, w * 0.52]) {
      addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.008, 0.024, 0.016), [sx, 0, d * 0.5]);
    }
  } else {
    // Retention flap / Kydex lip
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(w * 0.84, 0.016, d * 0.72), [0, h * 0.44, d * 0.52]);
    addPart(root, ctx, "velcro", new BoxGeometry(w * 0.6, 0.024, 0.004), [0, -h * 0.18, d + 0.002]);
  }

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_wrap", createEmpty(root, "zone_wrap", [0, 0, d * 0.5]));
  empties.set("sock_mount", createEmpty(root, "sock_mount", [0, 0, 0]));

  return { root, empties, boundingSize: [w, h, d] };
}

function buildNirWrap(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  // Wraps around parent RequiresWrap item (e.g. HSGI TACO or micro quad)
  const w = 0.056;
  const h = 0.068;
  const d = 0.052;

  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, 0.006), [0, 0, d * 0.5 + 0.004]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.006, h, d + 0.008), [-w * 0.5 - 0.002, 0, 0]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.006, h, d + 0.008), [w * 0.5 + 0.002, 0, 0]);
  addPart(root, ctx, "velcro", new BoxGeometry(w * 0.9, 0.018, 0.005), [0, 0, d * 0.5 + 0.008]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  return { root, empties, boundingSize: [w + 0.01, h, d + 0.014] };
}

function buildAdapter(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const w = 0.145;
  const h = 0.062;
  const d = 0.014;

  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d), [0, 0, d * 0.5]);
  addPart(root, ctx, "webbing", new BoxGeometry(w * 0.85, 0.02, 0.004), [0, 0, d + 0.002]);
  for (const sx of [-0.055, 0.055]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.022, 0.026, 0.012), [sx, 0, d * 0.65]);
  }

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_out", createEmpty(root, "zone_out", [0, 0, d + 0.006]));
  return { root, empties, boundingSize: [w, h, d] };
}

function buildSuasAirframe(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const dims = ctx.foldedDimsMm ?? ctx.externalDimsMm;
  const w = dims ? dims.width_mm / 1000 : 0.10;
  const h = dims ? dims.length_mm / 1000 : 0.19;
  const d = dims ? dims.height_mm / 1000 : 0.065;

  // Central NDAA quad fuselage
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(w * 0.54, h * 0.72, d * 0.66), [0, 0, 0]);
  // 4 folded rotor arms
  for (const sx of [-1, 1] as const) {
    for (const sy of [-1, 1] as const) {
      addPart(
        root,
        ctx,
        "hardware_polymer",
        new BoxGeometry(w * 0.2, h * 0.36, 0.012),
        [sx * w * 0.34, sy * h * 0.24, 0],
        [0, 0, sx * sy * 0.12]
      );
      // Motor bell + folded rotor disc
      addPart(
        root,
        ctx,
        "non_nir_electronics",
        new CylinderGeometry(0.012, 0.012, 0.014, 12),
        [sx * w * 0.39, sy * h * 0.41, 0.012],
        [Math.PI / 2, 0, 0]
      );
      addPart(
        root,
        ctx,
        "hardware_polymer",
        new BoxGeometry(0.01, 0.056, 0.003),
        [sx * w * 0.39, sy * h * 0.34, 0.02]
      );
    }
  }
  // Front EO/IR gimbal camera dome (Non-NIR optics)
  addPart(root, ctx, "non_nir_electronics", new SphereGeometry(0.016, 12, 10), [0, h * 0.38, -0.006]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_wrap", createEmpty(root, "zone_wrap", [0, 0, 0]));
  empties.set("port_xt60_in", createEmpty(root, "port_xt60_in", [0, -h * 0.36, 0.015]));
  empties.set("port_sma_rf", createEmpty(root, "port_sma_rf", [w * 0.22, h * 0.28, 0.025]));

  return { root, empties, boundingSize: [w, h, d] };
}

function buildSuasController(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const dims = ctx.foldedDimsMm ?? ctx.externalDimsMm;
  const w = dims ? Math.min(0.14, dims.width_mm / 1000) : 0.09;
  const h = dims ? Math.min(0.18, dims.length_mm / 1000) : 0.145;
  const d = dims ? dims.height_mm / 1000 : 0.032;

  // Ruggedized bumper chassis + tactical EUD display
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(w, h, d), [0, 0, d * 0.5]);
  addPart(root, ctx, "non_nir_electronics", new BoxGeometry(w * 0.82, h * 0.68, 0.006), [0, h * 0.06, d + 0.002]);
  // Dual thumbsticks
  for (const sx of [-w * 0.24, w * 0.24]) {
    addPart(
      root,
      ctx,
      "hardware_polymer",
      new CylinderGeometry(0.009, 0.009, 0.014, 10),
      [sx, -h * 0.34, d + 0.007],
      [Math.PI / 2, 0, 0]
    );
  }
  // SMA whip antenna
  addPart(root, ctx, "non_nir_electronics", new CylinderGeometry(0.004, 0.005, 0.075, 8), [w * 0.36, h * 0.5 + 0.035, d * 0.5]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("port_usbc_data", createEmpty(root, "port_usbc_data", [0, -h * 0.48, d * 0.5]));
  empties.set("port_sma_rf", createEmpty(root, "port_sma_rf", [w * 0.36, h * 0.5 + 0.065, d * 0.5]));

  return { root, empties, boundingSize: [w, h, d] };
}

function buildSuasBattery(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const dims = ctx.foldedDimsMm ?? ctx.externalDimsMm;
  const w = dims ? dims.width_mm / 1000 : 0.048;
  const h = dims ? dims.length_mm / 1000 : 0.11;
  const d = dims ? dims.height_mm / 1000 : 0.04;

  addPart(root, ctx, "non_nir_electronics", new BoxGeometry(w, h, d), [0, 0, d * 0.5]);
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(w * 1.04, 0.014, d * 1.04), [0, h * 0.44, d * 0.5]);
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(w * 1.04, 0.014, d * 1.04), [0, -h * 0.44, d * 0.5]);
  // XT60 output connector block
  addPart(root, ctx, "non_nir_electronics", new BoxGeometry(0.018, 0.016, 0.014), [0, h * 0.52, d * 0.5]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("port_xt60_out", createEmpty(root, "port_xt60_out", [0, h * 0.54, d * 0.5]));

  return { root, empties, boundingSize: [w, h, d] };
}

/**
 * Build deterministic articulated tactical 3D procedural geometry grouped
 * strictly by the 5 Spec 05 material slots and canonical Blender empties.
 */
export function buildArticulatedGearAsset(
  ctx: GeometryBuildContext,
  isRootPlatform: boolean
): ArticulatedAssetResult {
  if (isRootPlatform) {
    switch (ctx.rigZone) {
      case "chest_rig":
        return buildChestRig(ctx);
      case "battle_belt":
        return buildBattleBelt(ctx);
      case "helmet":
        return buildHelmet(ctx);
      case "pack":
        return buildPackOrBayCase(ctx, true);
      case "plate_carrier":
      default:
        return buildPlateCarrier(ctx);
    }
  }

  if (ctx.isNirWrap) {
    return buildNirWrap(ctx);
  }
  if (ctx.payloadClass === "carry_case" || (ctx.rigZone === "pack" && ctx.internalBayMm)) {
    return buildPackOrBayCase(ctx, false);
  }
  if (ctx.payloadClass === "airframe") {
    return buildSuasAirframe(ctx);
  }
  if (ctx.payloadClass === "controller") {
    return buildSuasController(ctx);
  }
  if (ctx.payloadClass === "battery") {
    return buildSuasBattery(ctx);
  }
  if (ctx.category === "placard") {
    return buildPlacard(ctx);
  }
  if (ctx.category === "back_panel") {
    return buildBackPanel(ctx);
  }
  if (ctx.category === "adapter") {
    return buildAdapter(ctx);
  }
  if (ctx.category === "plate_carrier" || ctx.category === "chest_rig") {
    return buildPlateCarrier(ctx);
  }
  return buildPalsPouch(ctx);
}

/** Small geometric port beacon used on `port_*` empties. */
export function createPortMarkerMesh(
  materials: RigMaterialController,
  colorHex: string,
  instanceId: string,
  portId: string
): Mesh {
  const mat = materials.createUtilityMaterial({
    hex: colorHex,
    roughness: 0.3,
    metalness: 0.2,
    emissiveHex: colorHex,
    emissiveStrength: 0.45,
    nirResponsive: true,
  });
  const mesh = new Mesh(new SphereGeometry(0.008, 10, 8), mat);
  mesh.name = `port_marker_${instanceId}_${portId}`;
  mesh.userData = {
    instanceId,
    portId,
    pickKind: "port",
  };
  return mesh;
}

/** Translucent ring/halo geometry for highlighting selected instances. */
export function createSelectionRing(
  materials: RigMaterialController,
  size: [number, number, number]
): Mesh {
  const radius = Math.max(size[0], size[1]) * 0.56 + 0.015;
  const mat = materials.createUtilityMaterial({
    hex: "#5eead4",
    transparent: true,
    opacity: 0.65,
    emissiveHex: "#5eead4",
    emissiveStrength: 0.85,
  });
  const mesh = new Mesh(new TorusGeometry(radius, 0.003, 8, 32), mat);
  mesh.name = "selection_ring";
  return mesh;
}
