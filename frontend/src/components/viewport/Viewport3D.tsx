import { useEffect, useMemo, useRef, useState } from "react";
import { WebGPURenderer } from "three/webgpu";
import type {
  BuildEvaluationV5,
  BuildNode,
  BuildTreeV5,
  CatalogItemV5,
  CatalogV5,
  NodeEvaluationV5,
  RigZone,
  SuasFitmentStatus,
} from "../../types";
import { type CameraViewPreset, TacticalCameraRig } from "../../three/cameraRig";
import { initGlbLoadersWithRenderer } from "../../three/gltfAssetLoader";
import {
  ALL_RIG_ZONES,
  classifySuasFitment,
  createDefaultZoneVisibility,
  type RigReadinessMetrics,
  TacticalRigScene,
  type ZoneVisibilityMap,
} from "../../three/rigScene";

export interface ViewportReadinessSnapshot {
  backend: "initializing" | "WebGPU" | "WebGL2 Fallback" | "unavailable";
  loadedGlbs: number;
  loadedGlbUrls: string;
  boundsValid: boolean;
  irAudit: "on" | "off";
  visibleZones: string;
}

export interface Viewport3DProps {
  build: BuildTreeV5;
  evaluation: BuildEvaluationV5 | null;
  catalog: CatalogV5 | null;
  selectedInstanceId: string | null;
  selectedZoneEmpty: string | null;
  pendingSku: string | null;
  nirAuditMode: boolean;
  visibleZones?: ZoneVisibilityMap;
  onReadinessChange?: (snapshot: ViewportReadinessSnapshot) => void;
  onSelectInstance: (instanceId: string | null) => void;
  onSelectZone: (parentInstanceId: string, zoneEmpty: string) => void;
  onPlacePalsCell: (
    parentInstanceId: string,
    zoneEmpty: string,
    col: number,
    row: number
  ) => void;
}

type BackendStatus =
  | { kind: "initializing" }
  | { kind: "ready"; backend: "WebGPU" | "WebGL2 Fallback" }
  | { kind: "unavailable"; reason: string };

const CAMERA_PRESETS: { id: CameraViewPreset; label: string }[] = [
  { id: "front", label: "Front" },
  { id: "rear", label: "Rear" },
  { id: "left", label: "Left" },
  { id: "right", label: "Right" },
  { id: "iso", label: "Iso" },
];

function findBuildNode(nodes: BuildNode[], instanceId: string): BuildNode | null {
  for (const node of nodes) {
    if (node.instance_id === instanceId) return node;
    if (node.children?.length) {
      const found = findBuildNode(node.children, instanceId);
      if (found) return found;
    }
  }
  return null;
}

function formatSuasFitmentLabel(fit: SuasFitmentStatus | null | undefined): string | null {
  if (!fit) return null;
  if ("exact_fit" in fit) {
    return `ExactFit (min +${fit.exact_fit.min_clearance_mm}mm)`;
  }
  if ("tight_fit" in fit) {
    return `TightFit 10mm Amber (+${fit.tight_fit.min_clearance_mm}mm < 5mm)`;
  }
  if ("exceeds_envelope" in fit) {
    return `ExceedsEnvelope (+${fit.exceeds_envelope.overflow_mm.join("/")}mm)`;
  }
  return null;
}

export function Viewport3D({
  build,
  evaluation,
  catalog,
  selectedInstanceId,
  selectedZoneEmpty,
  pendingSku,
  nirAuditMode,
  visibleZones,
  onReadinessChange,
  onSelectInstance,
  onSelectZone,
  onPlacePalsCell,
}: Viewport3DProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  const rigSceneRef = useRef<TacticalRigScene | null>(null);
  const cameraRigRef = useRef<TacticalCameraRig | null>(null);
  const rendererRef = useRef<WebGPURenderer | null>(null);

  const effectiveZones = useMemo<ZoneVisibilityMap>(
    () => visibleZones ?? createDefaultZoneVisibility(),
    [visibleZones]
  );

  const [backendStatus, setBackendStatus] = useState<BackendStatus>({
    kind: "initializing",
  });
  const [activePreset, setActivePreset] = useState<CameraViewPreset>("iso");
  const [assetRevision, setAssetRevision] = useState(0);
  const [irAzimuthDeg, setIrAzimuthDeg] = useState(28);
  const [readiness, setReadiness] = useState<RigReadinessMetrics>(() => ({
    loadedGlbCount: 0,
    loadedGlbUrls: [],
    pendingGlbCount: 0,
    boundsValid: false,
    visibleZones: createDefaultZoneVisibility(),
  }));

  const callbacksRef = useRef({
    onSelectInstance,
    onSelectZone,
    onPlacePalsCell,
    pendingSku,
  });
  callbacksRef.current = {
    onSelectInstance,
    onSelectZone,
    onPlacePalsCell,
    pendingSku,
  };

  // Initialize WebGPURenderer + TacticalRigScene + TacticalCameraRig once per mount
  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    let disposed = false;
    let rafId = 0;

    const initialW = Math.max(container.clientWidth, 320);
    const initialH = Math.max(container.clientHeight, 360);

    const rigScene = new TacticalRigScene();
    const cameraRig = new TacticalCameraRig(initialW / initialH);
    cameraRig.setPreset("iso");

    rigScene.setOnAssetsUpdated(() => {
      if (!disposed) {
        setAssetRevision((n) => n + 1);
      }
    });

    rigSceneRef.current = rigScene;
    cameraRigRef.current = cameraRig;

    rigScene.rebuild(build, catalog, evaluation, {
      selectedInstanceId,
      selectedZoneEmpty,
      pendingSku,
      nirAuditMode,
      visibleZones: effectiveZones,
    });
    setReadiness(rigScene.getReadinessMetrics());

    const renderer = new WebGPURenderer({
      canvas,
      antialias: true,
      alpha: false,
      powerPreference: "high-performance",
    });
    rendererRef.current = renderer;

    const startTime = performance.now();
    let lastTime = startTime;

    const animate = () => {
      if (disposed) return;
      const now = performance.now();
      const dt = Math.max(0.001, (now - lastTime) / 1000);
      lastTime = now;

      rigScene.setTime((now - startTime) / 1000);
      cameraRig.update(dt);
      renderer.render(rigScene.scene, cameraRig.camera);
      rafId = requestAnimationFrame(animate);
    };

    const resizeRenderer = () => {
      if (disposed || !containerRef.current) return;
      const w = Math.max(containerRef.current.clientWidth, 320);
      const h = Math.max(containerRef.current.clientHeight, 360);
      cameraRig.setAspect(w, h);
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(w, h, false);
    };

    const ro = new ResizeObserver(() => resizeRenderer());
    ro.observe(container);

    renderer
      .init()
      .then(() => {
        if (disposed) {
          void renderer.dispose();
          return;
        }
        resizeRenderer();
        // Configure KTX2Loader.setTranscoderPath('/basis/').detectSupport(renderer)
        // strictly AFTER await renderer.init() resolves.
        initGlbLoadersWithRenderer(renderer);
        rigScene.markLoadersReady();
        const isWebGpu = Boolean(
          (renderer.backend as { isWebGPUBackend?: boolean } | undefined)
            ?.isWebGPUBackend
        );
        setBackendStatus({
          kind: "ready",
          backend: isWebGpu ? "WebGPU" : "WebGL2 Fallback",
        });
        rafId = requestAnimationFrame(animate);
      })
      .catch((err: unknown) => {
        if (disposed) return;
        const msg =
          err instanceof Error
            ? err.message
            : typeof err === "string"
              ? err
              : "WebGPU and WebGL2 contexts unavailable in this browser environment.";
        setBackendStatus({ kind: "unavailable", reason: msg });
        // Still allow GLTF + Meshopt loading in headless GPU-less environments
        rigScene.markLoadersReady();
      });

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      ro.disconnect();
      rigSceneRef.current = null;
      cameraRigRef.current = null;
      rendererRef.current = null;
      rigScene.dispose();
      void renderer.dispose().catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Rebuild 3D rig deterministically when build/evaluation/catalog/selection/GLBs change
  useEffect(() => {
    const rigScene = rigSceneRef.current;
    if (!rigScene) return;
    rigScene.rebuild(build, catalog, evaluation, {
      selectedInstanceId,
      selectedZoneEmpty,
      pendingSku,
      nirAuditMode,
      visibleZones: effectiveZones,
    });
    setReadiness(rigScene.getReadinessMetrics());
  }, [
    build,
    catalog,
    evaluation,
    selectedInstanceId,
    selectedZoneEmpty,
    pendingSku,
    nirAuditMode,
    effectiveZones,
    assetRevision,
  ]);

  // Toggle multi-zone visibility cleanly without requiring full scene rebuild
  useEffect(() => {
    const rigScene = rigSceneRef.current;
    if (!rigScene) return;
    rigScene.setVisibleZones(effectiveZones);
    setReadiness(rigScene.getReadinessMetrics());
  }, [effectiveZones]);

  // Instantaneous White-Phosphor NIR uniform & IR SpotLight toggle
  useEffect(() => {
    rigSceneRef.current?.setNirAuditMode(nirAuditMode);
  }, [nirAuditMode]);

  useEffect(() => {
    rigSceneRef.current?.setIrSpotlightAngles(irAzimuthDeg);
  }, [irAzimuthDeg]);

  // Pointer interactions (orbit, pan, zoom, raycast click, PALS hover preview)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const toNdc = (ev: PointerEvent): [number, number] => {
      const rect = canvas.getBoundingClientRect();
      const x = ((ev.clientX - rect.left) / Math.max(rect.width, 1)) * 2 - 1;
      const y = -((ev.clientY - rect.top) / Math.max(rect.height, 1)) * 2 + 1;
      return [x, y];
    };

    const handlePointerDown = (ev: PointerEvent) => {
      canvas.setPointerCapture(ev.pointerId);
      cameraRigRef.current?.onPointerDown(ev);
    };

    const handlePointerMove = (ev: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      cameraRigRef.current?.onPointerMove(ev, rect.width, rect.height);

      const rigScene = rigSceneRef.current;
      const cameraRig = cameraRigRef.current;
      if (!rigScene || !cameraRig) return;

      if (callbacksRef.current.pendingSku) {
        const [nx, ny] = toNdc(ev);
        const hit = rigScene.pick(nx, ny, cameraRig.camera, true);
        if (hit && hit.kind === "pals_cell") {
          rigScene.setHoveredPalsCell({
            parentInstanceId: hit.parentInstanceId,
            zoneEmpty: hit.zoneEmpty,
            col: hit.col,
            row: hit.row,
          });
        } else {
          rigScene.setHoveredPalsCell(null);
        }
      } else {
        rigScene.setHoveredPalsCell(null);
      }
    };

    const handlePointerUp = (ev: PointerEvent) => {
      if (canvas.hasPointerCapture(ev.pointerId)) {
        canvas.releasePointerCapture(ev.pointerId);
      }
      const wasClick = cameraRigRef.current?.onPointerUp(ev) ?? false;
      if (!wasClick) return;

      const rigScene = rigSceneRef.current;
      const cameraRig = cameraRigRef.current;
      if (!rigScene || !cameraRig) return;

      const {
        pendingSku: sku,
        onPlacePalsCell: placePals,
        onSelectZone: selZone,
        onSelectInstance: selInst,
      } = callbacksRef.current;

      const [nx, ny] = toNdc(ev);
      const hit = rigScene.pick(nx, ny, cameraRig.camera, sku !== null);

      if (!hit) {
        selInst(null);
        return;
      }

      if (hit.kind === "pals_cell") {
        if (sku !== null) {
          placePals(hit.parentInstanceId, hit.zoneEmpty, hit.col, hit.row);
        } else {
          selZone(hit.parentInstanceId, hit.zoneEmpty);
        }
        return;
      }

      if (hit.kind === "zone") {
        selZone(hit.parentInstanceId, hit.zoneEmpty);
        return;
      }

      if (hit.kind === "instance") {
        selInst(hit.instanceId);
      }
    };

    const handleWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      cameraRigRef.current?.onWheel(ev);
    };

    const handleContextMenu = (ev: MouseEvent) => {
      ev.preventDefault();
    };

    canvas.addEventListener("pointerdown", handlePointerDown);
    canvas.addEventListener("pointermove", handlePointerMove);
    canvas.addEventListener("pointerup", handlePointerUp);
    canvas.addEventListener("wheel", handleWheel, { passive: false });
    canvas.addEventListener("contextmenu", handleContextMenu);

    return () => {
      canvas.removeEventListener("pointerdown", handlePointerDown);
      canvas.removeEventListener("pointermove", handlePointerMove);
      canvas.removeEventListener("pointerup", handlePointerUp);
      canvas.removeEventListener("wheel", handleWheel);
      canvas.removeEventListener("contextmenu", handleContextMenu);
    };
  }, []);

  const backendAttr: ViewportReadinessSnapshot["backend"] =
    backendStatus.kind === "ready"
      ? backendStatus.backend
      : backendStatus.kind === "initializing"
        ? "initializing"
        : "unavailable";

  const visibleZonesAttr = useMemo(
    () =>
      ALL_RIG_ZONES.filter((z: RigZone) => effectiveZones[z]).join(","),
    [effectiveZones]
  );

  const loadedGlbsAttr = String(readiness.loadedGlbCount);
  const loadedGlbUrlsAttr = readiness.loadedGlbUrls.join(",");
  const boundsValidAttr = readiness.boundsValid ? "true" : "false";
  const irAuditAttr = nirAuditMode ? "on" : "off";

  useEffect(() => {
    onReadinessChange?.({
      backend: backendAttr,
      loadedGlbs: readiness.loadedGlbCount,
      loadedGlbUrls: loadedGlbUrlsAttr,
      boundsValid: readiness.boundsValid,
      irAudit: irAuditAttr,
      visibleZones: visibleZonesAttr,
    });
  }, [
    onReadinessChange,
    backendAttr,
    readiness.loadedGlbCount,
    loadedGlbUrlsAttr,
    readiness.boundsValid,
    irAuditAttr,
    visibleZonesAttr,
  ]);

  const selectedNode = useMemo(
    () =>
      selectedInstanceId
        ? findBuildNode(build.nodes, selectedInstanceId)
        : null,
    [build.nodes, selectedInstanceId]
  );

  const selectedItem: CatalogItemV5 | null = useMemo(() => {
    if (!selectedNode || !catalog) return null;
    return catalog.items.find((i) => i.sku_id === selectedNode.sku_id) ?? null;
  }, [catalog, selectedNode]);

  const selectedEval: NodeEvaluationV5 | null = useMemo(() => {
    if (!selectedInstanceId || !evaluation) return null;
    return (
      evaluation.node_results.find(
        (n) => n.instance_id === selectedInstanceId
      ) ?? null
    );
  }, [evaluation, selectedInstanceId]);

  const pendingItem: CatalogItemV5 | null = useMemo(() => {
    if (!pendingSku || !catalog) return null;
    return catalog.items.find((i) => i.sku_id === pendingSku) ?? null;
  }, [catalog, pendingSku]);

  const selectedSuasLabel = formatSuasFitmentLabel(selectedEval?.suas_fitment);
  const selectedSuasKind = classifySuasFitment(selectedEval?.suas_fitment);

  const handleCameraPreset = (preset: CameraViewPreset) => {
    setActivePreset(preset);
    cameraRigRef.current?.setPreset(preset);
  };

  const handleFocusRig = () => {
    const center = rigSceneRef.current?.getRigCenter();
    if (center) {
      cameraRigRef.current?.focusPoint(center, 1.15);
    }
  };

  return (
    <div
      ref={containerRef}
      data-testid="viewport-3d"
      data-backend={backendAttr}
      data-loaded-glbs={loadedGlbsAttr}
      data-loaded-glb-urls={loadedGlbUrlsAttr}
      data-bounds-valid={boundsValidAttr}
      data-ir-audit={irAuditAttr}
      data-nir-audit={irAuditAttr}
      data-visible-zones={visibleZonesAttr}
      style={{
        position: "relative",
        width: "100%",
        minHeight: "540px",
        height: "100%",
        background: nirAuditMode ? "#040912" : "#080e1a",
        borderRadius: "10px",
        border: nirAuditMode
          ? "1px solid rgba(147, 197, 253, 0.5)"
          : "1px solid var(--border, rgba(148, 163, 184, 0.2))",
        overflow: "hidden",
        userSelect: "none",
      }}
    >
      <canvas
        ref={canvasRef}
        aria-label="Spec 05 3D Tactical Gear Viewport"
        data-backend={backendAttr}
        data-loaded-glbs={loadedGlbsAttr}
        data-loaded-glb-urls={loadedGlbUrlsAttr}
        data-bounds-valid={boundsValidAttr}
        data-ir-audit={irAuditAttr}
        data-visible-zones={visibleZonesAttr}
        style={{
          display: backendStatus.kind === "unavailable" ? "none" : "block",
          width: "100%",
          height: "100%",
          minHeight: "540px",
          touchAction: "none",
          cursor: pendingSku ? "crosshair" : "grab",
        }}
      />

      {/* Graceful headless / non-WebGPU-WebGL2 fallback UI */}
      {backendStatus.kind === "unavailable" && (
        <div
          role="status"
          data-testid="viewport-fallback-banner"
          style={{
            position: "absolute",
            inset: 0,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            justifyContent: "center",
            padding: "28px",
            textAlign: "center",
            background:
              "radial-gradient(circle at center, rgba(16, 27, 48, 0.95), #080e1a)",
            color: "var(--text, #c7d2e1)",
            fontFamily: "var(--mono, monospace)",
          }}
        >
          <div
            style={{
              maxWidth: "480px",
              padding: "18px 20px",
              borderRadius: "10px",
              border: "1px solid rgba(251, 191, 36, 0.45)",
              background: "rgba(16, 27, 48, 0.92)",
            }}
          >
            <div
              style={{
                fontSize: "0.78rem",
                letterSpacing: "0.1em",
                color: "var(--amber, #fbbf24)",
                marginBottom: "8px",
              }}
            >
              3D RENDERER FALLBACK // NO GPU CONTEXT
            </div>
            <div style={{ fontSize: "0.85rem", marginBottom: "8px" }}>
              WebGPU and WebGL2 hardware contexts are unavailable in this
              environment. Spec 05 engine telemetry, BOM, and zone controls
              remain active.
            </div>
            <div
              style={{
                fontSize: "0.72rem",
                color: "var(--text-dim, #8b9cb3)",
                wordBreak: "break-word",
              }}
            >
              {backendStatus.reason}
            </div>
          </div>
        </div>
      )}

      {/* Top-Left HUD: Renderer + GLB Readiness + NIR Audit Indicator */}
      <div
        style={{
          position: "absolute",
          top: "12px",
          left: "12px",
          display: "flex",
          flexDirection: "column",
          gap: "6px",
          pointerEvents: "none",
          maxWidth: "340px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          <span
            style={{
              padding: "3px 8px",
              borderRadius: "6px",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.7rem",
              background: "rgba(8, 14, 26, 0.85)",
              border: "1px solid rgba(94, 234, 212, 0.38)",
              color: "#5eead4",
            }}
          >
            {backendStatus.kind === "ready"
              ? `3D // ${backendStatus.backend}`
              : backendStatus.kind === "initializing"
                ? "3D // INIT"
                : "3D // HEADLESS"}
          </span>
          <span
            style={{
              padding: "3px 8px",
              borderRadius: "6px",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.7rem",
              background: "rgba(8, 14, 26, 0.85)",
              border: "1px solid rgba(148, 163, 184, 0.28)",
              color: "#93c5fd",
            }}
          >
            GLB: {readiness.loadedGlbCount}
          </span>
          <span
            style={{
              padding: "3px 8px",
              borderRadius: "6px",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.7rem",
              background: nirAuditMode
                ? "rgba(15, 36, 68, 0.92)"
                : "rgba(8, 14, 26, 0.85)",
              border: nirAuditMode
                ? "1px solid rgba(186, 230, 253, 0.7)"
                : "1px solid rgba(148, 163, 184, 0.25)",
              color: nirAuditMode ? "#e0f2fe" : "#8b9cb3",
            }}
          >
            {nirAuditMode
              ? "P45 WHITE-PHOSPHOR NIR AUDIT"
              : `COLORWAY: ${(build.colorway ?? "multicam").toUpperCase()}`}
          </span>
        </div>

        {nirAuditMode && (
          <div
            data-testid="nir-audit-legend"
            style={{
              padding: "7px 10px",
              borderRadius: "8px",
              background: "rgba(7, 17, 34, 0.9)",
              border: "1px solid rgba(147, 197, 253, 0.35)",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.68rem",
              color: "#dbeafe",
              lineHeight: 1.4,
              pointerEvents: "auto",
            }}
          >
            <div>NVG Diagnostic (Source colorway preserved)</div>
            <div style={{ color: "#93c5fd" }}>
              ■ Matte Slate: MIL-DTL-32439B / Wrapped NIR
            </div>
            <div style={{ color: "#f8fafc", fontWeight: 700 }}>
              ■ Hot Flare: Unwrapped RequiresWrap / Non-NIR
            </div>
            <label
              data-testid="ir-spotlight-controls"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "6px",
                marginTop: "6px",
                color: "#bae6fd",
              }}
            >
              <span>IR Beam:</span>
              <input
                type="range"
                data-testid="ir-spotlight-azimuth"
                aria-label="IR Illuminator Azimuth"
                min={-180}
                max={180}
                value={irAzimuthDeg}
                onChange={(e) => setIrAzimuthDeg(Number(e.target.value))}
                style={{ width: "110px", accentColor: "#93c5fd" }}
              />
              <span>{irAzimuthDeg}&deg;</span>
            </label>
          </div>
        )}

        {pendingItem && (
          <div
            style={{
              padding: "6px 10px",
              borderRadius: "8px",
              background: "rgba(8, 28, 36, 0.92)",
              border: "1px solid rgba(94, 234, 212, 0.55)",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.7rem",
              color: "#5eead4",
            }}
          >
            PLACE: {pendingItem.name} — click PALS cell or zone beacon
          </div>
        )}
      </div>

      {/* Top-Right HUD: Camera View Presets */}
      <div
        style={{
          position: "absolute",
          top: "12px",
          right: "12px",
          display: "flex",
          gap: "4px",
          flexWrap: "wrap",
          background: "rgba(8, 14, 26, 0.86)",
          padding: "4px",
          borderRadius: "8px",
          border: "1px solid rgba(148, 163, 184, 0.22)",
        }}
      >
        {CAMERA_PRESETS.map((preset) => (
          <button
            key={preset.id}
            type="button"
            onClick={() => handleCameraPreset(preset.id)}
            style={{
              padding: "4px 8px",
              borderRadius: "6px",
              border:
                activePreset === preset.id
                  ? "1px solid rgba(94, 234, 212, 0.65)"
                  : "1px solid transparent",
              background:
                activePreset === preset.id
                  ? "rgba(94, 234, 212, 0.14)"
                  : "transparent",
              color: activePreset === preset.id ? "#5eead4" : "#c7d2e1",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.7rem",
            }}
          >
            {preset.label}
          </button>
        ))}
        <button
          type="button"
          onClick={handleFocusRig}
          title="Center on rig"
          style={{
            padding: "4px 8px",
            borderRadius: "6px",
            border: "1px solid rgba(148, 163, 184, 0.2)",
            background: "transparent",
            color: "#8b9cb3",
            fontFamily: "var(--mono, monospace)",
            fontSize: "0.7rem",
          }}
        >
          Center
        </button>
      </div>

      {/* Bottom-Left HUD: Diagnostic Collision & PortLink Legend */}
      <div
        data-testid="viewport-collision-legend"
        style={{
          position: "absolute",
          bottom: "12px",
          left: "12px",
          padding: "7px 10px",
          borderRadius: "8px",
          background: "rgba(8, 14, 26, 0.88)",
          border: "1px solid rgba(148, 163, 184, 0.2)",
          fontFamily: "var(--mono, monospace)",
          fontSize: "0.68rem",
          color: "#c7d2e1",
          display: "flex",
          flexDirection: "column",
          gap: "2px",
          pointerEvents: "none",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ color: "#fbbf24" }}>● 10mm Amber: Soft-Goods / TightFit</span>
          <span style={{ color: "#f87171" }}>● Red: Rigid Block / Exceeds Bay</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ color: "#34d399" }}>━ PortLink OK</span>
          <span style={{ color: "#f87171" }}>━ PortLink Err</span>
          <span style={{ color: "#8b9cb3" }}>Drag: Orbit · Shift/Right: Pan · Wheel: Zoom</span>
        </div>
      </div>

      {/* Bottom-Right HUD: Selected Node / Zone Readout */}
      <div
        data-testid="viewport-selection-readout"
        style={{
          position: "absolute",
          bottom: "12px",
          right: "12px",
          minWidth: "220px",
          maxWidth: "300px",
          padding: "8px 11px",
          borderRadius: "8px",
          background: "rgba(8, 14, 26, 0.9)",
          border:
            selectedEval && !selectedEval.valid
              ? "1px solid rgba(248, 113, 113, 0.65)"
              : selectedSuasKind === "tight_fit" ||
                  selectedEval?.pals_check?.override_used
                ? "1px solid rgba(251, 191, 36, 0.6)"
                : "1px solid rgba(148, 163, 184, 0.24)",
          fontFamily: "var(--mono, monospace)",
          fontSize: "0.7rem",
          color: "#c7d2e1",
          pointerEvents: "none",
        }}
      >
        {selectedNode ? (
          <>
            <div style={{ color: "#5eead4", fontWeight: 600 }}>
              {selectedItem?.name ?? selectedNode.sku_id}
            </div>
            <div style={{ color: "#8b9cb3", marginTop: "2px" }}>
              id: {selectedNode.instance_id}
              {selectedZoneEmpty ? ` · zone: ${selectedZoneEmpty}` : ""}
            </div>
            {selectedNode.grid_anchor && (
              <div style={{ color: "#c7d2e1", marginTop: "2px" }}>
                PALS ({selectedNode.grid_anchor[0]}, {selectedNode.grid_anchor[1]})
                {selectedEval?.pals_check?.override_used
                  ? " [10mm AMBER OVERRIDE]"
                  : ""}
              </div>
            )}
            {selectedSuasLabel && (
              <div
                style={{
                  marginTop: "2px",
                  color:
                    selectedSuasKind === "exceeds_envelope"
                      ? "#f87171"
                      : selectedSuasKind === "tight_fit"
                        ? "#fbbf24"
                        : "#34d399",
                }}
              >
                sUAS: {selectedSuasLabel}
              </div>
            )}
            {selectedEval && (
              <div
                style={{
                  marginTop: "2px",
                  color: selectedEval.effective_nir_compliant
                    ? "#93c5fd"
                    : "#f8fafc",
                }}
              >
                NIR:{" "}
                {selectedEval.effective_nir_compliant
                  ? selectedEval.wrapped_by_instance_id
                    ? `Wrapped OK (${selectedEval.wrapped_by_instance_id})`
                    : "Compliant"
                  : selectedItem?.nir_status === "requires_wrap"
                    ? "REQUIRES NIR WRAP"
                    : "NON-NIR"}
              </div>
            )}
            {selectedEval?.errors.length ? (
              <div style={{ color: "#f87171", marginTop: "3px" }}>
                ERR: {selectedEval.errors[0]}
              </div>
            ) : selectedEval?.warnings.length ? (
              <div style={{ color: "#fbbf24", marginTop: "3px" }}>
                WARN: {selectedEval.warnings[0]}
              </div>
            ) : null}
          </>
        ) : (
          <div style={{ color: "#8b9cb3" }}>
            Click a gear node, zone beacon, or PALS cell to inspect.
            {selectedZoneEmpty ? ` Active zone: ${selectedZoneEmpty}` : ""}
          </div>
        )}
      </div>
    </div>
  );
}
