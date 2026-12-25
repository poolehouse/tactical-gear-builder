import {
  Color,
  DoubleSide,
  MeshStandardNodeMaterial,
  type Node,
  type UniformNode,
} from "three/webgpu";
import {
  abs,
  clamp,
  color as tslColor,
  dot,
  float,
  fract,
  mix,
  normalWorld,
  positionLocal,
  positionWorld,
  sin,
  smoothstep,
  uniform,
  vec3,
} from "three/tsl";
import type { Colorway } from "../types";

/**
 * Strict Spec 05 material slot whitelist. Every 3D gear mesh must map to
 * exactly one of these five slots (fail-closed).
 */
export const ALLOWED_MATERIAL_SLOTS = [
  "fabric_main",
  "webbing",
  "velcro",
  "hardware_polymer",
  "non_nir_electronics",
] as const;

export type AllowedMaterialSlot = (typeof ALLOWED_MATERIAL_SLOTS)[number];

const ALLOWED_SLOT_SET: ReadonlySet<string> = new Set(ALLOWED_MATERIAL_SLOTS);

/** Fail-closed guard validating Spec 05 material slot names. */
export function assertAllowedMaterialSlot(slot: string): AllowedMaterialSlot {
  if (!ALLOWED_SLOT_SET.has(slot)) {
    throw new Error(
      `Illegal Spec 05 material slot "${slot}". Allowed slots: ${ALLOWED_MATERIAL_SLOTS.join(", ")}`
    );
  }
  return slot as AllowedMaterialSlot;
}

export type DiagnosticTintMode = "normal" | "amber_tolerance" | "red_block";

export type NirAuditClass = "compliant" | "requires_wrap_exposed" | "non_nir";

export interface NodeMaterialSpec {
  slot: AllowedMaterialSlot;
  colorway: Colorway;
  nirAuditClass: NirAuditClass;
  nirReflectance: number;
  diagnosticMode: DiagnosticTintMode;
  selected: boolean;
}

export interface ColorwayPalette {
  primary: string;
  secondary: string;
  tertiary: string;
  webbing: string;
  velcro: string;
  polymer: string;
  isPattern: boolean;
}

export const COLORWAY_PALETTES: Record<Colorway, ColorwayPalette> = {
  multicam: {
    primary: "#7e7657",
    secondary: "#545b42",
    tertiary: "#a59674",
    webbing: "#8d8263",
    velcro: "#786e52",
    polymer: "#5a5343",
    isPattern: true,
  },
  coyote_brown: {
    primary: "#8a7152",
    secondary: "#786145",
    tertiary: "#997f5f",
    webbing: "#846b4d",
    velcro: "#755f44",
    polymer: "#64513a",
    isPattern: false,
  },
  ranger_green: {
    primary: "#4f5946",
    secondary: "#424b3b",
    tertiary: "#5c6752",
    webbing: "#4a5442",
    velcro: "#404939",
    polymer: "#363e31",
    isPattern: false,
  },
  wolf_grey: {
    primary: "#6a7178",
    secondary: "#565d64",
    tertiary: "#7c848c",
    webbing: "#60676e",
    velcro: "#535960",
    polymer: "#43484e",
    isPattern: false,
  },
  black: {
    primary: "#20242c",
    secondary: "#171a20",
    tertiary: "#2d323c",
    webbing: "#242933",
    velcro: "#1a1d24",
    polymer: "#2a2f38",
    isPattern: false,
  },
  woodland_m81: {
    primary: "#4a5538",
    secondary: "#5c4835",
    tertiary: "#262b24",
    webbing: "#4d563c",
    velcro: "#464d36",
    polymer: "#32372c",
    isPattern: true,
  },
};

export const DIAGNOSTIC_COLORS = {
  amberToleranceHex: "#fbbf24",
  redBlockHex: "#f87171",
  validLinkHex: "#34d399",
  invalidLinkHex: "#f87171",
  accentCyanHex: "#5eead4",
} as const;

/**
 * Shared diagnostic uniform controller. Updating `uNirAudit.value` switches the
 * entire scene instantaneously between daytime PBR colorways and White-Phosphor
 * P22/P45 NVG diagnostic simulation WITHOUT mutating source colorway state.
 */
export interface RigMaterialController {
  readonly uNirAudit: UniformNode<"float", number>;
  readonly uTime: UniformNode<"float", number>;
  setNirAuditMode: (enabled: boolean) => void;
  setTime: (seconds: number) => void;
  getSlotMaterial: (spec: NodeMaterialSpec) => MeshStandardNodeMaterial;
  createUtilityMaterial: (opts: {
    hex: string;
    roughness?: number;
    metalness?: number;
    transparent?: boolean;
    opacity?: number;
    emissiveHex?: string;
    emissiveStrength?: number;
    doubleSide?: boolean;
    nirResponsive?: boolean;
  }) => MeshStandardNodeMaterial;
  createPalsCellMaterial: (
    baseHex: string,
    baseOpacity: number,
    baseEmissive?: number
  ) => {
    material: MeshStandardNodeMaterial;
    setAppearance: (hex: string, opacity: number, emissiveStrength: number) => void;
  };
  dispose: () => void;
}

function slotBasePbr(slot: AllowedMaterialSlot): {
  roughness: number;
  metalness: number;
} {
  switch (slot) {
    case "fabric_main":
      return { roughness: 0.86, metalness: 0.02 };
    case "webbing":
      return { roughness: 0.78, metalness: 0.03 };
    case "velcro":
      return { roughness: 0.94, metalness: 0.0 };
    case "hardware_polymer":
      return { roughness: 0.42, metalness: 0.08 };
    case "non_nir_electronics":
      return { roughness: 0.24, metalness: 0.52 };
  }
}

function slotDayColorHex(slot: AllowedMaterialSlot, palette: ColorwayPalette): string {
  switch (slot) {
    case "fabric_main":
      return palette.primary;
    case "webbing":
      return palette.webbing;
    case "velcro":
      return palette.velcro;
    case "hardware_polymer":
      return palette.polymer;
    case "non_nir_electronics":
      return "#1d2530";
  }
}

function slotEffectiveNirReflectance(
  slot: AllowedMaterialSlot,
  baseReflectance: number
): number {
  const clamped = Math.max(0.02, Math.min(1.0, baseReflectance));
  switch (slot) {
    case "fabric_main":
      return clamped;
    case "webbing":
      return Math.min(1.0, clamped * 1.04);
    case "velcro":
      return Math.min(1.0, clamped * 0.92);
    case "hardware_polymer":
      return Math.min(1.0, Math.max(0.28, clamped * 1.12));
    case "non_nir_electronics":
      return 1.0;
  }
}

export function createRigMaterialController(): RigMaterialController {
  const uNirAudit = uniform(0.0);
  const uTime = uniform(0.0);

  const cache = new Map<string, MeshStandardNodeMaterial>();
  const extraMaterials: MeshStandardNodeMaterial[] = [];

  const getSlotMaterial = (spec: NodeMaterialSpec): MeshStandardNodeMaterial => {
    const slot = assertAllowedMaterialSlot(spec.slot);
    const slotReflectance = slotEffectiveNirReflectance(slot, spec.nirReflectance);
    const reflectanceBucket = Math.round(slotReflectance * 100);
    const key = `${slot}|${spec.colorway}|${spec.nirAuditClass}|${reflectanceBucket}|${spec.diagnosticMode}|${spec.selected ? 1 : 0}`;
    const existing = cache.get(key);
    if (existing) return existing;

    const palette = COLORWAY_PALETTES[spec.colorway] ?? COLORWAY_PALETTES.multicam;
    const { roughness, metalness } = slotBasePbr(slot);
    const baseHex = slotDayColorHex(slot, palette);

    const mat = new MeshStandardNodeMaterial({
      roughness,
      metalness,
    });
    const uSlotNirReflectance = uniform(slotReflectance);
    mat.userData.managedByController = true;
    mat.userData.materialSlot = slot;
    mat.userData.uNirReflectance = uSlotNirReflectance;

    // --- 1. Untouched Daytime PBR Colorway Node -----------------------------
    const cPrimary = tslColor(new Color(baseHex));
    const cSecondary = tslColor(new Color(palette.secondary));
    const cTertiary = tslColor(new Color(palette.tertiary));

    // Procedural spatial camouflage blotches for MultiCam / M81 on textile slots
    const p = positionLocal.mul(22.0);
    const n1 = sin(p.x.mul(1.7).add(sin(p.y.mul(2.3)).mul(1.4))).mul(
      sin(p.z.mul(1.9).add(p.x.mul(0.8)))
    );
    const n2 = sin(p.y.mul(3.1).sub(p.z.mul(1.5)).add(0.9));
    const camoMaskA = smoothstep(float(0.08), float(0.32), n1);
    const camoMaskB = smoothstep(float(0.28), float(0.55), n2);

    // Subtle Cordura / webbing micro-weave grain
    const weave = fract(
      sin(dot(positionLocal.xy.mul(140.0), vec3(12.9898, 78.233, 0.0).xy)).mul(43758.5453)
    );
    const weaveMod = float(0.94).add(weave.mul(0.11));

    let dayColorNode: Node<"vec3"> = cPrimary.rgb;
    if (palette.isPattern && (slot === "fabric_main" || slot === "webbing")) {
      const blended = mix(cPrimary, cSecondary, camoMaskA);
      dayColorNode = mix(blended, cTertiary, camoMaskB.mul(0.65));
    }
    if (slot === "fabric_main" || slot === "webbing" || slot === "velcro") {
      dayColorNode = dayColorNode.mul(weaveMod);
    }

    // Electronics slot gets subtle tactical OLED bezel contrast
    if (slot === "non_nir_electronics") {
      const bezelRim = smoothstep(float(0.55), float(0.95), abs(normalWorld.z));
      dayColorNode = mix(tslColor(new Color("#171d26")), tslColor(new Color("#273647")), bezelRim);
    }

    // --- 2. Diagnostic Collision Overlay (Daytime mode) ---------------------
    let diagDayColor: Node<"vec3"> = dayColorNode;
    let diagDayEmissive: Node<"vec3"> = vec3(0.0, 0.0, 0.0);

    if (spec.diagnosticMode === "amber_tolerance") {
      const amber = tslColor(new Color(DIAGNOSTIC_COLORS.amberToleranceHex));
      const stripe = smoothstep(
        float(0.35),
        float(0.65),
        abs(sin(positionWorld.y.mul(85.0).add(positionWorld.x.mul(85.0))))
      );
      diagDayColor = mix(dayColorNode, amber, float(0.52).add(stripe.mul(0.18)));
      diagDayEmissive = amber.mul(float(0.18).add(stripe.mul(0.1)));
    } else if (spec.diagnosticMode === "red_block") {
      const red = tslColor(new Color(DIAGNOSTIC_COLORS.redBlockHex));
      const pulse = float(0.65).add(sin(uTime.mul(5.0)).mul(0.2));
      diagDayColor = mix(dayColorNode, red, float(0.68));
      diagDayEmissive = red.mul(pulse.mul(0.45));
    } else if (spec.selected) {
      // Subtle rim highlight only; crisp 8-corner CAD brackets handle selection framing
      const cyan = tslColor(new Color(DIAGNOSTIC_COLORS.accentCyanHex));
      diagDayEmissive = cyan.mul(0.02);
    }

    // --- 3. White-Phosphor P22/P45 NIR Diagnostic Audit Mode ----------------
    // Simulates NVG white-phosphor luminance/contrast from per-slot
    // `uSlotNirReflectance` uniform & `nirAuditClass` without mutating colorway.
    const refVal = clamp(uSlotNirReflectance, float(0.02), float(1.0));
    const phosphorCool = vec3(0.62, 0.84, 0.96);
    const phosphorHot = vec3(0.94, 0.99, 1.0);
    const scanline = float(0.94).add(sin(positionWorld.y.mul(220.0)).mul(0.06));
    const fresnel = float(1.0).sub(clamp(abs(normalWorld.y), float(0.0), float(1.0)));

    let nirAlbedo: Node<"vec3"> = phosphorCool.mul(float(0.18).add(refVal.mul(0.36))).mul(scanline);
    let nirEmissive: Node<"vec3"> = phosphorCool.mul(float(0.08).add(refVal.mul(0.14)));

    if (spec.nirAuditClass === "requires_wrap_exposed") {
      // Unwrapped RequiresWrap item flares brightly with diagnostic warning shimmer
      const flarePulse = float(0.78).add(sin(uTime.mul(4.2)).mul(0.22));
      nirAlbedo = mix(phosphorCool, phosphorHot, float(0.72)).mul(scanline);
      nirEmissive = phosphorHot.mul(flarePulse.mul(0.95)).add(fresnel.mul(0.28));
    } else if (spec.nirAuditClass === "non_nir" || slot === "non_nir_electronics") {
      // Non-NIR electronics / shiny polymer flare blazing white-cyan under NVG
      const hotPulse = float(0.88).add(sin(uTime.mul(6.0)).mul(0.12));
      nirAlbedo = phosphorHot;
      nirEmissive = phosphorHot.mul(hotPulse.mul(1.25)).add(fresnel.mul(0.35));
    } else if (slot === "hardware_polymer") {
      // Treated polymer hardware has slightly higher specular edge return than Cordura
      nirAlbedo = phosphorCool.mul(float(0.26).add(refVal.mul(0.34))).mul(scanline);
      nirEmissive = phosphorCool.mul(0.18).add(fresnel.mul(0.08));
    }

    // Preserve collision severity cue even inside NIR audit mode so invalid
    // states remain impossible to miss.
    if (spec.diagnosticMode === "red_block") {
      const red = tslColor(new Color(DIAGNOSTIC_COLORS.redBlockHex));
      nirAlbedo = mix(nirAlbedo, red, float(0.55));
      nirEmissive = mix(nirEmissive, red.mul(0.8), float(0.55));
    } else if (spec.diagnosticMode === "amber_tolerance") {
      const amber = tslColor(new Color(DIAGNOSTIC_COLORS.amberToleranceHex));
      nirAlbedo = mix(nirAlbedo, amber, float(0.38));
      nirEmissive = mix(nirEmissive, amber.mul(0.42), float(0.38));
    } else if (spec.selected) {
      nirEmissive = nirEmissive.add(vec3(0.14, 0.28, 0.34));
    }

    // Blend cleanly via uNirAudit uniform (0 = Day PBR, 1 = White-Phosphor Audit)
    mat.colorNode = mix(diagDayColor, nirAlbedo, uNirAudit);
    mat.emissiveNode = mix(diagDayEmissive, nirEmissive, uNirAudit);

    cache.set(key, mat);
    return mat;
  };

  const createUtilityMaterial: RigMaterialController["createUtilityMaterial"] = ({
    hex,
    roughness = 0.55,
    metalness = 0.05,
    transparent = false,
    opacity = 1.0,
    emissiveHex,
    emissiveStrength = 0.0,
    doubleSide = false,
    nirResponsive = false,
  }) => {
    const mat = new MeshStandardNodeMaterial({
      roughness,
      metalness,
      transparent,
      opacity,
      side: doubleSide ? DoubleSide : undefined,
      depthWrite: !transparent,
    });

    const base = tslColor(new Color(hex));
    const em = emissiveHex
      ? tslColor(new Color(emissiveHex)).mul(emissiveStrength)
      : vec3(0.0, 0.0, 0.0);

    if (nirResponsive) {
      const phosphor = vec3(0.65, 0.88, 0.98);
      mat.colorNode = mix(base, phosphor.mul(0.65), uNirAudit.mul(0.5));
      mat.emissiveNode = mix(em, phosphor.mul(0.25), uNirAudit.mul(0.5));
    } else {
      mat.colorNode = base;
      mat.emissiveNode = em;
    }

    extraMaterials.push(mat);
    mat.userData.managedByController = true;
    return mat;
  };

  const createPalsCellMaterial: RigMaterialController["createPalsCellMaterial"] = (
    baseHex,
    baseOpacity,
    baseEmissive = 0.08
  ) => {
    const uColor = uniform(new Color(baseHex));
    const uOpacity = uniform(baseOpacity);
    const uEmissive = uniform(baseEmissive);

    const mat = new MeshStandardNodeMaterial({
      roughness: 0.45,
      metalness: 0.05,
      transparent: true,
      depthWrite: false,
      side: DoubleSide,
    });

    mat.colorNode = uColor;
    mat.opacityNode = uOpacity;
    mat.emissiveNode = uColor.mul(uEmissive);
    mat.userData.managedByController = true;
    extraMaterials.push(mat);

    return {
      material: mat,
      setAppearance: (hex: string, opacity: number, emissiveStrength: number) => {
        uColor.value.set(hex);
        uOpacity.value = opacity;
        uEmissive.value = emissiveStrength;
      },
    };
  };

  return {
    uNirAudit,
    uTime,
    setNirAuditMode: (enabled: boolean) => {
      uNirAudit.value = enabled ? 1.0 : 0.0;
    },
    setTime: (seconds: number) => {
      uTime.value = seconds;
    },
    getSlotMaterial,
    createUtilityMaterial,
    createPalsCellMaterial,
    dispose: () => {
      for (const mat of cache.values()) {
        mat.dispose();
      }
      cache.clear();
      for (const mat of extraMaterials) {
        mat.dispose();
      }
      extraMaterials.length = 0;
    },
  };
}
