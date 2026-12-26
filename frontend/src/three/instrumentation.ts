import {
  Box3,
  BufferGeometry,
  Camera,
  ConeGeometry,
  CylinderGeometry,
  Float32BufferAttribute,
  Group,
  LineBasicMaterial,
  LineSegments,
  Matrix4,
  Mesh,
  MeshStandardNodeMaterial,
  Plane,
  PlaneGeometry,
  Quaternion,
  Raycaster,
  RingGeometry,
  SphereGeometry,
  TorusGeometry,
  Vector2,
  Vector3,
} from "three/webgpu";
import type { RigMaterialController } from "./materials";

export type GizmoAxis = "x" | "y" | "z" | "xy";

export interface ObbCaliperEntry {
  pointA: Vector3;
  pointB: Vector3;
  severity: "amber_soft" | "red_rigid";
  label: string;
}

export interface CadCalloutAnchor {
  id: string;
  label: string;
  sublabel?: string;
  kind: "node" | "cog" | "zone" | "port" | "caliper";
  worldPos: Vector3;
}

export interface ProjectedCadCallout {
  id: string;
  label: string;
  sublabel?: string;
  kind: "node" | "cog" | "zone" | "port" | "caliper";
  xPx: number;
  yPx: number;
  visible: boolean;
}

export interface CenterOfMassMetrics {
  point: Vector3;
  totalGrams: number;
  frontPct: number;
  rearPct: number;
}

export interface InstrumentationBuildSpec {
  rigBox: Box3;
  selectedBox: Box3 | null;
  selectedLabel: string | null;
  selectedInstanceId: string | null;
  cog: CenterOfMassMetrics | null;
  anchorPins: {
    id: string;
    label: string;
    kind: "zone" | "port";
    worldPos: Vector3;
    normalDir: Vector3;
  }[];
  calipers: ObbCaliperEntry[];
  nirAuditMode: boolean;
  irLightPos: Vector3;
  irTargetPos: Vector3;
}

function disposeGroupContents(group: Group): void {
  while (group.children.length > 0) {
    const child = group.children[0];
    group.remove(child);
    child.traverse((obj) => {
      const m = obj as Mesh | LineSegments;
      if (m.geometry) {
        m.geometry.dispose();
      }
      const mat = (m as { material?: unknown }).material;
      if (Array.isArray(mat)) {
        mat.forEach((entry) => {
          if (
            entry &&
            typeof (entry as { dispose?: () => void }).dispose === "function" &&
            !(entry as { userData?: { managedByController?: boolean } }).userData
              ?.managedByController
          ) {
            (entry as { dispose: () => void }).dispose();
          }
        });
      } else if (
        mat &&
        typeof (mat as { dispose?: () => void }).dispose === "function" &&
        !(mat as { userData?: { managedByController?: boolean } }).userData
          ?.managedByController
      ) {
        (mat as { dispose: () => void }).dispose();
      }
    });
  }
}

export interface TransformTargetBinding {
  instanceId: string;
  worldPivot: Vector3;
  parentWorldMatrix: Matrix4;
  localPos: Vector3;
  localQuat: Quaternion;
}

interface GizmoAxisVisual {
  axis: GizmoAxis;
  hitMesh: Mesh;
  visualMeshes: Mesh[];
  material: MeshStandardNodeMaterial;
  baseColor: number;
  hoverColor: number;
}

/**
 * Interactive 3D CAD Transform Gizmo (X / Y / Z arrows + XY micro-plane).
 * All geometry and materials live strictly on `three/webgpu` (`MeshStandardNodeMaterial`).
 */
export class TransformGizmo3D {
  public readonly group = new Group();
  private readonly raycaster = new Raycaster();
  private readonly ndc = new Vector2();
  private readonly pickables: Mesh[] = [];
  private readonly axisVisuals: GizmoAxisVisual[] = [];

  private target: TransformTargetBinding | null = null;
  private enabled = true;
  private activeAxis: GizmoAxis | null = null;
  private hoveredAxis: GizmoAxis | null = null;

  private readonly dragPlane = new Plane();
  private readonly dragStartHit = new Vector3();
  private readonly dragStartLocalPos = new Vector3();
  private readonly dragParentInv = new Matrix4();
  private readonly scratchHit = new Vector3();
  private readonly scratchDeltaWorld = new Vector3();
  private readonly scratchWorldOrigin = new Vector3();
  private readonly scratchWorldEnd = new Vector3();
  private readonly scratchLocalStart = new Vector3();
  private readonly scratchLocalEnd = new Vector3();
  private readonly scratchLocalDelta = new Vector3();

  constructor(private readonly materials: RigMaterialController) {
    this.group.name = "transform_gizmo_3d";
    this.group.visible = false;
    this.buildGeometry();
  }

  private createAxisMaterial(hexNum: number): MeshStandardNodeMaterial {
    const mat = this.materials.createUtilityMaterial({
      hex: `#${hexNum.toString(16).padStart(6, "0")}`,
      roughness: 0.25,
      metalness: 0.1,
      emissiveHex: `#${hexNum.toString(16).padStart(6, "0")}`,
      emissiveStrength: 0.55,
      transparent: true,
      opacity: 0.94,
    });
    return mat;
  }

  private buildGeometry(): void {
    const axisLen = 0.135;
    const shaftGeo = new CylinderGeometry(0.0032, 0.0032, axisLen, 10);
    const coneGeo = new ConeGeometry(0.011, 0.032, 12);
    const hitGeo = new CylinderGeometry(0.018, 0.018, axisLen + 0.04, 8);
    const hitMat = this.materials.createUtilityMaterial({
      hex: "#ffffff",
      transparent: true,
      opacity: 0.0,
    });
    hitMat.depthWrite = false;

    const specs: {
      axis: "x" | "y" | "z";
      color: number;
      hover: number;
      dir: [number, number, number];
      rot: [number, number, number];
    }[] = [
      { axis: "x", color: 0xf87171, hover: 0xfca5a5, dir: [1, 0, 0], rot: [0, 0, -Math.PI / 2] },
      { axis: "y", color: 0x34d399, hover: 0x6ee7b7, dir: [0, 1, 0], rot: [0, 0, 0] },
      { axis: "z", color: 0x38bdf8, hover: 0x7dd3fc, dir: [0, 0, 1], rot: [Math.PI / 2, 0, 0] },
    ];

    for (const spec of specs) {
      const mat = this.createAxisMaterial(spec.color);
      const axisGroup = new Group();
      axisGroup.name = `gizmo_axis_${spec.axis}`;
      axisGroup.rotation.set(spec.rot[0], spec.rot[1], spec.rot[2]);

      const shaft = new Mesh(shaftGeo, mat);
      shaft.position.set(0, axisLen * 0.5 + 0.012, 0);
      shaft.raycast = () => {};

      const cone = new Mesh(coneGeo, mat);
      cone.position.set(0, axisLen + 0.028, 0);
      cone.raycast = () => {};

      const hitMesh = new Mesh(hitGeo, hitMat);
      hitMesh.position.set(0, axisLen * 0.55 + 0.01, 0);
      hitMesh.name = `gizmo_hit_${spec.axis}`;
      hitMesh.userData = { pickKind: "gizmo", axis: spec.axis };

      axisGroup.add(shaft, cone, hitMesh);
      this.group.add(axisGroup);
      this.pickables.push(hitMesh);
      this.axisVisuals.push({
        axis: spec.axis,
        hitMesh,
        visualMeshes: [shaft, cone],
        material: mat,
        baseColor: spec.color,
        hoverColor: spec.hover,
      });
    }

    // Center pivot sphere
    const centerMat = this.createAxisMaterial(0xfbbf24);
    const centerSphere = new Mesh(new SphereGeometry(0.014, 14, 10), centerMat);
    centerSphere.name = "gizmo_center_sphere";
    centerSphere.raycast = () => {};
    this.group.add(centerSphere);

    // XY plane drag square handle
    const xyMat = this.materials.createUtilityMaterial({
      hex: "#5eead4",
      emissiveHex: "#5eead4",
      emissiveStrength: 0.45,
      transparent: true,
      opacity: 0.36,
      doubleSide: true,
    });
    const xyPlane = new Mesh(new PlaneGeometry(0.036, 0.036), xyMat);
    xyPlane.name = "gizmo_hit_xy";
    xyPlane.position.set(0.032, 0.032, 0);
    xyPlane.userData = { pickKind: "gizmo", axis: "xy" as GizmoAxis };
    this.group.add(xyPlane);
    this.pickables.push(xyPlane);
    this.axisVisuals.push({
      axis: "xy",
      hitMesh: xyPlane,
      visualMeshes: [xyPlane],
      material: xyMat,
      baseColor: 0x5eead4,
      hoverColor: 0xa7f3d0,
    });
  }

  public setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.group.visible = this.enabled && this.target !== null;
  }

  public attachToTarget(binding: TransformTargetBinding | null): void {
    this.target = binding;
    if (binding) {
      this.group.position.copy(binding.worldPivot);
    }
    this.group.visible = this.enabled && binding !== null;
  }

  public getTargetInstanceId(): string | null {
    return this.target?.instanceId ?? null;
  }

  public isDragging(): boolean {
    return this.activeAxis !== null;
  }

  public pickHandle(ndcX: number, ndcY: number, camera: Camera): GizmoAxis | null {
    if (!this.group.visible) return null;
    this.group.updateMatrixWorld(true);
    this.ndc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndc, camera);
    const hits = this.raycaster.intersectObjects(this.pickables, false);
    if (hits.length === 0) return null;
    const axis = hits[0].object.userData?.axis as GizmoAxis | undefined;
    return axis ?? null;
  }

  public setHoveredAxis(axis: GizmoAxis | null): void {
    if (this.hoveredAxis === axis && this.activeAxis === null) return;
    this.hoveredAxis = axis;
    const highlight = this.activeAxis ?? axis;
    for (const v of this.axisVisuals) {
      const isLit = highlight === v.axis;
      v.material.color.setHex(isLit ? v.hoverColor : v.baseColor);
      v.material.emissive.setHex(isLit ? v.hoverColor : v.baseColor);
      if (v.axis === "xy") {
        v.material.opacity = isLit ? 0.72 : 0.36;
      } else {
        for (const m of v.visualMeshes) {
          m.scale.setScalar(isLit ? 1.18 : 1.0);
        }
      }
    }
  }

  public beginDrag(
    axis: GizmoAxis,
    ndcX: number,
    ndcY: number,
    camera: Camera
  ): boolean {
    if (!this.target || !this.group.visible) return false;
    this.activeAxis = axis;
    this.setHoveredAxis(axis);

    const origin = this.group.position.clone();
    const camDir = new Vector3();
    camera.getWorldDirection(camDir);

    if (axis === "xy") {
      // Drag plane facing Z/camera
      const normal = new Vector3(0, 0, 1);
      if (Math.abs(normal.dot(camDir)) < 0.25) {
        normal.copy(camDir).negate().normalize();
      }
      this.dragPlane.setFromNormalAndCoplanarPoint(normal, origin);
    } else {
      const axisVec =
        axis === "x"
          ? new Vector3(1, 0, 0)
          : axis === "y"
            ? new Vector3(0, 1, 0)
            : new Vector3(0, 0, 1);
      // Plane containing axisVec and maximally facing camera
      const side = new Vector3().crossVectors(axisVec, camDir);
      if (side.lengthSq() < 1e-5) {
        side.set(0, 1, 0).cross(axisVec);
      }
      const planeNormal = new Vector3().crossVectors(side, axisVec).normalize();
      this.dragPlane.setFromNormalAndCoplanarPoint(planeNormal, origin);
    }

    this.ndc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndc, camera);
    if (!this.raycaster.ray.intersectPlane(this.dragPlane, this.dragStartHit)) {
      this.activeAxis = null;
      return false;
    }

    this.dragStartLocalPos.copy(this.target.localPos);
    this.dragParentInv.copy(this.target.parentWorldMatrix).invert();
    return true;
  }

  public updateDrag(
    ndcX: number,
    ndcY: number,
    camera: Camera
  ): [number, number, number, number, number, number, number] | null {
    if (!this.activeAxis || !this.target) return null;

    this.ndc.set(ndcX, ndcY);
    this.raycaster.setFromCamera(this.ndc, camera);
    if (!this.raycaster.ray.intersectPlane(this.dragPlane, this.scratchHit)) {
      return null;
    }

    this.scratchDeltaWorld.copy(this.scratchHit).sub(this.dragStartHit);

    if (this.activeAxis === "x") {
      this.scratchDeltaWorld.y = 0;
      this.scratchDeltaWorld.z = 0;
    } else if (this.activeAxis === "y") {
      this.scratchDeltaWorld.x = 0;
      this.scratchDeltaWorld.z = 0;
    } else if (this.activeAxis === "z") {
      this.scratchDeltaWorld.x = 0;
      this.scratchDeltaWorld.y = 0;
    } else {
      this.scratchDeltaWorld.z = 0;
    }

    // Move gizmo visually in real-time
    this.group.position.copy(this.target.worldPivot).add(this.scratchDeltaWorld);

    // Convert world delta into parent-empty local space
    this.scratchWorldOrigin.copy(this.target.worldPivot);
    this.scratchWorldEnd.copy(this.target.worldPivot).add(this.scratchDeltaWorld);
    this.scratchLocalStart
      .copy(this.scratchWorldOrigin)
      .applyMatrix4(this.dragParentInv);
    this.scratchLocalEnd
      .copy(this.scratchWorldEnd)
      .applyMatrix4(this.dragParentInv);
    this.scratchLocalDelta
      .copy(this.scratchLocalEnd)
      .sub(this.scratchLocalStart);

    const nextLocal = this.dragStartLocalPos.clone().add(this.scratchLocalDelta);
    const clampAxis = (v: number) => Math.max(-0.45, Math.min(0.45, Math.round(v * 1000) / 1000));
    const q = this.target.localQuat;
    return [
      clampAxis(nextLocal.x),
      clampAxis(nextLocal.y),
      clampAxis(nextLocal.z),
      Number(q.x.toFixed(5)),
      Number(q.y.toFixed(5)),
      Number(q.z.toFixed(5)),
      Number(q.w.toFixed(5)),
    ];
  }

  public endDrag(): void {
    this.activeAxis = null;
    this.setHoveredAxis(this.hoveredAxis);
  }

  public dispose(): void {
    disposeGroupContents(this.group);
    this.pickables.length = 0;
    this.axisVisuals.length = 0;
  }
}

/**
 * 3D Spatial Instrumentation Suite:
 * - 8-corner CAD bounding brackets around selected node (no slicing torus)
 * - 3D Center-of-Mass (CoG) gyroscopic reticle + plumb laser + ground target
 * - 3D metric elevation mast & ground caliper ticks (mm precision)
 * - 3D `zone_*` / `port_*` anchor stem pins
 * - 3D OBB collision / 10mm clearance caliper vectors
 * - 3D White-Phosphor IR illuminator volumetric beam cone
 */
export class SpatialInstrumentationLayer {
  public readonly group = new Group();
  private readonly bracketsGroup = new Group();
  private readonly cogGroup = new Group();
  private readonly rulerGroup = new Group();
  private readonly pinsGroup = new Group();
  private readonly caliperGroup = new Group();
  private readonly irConeGroup = new Group();

  private irConeMesh: Mesh | null = null;
  private irBeamLine: LineSegments | null = null;
  private calloutAnchors: CadCalloutAnchor[] = [];
  private readonly scratchVec = new Vector3();

  constructor(private readonly materials: RigMaterialController) {
    this.group.name = "spatial_instrumentation_layer";
    this.bracketsGroup.name = "inst_cad_brackets";
    this.cogGroup.name = "inst_cog_gimbal";
    this.rulerGroup.name = "inst_metric_rulers";
    this.pinsGroup.name = "inst_anchor_pins";
    this.caliperGroup.name = "inst_obb_calipers";
    this.irConeGroup.name = "inst_ir_cone";

    this.group.add(
      this.bracketsGroup,
      this.cogGroup,
      this.rulerGroup,
      this.pinsGroup,
      this.caliperGroup,
      this.irConeGroup
    );
    this.group.traverse((o) => {
      o.raycast = () => {};
    });
  }

  public rebuild(spec: InstrumentationBuildSpec): void {
    disposeGroupContents(this.bracketsGroup);
    disposeGroupContents(this.cogGroup);
    disposeGroupContents(this.rulerGroup);
    disposeGroupContents(this.pinsGroup);
    disposeGroupContents(this.caliperGroup);
    this.calloutAnchors = [];

    // 1. 8-Corner CAD Selection Brackets
    if (spec.selectedBox && !spec.selectedBox.isEmpty()) {
      const box = spec.selectedBox.clone().expandByScalar(0.012);
      const min = box.min;
      const max = box.max;
      const size = box.getSize(new Vector3());
      const arm = Math.max(0.016, Math.min(0.042, Math.min(size.x, size.y, size.z) * 0.28));

      const pts: number[] = [];
      const addCorner = (cx: number, cy: number, cz: number, sx: number, sy: number, sz: number) => {
        pts.push(cx, cy, cz, cx + sx * arm, cy, cz);
        pts.push(cx, cy, cz, cx, cy + sy * arm, cz);
        pts.push(cx, cy, cz, cx, cy, cz + sz * arm);
      };

      addCorner(min.x, min.y, min.z, 1, 1, 1);
      addCorner(max.x, min.y, min.z, -1, 1, 1);
      addCorner(min.x, max.y, min.z, 1, -1, 1);
      addCorner(max.x, max.y, min.z, -1, -1, 1);
      addCorner(min.x, min.y, max.z, 1, 1, -1);
      addCorner(max.x, min.y, max.z, -1, 1, -1);
      addCorner(min.x, max.y, max.z, 1, -1, -1);
      addCorner(max.x, max.y, max.z, -1, -1, -1);

      const bracketGeo = new BufferGeometry();
      bracketGeo.setAttribute("position", new Float32BufferAttribute(pts, 3));
      const bracketMat = new LineBasicMaterial({
        color: 0x5eead4,
        transparent: true,
        opacity: 0.92,
      });
      const lines = new LineSegments(bracketGeo, bracketMat);
      lines.raycast = () => {};
      this.bracketsGroup.add(lines);

      if (spec.selectedLabel && spec.selectedInstanceId) {
        this.calloutAnchors.push({
          id: `sel_${spec.selectedInstanceId}`,
          label: spec.selectedLabel,
          sublabel: `${Math.round(size.x * 1000)}×${Math.round(size.y * 1000)}×${Math.round(size.z * 1000)}mm`,
          kind: "node",
          worldPos: new Vector3(max.x + 0.014, max.y + 0.01, (min.z + max.z) * 0.5),
        });
      }
    }

    // 2. 3D Center-of-Mass (CoG) Gimbal & Plumb Vector
    if (spec.cog && spec.cog.totalGrams > 0) {
      const p = spec.cog.point;
      const amberMat = this.materials.createUtilityMaterial({
        hex: "#fbbf24",
        emissiveHex: "#fbbf24",
        emissiveStrength: 0.72,
      });

      const core = new Mesh(new SphereGeometry(0.011, 14, 10), amberMat);
      core.position.copy(p);
      core.raycast = () => {};

      const gimbalA = new Mesh(new TorusGeometry(0.024, 0.0022, 8, 24), amberMat);
      gimbalA.position.copy(p);
      gimbalA.rotation.x = Math.PI / 2;
      gimbalA.raycast = () => {};

      const gimbalB = new Mesh(new TorusGeometry(0.024, 0.0022, 8, 24), amberMat);
      gimbalB.position.copy(p);
      gimbalB.rotation.y = Math.PI / 2;
      gimbalB.raycast = () => {};

      // Ground target ring at (p.x, 0.004, p.z)
      const groundTarget = new Mesh(
        new RingGeometry(0.022, 0.028, 24),
        this.materials.createUtilityMaterial({
          hex: "#fbbf24",
          emissiveHex: "#fbbf24",
          emissiveStrength: 0.5,
          transparent: true,
          opacity: 0.75,
        })
      );
      groundTarget.position.set(p.x, 0.004, p.z);
      groundTarget.rotation.x = -Math.PI / 2;
      groundTarget.raycast = () => {};

      // Dashed vertical plumb + crosshairs
      const linePts: number[] = [
        p.x - 0.036, p.y, p.z, p.x + 0.036, p.y, p.z,
        p.x, p.y, p.z - 0.036, p.x, p.y, p.z + 0.036,
      ];
      const segments = 12;
      for (let i = 0; i < segments; i += 2) {
        const y0 = (p.y * i) / segments;
        const y1 = (p.y * (i + 1)) / segments;
        linePts.push(p.x, y0, p.z, p.x, y1, p.z);
      }
      const plumbGeo = new BufferGeometry();
      plumbGeo.setAttribute("position", new Float32BufferAttribute(linePts, 3));
      const plumbLines = new LineSegments(
        plumbGeo,
        new LineBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.72 })
      );
      plumbLines.raycast = () => {};

      this.cogGroup.add(core, gimbalA, gimbalB, groundTarget, plumbLines);

      this.calloutAnchors.push({
        id: "cog_reticle",
        label: `CoG ${(spec.cog.totalGrams / 1000).toFixed(2)}kg`,
        sublabel: `${spec.cog.frontPct}F/${spec.cog.rearPct}R`,
        kind: "cog",
        worldPos: new Vector3(p.x + 0.03, p.y + 0.015, p.z + 0.02),
      });
    }

    // 3. 3D Metric Elevation Mast & Floor X/Z Calipers
    {
      const mastX = spec.rigBox.isEmpty()
        ? -0.34
        : Math.min(-0.32, spec.rigBox.min.x - 0.14);
      const maxH = spec.rigBox.isEmpty()
        ? 0.85
        : Math.max(0.85, Math.ceil(spec.rigBox.max.y * 10) / 10 + 0.05);

      const mastPts: number[] = [
        mastX, 0.0, 0.0, mastX, maxH, 0.0,
        mastX, 0.0, 0.0, mastX + 0.06, 0.0, 0.0,
      ];
      for (let mm = 0; mm <= Math.round(maxH * 1000); mm += 50) {
        const y = mm / 1000;
        const tickLen = mm % 100 === 0 ? 0.026 : 0.012;
        mastPts.push(mastX, y, 0.0, mastX + tickLen, y, 0.0);
      }
      // Floor X scale ticks (-300..+300mm at z = +0.26)
      mastPts.push(-0.3, 0.003, 0.26, 0.3, 0.003, 0.26);
      for (let mm = -300; mm <= 300; mm += 100) {
        const x = mm / 1000;
        mastPts.push(x, 0.003, 0.245, x, 0.003, 0.275);
      }

      const mastGeo = new BufferGeometry();
      mastGeo.setAttribute("position", new Float32BufferAttribute(mastPts, 3));
      const mastLines = new LineSegments(
        mastGeo,
        new LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.42 })
      );
      mastLines.raycast = () => {};
      this.rulerGroup.add(mastLines);
    }

    // 4. 3D Zone / Socket / Port Anchor Locator Pins
    if (spec.anchorPins.length > 0) {
      const stemPts: number[] = [];
      for (const pin of spec.anchorPins) {
        const tip = pin.worldPos.clone().addScaledVector(pin.normalDir, 0.028);
        stemPts.push(
          pin.worldPos.x,
          pin.worldPos.y,
          pin.worldPos.z,
          tip.x,
          tip.y,
          tip.z
        );
        this.calloutAnchors.push({
          id: pin.id,
          label: pin.label,
          kind: pin.kind,
          worldPos: tip,
        });
      }
      const stemGeo = new BufferGeometry();
      stemGeo.setAttribute("position", new Float32BufferAttribute(stemPts, 3));
      const stemLines = new LineSegments(
        stemGeo,
        new LineBasicMaterial({ color: 0x93c5fd, transparent: true, opacity: 0.78 })
      );
      stemLines.raycast = () => {};
      this.pinsGroup.add(stemLines);
    }

    // 5. 3D OBB Collision / 10mm Clearance Calipers
    if (spec.calipers.length > 0) {
      const calPts: number[] = [];
      for (let i = 0; i < spec.calipers.length; i++) {
        const cal = spec.calipers[i];
        const hex = cal.severity === "red_rigid" ? "#f87171" : "#fbbf24";
        const mat = this.materials.createUtilityMaterial({
          hex,
          emissiveHex: hex,
          emissiveStrength: 0.85,
        });
        const dotGeo = new SphereGeometry(0.0065, 10, 8);
        const dotA = new Mesh(dotGeo, mat);
        dotA.position.copy(cal.pointA);
        dotA.raycast = () => {};
        const dotB = new Mesh(dotGeo.clone(), mat);
        dotB.position.copy(cal.pointB);
        dotB.raycast = () => {};
        this.caliperGroup.add(dotA, dotB);

        calPts.push(
          cal.pointA.x,
          cal.pointA.y,
          cal.pointA.z,
          cal.pointB.x,
          cal.pointB.y,
          cal.pointB.z
        );

        const mid = cal.pointA.clone().add(cal.pointB).multiplyScalar(0.5);
        this.calloutAnchors.push({
          id: `caliper_${i}`,
          label: cal.label,
          kind: "caliper",
          worldPos: mid,
        });
      }
      const calGeo = new BufferGeometry();
      calGeo.setAttribute("position", new Float32BufferAttribute(calPts, 3));
      const calLine = new LineSegments(
        calGeo,
        new LineBasicMaterial({ color: 0xfbbf24, transparent: true, opacity: 0.92 })
      );
      calLine.raycast = () => {};
      this.caliperGroup.add(calLine);
    }

    // 6. Volumetric IR Spotlight Cone (updated cleanly on azimuth changes)
    this.updateIrCone(spec.irLightPos, spec.irTargetPos, spec.nirAuditMode);
  }

  public updateIrCone(lightPos: Vector3, targetPos: Vector3, visible: boolean): void {
    this.irConeGroup.visible = visible;
    if (!visible) return;

    const dir = targetPos.clone().sub(lightPos);
    const len = Math.max(0.2, dir.length());
    const mid = lightPos.clone().add(targetPos).multiplyScalar(0.5);

    if (!this.irConeMesh) {
      const coneGeo = new ConeGeometry(0.46, 1.0, 24, 1, true);
      const coneMat = this.materials.createUtilityMaterial({
        hex: "#93c5fd",
        emissiveHex: "#60a5fa",
        emissiveStrength: 0.45,
        transparent: true,
        opacity: 0.08,
        doubleSide: true,
      });
      coneMat.depthWrite = false;
      this.irConeMesh = new Mesh(coneGeo, coneMat);
      this.irConeMesh.raycast = () => {};
      this.irConeGroup.add(this.irConeMesh);

      const beamGeo = new BufferGeometry();
      beamGeo.setAttribute("position", new Float32BufferAttribute([0, 0, 0, 0, 1, 0], 3));
      this.irBeamLine = new LineSegments(
        beamGeo,
        new LineBasicMaterial({ color: 0xbae6fd, transparent: true, opacity: 0.35 })
      );
      this.irBeamLine.raycast = () => {};
      this.irConeGroup.add(this.irBeamLine);
    }

    const coneQuat = new Quaternion().setFromUnitVectors(
      new Vector3(0, 1, 0),
      lightPos.clone().sub(targetPos).normalize()
    );
    this.irConeMesh.position.copy(mid);
    this.irConeMesh.quaternion.copy(coneQuat);
    this.irConeMesh.scale.set(1, len, 1);

    if (this.irBeamLine) {
      const posAttr = this.irBeamLine.geometry.getAttribute("position");
      posAttr.setXYZ(0, lightPos.x, lightPos.y, lightPos.z);
      posAttr.setXYZ(1, targetPos.x, targetPos.y, targetPos.z);
      posAttr.needsUpdate = true;
    }
  }

  public projectCallouts(
    camera: Camera,
    width: number,
    height: number
  ): ProjectedCadCallout[] {
    if (width <= 0 || height <= 0) return [];
    const results: ProjectedCadCallout[] = [];
    for (const anchor of this.calloutAnchors) {
      this.scratchVec.copy(anchor.worldPos).project(camera);
      const inFront = this.scratchVec.z >= -1 && this.scratchVec.z <= 1;
      const xPx = (this.scratchVec.x * 0.5 + 0.5) * width;
      const yPx = (-this.scratchVec.y * 0.5 + 0.5) * height;
      const inBounds =
        inFront && xPx >= 8 && xPx <= width - 8 && yPx >= 8 && yPx <= height - 8;
      results.push({
        id: anchor.id,
        label: anchor.label,
        sublabel: anchor.sublabel,
        kind: anchor.kind,
        xPx,
        yPx,
        visible: inBounds,
      });
    }
    return results;
  }

  public dispose(): void {
    disposeGroupContents(this.group);
    this.irConeMesh = null;
    this.irBeamLine = null;
    this.calloutAnchors = [];
  }
}
