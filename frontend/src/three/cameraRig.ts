import { PerspectiveCamera, Spherical, Vector3 } from "three/webgpu";

export type CameraViewPreset = "front" | "rear" | "left" | "right" | "iso";

interface DragState {
  mode: "none" | "orbit" | "pan";
  pointerId: number;
  lastX: number;
  lastY: number;
  movedPx: number;
}

const PRESET_COORDS: Record<
  CameraViewPreset,
  { theta: number; phi: number; radius: number; targetY: number }
> = {
  front: { theta: 0, phi: Math.PI * 0.44, radius: 1.32, targetY: 0.38 },
  rear: { theta: Math.PI, phi: Math.PI * 0.44, radius: 1.32, targetY: 0.38 },
  left: { theta: -Math.PI / 2, phi: Math.PI * 0.45, radius: 1.32, targetY: 0.38 },
  right: { theta: Math.PI / 2, phi: Math.PI * 0.45, radius: 1.32, targetY: 0.38 },
  iso: { theta: 0.56, phi: 1.12, radius: 1.38, targetY: 0.38 },
};

const MIN_RADIUS = 0.42;
const MAX_RADIUS = 3.6;
const MIN_PHI = 0.22;
const MAX_PHI = Math.PI * 0.86;
const CLICK_DRAG_THRESHOLD_PX = 5;

/**
 * Pure `three/webgpu` pointer orbit / pan / zoom camera rig built directly
 * on `Spherical`, `Vector3`, and `PerspectiveCamera` (zero `OrbitControls`
 * or `"three"` root imports).
 */
export class TacticalCameraRig {
  public readonly camera: PerspectiveCamera;
  private readonly currentSpherical = new Spherical(1.38, 1.12, 0.56);
  private readonly desiredSpherical = new Spherical(1.38, 1.12, 0.56);
  private readonly currentTarget = new Vector3(0, 0.38, 0);
  private readonly desiredTarget = new Vector3(0, 0.38, 0);
  private readonly scratchOffset = new Vector3();
  private readonly scratchRight = new Vector3();
  private readonly scratchUp = new Vector3();

  private drag: DragState = {
    mode: "none",
    pointerId: -1,
    lastX: 0,
    lastY: 0,
    movedPx: 0,
  };

  constructor(aspect = 16 / 10) {
    this.camera = new PerspectiveCamera(42, aspect, 0.03, 40);
    this.applyCameraTransform();
  }

  public setAspect(width: number, height: number): void {
    if (width <= 0 || height <= 0) return;
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  }

  public setPreset(preset: CameraViewPreset): void {
    const p = PRESET_COORDS[preset];
    this.desiredSpherical.set(p.radius, p.phi, p.theta);
    this.desiredTarget.set(0, p.targetY, 0);
  }

  public focusPoint(point: Vector3, radius?: number): void {
    this.desiredTarget.copy(point);
    if (typeof radius === "number") {
      this.desiredSpherical.radius = Math.max(
        MIN_RADIUS,
        Math.min(MAX_RADIUS, radius)
      );
    }
  }

  public onPointerDown(event: PointerEvent): void {
    if (event.button === 2 || event.button === 1 || event.shiftKey) {
      this.drag = {
        mode: "pan",
        pointerId: event.pointerId,
        lastX: event.clientX,
        lastY: event.clientY,
        movedPx: 0,
      };
    } else if (event.button === 0) {
      this.drag = {
        mode: "orbit",
        pointerId: event.pointerId,
        lastX: event.clientX,
        lastY: event.clientY,
        movedPx: 0,
      };
    }
  }

  public onPointerMove(
    event: PointerEvent,
    viewportWidth: number,
    viewportHeight: number
  ): void {
    if (this.drag.mode === "none" || event.pointerId !== this.drag.pointerId) {
      return;
    }

    const dx = event.clientX - this.drag.lastX;
    const dy = event.clientY - this.drag.lastY;
    this.drag.lastX = event.clientX;
    this.drag.lastY = event.clientY;
    this.drag.movedPx += Math.hypot(dx, dy);

    if (this.drag.mode === "orbit") {
      const orbitSpeed = (2 * Math.PI) / Math.max(viewportWidth, 320);
      this.desiredSpherical.theta -= dx * orbitSpeed * 1.15;
      this.desiredSpherical.phi = Math.max(
        MIN_PHI,
        Math.min(
          MAX_PHI,
          this.desiredSpherical.phi - dy * orbitSpeed * 1.05
        )
      );
    } else if (this.drag.mode === "pan") {
      const panScale =
        (this.desiredSpherical.radius * 0.95) / Math.max(viewportHeight, 240);
      this.camera.updateMatrixWorld();
      this.scratchRight.setFromMatrixColumn(this.camera.matrixWorld, 0);
      this.scratchUp.setFromMatrixColumn(this.camera.matrixWorld, 1);

      this.desiredTarget.addScaledVector(this.scratchRight, -dx * panScale);
      this.desiredTarget.addScaledVector(this.scratchUp, dy * panScale);
      // Clamp pan target inside reasonable studio bounds
      this.desiredTarget.x = Math.max(-1.2, Math.min(1.2, this.desiredTarget.x));
      this.desiredTarget.y = Math.max(-0.2, Math.min(1.35, this.desiredTarget.y));
      this.desiredTarget.z = Math.max(-1.2, Math.min(1.2, this.desiredTarget.z));
    }
  }

  /**
   * Ends pointer drag and returns `true` if the gesture was a clean click
   * (below drag threshold) suitable for raycast selection.
   */
  public onPointerUp(event: PointerEvent): boolean {
    if (event.pointerId !== this.drag.pointerId) {
      return false;
    }
    const wasClick =
      this.drag.mode === "orbit" &&
      this.drag.movedPx < CLICK_DRAG_THRESHOLD_PX;
    this.drag.mode = "none";
    this.drag.pointerId = -1;
    return wasClick;
  }

  public onWheel(event: WheelEvent): void {
    const zoomFactor = Math.exp(event.deltaY * 0.0011);
    this.desiredSpherical.radius = Math.max(
      MIN_RADIUS,
      Math.min(MAX_RADIUS, this.desiredSpherical.radius * zoomFactor)
    );
  }

  public update(dtSeconds: number): void {
    const alpha = 1 - Math.exp(-Math.min(dtSeconds, 0.1) * 12);

    // Shortest angular interpolation for theta
    let dTheta = this.desiredSpherical.theta - this.currentSpherical.theta;
    while (dTheta > Math.PI) dTheta -= Math.PI * 2;
    while (dTheta < -Math.PI) dTheta += Math.PI * 2;

    this.currentSpherical.theta += dTheta * alpha;
    this.currentSpherical.phi +=
      (this.desiredSpherical.phi - this.currentSpherical.phi) * alpha;
    this.currentSpherical.radius +=
      (this.desiredSpherical.radius - this.currentSpherical.radius) * alpha;
    this.currentTarget.lerp(this.desiredTarget, alpha);

    this.applyCameraTransform();
  }

  private applyCameraTransform(): void {
    this.scratchOffset.setFromSpherical(this.currentSpherical);
    this.camera.position.copy(this.currentTarget).add(this.scratchOffset);
    this.camera.lookAt(this.currentTarget);
  }
}
