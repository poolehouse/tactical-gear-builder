import {
  BoxGeometry,
  CapsuleGeometry,
  CylinderGeometry,
  Group,
  LatheGeometry,
  Mesh,
  SphereGeometry,
  TorusGeometry,
  Vector2,
} from "three/webgpu";
import type { RigMaterialController } from "./materials";

function disableRaycast(obj: Mesh): void {
  obj.raycast = () => {};
}

function addMannequinPart(
  parent: Group,
  name: string,
  geometry:
    | BoxGeometry
    | CylinderGeometry
    | SphereGeometry
    | CapsuleGeometry
    | LatheGeometry
    | TorusGeometry,
  material: ReturnType<RigMaterialController["createUtilityMaterial"]>,
  pos: [number, number, number],
  rot: [number, number, number] = [0, 0, 0],
  scale: [number, number, number] = [1, 1, 1]
): Mesh {
  const mesh = new Mesh(geometry, material);
  mesh.name = name;
  mesh.position.set(pos[0], pos[1], pos[2]);
  mesh.rotation.set(rot[0], rot[1], rot[2]);
  mesh.scale.set(scale[0], scale[1], scale[2]);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  disableRaycast(mesh);
  parent.add(mesh);
  return mesh;
}

/**
 * Builds an articulated, matte ballistic-composite tactical Operator bust
 * & display pedestal aligned strictly to the Spec 05 studio rig datum:
 * - Pedestal base: y = 0.00..0.09 m
 * - Pelvis / belt waist: y = 0.11..0.21 m (battle_belt centered at y = 0.16)
 * - Sculpted ribcage / chest: y = 0.21..0.52 m (plate_carrier centered at y = 0.34)
 * - Shoulders & upper arms: y = 0.34..0.52 m
 * - Neck & sculpted cranium: y = 0.53..0.82 m (helmet centered at y = 0.74)
 *
 * All parts stay slightly recessed inside the carrier platebag inner envelope
 * (chest depth <= +/-0.086 m) so multi-part gear never clips.
 */
export function buildOperatorMannequin(materials: RigMaterialController): Group {
  const root = new Group();
  root.name = "operator_mannequin_root";

  const shellMat = materials.createUtilityMaterial({
    hex: "#1c2533",
    roughness: 0.76,
    metalness: 0.18,
    nirResponsive: true,
  });
  const seamMat = materials.createUtilityMaterial({
    hex: "#0f1724",
    roughness: 0.62,
    metalness: 0.32,
    nirResponsive: true,
  });
  const alloyMat = materials.createUtilityMaterial({
    hex: "#2b3749",
    roughness: 0.38,
    metalness: 0.68,
    nirResponsive: true,
  });

  // 1. Tactical Rig Stand Pedestal (0.00m - 0.11m)
  addMannequinPart(
    root,
    "mannequin_pedestal_plate",
    new CylinderGeometry(0.145, 0.165, 0.014, 6),
    alloyMat,
    [0, 0.007, 0]
  );
  addMannequinPart(
    root,
    "mannequin_pedestal_collar",
    new CylinderGeometry(0.036, 0.046, 0.022, 16),
    seamMat,
    [0, 0.024, 0]
  );
  addMannequinPart(
    root,
    "mannequin_pedestal_shaft",
    new CylinderGeometry(0.018, 0.022, 0.095, 16),
    alloyMat,
    [0, 0.072, 0]
  );

  // 2. Sculpted Pelvis & Waist Block (inside BattleBelt inner perimeter)
  const pelvisGeo = new SphereGeometry(1.0, 22, 14);
  addMannequinPart(
    root,
    "mannequin_pelvis",
    pelvisGeo,
    shellMat,
    [0, 0.145, 0],
    [0, 0, 0],
    [0.142, 0.068, 0.084]
  );

  // Waist articulation seam ring
  addMannequinPart(
    root,
    "mannequin_waist_seam",
    new TorusGeometry(0.106, 0.006, 8, 28),
    seamMat,
    [0, 0.215, 0],
    [Math.PI / 2, 0, 0],
    [1.18, 0.72, 1.0]
  );

  // 3. Ergonomic Tapered Ribcage (Lathe profile scaled into chest ellipse)
  const torsoProfile = [
    new Vector2(0.0, 0.0),
    new Vector2(0.122, 0.01),
    new Vector2(0.118, 0.07),
    new Vector2(0.132, 0.15),
    new Vector2(0.145, 0.22),
    new Vector2(0.136, 0.27),
    new Vector2(0.095, 0.305),
    new Vector2(0.0, 0.312),
  ];
  const torsoLathe = new LatheGeometry(torsoProfile, 26);
  addMannequinPart(
    root,
    "mannequin_ribcage",
    torsoLathe,
    shellMat,
    [0, 0.215, 0],
    [0, 0, 0],
    [1.0, 1.0, 0.56]
  );

  // Pectoral & Dorsal subtle anatomical plates (recessed behind platebags)
  const chestPlateGeo = new SphereGeometry(1.0, 18, 12);
  addMannequinPart(
    root,
    "mannequin_pectoral_mass",
    chestPlateGeo,
    shellMat,
    [0, 0.405, 0.016],
    [0, 0, 0],
    [0.134, 0.072, 0.068]
  );
  addMannequinPart(
    root,
    "mannequin_dorsal_mass",
    chestPlateGeo,
    shellMat,
    [0, 0.395, -0.016],
    [0, 0, 0],
    [0.128, 0.088, 0.066]
  );

  // Sternum & spine technical seam detail
  addMannequinPart(
    root,
    "mannequin_sternum_seam",
    new BoxGeometry(0.01, 0.19, 0.008),
    seamMat,
    [0, 0.37, 0.078]
  );
  addMannequinPart(
    root,
    "mannequin_collar_ring",
    new TorusGeometry(0.056, 0.007, 8, 22),
    seamMat,
    [0, 0.525, 0],
    [Math.PI / 2 - 0.12, 0, 0]
  );

  // 4. Trapezius Slope, Deltoids & Upper Arm Stumps
  for (const sx of [-1, 1] as const) {
    // Clavicle / trapezius ridge
    addMannequinPart(
      root,
      `mannequin_trap_${sx < 0 ? "l" : "r"}`,
      new CapsuleGeometry(0.036, 0.085, 6, 12),
      shellMat,
      [sx * 0.105, 0.505, -0.002],
      [0, 0, sx * 1.18]
    );
    // Deltoid shoulder joint socket
    addMannequinPart(
      root,
      `mannequin_shoulder_seam_${sx < 0 ? "l" : "r"}`,
      new TorusGeometry(0.048, 0.005, 8, 18),
      seamMat,
      [sx * 0.148, 0.465, 0],
      [0, Math.PI / 2, 0]
    );
    addMannequinPart(
      root,
      `mannequin_deltoid_${sx < 0 ? "l" : "r"}`,
      new SphereGeometry(0.052, 16, 12),
      shellMat,
      [sx * 0.172, 0.462, 0],
      [0, 0, 0],
      [0.95, 1.06, 0.92]
    );
    // Upper arm stump (tapers toward bicep, clean studio cut)
    addMannequinPart(
      root,
      `mannequin_upper_arm_${sx < 0 ? "l" : "r"}`,
      new CylinderGeometry(0.046, 0.038, 0.14, 16),
      shellMat,
      [sx * 0.194, 0.382, 0.006],
      [0.06, 0, sx * -0.14]
    );
    addMannequinPart(
      root,
      `mannequin_arm_cap_${sx < 0 ? "l" : "r"}`,
      new CylinderGeometry(0.037, 0.037, 0.006, 16),
      seamMat,
      [sx * 0.204, 0.312, 0.01],
      [0.06, 0, sx * -0.14]
    );
  }

  // 5. Neck Column & Tactical Cranium Head Form
  addMannequinPart(
    root,
    "mannequin_neck",
    new CylinderGeometry(0.047, 0.054, 0.105, 18),
    shellMat,
    [0, 0.585, 0.004],
    [0.06, 0, 0]
  );

  // Cranial vault
  addMannequinPart(
    root,
    "mannequin_cranium",
    new SphereGeometry(1.0, 22, 16),
    shellMat,
    [0, 0.742, 0.004],
    [0, 0, 0],
    [0.088, 0.102, 0.102]
  );
  // Subtle facial / jaw visor contour
  addMannequinPart(
    root,
    "mannequin_jaw",
    new CylinderGeometry(0.072, 0.048, 0.088, 16),
    shellMat,
    [0, 0.675, 0.022],
    [0.14, 0, 0],
    [0.95, 1.0, 0.92]
  );
  // Matte tactical brow / eye shield reference band
  addMannequinPart(
    root,
    "mannequin_brow_band",
    new BoxGeometry(0.092, 0.02, 0.024),
    seamMat,
    [0, 0.736, 0.076]
  );

  return root;
}
