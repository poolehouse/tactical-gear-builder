import { Group, Material, Mesh, Texture, type WebGPURenderer } from "three/webgpu";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { KTX2Loader } from "three/addons/loaders/KTX2Loader.js";
import { MeshoptDecoder } from "three/addons/libs/meshopt_decoder.module.js";
import type { CatalogItemV5 } from "../types";

/**
 * Resolve a public-folder asset path relative to Vite's `import.meta.env.BASE_URL`
 * so assets load identically under `/` (dev/preview), `./` (relative `vite.config.ts`),
 * and `/tactical-gear-builder/` (GitHub Pages project subpath).
 */
export function withBaseUrl(relativePath: string): string {
  const base = import.meta.env.BASE_URL || "/";
  const normalizedBase = base.endsWith("/") ? base : `${base}/`;
  const cleanRel = relativePath.replace(/^\/+/, "");
  return `${normalizedBase}${cleanRel}`;
}

/**
 * SSOT mapping of the 18 `render_ready` SKUs from
 * `crates/data-ingest/data/asset_3d_manifest.csv` to relative `models/*.glb`
 * paths (resolved via `withBaseUrl`). Any SKU outside this table (or
 * explicitly `render_ready: false` in `item.manifest`) falls back to procedural
 * geometry so ZERO 404 `.glb` requests ever occur.
 */
export const RENDER_READY_GLB_PATHS: Readonly<Record<string, string>> = {
  "crye-jpc-2-0": "models/crye_jpc_2_0.glb",
  "crye-avs-plate-carrier": "models/crye_avs_plate_carrier.glb",
  "ferro-fcpc-v5": "models/ferro_fcpc_v5.glb",
  "ferro-slickster": "models/ferro_slickster.glb",
  "spiritus-lv119-overt": "models/spiritus_lv119_overt.glb",
  "spiritus-lv119-covert": "models/spiritus_lv119_covert.glb",
  "shaw-arc-v2": "models/shaw_arc_v2.glb",
  "mayflower-apc": "models/mayflower_apc.glb",
  "hrt-hrac": "models/hrt_hrac.glb",
  "spiritus-mk4-micro-fight": "models/spiritus_mk4_micro_fight.glb",
  "ferro-chesty-rig-mini": "models/ferro_chesty_rig_mini.glb",
  "esstac-kywi-556-double": "models/esstac_kywi_556_double.glb",
  "esstac-kywi-9mm-double": "models/esstac_kywi_9mm_double.glb",
  "esstac-556-triple-kywi-placard": "models/esstac_556_triple_kywi_placard.glb",
  "spiritus-556-single-kywi": "models/spiritus_556_single_kywi.glb",
  "axl-avp-ktar-3s": "models/axl_avp_ktar_3s.glb",
  "ferro-back-panel-banger": "models/ferro_back_panel_banger.glb",
  "bcs-smg-double-pouch": "models/bcs_smg_double_pouch.glb",
};

/**
 * Normalize an SSOT `manifest.glb_path` (e.g. `frontend/public/models/foo.glb`
 * -> `<BASE_URL>models/foo.glb`) or resolve via `RENDER_READY_GLB_PATHS` when
 * `item.manifest` is absent.
 */
export function resolveGlbPath(
  item: CatalogItemV5 | null | undefined,
  skuId: string
): string | null {
  if (item?.manifest) {
    if (!item.manifest.render_ready) return null;
    const raw = item.manifest.glb_path?.trim();
    if (raw) {
      const stripped = raw.replace(/^frontend\/public\/?/, "");
      return withBaseUrl(stripped);
    }
  }
  const rel = RENDER_READY_GLB_PATHS[skuId];
  return rel ? withBaseUrl(rel) : null;
}

function resolveBasisTranscoderPath(): string {
  const rel = withBaseUrl("basis/");
  if (typeof document !== "undefined" && document.baseURI) {
    try {
      return new URL(rel, document.baseURI).href;
    } catch {
      return rel;
    }
  }
  return rel;
}

let sharedKtx2Loader: KTX2Loader | null = null;
let sharedGltfLoader: GLTFLoader | null = null;
let ktx2SupportDetected = false;

const resolvedCache = new Map<string, GLTF>();
const inflightCache = new Map<string, Promise<GLTF | null>>();
const failedUrls = new Set<string>();

function ensureLoaders(): { ktx2Loader: KTX2Loader; gltfLoader: GLTFLoader } {
  const transcoderPath = resolveBasisTranscoderPath();
  if (!sharedKtx2Loader) {
    sharedKtx2Loader = new KTX2Loader();
    sharedKtx2Loader.setTranscoderPath(transcoderPath);
  }
  if (!sharedGltfLoader) {
    sharedGltfLoader = new GLTFLoader();
    sharedGltfLoader.setKTX2Loader(sharedKtx2Loader);
    sharedGltfLoader.setMeshoptDecoder(MeshoptDecoder);
  }
  return { ktx2Loader: sharedKtx2Loader, gltfLoader: sharedGltfLoader };
}

/**
 * Configure the singleton `KTX2Loader` + `GLTFLoader` with hardware texture
 * compression support. MUST be called ONLY after `await renderer.init()` has
 * resolved (uses synchronous `detectSupport(renderer)`).
 */
export function initGlbLoadersWithRenderer(renderer: WebGPURenderer): void {
  const { ktx2Loader, gltfLoader } = ensureLoaders();
  ktx2Loader.setTranscoderPath(resolveBasisTranscoderPath());
  if (!ktx2SupportDetected) {
    ktx2Loader.detectSupport(renderer);
    ktx2SupportDetected = true;
  }
  gltfLoader.setKTX2Loader(ktx2Loader);
  gltfLoader.setMeshoptDecoder(MeshoptDecoder);
}

/** Load and cache a `.glb` asset template once app-wide (deduped). */
export function loadGlbTemplate(url: string): Promise<GLTF | null> {
  if (resolvedCache.has(url)) {
    return Promise.resolve(resolvedCache.get(url)!);
  }
  if (failedUrls.has(url)) {
    return Promise.resolve(null);
  }
  const existing = inflightCache.get(url);
  if (existing) return existing;

  const { gltfLoader } = ensureLoaders();
  const promise = gltfLoader
    .loadAsync(url)
    .then((gltf) => {
      // Tag original material slot names on source meshes so clones always retain them
      gltf.scene.traverse((obj) => {
        if (obj instanceof Mesh) {
          const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
          if (mat && typeof mat.name === "string" && mat.name.length > 0) {
            obj.userData.materialSlot = mat.name;
          }
          obj.userData.isSharedGlbGeometry = true;
        }
      });
      resolvedCache.set(url, gltf);
      inflightCache.delete(url);
      return gltf;
    })
    .catch((err: unknown) => {
      inflightCache.delete(url);
      failedUrls.add(url);
      console.warn(`[gltfAssetLoader] Failed to load "${url}":`, err);
      return null;
    });

  inflightCache.set(url, promise);
  return promise;
}

/**
 * Synchronously clone a cached `.glb` scene graph for per-instance assembly.
 * Returns `null` if the URL has not finished loading yet.
 */
export function cloneCachedGlb(url: string): Group | null {
  const gltf = resolvedCache.get(url);
  if (!gltf) return null;

  const cloned = gltf.scene.clone(true);
  // Ensure each cloned Mesh retains its original material slot tag & shared-geometry marker
  cloned.traverse((obj) => {
    if (obj instanceof Mesh) {
      const mat = Array.isArray(obj.material) ? obj.material[0] : obj.material;
      if (!obj.userData.materialSlot && mat && typeof mat.name === "string" && mat.name.length > 0) {
        obj.userData.materialSlot = mat.name;
      }
      obj.userData.isSharedGlbGeometry = true;
    }
  });
  return cloned;
}

export function isGlbCached(url: string): boolean {
  return resolvedCache.has(url);
}

export function isGlbInFlight(url: string): boolean {
  return inflightCache.has(url);
}

export function getCachedGlbUrls(): string[] {
  return Array.from(resolvedCache.keys()).sort();
}

function disposeGltfTemplate(gltf: GLTF): void {
  const disposedMaterials = new Set<Material>();
  const disposedTextures = new Set<Texture>();

  gltf.scene.traverse((obj) => {
    if (obj instanceof Mesh) {
      obj.geometry?.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        if (!mat || disposedMaterials.has(mat)) continue;
        disposedMaterials.add(mat);
        for (const value of Object.values(mat)) {
          if (value instanceof Texture && !disposedTextures.has(value)) {
            disposedTextures.add(value);
            value.dispose();
          }
        }
        mat.dispose();
      }
    }
  });
}

/** Dispose all cached GLTF scenes, geometries, textures, and KTX2 workers. */
export function disposeGlbLoaderCache(): void {
  for (const gltf of resolvedCache.values()) {
    disposeGltfTemplate(gltf);
  }
  resolvedCache.clear();
  inflightCache.clear();
  failedUrls.clear();
  if (sharedKtx2Loader) {
    sharedKtx2Loader.dispose();
    sharedKtx2Loader = null;
  }
  sharedGltfLoader = null;
  ktx2SupportDetected = false;
}
