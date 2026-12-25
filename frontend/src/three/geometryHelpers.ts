import {
  BoxGeometry,
  CapsuleGeometry,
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

export const PALS_CELL_PITCH_M = 0.0254; // 1-inch (0.0254 m) tactical PALS cell pitch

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
  geometry:
    | BoxGeometry
    | CapsuleGeometry
    | CylinderGeometry
    | SphereGeometry
    | TorusGeometry,
  position: [number, number, number],
  rotation: [number, number, number] = [0, 0, 0],
  name?: string,
  scale?: [number, number, number]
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
  if (scale) {
    mesh.scale.set(scale[0], scale[1], scale[2]);
  }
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

  const y = 0.148;
  const rx = 0.168;
  const rz = 0.114;

  // Contoured outer 2-piece gun belt ring wrapping Operator waist cleanly
  addPart(
    root,
    ctx,
    "fabric_main",
    new TorusGeometry(1.0, 0.024, 10, 32),
    [0, y, 0],
    [Math.PI / 2, 0, 0],
    undefined,
    [rx, rz, 1.15]
  );
  // Inner hook/loop retention liner
  addPart(
    root,
    ctx,
    "velcro",
    new TorusGeometry(1.0, 0.017, 8, 28),
    [0, y, 0],
    [Math.PI / 2, 0, 0],
    undefined,
    [rx - 0.01, rz - 0.01, 1.05]
  );
  // Laser-cut PALS belt slats around perimeter (front-left, front-right, sides, rear)
  for (const angle of [0.42, 0.92, 1.57, 2.2, 2.72, Math.PI, -2.72, -2.2, -1.57, -0.92, -0.42]) {
    const px = Math.sin(angle) * (rx + 0.008);
    const pz = Math.cos(angle) * (rz + 0.008);
    addPart(
      root,
      ctx,
      "webbing",
      new BoxGeometry(0.036, 0.022, 0.006),
      [px, y, pz],
      [0, angle, 0]
    );
  }
  // Machined AustriAlpin Cobra quick-release buckle + D-ring at front center
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.058, 0.046, 0.026), [0, y, rz + 0.012]);
  for (const sx of [-0.034, 0.034]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.012, 0.032, 0.018), [sx, y, rz + 0.014]);
  }
  // Right-hip low-ride UBL drop-holster paddle reference
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.014, 0.105, 0.048), [rx + 0.016, y - 0.04, 0.02]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_front", createEmpty(root, "zone_front", [0, y, rz + 0.022]));
  empties.set("zone_rear", createEmpty(root, "zone_rear", [0, y, -rz - 0.022], [0, Math.PI, 0]));
  empties.set("zone_cummerbund_left", createEmpty(root, "zone_cummerbund_left", [-rx - 0.02, y, 0], [0, -Math.PI / 2, 0]));
  empties.set("zone_cummerbund_right", createEmpty(root, "zone_cummerbund_right", [rx + 0.02, y, 0], [0, Math.PI / 2, 0]));

  return { root, empties, boundingSize: [0.38, 0.12, 0.27] };
}

function buildHelmet(ctx: GeometryBuildContext): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const cy = 0.748;
  // Sculpted high-cut Ops-Core FAST ballistic shell (clipped/proportioned over cranium)
  addPart(
    root,
    ctx,
    "fabric_main",
    new SphereGeometry(0.124, 24, 16, 0, Math.PI * 2, 0, Math.PI * 0.64),
    [0, cy - 0.01, -0.002],
    [0, 0, 0],
    undefined,
    [0.94, 1.0, 1.06]
  );
  // Ballistic shell lower edge trim & nape skirt
  addPart(
    root,
    ctx,
    "hardware_polymer",
    new BoxGeometry(0.165, 0.056, 0.055),
    [0, cy - 0.042, -0.095]
  );
  // Machined Wilcox G24 NVG shroud + articulated dovetail bridge
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.044, 0.052, 0.022), [0, cy + 0.024, 0.124]);
  addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.058, 0.016, 0.038), [0, cy + 0.032, 0.145]);
  // Dual-tube PVS-31 / DTNVS articulated optical tubes (stowed upward/forward tactical silhouette)
  for (const sx of [-0.032, 0.032]) {
    addPart(
      root,
      ctx,
      "non_nir_electronics",
      new CylinderGeometry(0.016, 0.015, 0.088, 12),
      [sx, cy + 0.028, 0.168],
      [Math.PI / 2 - 0.18, 0, 0]
    );
  }
  // ARC side rails + Peltor ComTac active headset ear cups
  for (const sx of [-1, 1] as const) {
    addPart(
      root,
      ctx,
      "hardware_polymer",
      new BoxGeometry(0.014, 0.028, 0.148),
      [sx * 0.118, cy - 0.005, -0.004],
      [0, 0, sx * -0.14]
    );
    // Ear-pro tactical headset cup below high-cut arch
    addPart(
      root,
      ctx,
      "hardware_polymer",
      new CapsuleGeometry(0.026, 0.028, 6, 12),
      [sx * 0.106, cy - 0.068, -0.008],
      [0, 0, sx * 0.08],
      undefined,
      [0.65, 1.0, 0.88]
    );
    addPart(root, ctx, "velcro", new BoxGeometry(0.007, 0.048, 0.088), [sx * 0.114, cy + 0.046, -0.004]);
  }
  // Crown Velcro loop field + rear Hel-Star IR strobe pod + counterweight pouch
  addPart(root, ctx, "velcro", new BoxGeometry(0.075, 0.01, 0.11), [0, cy + 0.116, -0.008]);
  addPart(root, ctx, "non_nir_electronics", new BoxGeometry(0.032, 0.018, 0.052), [0, cy + 0.122, -0.012]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.088, 0.052, 0.036), [0, cy - 0.036, -0.132]);
  addPart(root, ctx, "velcro", new BoxGeometry(0.076, 0.038, 0.004), [0, cy - 0.036, -0.152]);
  // Chinstrap retention webbing
  addPart(root, ctx, "webbing", new BoxGeometry(0.18, 0.014, 0.018), [0, cy - 0.105, 0.024]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_front", createEmpty(root, "zone_front", [0, cy + 0.024, 0.155]));
  empties.set("zone_rear", createEmpty(root, "zone_rear", [0, cy - 0.036, -0.158], [0, Math.PI, 0]));
  empties.set("zone_cummerbund_left", createEmpty(root, "zone_cummerbund_left", [-0.13, cy + 0.015, 0], [0, -Math.PI / 2, 0]));
  empties.set("zone_cummerbund_right", createEmpty(root, "zone_cummerbund_right", [0.13, cy + 0.015, 0], [0, Math.PI / 2, 0]));

  return { root, empties, boundingSize: [0.27, 0.28, 0.31] };
}

function buildPackOrBayCase(ctx: GeometryBuildContext, isRoot: boolean): ArticulatedAssetResult {
  const root = new Group();
  root.name = `asset_${ctx.instanceId}`;
  const empties = new Map<string, Group>();

  const ext = ctx.externalDimsMm;
  const bay = ctx.internalBayMm;

  const w = ext ? Math.max(0.12, ext.width_mm / 1000) : isRoot ? 0.255 : 0.15;
  const h = ext ? Math.max(0.14, ext.length_mm / 1000) : isRoot ? 0.34 : 0.215;
  const d = ext ? Math.max(0.06, ext.height_mm / 1000) : isRoot ? 0.125 : 0.095;
  const cy = isRoot ? 0.345 : 0;
  // Dorsal packs sit cleanly behind torso/rear platebag; bay cases sit forward from parent zone empty
  const cz = isRoot ? -0.175 : d * 0.5;

  // Molded CURV rear panel + recessed open-bay perimeter ribs
  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d * 0.32), [0, cy, cz - d * 0.3]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(w * 0.94, h * 0.92, d * 0.48), [0, cy, cz + d * 0.18]);
  // Rigid CURV bezel corners
  for (const sx of [-w * 0.47, w * 0.47]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.016, h * 0.96, d * 0.94), [sx, cy, cz]);
  }
  for (const sy of [-h * 0.46, h * 0.46]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(w * 0.96, 0.016, d * 0.94), [0, cy + sy, cz]);
  }
  // Compression webbing straps + ITW side-release buckles
  for (const sy of [-h * 0.24, h * 0.24]) {
    addPart(root, ctx, "webbing", new BoxGeometry(w * 1.03, 0.02, 0.01), [0, cy + sy, cz + d * 0.48]);
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.028, 0.026, 0.016), [0, cy + sy, cz + d * 0.5]);
  }
  addPart(root, ctx, "velcro", new BoxGeometry(w * 0.58, 0.038, 0.005), [0, cy + h * 0.34, cz + d * 0.5 + 0.003]);
  // Top drag handle
  addPart(root, ctx, "webbing", new CapsuleGeometry(0.008, w * 0.34, 4, 8), [0, cy + h * 0.51, cz], [0, 0, Math.PI / 2]);

  if (isRoot) {
    for (const sx of [-0.088, 0.088]) {
      addPart(root, ctx, "webbing", new BoxGeometry(0.044, 0.27, 0.014), [sx, cy + 0.04, cz + d * 0.5 + 0.018]);
    }
    empties.set("zone_front", createEmpty(root, "zone_front", [0, cy, cz + d * 0.5 + 0.01]));
    empties.set("zone_rear", createEmpty(root, "zone_rear", [0, cy, cz - d * 0.5 - 0.01], [0, Math.PI, 0]));
  }

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("sock_internal_bay", createEmpty(root, "sock_internal_bay", [0, cy, cz + (isRoot ? 0 : 0.005)]));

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
  const h = 0.132;
  const d = 0.044;

  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, d), [0, 0, d * 0.5]);
  for (const sx of [-0.074, 0, 0.074]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.062, 0.022, 0.028), [sx, h * 0.44, d * 0.52]);
    // Seated 5.56 curved mag silhouette
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.056, 0.062, 0.022), [sx, h * 0.5 + 0.022, d * 0.52], [-0.05, 0, 0]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.06, 0.018, 0.005), [sx, 0, d + 0.003]);
  }
  for (const sx of [-0.088, 0.088]) {
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.024, 0.028, 0.012), [sx, h * 0.5 + 0.014, d * 0.35]);
  }
  addPart(root, ctx, "velcro", new BoxGeometry(w * 0.94, h * 0.88, 0.004), [0, 0, 0.002]);
  addPalsSlats(root, ctx, w * 0.9, 3, 0, d, 1);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  empties.set("zone_placard_front", createEmpty(root, "zone_placard_front", [0, 0, d + 0.008]));
  empties.set("sock_mag_1", createEmpty(root, "sock_mag_1", [-0.074, h * 0.5, d * 0.5]));
  empties.set("sock_mag_2", createEmpty(root, "sock_mag_2", [0, h * 0.5, d * 0.5]));
  empties.set("sock_mag_3", createEmpty(root, "sock_mag_3", [0.074, h * 0.5, d * 0.5]));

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
  for (let i = 0; i < 3; i++) {
    const py = 0.088 - i * 0.088;
    addPart(root, ctx, "fabric_main", new BoxGeometry(w * 0.86, 0.072, d * 0.45), [0, py, d * 0.72]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.028, 0.058, 0.008), [0, py, d * 0.96]);
  }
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
  const d = isIfak ? 0.048 : isRigid ? 0.04 : 0.044;

  // Contoured capsule-edged main pouch shell + MOLLE backer
  addPart(root, ctx, "fabric_main", new BoxGeometry(w * 0.94, h * 0.94, d * 0.88), [0, 0, d * 0.48]);
  addPart(root, ctx, "fabric_main", new CapsuleGeometry(d * 0.36, Math.max(0.01, h - d * 0.72), 4, 10), [0, 0, d * 0.48], [0, 0, 0], undefined, [w / (d * 0.72), 1, 0.8]);
  addPart(root, ctx, "webbing", new BoxGeometry(w * 0.86, h * 0.86, 0.005), [0, 0, 0.002]);

  if (isRigid) {
    // Injection-molded HSGI polymer side brackets, shock-cord weave & seated 5.56 mag
    for (const sx of [-w * 0.46, w * 0.46]) {
      addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.01, h * 0.92, d * 0.92), [sx, 0, d * 0.5]);
    }
    for (const sy of [-h * 0.28, 0, h * 0.28]) {
      addPart(root, ctx, "webbing", new BoxGeometry(w * 1.05, 0.006, 0.008), [0, sy, d + 0.003]);
    }
    addPart(root, ctx, "hardware_polymer", new BoxGeometry(w * 0.72, 0.056, d * 0.54), [0, h * 0.45, d * 0.5], [-0.06, 0, 0]);
  } else if (isIfak) {
    // BFG Micro Trauma NOW! horizontal roll sleeve + Hypalon pull handles + med cross
    addPart(root, ctx, "velcro", new BoxGeometry(0.036, 0.036, 0.005), [0, 0, d + 0.003]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.024, 0.007, 0.007), [0, 0, d + 0.005]);
    addPart(root, ctx, "webbing", new BoxGeometry(0.007, 0.024, 0.007), [0, 0, d + 0.005]);
    for (const sx of [-w * 0.52, w * 0.52]) {
      addPart(root, ctx, "hardware_polymer", new CapsuleGeometry(0.007, 0.016, 4, 8), [sx, 0, d * 0.5]);
    }
  } else {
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

  const w = 0.06;
  const h = 0.072;
  const d = 0.056;

  addPart(root, ctx, "fabric_main", new BoxGeometry(w, h, 0.006), [0, 0, d * 0.5 + 0.004]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.006, h, d + 0.01), [-w * 0.5 - 0.002, 0, 0]);
  addPart(root, ctx, "fabric_main", new BoxGeometry(0.006, h, d + 0.01), [w * 0.5 + 0.002, 0, 0]);
  addPart(root, ctx, "webbing", new BoxGeometry(w * 1.04, 0.014, 0.006), [0, h * 0.34, d * 0.5 + 0.008]);
  addPart(root, ctx, "velcro", new BoxGeometry(w * 0.9, 0.018, 0.005), [0, 0, d * 0.5 + 0.008]);

  empties.set("zone_mount", createEmpty(root, "zone_mount", [0, 0, 0]));
  return { root, empties, boundingSize: [w + 0.01, h, d + 0.016] };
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
  const w = dims ? dims.width_mm / 1000 : 0.1;
  const h = dims ? dims.length_mm / 1000 : 0.19;
  const d = dims ? dims.height_mm / 1000 : 0.065;

  // Aerodynamic carbon-composite central NDAA quad fuselage + GPS dome
  addPart(
    root,
    ctx,
    "hardware_polymer",
    new CapsuleGeometry(w * 0.24, Math.max(0.02, h * 0.52), 6, 12),
    [0, 0, 0],
    [0, 0, 0],
    undefined,
    [1.0, 1.0, 0.62]
  );
  addPart(root, ctx, "non_nir_electronics", new CylinderGeometry(0.015, 0.017, 0.008, 12), [0, -h * 0.12, d * 0.34], [Math.PI / 2, 0, 0]);
  // 4 folded rotor arms + brushless motor bells + folded carbon blades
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
      addPart(
        root,
        ctx,
        "non_nir_electronics",
        new CylinderGeometry(0.012, 0.012, 0.015, 14),
        [sx * w * 0.39, sy * h * 0.41, 0.014],
        [Math.PI / 2, 0, 0]
      );
      addPart(root, ctx, "hardware_polymer", new BoxGeometry(0.01, 0.056, 0.003), [sx * w * 0.39, sy * h * 0.34, 0.022]);
    }
  }
  // Dual-sensor EO/IR stabilizer gimbal dome (Non-NIR optics)
  addPart(root, ctx, "non_nir_electronics", new SphereGeometry(0.018, 14, 10), [0, h * 0.38, -0.004]);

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

  addPart(root, ctx, "hardware_polymer", new BoxGeometry(w, h, d), [0, 0, d * 0.5]);
  addPart(root, ctx, "non_nir_electronics", new BoxGeometry(w * 0.82, h * 0.68, 0.006), [0, h * 0.06, d + 0.002]);
  for (const sx of [-w * 0.24, w * 0.24]) {
    addPart(root, ctx, "hardware_polymer", new CylinderGeometry(0.009, 0.009, 0.014, 10), [sx, -h * 0.34, d + 0.007], [Math.PI / 2, 0, 0]);
  }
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
