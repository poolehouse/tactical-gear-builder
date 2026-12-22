import {
  AmbientLight,
  Box3,
  BoxGeometry,
  CatmullRomCurve3,
  Color,
  DirectionalLight,
  EdgesGeometry,
  GridHelper,
  Group,
  HemisphereLight,
  LineBasicMaterial,
  LineSegments,
  Mesh,
  PlaneGeometry,
  Raycaster,
  RingGeometry,
  Scene,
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
  SuasFitmentStatus,
} from "../types";
import {
  buildArticulatedGearAsset,
  createPortMarkerMesh,
  createSelectionRing,
  PALS_CELL_PITCH_M,
} from "./geometryHelpers";
import {
  createRigMaterialController,
  DIAGNOSTIC_COLORS,
  type DiagnosticTintMode,
  type NirAuditClass,
  type RigMaterialController,
} from "./materials";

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

export interface RigSceneOptions {
  selectedInstanceId: string | null;
  selectedZoneEmpty: string | null;
  pendingSku: string | null;
  nirAuditMode: boolean;
}

interface PlacedNodeRecord {
  node: BuildNode;
  parentId: string | null;
  item: CatalogItemV5 | null;
  evalNode: NodeEvaluationV5 | null;
  rootGroup: Group;
  empties: Map<string, Group>;
  boundingSize: [number, number, number];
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
  const state = new Uint8Array(flat.length); // 0 unvisited, 1 visiting, 2 done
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

function disposeObjectSubtree(obj: Group): void {
  obj.traverse((child) => {
    const maybeMesh = child as Mesh;
    if (maybeMesh.geometry) {
      maybeMesh.geometry.dispose();
    }
    const mat = (maybeMesh as { material?: unknown }).material;
    if (Array.isArray(mat)) {
      mat.forEach((m) => {
        if (m && typeof (m as { dispose?: () => void }).dispose === "function") {
          (m as { dispose: () => void }).dispose();
        }
      });
    } else if (mat && typeof (mat as { dispose?: () => void }).dispose === "function") {
      (mat as { dispose: () => void }).dispose();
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

/**
 * Deterministic 3D tactical rig scene manager wrapping Three.js WebGPU scene
 * graph, articulated asset assembly, PALS interactive grid cells, sUAS
 * InternalBay wireframes, PortLink arcs, and pointer raycasting.
 */
export class TacticalRigScene {
  public readonly scene: Scene;
  public readonly materials: RigMaterialController;

  private readonly rigRoot: Group;
  private readonly studioGroup: Group;
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();

  private pickables: Mesh[] = [];
  private palsCells: PalsCellVisual[] = [];
  private hoveredCell: { parentInstanceId: string; zoneEmpty: string; col: number; row: number } | null =
    null;
  private lastPendingItem: CatalogItemV5 | null = null;

  constructor() {
    this.scene = new Scene();
    this.scene.background = new Color("#080e1a");

    this.materials = createRigMaterialController();
    this.studioGroup = new Group();
    this.studioGroup.name = "studio_environment";
    this.rigRoot = new Group();
    this.rigRoot.name = "tactical_rig_root";

    this.setupLightingAndStudio();
    this.scene.add(this.studioGroup);
    this.scene.add(this.rigRoot);
  }

  private setupLightingAndStudio(): void {
    const hemi = new HemisphereLight("#dbeafe", "#0f172a", 1.15);
    const ambient = new AmbientLight("#cbd5e1", 0.55);

    const keyLight = new DirectionalLight("#ffffff", 2.05);
    keyLight.position.set(1.8, 2.6, 2.2);

    const rimLight = new DirectionalLight("#93c5fd", 1.1);
    rimLight.position.set(-1.9, 1.8, -2.0);

    const backFill = new DirectionalLight("#e2e8f0", 0.85);
    backFill.position.set(0.0, 0.9, -2.4);

    this.studioGroup.add(hemi, ambient, keyLight, rimLight, backFill);

    // Subtle tactical range-finder floor grid + datum ring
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

  public setNirAuditMode(enabled: boolean): void {
    this.materials.setNirAuditMode(enabled);
    this.scene.background = new Color(enabled ? "#040912" : "#080e1a");
  }

  public setTime(seconds: number): void {
    this.materials.setTime(seconds);
  }

  public rebuild(
    build: BuildTreeV5,
    catalog: CatalogV5 | null,
    evaluation: BuildEvaluationV5 | null,
    options: RigSceneOptions
  ): void {
    this.setNirAuditMode(options.nirAuditMode);

    // Clear previous rig geometry cleanly
    while (this.rigRoot.children.length > 0) {
      const child = this.rigRoot.children[0];
      this.rigRoot.remove(child);
      if (child instanceof Group) {
        disposeObjectSubtree(child);
      }
    }
    this.pickables = [];
    this.palsCells = [];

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

    const placedById = new Map<string, PlacedNodeRecord>();

    for (const entry of flat) {
      const node = entry.node;
      const item = itemBySku.get(node.sku_id) ?? null;
      const evalNode = evalById.get(node.instance_id) ?? null;
      const isRoot = entry.parentId === null;

      // Determine NIR audit status strictly from engine evaluation + item metadata
      let nirAuditClass: NirAuditClass = "compliant";
      if (!item || item.nir_status === "non_nir") {
        nirAuditClass = "non_nir";
      } else if (item.nir_status === "requires_wrap") {
        nirAuditClass = evalNode?.effective_nir_compliant
          ? "compliant"
          : "requires_wrap_exposed";
      }

      // Determine diagnostic collision mode strictly from engine evaluation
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
      const internalBayZone = item?.mount_zones.find(
        (z) => z.interface === "internal_bay"
      );

      const asset = buildArticulatedGearAsset(
        {
          materials: this.materials,
          instanceId: node.instance_id,
          skuId: node.sku_id,
          category: item?.category ?? "pouch",
          rigZone: item?.rig_zone ?? node.rig_zone,
          colorway: node.colorway ?? buildColorway,
          nirAuditClass,
          nirReflectance: item?.default_nir_reflectance ?? 0.5,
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

      // Register pickable meshes
      asset.root.traverse((obj) => {
        if (obj instanceof Mesh && obj.userData?.pickKind === "instance") {
          this.pickables.push(obj);
        }
      });

      // Attach to parent empty or rigRoot
      const parentRec = entry.parentId
        ? placedById.get(entry.parentId) ?? null
        : null;

      if (parentRec) {
        const targetEmptyName =
          node.target_zone_empty ??
          (item?.is_nir_wrap ? "zone_wrap" : "zone_mount");
        const targetEmpty =
          parentRec.empties.get(targetEmptyName) ??
          parentRec.empties.get("zone_mount") ??
          parentRec.rootGroup;

        targetEmpty.add(asset.root);

        if (node.override_transform) {
          const [tx, ty, tz, qx, qy, qz, qw] = node.override_transform;
          asset.root.position.set(tx, ty, tz);
          asset.root.quaternion.set(qx, qy, qz, qw);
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
            asset.root.position.set(lx, ly, 0.002);
          }
        } else if (targetEmptyName === "sock_internal_bay") {
          asset.root.position.set(0, 0, 0);
        } else if (item?.is_nir_wrap) {
          asset.root.position.set(0, 0, 0);
        }
      } else {
        this.rigRoot.add(asset.root);
        if (node.override_transform) {
          const [tx, ty, tz, qx, qy, qz, qw] = node.override_transform;
          asset.root.position.set(tx, ty, tz);
          asset.root.quaternion.set(qx, qy, qz, qw);
        }
      }

      // Diagnostic 10mm Amber Tolerance Shell / Red Hard-Block Shell
      if (diagnosticMode !== "normal") {
        const [bw, bh, bd] = asset.boundingSize;
        const margin = diagnosticMode === "amber_tolerance" ? 0.02 : 0.012; // 10mm per side for amber tolerance
        const diagHex =
          diagnosticMode === "amber_tolerance"
            ? DIAGNOSTIC_COLORS.amberToleranceHex
            : DIAGNOSTIC_COLORS.redBlockHex;
        const shellGeo = new BoxGeometry(bw + margin, bh + margin, bd + margin);
        const shellCenterZ = isRoot ? 0 : bd * 0.5;
        const shellCenterY = isRoot ? 0.34 : 0;

        const wire = new LineSegments(
          new EdgesGeometry(shellGeo),
          new LineBasicMaterial({ color: diagHex })
        );
        wire.position.set(0, shellCenterY, shellCenterZ);
        asset.root.add(wire);

        const glowMat = this.materials.createUtilityMaterial({
          hex: diagHex,
          transparent: true,
          opacity: diagnosticMode === "amber_tolerance" ? 0.14 : 0.22,
          emissiveHex: diagHex,
          emissiveStrength: 0.35,
          doubleSide: true,
        });
        const shellMesh = new Mesh(shellGeo, glowMat);
        shellMesh.position.set(0, shellCenterY, shellCenterZ);
        shellMesh.raycast = () => {};
        asset.root.add(shellMesh);
      }

      // Selection ring
      if (selected) {
        const ring = createSelectionRing(this.materials, asset.boundingSize);
        ring.position.set(
          0,
          isRoot ? 0.34 : 0,
          isRoot ? 0 : asset.boundingSize[2] * 0.5
        );
        ring.raycast = () => {};
        asset.root.add(ring);
      }

      // Material coverage overhang indicator if wider/taller than attachment footprint
      if (item?.material_coverage && item.pals_footprint) {
        const cov = item.material_coverage;
        const fp = item.pals_footprint;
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
          asset.root.add(covPlane);
        }
      }

      // Mount interactive PALS cells, zone handles, InternalBay wireframes, and port markers
      if (item) {
        this.attachZonesAndInteractiveCells(
          node,
          item,
          asset.empties,
          occupiedPalsByZone,
          collidingPalsByZone,
          flat,
          evalById,
          options
        );
      }

      placedById.set(node.instance_id, {
        node,
        parentId: entry.parentId,
        item,
        evalNode,
        rootGroup: asset.root,
        empties: asset.empties,
        boundingSize: asset.boundingSize,
      });
    }

    // Ensure world matrices are updated before generating world-space PortLink curves
    this.rigRoot.updateMatrixWorld(true);
    this.buildPortLinkArcs(build, evaluation, placedById);
    this.refreshPalsHoverColors();
  }

  private attachZonesAndInteractiveCells(
    node: BuildNode,
    item: CatalogItemV5,
    empties: Map<string, Group>,
    occupiedPalsByZone: Map<string, Set<string>>,
    collidingPalsByZone: Map<string, Set<string>>,
    flat: FlatBuildEntry[],
    evalById: Map<string, NodeEvaluationV5>,
    options: RigSceneOptions
  ): void {
    const isZoneSelected =
      options.selectedInstanceId === node.instance_id;

    for (const zone of item.mount_zones) {
      const emptyGroup = empties.get(zone.zone_empty);
      if (!emptyGroup) continue;

      if (zone.pals_cols > 0 && zone.pals_rows > 0) {
        this.buildPalsGridCells(
          node.instance_id,
          zone,
          emptyGroup,
          occupiedPalsByZone.get(`${node.instance_id}::${zone.zone_empty}`),
          collidingPalsByZone.get(`${node.instance_id}::${zone.zone_empty}`),
          isZoneSelected && options.selectedZoneEmpty === zone.zone_empty,
          options.pendingSku !== null
        );
      } else if (zone.interface === "internal_bay" && zone.internal_bay_mm) {
        // sUAS InternalBay wireframe envelope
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
        emptyGroup.add(bayWire);

        // Clickable bay handle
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
        emptyGroup.add(bayHandle);
        this.pickables.push(bayHandle);
      } else {
        // Socket / zipper / wrap zone beacon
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
        beacon.position.set(0, 0, 0.008);
        beacon.name = `zone_beacon_${node.instance_id}_${zone.zone_empty}`;
        beacon.userData = {
          pickKind: "zone",
          parentInstanceId: node.instance_id,
          zoneEmpty: zone.zone_empty,
        };
        emptyGroup.add(beacon);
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
    emptyGroup: Group,
    occupiedSet: Set<string> | undefined,
    collidingSet: Set<string> | undefined,
    isSelectedZone: boolean,
    hasPendingSku: boolean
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

        const baseHex = colliding || blocked
          ? DIAGNOSTIC_COLORS.redBlockHex
          : occupied
            ? "#64748b"
            : isSelectedZone || hasPendingSku
              ? DIAGNOSTIC_COLORS.accentCyanHex
              : "#38bdf8";

        const baseOpacity = colliding || blocked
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
        cellMesh.position.set(lx, ly, 0.005);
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
        emptyGroup.add(cellMesh);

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
    const hits = this.raycaster.intersectObjects(this.pickables, false);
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
    if (box.isEmpty()) return new Vector3(0, 0.34, 0);
    return box.getCenter(new Vector3());
  }

  public dispose(): void {
    while (this.rigRoot.children.length > 0) {
      const child = this.rigRoot.children[0];
      this.rigRoot.remove(child);
      if (child instanceof Group) disposeObjectSubtree(child);
    }
    disposeObjectSubtree(this.studioGroup);
    this.materials.dispose();
  }
}
