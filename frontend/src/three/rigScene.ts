import {
  AmbientLight,
  Box3,
  BoxGeometry,
  Camera,
  CatmullRomCurve3,
  Color,
  DirectionalLight,
  EdgesGeometry,
  GridHelper,
  Group,
  HemisphereLight,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  Object3D,
  PlaneGeometry,
  Raycaster,
  RingGeometry,
  Scene,
  SpotLight,
  TubeGeometry,
  Vector2,
  Vector3,
} from "three/webgpu";
import type {
  BuildEvaluationV5,
  BuildNode,
  BuildTreeV5,
  CatalogItemV5,
  CatalogV5,
  Colorway,
  DimensionsMm,
  MountZoneDef,
  NodeEvaluationV5,
  PortLinkValidation,
  RigZone,
  SuasFitmentStatus,
} from "../types";
import {
  buildArticulatedGearAsset,
  createPortMarkerMesh,
  PALS_CELL_PITCH_M,
} from "./geometryHelpers";
import {
  cloneCachedGlb,
  loadGlbTemplate,
  resolveGlbPath,
} from "./gltfAssetLoader";
import {
  type CenterOfMassMetrics,
  type GizmoAxis,
  type ObbCaliperEntry,
  type ProjectedCadCallout,
  SpatialInstrumentationLayer,
  TransformGizmo3D,
} from "./instrumentation";
import {
  assertAllowedMaterialSlot,
  createRigMaterialController,
  DIAGNOSTIC_COLORS,
  type DiagnosticTintMode,
  type NirAuditClass,
  type RigMaterialController,
} from "./materials";
import { buildObbFromLocalBox, type Obb3D, testObbOverlap } from "./obbCollision";
import { buildOperatorMannequin } from "./operatorMannequin";

export const ALL_RIG_ZONES: readonly RigZone[] = [
  "plate_carrier",
  "chest_rig",
  "battle_belt",
  "helmet",
  "pack",
] as const;

export type ZoneVisibilityMap = Record<RigZone, boolean>;

export function createDefaultZoneVisibility(): ZoneVisibilityMap {
  return {
    plate_carrier: true,
    chest_rig: true,
    battle_belt: true,
    helmet: true,
    pack: true,
  };
}

export type PickTarget =
  | {
      kind: "pals_cell";
      parentInstanceId: string;
      zoneEmpty: string;
      col: number;
      row: number;
    }
  | {
      kind: "zone";
      parentInstanceId: string;
      zoneEmpty: string;
    }
  | {
      kind: "instance";
      instanceId: string;
      skuId: string;
    };

export interface CursorProbeReadout {
  worldMm: [number, number, number];
  instanceId: string | null;
  skuId: string | null;
  materialSlot: string | null;
  nirReflectance: number | null;
}

export interface RigTelemetrySummary {
  cog: CenterOfMassMetrics | null;
  triangleCount: number;
  caliperCount: number;
}

export interface RigSceneOptions {
  selectedInstanceId: string | null;
  selectedZoneEmpty: string | null;
  pendingSku: string | null;
  nirAuditMode: boolean;
  visibleZones?: ZoneVisibilityMap;
  showOperatorMannequin?: boolean;
  showTransformGizmo?: boolean;
}

export interface RigReadinessMetrics {
  loadedGlbCount: number;
  loadedGlbUrls: string[];
  pendingGlbCount: number;
  boundsValid: boolean;
  visibleZones: ZoneVisibilityMap;
}

interface PlacedNodeRecord {
  node: BuildNode;
  parentId: string | null;
  rigZone: RigZone;
  item: CatalogItemV5 | null;
  evalNode: NodeEvaluationV5 | null;
  rootGroup: Group;
  visualGroup: Group;
  gearMeshes: Mesh[];
  empties: Map<string, Object3D>;
  localGearBox: Box3;
  boundingSize: [number, number, number];
  isRoot: boolean;
  isGlbBacked: boolean;
  colorway: Colorway;
  nirAuditClass: NirAuditClass;
  nirReflectance: number;
  diagnosticMode: DiagnosticTintMode;
  selected: boolean;
  worldBox?: Box3;
  obb?: Obb3D;
}

interface PalsCellVisual {
  mesh: Mesh;
  parentInstanceId: string;
  zoneEmpty: string;
  col: number;
  row: number;
  occupied: boolean;
  blocked: boolean;
  cols: number;
  rows: number;
  baseHex: string;
  baseOpacity: number;
  baseEmissive: number;
  setAppearance: (hex: string, opacity: number, emissiveStrength: number) => void;
}

interface FlatBuildEntry {
  node: BuildNode;
  parentId: string | null;
}

export function classifySuasFitment(
  fitment: SuasFitmentStatus | null | undefined
): "exact_fit" | "tight_fit" | "exceeds_envelope" | null {
  if (!fitment) return null;
  if ("exact_fit" in fitment) return "exact_fit";
  if ("tight_fit" in fitment) return "tight_fit";
  if ("exceeds_envelope" in fitment) return "exceeds_envelope";
  return null;
}

function flattenBuildNodes(
  nodes: BuildNode[],
  implicitParent: string | null,
  out: FlatBuildEntry[]
): void {
  for (const node of nodes) {
    const parentId = implicitParent ?? node.parent_instance_id ?? null;
    out.push({ node, parentId });
    if (node.children && node.children.length > 0) {
      flattenBuildNodes(node.children, node.instance_id, out);
    }
  }
}

function topologicalFlatOrder(flat: FlatBuildEntry[]): FlatBuildEntry[] {
  const byId = new Map<string, number>();
  flat.forEach((entry, idx) => {
    if (!byId.has(entry.node.instance_id)) {
      byId.set(entry.node.instance_id, idx);
    }
  });
  const state = new Uint8Array(flat.length);
  const ordered: FlatBuildEntry[] = [];

  const visit = (idx: number): void => {
    if (state[idx] === 2 || state[idx] === 1) return;
    state[idx] = 1;
    const pid = flat[idx].parentId;
    if (pid !== null) {
      const pIdx = byId.get(pid);
      if (pIdx !== undefined) {
        visit(pIdx);
      }
    }
    state[idx] = 2;
    ordered.push(flat[idx]);
  };

  for (let i = 0; i < flat.length; i++) {
    visit(i);
  }
  return ordered;
}

function disposeObjectSubtree(obj: Object3D): void {
  obj.traverse((child) => {
    const maybeMesh = child as Mesh;
    if (maybeMesh.geometry && !maybeMesh.userData?.isSharedGlbGeometry) {
      maybeMesh.geometry.dispose();
    }
    const mat = (maybeMesh as { material?: unknown }).material;
    const disposeSingleMat = (m: unknown) => {
      if (
        m &&
        typeof (m as { dispose?: () => void }).dispose === "function" &&
        !(m as { userData?: { managedByController?: boolean } }).userData
          ?.managedByController
      ) {
        (m as { dispose: () => void }).dispose();
      }
    };
    if (Array.isArray(mat)) {
      mat.forEach(disposeSingleMat);
    } else {
      disposeSingleMat(mat);
    }
  });
}

function computePalsCellLocalXY(
  col: number,
  row: number,
  gridCols: number,
  gridRows: number,
  spanCols = 1,
  spanRows = 1
): [number, number] {
  const totalW = gridCols * PALS_CELL_PITCH_M;
  const totalH = gridRows * PALS_CELL_PITCH_M;
  const cx = -totalW * 0.5 + (col + spanCols * 0.5) * PALS_CELL_PITCH_M;
  const cy = totalH * 0.5 - (row + spanRows * 0.5) * PALS_CELL_PITCH_M;
  return [cx, cy];
}

function dimsToMeters(dims: DimensionsMm): [number, number, number] {
  return [
    Math.max(0.04, dims.width_mm / 1000),
    Math.max(0.04, dims.length_mm / 1000),
    Math.max(0.03, dims.height_mm / 1000),
  ];
}

function isIdentityRotation(obj: Object3D): boolean {
  const q = obj.quaternion;
  return (
    Math.abs(q.x) < 1e-4 &&
    Math.abs(q.y) < 1e-4 &&
    Math.abs(q.z) < 1e-4 &&
    Math.abs(Math.abs(q.w) - 1) < 1e-4
  );
}

/**
 * Orient zero-rotation Blender empties on rear/side faces outward along +Z
 * local so attached child gear and interactive PALS grids face away from
 * the carrier body rather than inward.
 */
function normalizeEmptyOutwardOrientation(name: string, obj: Object3D): void {
  if (!isIdentityRotation(obj)) return;
  if (
    name === "zone_rear" ||
    name === "sock_back_panel" ||
    name === "port_zipper_rear" ||
    name === "zone_harness"
  ) {
    obj.rotation.y = Math.PI;
  } else if (name === "zone_cummerbund_left" || name === "zone_cummerbund_right") {
    const sign = obj.position.x >= 0 ? 1 : -1;
    obj.rotation.y = sign * (Math.PI / 2);
  }
}

function isDescendantOrSelf(
  candidateId: string,
  potentialAncestorId: string,
  placedById: Map<string, PlacedNodeRecord>
): boolean {
  let curr: string | null = candidateId;
  let guard = 0;
  while (curr && guard < 32) {
    if (curr === potentialAncestorId) return true;
    curr = placedById.get(curr)?.parentId ?? null;
    guard += 1;
  }
  return false;
}

function isObjectEffectivelyVisible(obj: Object3D): boolean {
  let curr: Object3D | null = obj;
  while (curr) {
    if (!curr.visible) return false;
    curr = curr.parent;
  }
  return true;
}

/**
 * Deterministic 3D tactical rig scene manager wrapping Three.js WebGPU scene
 * graph, real `.glb` asset instantiation with procedural fallback, canonical
 * empty extraction, 1-inch PALS grid snapping, SAT OBB collision detection,
 * multi-zone rig stack visibility, and White-Phosphor IR SpotLight audit.
 */
export class TacticalRigScene {
  public readonly scene: Scene;
  public readonly materials: RigMaterialController;

  private readonly rigRoot: Group;
  private readonly studioGroup: Group;
  private readonly zoneGroups = new Map<RigZone, Group>();
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();

  private hemiLight!: HemisphereLight;
  private ambientLight!: AmbientLight;
  private keyLight!: DirectionalLight;
  private rimLight!: DirectionalLight;
  private backFillLight!: DirectionalLight;
  private irSpotLight!: SpotLight;
  private irSpotTarget!: Object3D;
  private irAzimuthDeg = 28;
  private irElevationDeg = 22;

  private pickables: Mesh[] = [];
  private palsCells: PalsCellVisual[] = [];
  private placedById = new Map<string, PlacedNodeRecord>();
  private nodeVisualEntries: Array<{
    instanceId: string;
    rigZone: RigZone;
    visualGroup: Group;
  }> = [];
  private portLinkEntries: Array<{
    fromZone: RigZone;
    toZone: RigZone;
    mesh: Mesh;
  }> = [];

  private visibleZones: ZoneVisibilityMap = createDefaultZoneVisibility();
  private hoveredCell: {
    parentInstanceId: string;
    zoneEmpty: string;
    col: number;
    row: number;
  } | null = null;
  private lastPendingItem: CatalogItemV5 | null = null;

  private loadedGlbUrls = new Set<string>();
  private loadedGlbCount = 0;
  private pendingGlbUrls = new Set<string>();
  private boundsValid = false;
  private loadersReady = false;
  private lastQueuedUrls: string[] = [];
  private onAssetsUpdated: (() => void) | null = null;
  private disposed = false;

  private mannequinGroup!: Group;
  private gizmo!: TransformGizmo3D;
  private instrumentation!: SpatialInstrumentationLayer;
  private lastCalipers: ObbCaliperEntry[] = [];
  private lastCog: CenterOfMassMetrics | null = null;
  private lastRigBox = new Box3();
  private totalTriangleCount = 0;
  private nirAuditActive = false;

  constructor() {
    this.scene = new Scene();
    this.scene.background = new Color("#080e1a");

    this.materials = createRigMaterialController();
    this.studioGroup = new Group();
    this.studioGroup.name = "studio_environment";
    this.rigRoot = new Group();
    this.rigRoot.name = "tactical_rig_root";

    for (const zone of ALL_RIG_ZONES) {
      const zg = new Group();
      zg.name = `rig_zone_${zone}`;
      this.zoneGroups.set(zone, zg);
      this.rigRoot.add(zg);
    }

    this.setupLightingAndStudio();
    this.mannequinGroup = buildOperatorMannequin(this.materials);
    this.studioGroup.add(this.mannequinGroup);

    this.gizmo = new TransformGizmo3D(this.materials);
    this.instrumentation = new SpatialInstrumentationLayer(this.materials);

    this.scene.add(this.studioGroup);
    this.scene.add(this.rigRoot);
    this.scene.add(this.instrumentation.group);
    this.scene.add(this.gizmo.group);
  }

  public setOnAssetsUpdated(cb: (() => void) | null): void {
    this.onAssetsUpdated = cb;
  }

  public markLoadersReady(): void {
    if (this.loadersReady) return;
    this.loadersReady = true;
    if (this.lastQueuedUrls.length > 0) {
      this.triggerGlbLoads(this.lastQueuedUrls);
    }
  }

  public getZoneGroup(zone: RigZone): Group | undefined {
    return this.zoneGroups.get(zone);
  }

  private setupLightingAndStudio(): void {
    this.hemiLight = new HemisphereLight("#dbeafe", "#0f172a", 1.15);
    this.ambientLight = new AmbientLight("#cbd5e1", 0.55);

    this.keyLight = new DirectionalLight("#ffffff", 2.05);
    this.keyLight.position.set(1.8, 2.6, 2.2);

    this.rimLight = new DirectionalLight("#93c5fd", 1.1);
    this.rimLight.position.set(-1.9, 1.8, -2.0);

    this.backFillLight = new DirectionalLight("#e2e8f0", 0.85);
    this.backFillLight.position.set(0.0, 0.9, -2.4);

    // Aimable White-Phosphor IR illuminator SpotLight (active when NIR Audit is ON)
    this.irSpotTarget = new Object3D();
    this.irSpotTarget.name = "ir_illuminator_target";
    this.irSpotTarget.position.set(0, 0.34, 0);

    this.irSpotLight = new SpotLight(
      "#bae6fd",
      0.0,
      5.5,
      Math.PI / 5,
      0.48,
      1.0
    );
    this.irSpotLight.name = "ir_illuminator_spotlight";
    this.irSpotLight.target = this.irSpotTarget;
    this.updateIrSpotlightPosition();

    this.studioGroup.add(
      this.hemiLight,
      this.ambientLight,
      this.keyLight,
      this.rimLight,
      this.backFillLight,
      this.irSpotLight,
      this.irSpotTarget
    );

    const grid = new GridHelper(2.4, 24, "#1e3a5f", "#0f1e36");
    grid.position.y = 0;
    this.studioGroup.add(grid);

    const ringMat = this.materials.createUtilityMaterial({
      hex: "#5eead4",
      transparent: true,
      opacity: 0.24,
      emissiveHex: "#5eead4",
      emissiveStrength: 0.2,
      doubleSide: true,
      nirResponsive: true,
    });
    const datumRing = new Mesh(new RingGeometry(0.42, 0.428, 64), ringMat);
    datumRing.rotation.x = -Math.PI / 2;
    datumRing.position.y = 0.002;
    datumRing.name = "studio_datum_ring";
    this.studioGroup.add(datumRing);
  }

  private updateIrSpotlightPosition(): void {
    const az = (this.irAzimuthDeg * Math.PI) / 180;
    const el = (this.irElevationDeg * Math.PI) / 180;
    const radius = 1.65;
    const cosEl = Math.cos(el);
    const tx = this.irSpotTarget.position.x;
    const ty = this.irSpotTarget.position.y;
    const tz = this.irSpotTarget.position.z;
    this.irSpotLight.position.set(
      tx + Math.sin(az) * cosEl * radius,
      ty + Math.sin(el) * radius,
      tz + Math.cos(az) * cosEl * radius
    );
    this.instrumentation?.updateIrCone(
      this.irSpotLight.position,
      this.irSpotTarget.position,
      this.nirAuditActive
    );
  }

  public setIrSpotlightAngles(azimuthDeg: number, elevationDeg?: number): void {
    this.irAzimuthDeg = azimuthDeg;
    if (typeof elevationDeg === "number") {
      this.irElevationDeg = Math.max(-25, Math.min(75, elevationDeg));
    }
    this.updateIrSpotlightPosition();
  }

  public getIrSpotlightAngles(): { azimuthDeg: number; elevationDeg: number } {
    return {
      azimuthDeg: this.irAzimuthDeg,
      elevationDeg: this.irElevationDeg,
    };
  }

  public setNirAuditMode(enabled: boolean): void {
    this.nirAuditActive = enabled;
    this.materials.setNirAuditMode(enabled);
    this.scene.background = new Color(enabled ? "#040912" : "#080e1a");
    this.irSpotLight.intensity = enabled ? 7.5 : 0.0;
    this.hemiLight.intensity = enabled ? 0.35 : 1.15;
    this.ambientLight.intensity = enabled ? 0.16 : 0.55;
    this.keyLight.intensity = enabled ? 0.42 : 2.05;
    this.rimLight.intensity = enabled ? 0.55 : 1.1;
    this.backFillLight.intensity = enabled ? 0.25 : 0.85;
    this.instrumentation.updateIrCone(
      this.irSpotLight.position,
      this.irSpotTarget.position,
      enabled
    );
  }

  public setOperatorMannequinVisible(visible: boolean): void {
    this.mannequinGroup.visible = visible;
  }

  public setTransformGizmoEnabled(enabled: boolean): void {
    this.gizmo.setEnabled(enabled);
  }

  public setVisibleZones(zones: ZoneVisibilityMap): void {
    this.visibleZones = { ...zones };
    this.applyZoneVisibility();
  }

  private applyZoneVisibility(): void {
    for (const entry of this.nodeVisualEntries) {
      entry.visualGroup.visible = this.visibleZones[entry.rigZone];
    }
    for (const link of this.portLinkEntries) {
      link.mesh.visible =
        this.visibleZones[link.fromZone] && this.visibleZones[link.toZone];
    }
    for (const zone of ALL_RIG_ZONES) {
      const zg = this.zoneGroups.get(zone);
      if (!zg) continue;
      const hasVisibleDescendant = this.nodeVisualEntries.some(
        (entry) =>
          this.visibleZones[entry.rigZone] &&
          this.isOwnedByZoneGroup(entry.visualGroup, zg)
      );
      zg.visible = this.visibleZones[zone] || hasVisibleDescendant;
    }
  }

  private isOwnedByZoneGroup(obj: Object3D, zoneGroup: Group): boolean {
    let curr: Object3D | null = obj;
    while (curr) {
      if (curr === zoneGroup) return true;
      curr = curr.parent;
    }
    return false;
  }

  public setTime(seconds: number): void {
    this.materials.setTime(seconds);
  }

  public getReadinessMetrics(): RigReadinessMetrics {
    return {
      loadedGlbCount: this.loadedGlbCount,
      loadedGlbUrls: Array.from(this.loadedGlbUrls).sort(),
      pendingGlbCount: this.pendingGlbUrls.size,
      boundsValid: this.boundsValid,
      visibleZones: { ...this.visibleZones },
    };
  }

  public preloadBuildGlbs(build: BuildTreeV5, catalog: CatalogV5 | null): void {
    const itemBySku = new Map<string, CatalogItemV5>();
    for (const item of catalog?.items ?? []) {
      itemBySku.set(item.sku_id, item);
    }
    const rawFlat: FlatBuildEntry[] = [];
    flattenBuildNodes(build.nodes, null, rawFlat);

    const urlsToFetch: string[] = [];
    for (const entry of rawFlat) {
      const item = itemBySku.get(entry.node.sku_id) ?? null;
      const url = resolveGlbPath(item, entry.node.sku_id);
      if (url && !this.pendingGlbUrls.has(url)) {
        urlsToFetch.push(url);
      }
    }
    if (urlsToFetch.length === 0) return;

    this.triggerGlbLoads(urlsToFetch);
  }

  private triggerGlbLoads(urls: string[]): void {
    const unique = Array.from(new Set(urls));
    let added = false;
    for (const url of unique) {
      if (this.pendingGlbUrls.has(url)) continue;
      this.pendingGlbUrls.add(url);
      added = true;
      void loadGlbTemplate(url).then(() => {
        this.pendingGlbUrls.delete(url);
        if (!this.disposed) {
          this.onAssetsUpdated?.();
        }
      });
    }
    if (added && unique.length === 0) {
      this.onAssetsUpdated?.();
    }
  }

  public rebuild(
    build: BuildTreeV5,
    catalog: CatalogV5 | null,
    evaluation: BuildEvaluationV5 | null,
    options: RigSceneOptions
  ): void {
    if (options.visibleZones) {
      this.visibleZones = { ...options.visibleZones };
    }
    this.setNirAuditMode(options.nirAuditMode);

    // Clear previous rig geometry inside each zone group cleanly
    for (const zg of this.zoneGroups.values()) {
      while (zg.children.length > 0) {
        const child = zg.children[0];
        zg.remove(child);
        disposeObjectSubtree(child);
      }
    }
    // Remove any non-zone-group helpers (e.g. port_links_group) on rigRoot
    for (let i = this.rigRoot.children.length - 1; i >= 0; i--) {
      const child = this.rigRoot.children[i];
      if (!child.name.startsWith("rig_zone_")) {
        this.rigRoot.remove(child);
        disposeObjectSubtree(child);
      }
    }

    this.pickables = [];
    this.palsCells = [];
    this.placedById = new Map();
    this.nodeVisualEntries = [];
    this.portLinkEntries = [];
    this.loadedGlbUrls = new Set();
    this.loadedGlbCount = 0;

    const itemBySku = new Map<string, CatalogItemV5>();
    for (const item of catalog?.items ?? []) {
      itemBySku.set(item.sku_id, item);
    }
    this.lastPendingItem = options.pendingSku
      ? itemBySku.get(options.pendingSku) ?? null
      : null;

    const evalById = new Map<string, NodeEvaluationV5>();
    for (const ne of evaluation?.node_results ?? []) {
      evalById.set(ne.instance_id, ne);
    }

    const rawFlat: FlatBuildEntry[] = [];
    flattenBuildNodes(build.nodes, null, rawFlat);
    const flat = topologicalFlatOrder(rawFlat);
    const buildColorway: Colorway = build.colorway ?? "multicam";

    // Precompute placed PALS occupancy per (parentId, zoneEmpty) for cell display
    const occupiedPalsByZone = new Map<string, Set<string>>();
    const collidingPalsByZone = new Map<string, Set<string>>();
    for (const entry of flat) {
      const n = entry.node;
      const pid = entry.parentId;
      const zone = n.target_zone_empty;
      if (!pid || !zone || !n.grid_anchor) continue;
      const item = itemBySku.get(n.sku_id);
      const fp = item?.pals_footprint;
      if (!fp) continue;
      const key = `${pid}::${zone}`;
      let set = occupiedPalsByZone.get(key);
      if (!set) {
        set = new Set<string>();
        occupiedPalsByZone.set(key, set);
      }
      for (let r = n.grid_anchor[1]; r < n.grid_anchor[1] + fp.rows; r++) {
        for (let c = n.grid_anchor[0]; c < n.grid_anchor[0] + fp.cols; c++) {
          set.add(`${c},${r}`);
        }
      }
      const ne = evalById.get(n.instance_id);
      if (ne?.pals_check?.colliding_cells.length) {
        let cSet = collidingPalsByZone.get(key);
        if (!cSet) {
          cSet = new Set<string>();
          collidingPalsByZone.set(key, cSet);
        }
        for (const [cc, cr] of ne.pals_check.colliding_cells) {
          cSet.add(`${cc},${cr}`);
        }
      }
    }

    const urlsNeeded: string[] = [];

    for (const entry of flat) {
      const node = entry.node;
      const item = itemBySku.get(node.sku_id) ?? null;
      const evalNode = evalById.get(node.instance_id) ?? null;
      const isRoot = entry.parentId === null;
      const rigZone: RigZone = item?.rig_zone ?? node.rig_zone;
      const colorway: Colorway = node.colorway ?? buildColorway;

      // Determine NIR audit status strictly from engine evaluation + item metadata
      let nirAuditClass: NirAuditClass = "compliant";
      if (!item || item.nir_status === "non_nir") {
        nirAuditClass = "non_nir";
      } else if (item.nir_status === "requires_wrap") {
        nirAuditClass = evalNode?.effective_nir_compliant
          ? "compliant"
          : "requires_wrap_exposed";
      }

      // Initial diagnostic mode from engine evaluation (OBB geometric pass may escalate)
      const suasKind = classifySuasFitment(evalNode?.suas_fitment);
      let diagnosticMode: DiagnosticTintMode = "normal";
      if ((evalNode && !evalNode.valid) || suasKind === "exceeds_envelope") {
        diagnosticMode = "red_block";
      } else if (
        evalNode?.pals_check?.override_used ||
        suasKind === "tight_fit" ||
        (evalNode?.warnings.length ?? 0) > 0
      ) {
        diagnosticMode = "amber_tolerance";
      }

      const selected = node.instance_id === options.selectedInstanceId;
      const nirReflectance = item?.default_nir_reflectance ?? 0.5;

      const glbUrl = resolveGlbPath(item, node.sku_id);
      const glbScene = glbUrl ? cloneCachedGlb(glbUrl) : null;
      if (glbUrl && !glbScene) {
        urlsNeeded.push(glbUrl);
      }

      let rootGroup: Group;
      let visualGroup: Group;
      let empties: Map<string, Object3D>;
      let gearMeshes: Mesh[] = [];
      let localGearBox = new Box3();
      let boundingSize: [number, number, number];
      let isGlbBacked = false;
      const mountAnchorOffset = new Vector3(0, 0, 0);

      if (glbScene && glbUrl) {
        isGlbBacked = true;
        this.loadedGlbUrls.add(glbUrl);
        this.loadedGlbCount += 1;

        rootGroup = new Group();
        rootGroup.name = `asset_${node.instance_id}`;
        visualGroup = new Group();
        visualGroup.name = `visuals_${node.instance_id}`;
        rootGroup.add(visualGroup);

        // Move glTF children under visualGroup while indexing empties cleanly
        visualGroup.add(glbScene);
        empties = new Map<string, Object3D>();

        glbScene.traverse((obj) => {
          if (obj instanceof Mesh) {
            const rawSlot =
              (obj.userData.materialSlot as string | undefined) ??
              (Array.isArray(obj.material)
                ? obj.material[0]?.name
                : obj.material?.name) ??
              "";
            const slot = assertAllowedMaterialSlot(rawSlot);
            obj.material = this.materials.getSlotMaterial({
              slot,
              colorway,
              nirAuditClass,
              nirReflectance,
              diagnosticMode,
              selected,
            });
            obj.userData = {
              ...obj.userData,
              instanceId: node.instance_id,
              skuId: node.sku_id,
              materialSlot: slot,
              pickKind: "instance",
              isSharedGlbGeometry: true,
            };
            gearMeshes.push(obj);
            this.pickables.push(obj);
          } else if (
            obj.name.startsWith("zone_") ||
            obj.name.startsWith("sock_") ||
            obj.name.startsWith("port_")
          ) {
            normalizeEmptyOutwardOrientation(obj.name, obj);
            empties.set(obj.name, obj);
          }
        });

        // Compute true local bounding box from the loaded glTF meshes
        rootGroup.updateMatrixWorld(true);
        for (const m of gearMeshes) {
          localGearBox.expandByObject(m);
        }
        const sz = localGearBox.getSize(new Vector3());
        boundingSize = [
          Math.max(0.02, sz.x),
          Math.max(0.02, sz.y),
          Math.max(0.02, sz.z),
        ];

        // Ensure canonical zone_mount exists
        const zm = empties.get("zone_mount");
        if (zm) {
          mountAnchorOffset.copy(zm.position);
        } else {
          const fallbackMount = new Group();
          fallbackMount.name = "zone_mount";
          rootGroup.add(fallbackMount);
          empties.set("zone_mount", fallbackMount);
        }

        // If catalog mount_zones expects `zone_placard_front` and the glTF only
        // includes `zone_mount`/`sock_mag_*`/`port_*`, synthesize it at the
        // front face of the measured GLB mesh bounds.
        if (
          item?.mount_zones.some((z) => z.zone_empty === "zone_placard_front") &&
          !empties.has("zone_placard_front")
        ) {
          const placardFront = new Group();
          placardFront.name = "zone_placard_front";
          placardFront.position.set(0, 0, localGearBox.max.z + 0.008);
          glbScene.add(placardFront);
          empties.set("zone_placard_front", placardFront);
        }
      } else {
        const internalBayZone = item?.mount_zones.find(
          (z) => z.interface === "internal_bay"
        );
        const asset = buildArticulatedGearAsset(
          {
            materials: this.materials,
            instanceId: node.instance_id,
            skuId: node.sku_id,
            category: item?.category ?? "pouch",
            rigZone,
            colorway,
            nirAuditClass,
            nirReflectance,
            diagnosticMode,
            selected,
            palsCols: item?.pals_footprint?.cols,
            palsRows: item?.pals_footprint?.rows,
            isNirWrap: item?.is_nir_wrap,
            payloadClass: item?.suas_specs?.payload_class,
            foldedDimsMm: item?.suas_specs?.folded_dims_mm ?? undefined,
            externalDimsMm: item?.suas_specs?.external_dims_mm ?? undefined,
            internalBayMm:
              internalBayZone?.internal_bay_mm ??
              item?.suas_specs?.internal_bay_mm ??
              undefined,
            portIds: item?.port_anchors.map((p) => p.port_id),
          },
          isRoot
        );

        rootGroup = new Group();
        rootGroup.name = `asset_${node.instance_id}`;
        visualGroup = asset.root;
        rootGroup.add(visualGroup);
        empties = asset.empties;
        boundingSize = asset.boundingSize;

        visualGroup.traverse((obj) => {
          if (obj instanceof Mesh && obj.userData?.pickKind === "instance") {
            gearMeshes.push(obj);
            this.pickables.push(obj);
            localGearBox.expandByObject(obj);
          }
        });
      }

      // Attach to parent empty or rigZone root group
      const parentRec = entry.parentId
        ? this.placedById.get(entry.parentId) ?? null
        : null;

      if (parentRec) {
        const targetEmptyName =
          node.target_zone_empty ??
          (item?.is_nir_wrap ? "zone_wrap" : "zone_mount");
        const targetEmpty =
          parentRec.empties.get(targetEmptyName) ??
          parentRec.empties.get("zone_mount") ??
          parentRec.rootGroup;

        targetEmpty.add(rootGroup);

        if (node.override_transform) {
          const [tx, ty, tz, qx, qy, qz, qw] = node.override_transform;
          rootGroup.position.set(tx, ty, tz);
          rootGroup.quaternion.set(qx, qy, qz, qw);
        } else if (node.grid_anchor && parentRec.item) {
          const parentZone = parentRec.item.mount_zones.find(
            (z) => z.zone_empty === targetEmptyName
          );
          if (parentZone && parentZone.pals_cols > 0 && parentZone.pals_rows > 0) {
            const spanCols = item?.pals_footprint?.cols ?? 1;
            const spanRows = item?.pals_footprint?.rows ?? 1;
            const [lx, ly] = computePalsCellLocalXY(
              node.grid_anchor[0],
              node.grid_anchor[1],
              parentZone.pals_cols,
              parentZone.pals_rows,
              spanCols,
              spanRows
            );
            const lz = isGlbBacked ? 0.01 : 0.002;
            rootGroup.position.set(
              lx - mountAnchorOffset.x,
              ly - mountAnchorOffset.y,
              lz - mountAnchorOffset.z
            );
          } else {
            rootGroup.position.set(
              -mountAnchorOffset.x,
              -mountAnchorOffset.y,
              -mountAnchorOffset.z
            );
          }
        } else if (targetEmptyName === "sock_internal_bay" || item?.is_nir_wrap) {
          rootGroup.position.set(0, 0, 0);
        } else {
          rootGroup.position.set(
            -mountAnchorOffset.x,
            -mountAnchorOffset.y,
            -mountAnchorOffset.z
          );
        }
      } else {
        const zoneGroup =
          this.zoneGroups.get(rigZone) ??
          this.zoneGroups.get("plate_carrier") ??
          this.rigRoot;
        zoneGroup.add(rootGroup);
        if (node.override_transform) {
          const [tx, ty, tz, qx, qy, qz, qw] = node.override_transform;
          rootGroup.position.set(tx, ty, tz);
          rootGroup.quaternion.set(qx, qy, qz, qw);
        } else if (isGlbBacked) {
          // Lift GLB root platforms from origin to studio rig datum height
          rootGroup.position.set(0, 0.34, 0);
        }
      }

      // Mount interactive PALS cells, zone handles, InternalBay wireframes, and port markers
      if (item) {
        this.attachZonesAndInteractiveCells(
          node,
          item,
          empties,
          occupiedPalsByZone,
          collidingPalsByZone,
          flat,
          evalById,
          options,
          isGlbBacked
        );
      }

      this.nodeVisualEntries.push({
        instanceId: node.instance_id,
        rigZone,
        visualGroup,
      });

      this.placedById.set(node.instance_id, {
        node,
        parentId: entry.parentId,
        rigZone,
        item,
        evalNode,
        rootGroup,
        visualGroup,
        gearMeshes,
        empties,
        localGearBox,
        boundingSize,
        isRoot,
        isGlbBacked,
        colorway,
        nirAuditClass,
        nirReflectance,
        diagnosticMode,
        selected,
      });
    }

    this.mannequinGroup.visible = options.showOperatorMannequin ?? true;
    this.gizmo.setEnabled(options.showTransformGizmo ?? true);
    this.nirAuditActive = options.nirAuditMode;

    // Update world matrices before computing OBBs, collisions, PortLinks, and bounds
    this.rigRoot.updateMatrixWorld(true);
    this.resolveObbCollisionsAndDecorations();
    this.buildPortLinkArcs(build, evaluation, this.placedById);
    this.applyZoneVisibility();
    this.refreshPalsHoverColors();

    // Update overall rig bounding geometry telemetry & triangles
    const rigBox = new Box3();
    let tris = 0;
    for (const rec of this.placedById.values()) {
      for (const m of rec.gearMeshes) {
        rigBox.expandByObject(m);
        const geo = m.geometry;
        if (geo.index) {
          tris += Math.round(geo.index.count / 3);
        } else {
          const pos = geo.getAttribute("position");
          if (pos) tris += Math.round(pos.count / 3);
        }
      }
    }
    this.totalTriangleCount = tris;
    this.lastRigBox.copy(rigBox);

    if (!rigBox.isEmpty()) {
      const s = rigBox.getSize(new Vector3());
      this.boundsValid = s.x > 0.01 && s.y > 0.01 && s.z > 0.01;
      const center = rigBox.getCenter(new Vector3());
      this.irSpotTarget.position.copy(center);
      this.updateIrSpotlightPosition();
    } else {
      this.boundsValid = false;
    }

    this.refreshInstrumentationAndGizmo(options.selectedInstanceId);

    this.lastQueuedUrls = urlsNeeded;
    if (this.loadersReady && urlsNeeded.length > 0) {
      this.triggerGlbLoads(urlsNeeded);
    }
  }

  private resolveObbCollisionsAndDecorations(): void {
    const records = Array.from(this.placedById.values());
    this.lastCalipers = [];

    // 1. Build world Box3 and SAT OBB for each node from its actual gear meshes
    for (const rec of records) {
      const { obb, worldBox } = buildObbFromLocalBox(
        rec.localGearBox,
        rec.visualGroup.matrixWorld
      );
      rec.obb = obb;
      rec.worldBox = worldBox;
    }

    // 2. Pairwise OBB / Box3 collision detection across non-ancestor pairs
    for (let i = 0; i < records.length; i++) {
      const a = records[i];
      if (!a.obb || !a.worldBox || a.worldBox.isEmpty()) continue;

      for (let j = i + 1; j < records.length; j++) {
        const b = records[j];
        if (!b.obb || !b.worldBox || b.worldBox.isEmpty()) continue;

        if (
          isDescendantOrSelf(a.node.instance_id, b.node.instance_id, this.placedById) ||
          isDescendantOrSelf(b.node.instance_id, a.node.instance_id, this.placedById)
        ) {
          continue;
        }

        // Skip pairs on the same parent & same PALS zone if core-engine already
        // cleared them with zero colliding cells and no override.
        const sameZone =
          a.parentId === b.parentId &&
          a.node.target_zone_empty &&
          a.node.target_zone_empty === b.node.target_zone_empty;
        const aPalsCleared =
          Boolean(a.evalNode?.pals_check?.valid) &&
          !a.evalNode?.pals_check?.override_used &&
          !a.node.override_transform;
        const bPalsCleared =
          Boolean(b.evalNode?.pals_check?.valid) &&
          !b.evalNode?.pals_check?.override_used &&
          !b.node.override_transform;
        if (sameZone && aPalsCleared && bPalsCleared) {
          continue;
        }

        // Skip non-overridden front PALS vs sock_placard sibling pairs on the same carrier
        if (
          a.parentId === b.parentId &&
          !a.evalNode?.pals_check?.override_used &&
          !b.evalNode?.pals_check?.override_used &&
          !a.node.override_transform &&
          !b.node.override_transform &&
          ((a.node.target_zone_empty === "zone_front" &&
            b.node.target_zone_empty === "sock_placard") ||
            (a.node.target_zone_empty === "sock_placard" &&
              b.node.target_zone_empty === "zone_front"))
        ) {
          continue;
        }

        if (!a.worldBox.intersectsBox(b.worldBox)) continue;
        const overlap = testObbOverlap(a.obb, b.obb);
        if (!overlap.intersects || overlap.penetrationDepthM <= 0.002) continue;

        const eitherRigid =
          a.item?.material_rigidity === "rigid" ||
          b.item?.material_rigidity === "rigid";
        const escalated: DiagnosticTintMode = eitherRigid
          ? "red_block"
          : "amber_tolerance";

        if (escalated === "red_block") {
          a.diagnosticMode = "red_block";
          b.diagnosticMode = "red_block";
        } else {
          if (a.diagnosticMode === "normal") a.diagnosticMode = "amber_tolerance";
          if (b.diagnosticMode === "normal") b.diagnosticMode = "amber_tolerance";
        }

        const ca = a.worldBox.getCenter(new Vector3());
        const cb = b.worldBox.getCenter(new Vector3());
        const depthMm = Math.round(overlap.penetrationDepthM * 1000);
        this.lastCalipers.push({
          pointA: ca,
          pointB: cb,
          severity: eitherRigid ? "red_rigid" : "amber_soft",
          label: `${depthMm}mm ${eitherRigid ? "RIGID INTERFERENCE" : "SOFT COMPRESS"}`,
        });
      }
    }

    // 3. Re-bind slot material if OBB escalated diagnostic mode, and add
    //    diagnostic 10mm amber / red shell + selection ring + coverage overhang
    for (const rec of records) {
      for (const mesh of rec.gearMeshes) {
        const slot = assertAllowedMaterialSlot(
          String(mesh.userData.materialSlot ?? "fabric_main")
        );
        mesh.material = this.materials.getSlotMaterial({
          slot,
          colorway: rec.colorway,
          nirAuditClass: rec.nirAuditClass,
          nirReflectance: rec.nirReflectance,
          diagnosticMode: rec.diagnosticMode,
          selected: rec.selected,
        });
      }

      const center = rec.localGearBox.isEmpty()
        ? new Vector3(
            0,
            rec.isRoot ? 0.34 : 0,
            rec.isRoot ? 0 : rec.boundingSize[2] * 0.5
          )
        : rec.localGearBox.getCenter(new Vector3());

      if (rec.diagnosticMode !== "normal") {
        const [bw, bh, bd] = rec.boundingSize;
        const margin = rec.diagnosticMode === "amber_tolerance" ? 0.02 : 0.012; // 10 mm per side for soft-goods amber tolerance
        const diagHex =
          rec.diagnosticMode === "amber_tolerance"
            ? DIAGNOSTIC_COLORS.amberToleranceHex
            : DIAGNOSTIC_COLORS.redBlockHex;
        const shellGeo = new BoxGeometry(bw + margin, bh + margin, bd + margin);

        const wire = new LineSegments(
          new EdgesGeometry(shellGeo),
          new LineBasicMaterial({ color: diagHex })
        );
        wire.position.copy(center);
        rec.visualGroup.add(wire);

        const glowMat = this.materials.createUtilityMaterial({
          hex: diagHex,
          transparent: true,
          opacity: rec.diagnosticMode === "amber_tolerance" ? 0.14 : 0.22,
          emissiveHex: diagHex,
          emissiveStrength: 0.35,
          doubleSide: true,
        });
        const shellMesh = new Mesh(shellGeo, glowMat);
        shellMesh.position.copy(center);
        shellMesh.raycast = () => {};
        rec.visualGroup.add(shellMesh);
      }

      if (rec.item?.material_coverage && rec.item.pals_footprint) {
        const cov = rec.item.material_coverage;
        const fp = rec.item.pals_footprint;
        if (cov.cols > fp.cols || cov.rows > fp.rows) {
          const covW = cov.cols * PALS_CELL_PITCH_M * 0.96;
          const covH = cov.rows * PALS_CELL_PITCH_M * 0.96;
          const offX =
            ((cov.offset_col ?? 0) + (cov.cols - fp.cols) * 0.5) *
            PALS_CELL_PITCH_M;
          const offY =
            -((cov.offset_row ?? 0) + (cov.rows - fp.rows) * 0.5) *
            PALS_CELL_PITCH_M;
          const covMat = this.materials.createUtilityMaterial({
            hex: DIAGNOSTIC_COLORS.amberToleranceHex,
            transparent: true,
            opacity: 0.18,
            doubleSide: true,
          });
          const covPlane = new Mesh(new PlaneGeometry(covW, covH), covMat);
          covPlane.position.set(offX, offY, 0.001);
          covPlane.raycast = () => {};
          rec.visualGroup.add(covPlane);
        }
      }
    }
  }

  private attachZonesAndInteractiveCells(
    node: BuildNode,
    item: CatalogItemV5,
    empties: Map<string, Object3D>,
    occupiedPalsByZone: Map<string, Set<string>>,
    collidingPalsByZone: Map<string, Set<string>>,
    flat: FlatBuildEntry[],
    evalById: Map<string, NodeEvaluationV5>,
    options: RigSceneOptions,
    isGlbBacked: boolean
  ): void {
    const isZoneSelected = options.selectedInstanceId === node.instance_id;

    for (const zone of item.mount_zones) {
      const emptyObj = empties.get(zone.zone_empty);
      if (!emptyObj) continue;

      if (zone.pals_cols > 0 && zone.pals_rows > 0) {
        this.buildPalsGridCells(
          node.instance_id,
          zone,
          emptyObj,
          occupiedPalsByZone.get(`${node.instance_id}::${zone.zone_empty}`),
          collidingPalsByZone.get(`${node.instance_id}::${zone.zone_empty}`),
          isZoneSelected && options.selectedZoneEmpty === zone.zone_empty,
          options.pendingSku !== null,
          isGlbBacked ? 0.012 : 0.005
        );
      } else if (zone.interface === "internal_bay" && zone.internal_bay_mm) {
        const [bw, bh, bd] = dimsToMeters(zone.internal_bay_mm);
        const childEntry = flat.find(
          (f) =>
            f.parentId === node.instance_id &&
            f.node.target_zone_empty === zone.zone_empty
        );
        const childEval = childEntry
          ? evalById.get(childEntry.node.instance_id)
          : null;
        const fitKind = classifySuasFitment(childEval?.suas_fitment);
        const bayColor =
          fitKind === "exceeds_envelope"
            ? DIAGNOSTIC_COLORS.redBlockHex
            : fitKind === "tight_fit"
              ? DIAGNOSTIC_COLORS.amberToleranceHex
              : fitKind === "exact_fit"
                ? DIAGNOSTIC_COLORS.validLinkHex
                : DIAGNOSTIC_COLORS.accentCyanHex;

        const bayGeo = new BoxGeometry(bw, bh, bd);
        const bayWire = new LineSegments(
          new EdgesGeometry(bayGeo),
          new LineBasicMaterial({ color: bayColor })
        );
        bayWire.name = `internal_bay_wire_${node.instance_id}_${zone.zone_empty}`;
        emptyObj.add(bayWire);

        const handleMat = this.materials.createUtilityMaterial({
          hex: bayColor,
          transparent: true,
          opacity:
            isZoneSelected && options.selectedZoneEmpty === zone.zone_empty
              ? 0.22
              : 0.08,
          doubleSide: true,
        });
        const bayHandle = new Mesh(bayGeo, handleMat);
        bayHandle.name = `zone_handle_${node.instance_id}_${zone.zone_empty}`;
        bayHandle.userData = {
          pickKind: "zone",
          parentInstanceId: node.instance_id,
          zoneEmpty: zone.zone_empty,
        };
        emptyObj.add(bayHandle);
        this.pickables.push(bayHandle);
      } else {
        const active =
          isZoneSelected && options.selectedZoneEmpty === zone.zone_empty;
        const beaconHex = active ? "#5eead4" : "#38bdf8";
        const beaconMat = this.materials.createUtilityMaterial({
          hex: beaconHex,
          transparent: true,
          opacity: active ? 0.85 : options.pendingSku ? 0.65 : 0.35,
          emissiveHex: beaconHex,
          emissiveStrength: active ? 0.8 : 0.25,
          doubleSide: true,
        });
        const beacon = new Mesh(new RingGeometry(0.011, 0.016, 16), beaconMat);
        beacon.position.set(0, 0, isGlbBacked ? 0.014 : 0.008);
        beacon.name = `zone_beacon_${node.instance_id}_${zone.zone_empty}`;
        beacon.userData = {
          pickKind: "zone",
          parentInstanceId: node.instance_id,
          zoneEmpty: zone.zone_empty,
        };
        emptyObj.add(beacon);
        this.pickables.push(beacon);
      }
    }

    // Port anchor markers (`port_*`)
    for (const port of item.port_anchors) {
      const pEmpty = empties.get(port.empty_name ?? port.port_id);
      if (!pEmpty) continue;
      const colorHex =
        port.port_type === "xt60_battery" || port.port_type === "xt30_battery"
          ? "#fbbf24"
          : port.port_type === "sma_rf_antenna" ||
              port.port_type === "rp_sma_rf_antenna"
            ? "#38bdf8"
            : "#5eead4";
      const marker = createPortMarkerMesh(
        this.materials,
        colorHex,
        node.instance_id,
        port.port_id
      );
      pEmpty.add(marker);
    }
  }

  private buildPalsGridCells(
    parentInstanceId: string,
    zone: MountZoneDef,
    emptyObj: Object3D,
    occupiedSet: Set<string> | undefined,
    collidingSet: Set<string> | undefined,
    isSelectedZone: boolean,
    hasPendingSku: boolean,
    zSurfaceOffset: number
  ): void {
    const blockedSet = new Set(zone.blocked_cells.map(([c, r]) => `${c},${r}`));
    const cellSize = PALS_CELL_PITCH_M * 0.86;
    const cellGeo = new PlaneGeometry(cellSize, cellSize);
    const wireGeo = new EdgesGeometry(cellGeo);

    for (let r = 0; r < zone.pals_rows; r++) {
      for (let c = 0; c < zone.pals_cols; c++) {
        const key = `${c},${r}`;
        const blocked = blockedSet.has(key);
        const occupied = occupiedSet?.has(key) ?? false;
        const colliding = collidingSet?.has(key) ?? false;
        const [lx, ly] = computePalsCellLocalXY(
          c,
          r,
          zone.pals_cols,
          zone.pals_rows
        );

        const baseHex =
          colliding || blocked
            ? DIAGNOSTIC_COLORS.redBlockHex
            : occupied
              ? "#64748b"
              : isSelectedZone || hasPendingSku
                ? DIAGNOSTIC_COLORS.accentCyanHex
                : "#38bdf8";

        const baseOpacity =
          colliding || blocked
            ? 0.34
            : isSelectedZone && hasPendingSku
              ? 0.24
              : hasPendingSku
                ? 0.14
                : 0.05;

        const baseEmissive = isSelectedZone && hasPendingSku ? 0.25 : 0.06;
        const { material: mat, setAppearance } =
          this.materials.createPalsCellMaterial(
            baseHex,
            baseOpacity,
            baseEmissive
          );

        const cellMesh = new Mesh(cellGeo, mat);
        cellMesh.position.set(lx, ly, zSurfaceOffset);
        cellMesh.name = `pals_${parentInstanceId}_${zone.zone_empty}_${c}_${r}`;
        cellMesh.userData = {
          pickKind: "pals_cell",
          parentInstanceId,
          zoneEmpty: zone.zone_empty,
          col: c,
          row: r,
        };

        const cellWire = new LineSegments(
          wireGeo,
          new LineBasicMaterial({
            color: baseHex,
            transparent: true,
            opacity: isSelectedZone || hasPendingSku ? 0.52 : 0.18,
          })
        );
        cellMesh.add(cellWire);
        emptyObj.add(cellMesh);

        this.pickables.push(cellMesh);
        this.palsCells.push({
          mesh: cellMesh,
          parentInstanceId,
          zoneEmpty: zone.zone_empty,
          col: c,
          row: r,
          occupied,
          blocked,
          cols: zone.pals_cols,
          rows: zone.pals_rows,
          baseHex,
          baseOpacity,
          baseEmissive,
          setAppearance,
        });
      }
    }
  }

  private buildPortLinkArcs(
    build: BuildTreeV5,
    evaluation: BuildEvaluationV5 | null,
    placedById: Map<string, PlacedNodeRecord>
  ): void {
    const links: PortLinkValidation[] =
      evaluation?.port_link_results.length
        ? evaluation.port_link_results
        : build.port_links.map((link) => ({
            link,
            valid: true,
            port_type: null,
            error: null,
          }));

    if (links.length === 0) return;

    const linksGroup = new Group();
    linksGroup.name = "port_links_group";

    const pFrom = new Vector3();
    const pTo = new Vector3();
    const mid = new Vector3();
    const centerRef = new Vector3(0, 0.34, 0);
    const outDir = new Vector3();

    links.forEach((plv, idx) => {
      const fromRec = placedById.get(plv.link.from_instance);
      const toRec = placedById.get(plv.link.to_instance);
      if (!fromRec || !toRec) return;

      const fromEmpty =
        fromRec.empties.get(plv.link.from_port) ?? fromRec.rootGroup;
      const toEmpty = toRec.empties.get(plv.link.to_port) ?? toRec.rootGroup;

      fromEmpty.getWorldPosition(pFrom);
      toEmpty.getWorldPosition(pTo);

      if (pFrom.distanceToSquared(pTo) < 1e-6) {
        pTo.y += 0.05;
      }

      mid.copy(pFrom).add(pTo).multiplyScalar(0.5);
      outDir.copy(mid).sub(centerRef);
      if (outDir.lengthSq() < 1e-5) {
        outDir.set(0, 0.1, 1);
      } else {
        outDir.normalize();
      }
      const archDist = Math.max(0.06, pFrom.distanceTo(pTo) * 0.28);
      mid.addScaledVector(outDir, archDist);
      mid.y += 0.03;

      const curve = new CatmullRomCurve3([
        pFrom.clone(),
        mid.clone(),
        pTo.clone(),
      ]);
      const tubeGeo = new TubeGeometry(curve, 24, 0.0042, 8, false);
      const arcHex = plv.valid
        ? DIAGNOSTIC_COLORS.validLinkHex
        : DIAGNOSTIC_COLORS.invalidLinkHex;
      const arcMat = this.materials.createUtilityMaterial({
        hex: arcHex,
        roughness: 0.35,
        metalness: 0.1,
        emissiveHex: arcHex,
        emissiveStrength: plv.valid ? 0.55 : 0.9,
        nirResponsive: true,
      });

      const tube = new Mesh(tubeGeo, arcMat);
      tube.name = `port_link_arc_${idx}`;
      tube.raycast = () => {};
      linksGroup.add(tube);
      this.portLinkEntries.push({
        fromZone: fromRec.rigZone,
        toZone: toRec.rigZone,
        mesh: tube,
      });
    });

    this.rigRoot.add(linksGroup);
  }

  public setHoveredPalsCell(
    hover: {
      parentInstanceId: string;
      zoneEmpty: string;
      col: number;
      row: number;
    } | null
  ): void {
    const changed =
      this.hoveredCell?.parentInstanceId !== hover?.parentInstanceId ||
      this.hoveredCell?.zoneEmpty !== hover?.zoneEmpty ||
      this.hoveredCell?.col !== hover?.col ||
      this.hoveredCell?.row !== hover?.row;
    if (!changed) return;
    this.hoveredCell = hover;
    this.refreshPalsHoverColors();
  }

  private refreshPalsHoverColors(): void {
    const h = this.hoveredCell;
    const fpCols = this.lastPendingItem?.pals_footprint?.cols ?? 1;
    const fpRows = this.lastPendingItem?.pals_footprint?.rows ?? 1;
    const isSoftGoods =
      (this.lastPendingItem?.material_rigidity ?? "soft_goods") === "soft_goods";

    let outOfBounds = false;
    let hasCollision = false;

    if (h) {
      const sample = this.palsCells.find(
        (c) =>
          c.parentInstanceId === h.parentInstanceId &&
          c.zoneEmpty === h.zoneEmpty
      );
      if (sample) {
        if (h.col + fpCols > sample.cols || h.row + fpRows > sample.rows) {
          outOfBounds = true;
        }
        for (const cell of this.palsCells) {
          if (
            cell.parentInstanceId === h.parentInstanceId &&
            cell.zoneEmpty === h.zoneEmpty &&
            cell.col >= h.col &&
            cell.col < h.col + fpCols &&
            cell.row >= h.row &&
            cell.row < h.row + fpRows
          ) {
            if (cell.occupied || cell.blocked) {
              hasCollision = true;
            }
          }
        }
      }
    }

    for (const cell of this.palsCells) {
      const inFootprint =
        h !== null &&
        cell.parentInstanceId === h.parentInstanceId &&
        cell.zoneEmpty === h.zoneEmpty &&
        cell.col >= h.col &&
        cell.col < h.col + fpCols &&
        cell.row >= h.row &&
        cell.row < h.row + fpRows;

      if (inFootprint) {
        const previewHex = outOfBounds
          ? DIAGNOSTIC_COLORS.redBlockHex
          : hasCollision
            ? isSoftGoods
              ? DIAGNOSTIC_COLORS.amberToleranceHex
              : DIAGNOSTIC_COLORS.redBlockHex
            : DIAGNOSTIC_COLORS.accentCyanHex;
        cell.setAppearance(previewHex, 0.62, 0.55);
      } else {
        cell.setAppearance(cell.baseHex, cell.baseOpacity, cell.baseEmissive);
      }
    }
  }

  public pick(
    ndcX: number,
    ndcY: number,
    camera: Parameters<Raycaster["setFromCamera"]>[1],
    preferPalsCell: boolean
  ): PickTarget | null {
    this.ndc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndc, camera);
    const visiblePickables = this.pickables.filter(isObjectEffectivelyVisible);
    const hits = this.raycaster.intersectObjects(visiblePickables, false);
    if (hits.length === 0) return null;

    if (preferPalsCell) {
      const palsHit = hits.find(
        (hit) => hit.object.userData?.pickKind === "pals_cell"
      );
      if (palsHit) {
        const d = palsHit.object.userData;
        return {
          kind: "pals_cell",
          parentInstanceId: String(d.parentInstanceId),
          zoneEmpty: String(d.zoneEmpty),
          col: Number(d.col),
          row: Number(d.row),
        };
      }
    }

    for (const hit of hits) {
      const d = hit.object.userData;
      if (!d) continue;
      if (d.pickKind === "pals_cell" && preferPalsCell) {
        return {
          kind: "pals_cell",
          parentInstanceId: String(d.parentInstanceId),
          zoneEmpty: String(d.zoneEmpty),
          col: Number(d.col),
          row: Number(d.row),
        };
      }
      if (d.pickKind === "zone") {
        return {
          kind: "zone",
          parentInstanceId: String(d.parentInstanceId),
          zoneEmpty: String(d.zoneEmpty),
        };
      }
      if (d.pickKind === "instance") {
        return {
          kind: "instance",
          instanceId: String(d.instanceId),
          skuId: String(d.skuId),
        };
      }
    }
    return null;
  }

  public getRigCenter(): Vector3 {
    const box = new Box3().setFromObject(this.rigRoot);
    if (box.isEmpty()) return new Vector3(0, 0.38, 0);
    return box.getCenter(new Vector3());
  }

  private refreshInstrumentationAndGizmo(selectedInstanceId: string | null): void {
    // 1. Center of Mass across placed items weighted by grams
    let totalGrams = 0;
    let frontGrams = 0;
    let rearGrams = 0;
    const weightedPos = new Vector3();

    for (const rec of this.placedById.values()) {
      if (!this.visibleZones[rec.rigZone]) continue;
      const g = Math.max(10, rec.item?.weight_grams ?? 100);
      const c =
        rec.worldBox && !rec.worldBox.isEmpty()
          ? rec.worldBox.getCenter(new Vector3())
          : rec.rootGroup.getWorldPosition(new Vector3());
      weightedPos.addScaledVector(c, g);
      totalGrams += g;
      if (c.z >= 0) frontGrams += g;
      else rearGrams += g;
    }

    if (totalGrams > 0) {
      weightedPos.divideScalar(totalGrams);
      this.lastCog = {
        point: weightedPos,
        totalGrams,
        frontPct: Math.round((frontGrams / totalGrams) * 100),
        rearPct: Math.round((rearGrams / totalGrams) * 100),
      };
    } else {
      this.lastCog = null;
    }

    // 2. Selected instance brackets + gizmo binding + active zone/port pins
    const selectedRec = selectedInstanceId
      ? this.placedById.get(selectedInstanceId) ?? null
      : null;

    const anchorPins: Array<{
      id: string;
      label: string;
      kind: "zone" | "port";
      worldPos: Vector3;
      normalDir: Vector3;
    }> = [];

    if (selectedRec && this.visibleZones[selectedRec.rigZone]) {
      const selCenter =
        selectedRec.worldBox && !selectedRec.worldBox.isEmpty()
          ? selectedRec.worldBox.getCenter(new Vector3())
          : selectedRec.rootGroup.getWorldPosition(new Vector3());

      // Collect primary zone/socket pins on selected record (cap to crisp top 5)
      let zonePins = 0;
      for (const [emptyName, emptyObj] of selectedRec.empties.entries()) {
        if (emptyName === "zone_mount" || emptyName.startsWith("sock_mag_")) continue;
        const isPort = emptyName.startsWith("port_");
        if (!isPort && zonePins >= 4) continue;
        if (!isPort) zonePins += 1;

        const wp = emptyObj.getWorldPosition(new Vector3());
        const normal = wp.clone().sub(selCenter);
        if (normal.lengthSq() < 1e-5) normal.set(0, 0, 1);
        else normal.normalize();

        anchorPins.push({
          id: `${selectedRec.node.instance_id}_${emptyName}`,
          label: emptyName,
          kind: isPort ? "port" : "zone",
          worldPos: wp,
          normalDir: normal,
        });
      }

      // Attach 3D Transform Gizmo at selected node's world pivot (proud of root torso face so axes stay clear)
      const parentObj = selectedRec.rootGroup.parent;
      const parentMat = parentObj
        ? parentObj.matrixWorld.clone()
        : new Matrix4();
      const gizmoPivot = selCenter.clone();
      if (selectedRec.isRoot) {
        gizmoPivot.z += selectedRec.boundingSize[2] * 0.5 + 0.035;
      }
      this.gizmo.attachToTarget({
        instanceId: selectedRec.node.instance_id,
        worldPivot: gizmoPivot,
        parentWorldMatrix: parentMat,
        localPos: selectedRec.rootGroup.position.clone(),
        localQuat: selectedRec.rootGroup.quaternion.clone(),
      });
    } else {
      this.gizmo.attachToTarget(null);
    }

    const selectedLabel = selectedRec ? selectedRec.node.instance_id : null;

    this.instrumentation.rebuild({
      rigBox: this.lastRigBox,
      selectedBox:
        selectedRec && this.visibleZones[selectedRec.rigZone] && selectedRec.worldBox
          ? selectedRec.worldBox
          : null,
      selectedLabel,
      selectedInstanceId,
      cog: this.lastCog,
      anchorPins,
      calipers: this.lastCalipers,
      nirAuditMode: this.nirAuditActive,
      irLightPos: this.irSpotLight.position.clone(),
      irTargetPos: this.irSpotTarget.position.clone(),
    });
  }

  public pickGizmoAxis(
    ndcX: number,
    ndcY: number,
    camera: Camera
  ): GizmoAxis | null {
    return this.gizmo.pickHandle(ndcX, ndcY, camera);
  }

  public setGizmoHoveredAxis(axis: GizmoAxis | null): void {
    this.gizmo.setHoveredAxis(axis);
  }

  public beginGizmoDrag(
    axis: GizmoAxis,
    ndcX: number,
    ndcY: number,
    camera: Camera
  ): boolean {
    return this.gizmo.beginDrag(axis, ndcX, ndcY, camera);
  }

  public updateGizmoDrag(
    ndcX: number,
    ndcY: number,
    camera: Camera
  ): {
    instanceId: string;
    transform: [number, number, number, number, number, number, number];
  } | null {
    const transform = this.gizmo.updateDrag(ndcX, ndcY, camera);
    const id = this.gizmo.getTargetInstanceId();
    if (!transform || !id) return null;
    const rec = this.placedById.get(id);
    if (rec) {
      rec.rootGroup.position.set(transform[0], transform[1], transform[2]);
      rec.rootGroup.updateMatrixWorld(true);
    }
    return { instanceId: id, transform };
  }

  public endGizmoDrag(): void {
    this.gizmo.endDrag();
  }

  public isGizmoDragging(): boolean {
    return this.gizmo.isDragging();
  }

  public probeCursor(
    ndcX: number,
    ndcY: number,
    camera: Camera
  ): CursorProbeReadout | null {
    this.ndc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndc, camera);
    const visibleGear = this.pickables.filter(
      (m) => m.userData?.pickKind === "instance" && isObjectEffectivelyVisible(m)
    );
    const hits = this.raycaster.intersectObjects(visibleGear, false);
    if (hits.length === 0) return null;

    const hit = hits[0];
    const d = hit.object.userData ?? {};
    const instanceId = d.instanceId ? String(d.instanceId) : null;
    const rec = instanceId ? this.placedById.get(instanceId) : undefined;
    return {
      worldMm: [
        Math.round(hit.point.x * 1000),
        Math.round(hit.point.y * 1000),
        Math.round(hit.point.z * 1000),
      ],
      instanceId,
      skuId: d.skuId ? String(d.skuId) : null,
      materialSlot: d.materialSlot ? String(d.materialSlot) : null,
      nirReflectance: rec ? Math.round(rec.nirReflectance * 100) : null,
    };
  }

  public projectCadCallouts(
    camera: Camera,
    width: number,
    height: number
  ): ProjectedCadCallout[] {
    return this.instrumentation.projectCallouts(camera, width, height);
  }

  public getTelemetrySummary(): RigTelemetrySummary {
    return {
      cog: this.lastCog,
      triangleCount: this.totalTriangleCount,
      caliperCount: this.lastCalipers.length,
    };
  }

  public dispose(): void {
    this.disposed = true;
    this.onAssetsUpdated = null;
    for (const zg of this.zoneGroups.values()) {
      while (zg.children.length > 0) {
        const child = zg.children[0];
        zg.remove(child);
        disposeObjectSubtree(child);
      }
    }
    for (let i = this.rigRoot.children.length - 1; i >= 0; i--) {
      const child = this.rigRoot.children[i];
      if (!child.name.startsWith("rig_zone_")) {
        this.rigRoot.remove(child);
        disposeObjectSubtree(child);
      }
    }
    this.gizmo.dispose();
    this.instrumentation.dispose();
    disposeObjectSubtree(this.studioGroup);
    this.materials.dispose();
  }
}
