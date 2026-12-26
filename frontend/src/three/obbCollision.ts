import { Box3, Matrix4, Vector3 } from "three/webgpu";

export interface Obb3D {
  center: Vector3;
  axes: [Vector3, Vector3, Vector3];
  halfExtents: Vector3;
}

export interface ObbOverlapResult {
  intersects: boolean;
  penetrationDepthM: number;
}

const _corners = Array.from({ length: 8 }, () => new Vector3());
const _tVec = new Vector3();
const _testAxis = new Vector3();

/**
 * Construct an Oriented Bounding Box (OBB) and world-space AABB (`Box3`)
 * from a node's local mesh `Box3` and `matrixWorld`.
 */
export function buildObbFromLocalBox(
  localBox: Box3,
  matrixWorld: Matrix4
): { obb: Obb3D; worldBox: Box3 } {
  const worldBox = new Box3();
  if (localBox.isEmpty()) {
    return {
      obb: {
        center: new Vector3(),
        axes: [new Vector3(1, 0, 0), new Vector3(0, 1, 0), new Vector3(0, 0, 1)],
        halfExtents: new Vector3(0, 0, 0),
      },
      worldBox,
    };
  }

  const min = localBox.min;
  const max = localBox.max;

  _corners[0].set(min.x, min.y, min.z);
  _corners[1].set(min.x, min.y, max.z);
  _corners[2].set(min.x, max.y, min.z);
  _corners[3].set(min.x, max.y, max.z);
  _corners[4].set(max.x, min.y, min.z);
  _corners[5].set(max.x, min.y, max.z);
  _corners[6].set(max.x, max.y, min.z);
  _corners[7].set(max.x, max.y, max.z);

  for (let i = 0; i < 8; i++) {
    _corners[i].applyMatrix4(matrixWorld);
    worldBox.expandByPoint(_corners[i]);
  }

  const localCenter = localBox.getCenter(new Vector3());
  const localSize = localBox.getSize(new Vector3());

  const ax = new Vector3();
  const ay = new Vector3();
  const az = new Vector3();
  matrixWorld.extractBasis(ax, ay, az);

  const sx = ax.length() || 1;
  const sy = ay.length() || 1;
  const sz = az.length() || 1;
  ax.divideScalar(sx);
  ay.divideScalar(sy);
  az.divideScalar(sz);

  return {
    obb: {
      center: localCenter.applyMatrix4(matrixWorld),
      axes: [ax, ay, az],
      halfExtents: new Vector3(
        localSize.x * 0.5 * sx,
        localSize.y * 0.5 * sy,
        localSize.z * 0.5 * sz
      ),
    },
    worldBox,
  };
}

function projectHalfExtent(obb: Obb3D, axis: Vector3): number {
  return (
    Math.abs(axis.dot(obb.axes[0])) * obb.halfExtents.x +
    Math.abs(axis.dot(obb.axes[1])) * obb.halfExtents.y +
    Math.abs(axis.dot(obb.axes[2])) * obb.halfExtents.z
  );
}

/**
 * 15-axis Separating Axis Theorem (SAT) OBB-vs-OBB overlap test returning
 * minimum penetration depth in meters.
 */
export function testObbOverlap(a: Obb3D, b: Obb3D): ObbOverlapResult {
  if (
    a.halfExtents.x <= 0 ||
    a.halfExtents.y <= 0 ||
    a.halfExtents.z <= 0 ||
    b.halfExtents.x <= 0 ||
    b.halfExtents.y <= 0 ||
    b.halfExtents.z <= 0
  ) {
    return { intersects: false, penetrationDepthM: 0 };
  }

  _tVec.subVectors(b.center, a.center);
  let minOverlap = Infinity;

  const checkAxis = (axis: Vector3): boolean => {
    const lenSq = axis.lengthSq();
    if (lenSq < 1e-8) return true; // parallel cross-product axis, skip
    const len = Math.sqrt(lenSq);
    const nx = axis.x / len;
    const ny = axis.y / len;
    const nz = axis.z / len;
    _testAxis.set(nx, ny, nz);

    const dist = Math.abs(_tVec.dot(_testAxis));
    const rA = projectHalfExtent(a, _testAxis);
    const rB = projectHalfExtent(b, _testAxis);
    const overlap = rA + rB - dist;
    if (overlap <= 0) return false;
    if (overlap < minOverlap) {
      minOverlap = overlap;
    }
    return true;
  };

  for (let i = 0; i < 3; i++) {
    if (!checkAxis(a.axes[i])) return { intersects: false, penetrationDepthM: 0 };
  }
  for (let j = 0; j < 3; j++) {
    if (!checkAxis(b.axes[j])) return { intersects: false, penetrationDepthM: 0 };
  }

  const cross = new Vector3();
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      cross.crossVectors(a.axes[i], b.axes[j]);
      if (!checkAxis(cross)) return { intersects: false, penetrationDepthM: 0 };
    }
  }

  return {
    intersects: Number.isFinite(minOverlap) && minOverlap > 0,
    penetrationDepthM: Number.isFinite(minOverlap) ? minOverlap : 0,
  };
}
