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
import type { GizmoAxis, ProjectedCadCallout } from "../../three/instrumentation";
import {
  ALL_RIG_ZONES,
  classifySuasFitment,
  createDefaultZoneVisibility,
  type CursorProbeReadout,
  type RigReadinessMetrics,
  type RigTelemetrySummary,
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
  showOperatorMannequin?: boolean;
  showTransformGizmo?: boolean;
  showCadCallouts?: boolean;
  onToggleOperatorMannequin?: () => void;
  onToggleTransformGizmo?: () => void;
  onToggleCadCallouts?: () => void;
  onOverrideTransform?: (
    instanceId: string,
    transform: [number, number, number, number, number, number, number] | null
  ) => void;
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
  showOperatorMannequin,
  showTransformGizmo,
  showCadCallouts,
  onToggleOperatorMannequin,
  onToggleTransformGizmo,
  onToggleCadCallouts,
  onOverrideTransform,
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

  const [localMannequin, setLocalMannequin] = useState(true);
  const [localGizmo, setLocalGizmo] = useState(true);
  const [localCallouts, setLocalCallouts] = useState(true);

  const mannequinVisible = showOperatorMannequin ?? localMannequin;
  const gizmoEnabled = showTransformGizmo ?? localGizmo;
  const calloutsVisible = showCadCallouts ?? localCallouts;

  const [backendStatus, setBackendStatus] = useState<BackendStatus>({
    kind: "initializing",
  });
  const [activePreset, setActivePreset] = useState<CameraViewPreset>("iso");
  const [assetRevision, setAssetRevision] = useState(0);
  const [irAzimuthDeg, setIrAzimuthDeg] = useState(28);
  const [hoveredGizmoAxis, setHoveredGizmoAxis] = useState<GizmoAxis | null>(null);
  const [probeReadout, setProbeReadout] = useState<CursorProbeReadout | null>(null);
  const [liveDragMm, setLiveDragMm] = useState<[number, number, number] | null>(null);
  const [projectedCallouts, setProjectedCallouts] = useState<ProjectedCadCallout[]>([]);
  const [telemetry, setTelemetry] = useState<RigTelemetrySummary>({
    cog: null,
    triangleCount: 0,
    caliperCount: 0,
  });
  const [readiness, setReadiness] = useState<RigReadinessMetrics>(() => ({
    loadedGlbCount: 0,
    loadedGlbUrls: [],
    pendingGlbCount: 0,
    boundsValid: false,
    visibleZones: createDefaultZoneVisibility(),
  }));

  const calloutSigRef = useRef("");
  const calloutsVisibleRef = useRef(calloutsVisible);
  calloutsVisibleRef.current = calloutsVisible;

  const activeDragRef = useRef<{
    instanceId: string;
    transform: [number, number, number, number, number, number, number] | null;
  } | null>(null);

  const callbacksRef = useRef({
    onSelectInstance,
    onSelectZone,
    onPlacePalsCell,
    onOverrideTransform,
    pendingSku,
  });
  callbacksRef.current = {
    onSelectInstance,
    onSelectZone,
    onPlacePalsCell,
    onOverrideTransform,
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
      showOperatorMannequin: mannequinVisible,
      showTransformGizmo: gizmoEnabled,
    });
    setReadiness(rigScene.getReadinessMetrics());
    setTelemetry(rigScene.getTelemetrySummary());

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

      if (calloutsVisibleRef.current && containerRef.current) {
        const w = containerRef.current.clientWidth;
        const h = containerRef.current.clientHeight;
        const projected = rigScene.projectCadCallouts(cameraRig.camera, w, h);
        const sig = projected
          .map((p) => `${p.id}:${p.visible ? `${Math.round(p.xPx)},${Math.round(p.yPx)}` : "h"}`)
          .join("|");
        if (sig !== calloutSigRef.current) {
          calloutSigRef.current = sig;
          setProjectedCallouts(projected);
        }
      } else if (calloutSigRef.current !== "") {
        calloutSigRef.current = "";
        setProjectedCallouts([]);
      }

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
        // Configure KTX2Loader.setTranscoderPath(<BASE_URL>basis/).detectSupport(renderer)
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
      showOperatorMannequin: mannequinVisible,
      showTransformGizmo: gizmoEnabled,
    });
    calloutSigRef.current = "__dirty__";
    setReadiness(rigScene.getReadinessMetrics());
    setTelemetry(rigScene.getTelemetrySummary());
  }, [
    build,
    catalog,
    evaluation,
    selectedInstanceId,
    selectedZoneEmpty,
    pendingSku,
    nirAuditMode,
    effectiveZones,
    mannequinVisible,
    gizmoEnabled,
    assetRevision,
  ]);

  // Toggle multi-zone visibility cleanly without requiring full scene rebuild
  useEffect(() => {
    const rigScene = rigSceneRef.current;
    if (!rigScene) return;
    rigScene.setVisibleZones(effectiveZones);
    setReadiness(rigScene.getReadinessMetrics());
  }, [effectiveZones]);

  useEffect(() => {
    rigSceneRef.current?.setOperatorMannequinVisible(mannequinVisible);
  }, [mannequinVisible]);

  useEffect(() => {
    rigSceneRef.current?.setTransformGizmoEnabled(gizmoEnabled);
  }, [gizmoEnabled]);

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
      const rigScene = rigSceneRef.current;
      const cameraRig = cameraRigRef.current;
      if (ev.button === 0 && rigScene && cameraRig) {
        const [nx, ny] = toNdc(ev);
        const axis = rigScene.pickGizmoAxis(nx, ny, cameraRig.camera);
        if (axis && rigScene.beginGizmoDrag(axis, nx, ny, cameraRig.camera)) {
          canvas.setPointerCapture(ev.pointerId);
          activeDragRef.current = { instanceId: "", transform: null };
          return;
        }
      }
      canvas.setPointerCapture(ev.pointerId);
      cameraRigRef.current?.onPointerDown(ev);
    };

    const handlePointerMove = (ev: PointerEvent) => {
      const rigScene = rigSceneRef.current;
      const cameraRig = cameraRigRef.current;
      const [nx, ny] = toNdc(ev);

      if (rigScene && cameraRig && rigScene.isGizmoDragging()) {
        const updated = rigScene.updateGizmoDrag(nx, ny, cameraRig.camera);
        if (updated) {
          activeDragRef.current = updated;
          setLiveDragMm([
            Math.round(updated.transform[0] * 1000),
            Math.round(updated.transform[1] * 1000),
            Math.round(updated.transform[2] * 1000),
          ]);
        }
        return;
      }

      const rect = canvas.getBoundingClientRect();
      cameraRigRef.current?.onPointerMove(ev, rect.width, rect.height);

      if (!rigScene || !cameraRig) return;

      const gizmoAxis = rigScene.pickGizmoAxis(nx, ny, cameraRig.camera);
      rigScene.setGizmoHoveredAxis(gizmoAxis);
      setHoveredGizmoAxis(gizmoAxis);

      if (callbacksRef.current.pendingSku) {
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

      if (ev.buttons === 0) {
        const probe = rigScene.probeCursor(nx, ny, cameraRig.camera);
        setProbeReadout(probe);
      }
    };

    const handlePointerUp = (ev: PointerEvent) => {
      if (canvas.hasPointerCapture(ev.pointerId)) {
        canvas.releasePointerCapture(ev.pointerId);
      }
      const rigScene = rigSceneRef.current;
      const cameraRig = cameraRigRef.current;

      if (rigScene?.isGizmoDragging()) {
        rigScene.endGizmoDrag();
        const committed = activeDragRef.current;
        activeDragRef.current = null;
        setLiveDragMm(null);
        if (committed?.instanceId && committed.transform) {
          callbacksRef.current.onOverrideTransform?.(
            committed.instanceId,
            committed.transform
          );
        }
        return;
      }

      const wasClick = cameraRigRef.current?.onPointerUp(ev) ?? false;
      if (!wasClick) return;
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

  const toggleMannequin = () => {
    if (onToggleOperatorMannequin) onToggleOperatorMannequin();
    else setLocalMannequin((v) => !v);
  };
  const toggleGizmo = () => {
    if (onToggleTransformGizmo) onToggleTransformGizmo();
    else setLocalGizmo((v) => !v);
  };
  const toggleCallouts = () => {
    if (onToggleCadCallouts) onToggleCadCallouts();
    else setLocalCallouts((v) => !v);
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
      data-instrumentation="active"
      data-mannequin={mannequinVisible ? "on" : "off"}
      data-gizmo={gizmoEnabled ? "on" : "off"}
      data-callouts={calloutsVisible ? "on" : "off"}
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
        data-instrumentation="active"
        style={{
          display: backendStatus.kind === "unavailable" ? "none" : "block",
          width: "100%",
          height: "100%",
          minHeight: "540px",
          touchAction: "none",
          cursor: hoveredGizmoAxis
            ? "move"
            : pendingSku
              ? "crosshair"
              : "grab",
        }}
      />

      {/* Projected 3D CAD Spatial Callout Overlay */}
      {calloutsVisible && backendStatus.kind !== "unavailable" && (
        <div
          data-testid="cad-callout-overlay"
          style={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            overflow: "hidden",
          }}
        >
          {(() => {
            const visible = projectedCallouts
              .filter((c) => c.visible)
              .sort((a, b) => a.yPx - b.yPx);
            const placed: Array<ProjectedCadCallout & { drawX: number; drawY: number }> = [];
            const maxX = Math.max(220, (containerRef.current?.clientWidth ?? 760) - 165);
            for (const c of visible) {
              const drawX = Math.max(12, Math.min(maxX, c.xPx));
              let drawY = Math.max(76, c.yPx);
              for (const prev of placed) {
                if (Math.abs(drawX - prev.drawX) < 138 && Math.abs(drawY - prev.drawY) < 20) {
                  drawY = prev.drawY + 20;
                }
              }
              placed.push({ ...c, drawX, drawY });
            }
            return placed.map((c) => {
              const accent =
                c.kind === "cog"
                  ? "#fbbf24"
                  : c.kind === "caliper"
                    ? "#f87171"
                    : c.kind === "port"
                      ? "#34d399"
                      : c.kind === "node"
                        ? "#5eead4"
                        : "#93c5fd";
              return (
                <div
                  key={c.id}
                  data-callout-kind={c.kind}
                  style={{
                    position: "absolute",
                    left: `${c.drawX}px`,
                    top: `${c.drawY}px`,
                    transform: "translate(6px, -50%)",
                    display: "flex",
                    alignItems: "center",
                    gap: "5px",
                  }}
                >
                  <span
                    style={{
                      width: "6px",
                      height: "6px",
                      borderRadius: "50%",
                      background: accent,
                      boxShadow: `0 0 6px ${accent}`,
                      flexShrink: 0,
                    }}
                  />
                  <span
                    style={{
                      padding: "1px 6px",
                      borderRadius: "4px",
                      background: "rgba(6, 12, 24, 0.86)",
                      border: `1px solid ${accent}66`,
                      color: accent,
                      fontFamily: "var(--mono, monospace)",
                      fontSize: "0.61rem",
                      whiteSpace: "nowrap",
                      letterSpacing: "0.02em",
                    }}
                  >
                    {c.label}
                    {c.sublabel ? ` · ${c.sublabel}` : ""}
                  </span>
                </div>
              );
            });
          })()}
        </div>
      )}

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
          maxWidth: "360px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
          <span
            style={{
              padding: "3px 7px",
              borderRadius: "6px",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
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
              padding: "3px 7px",
              borderRadius: "6px",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
              background: "rgba(8, 14, 26, 0.85)",
              border: "1px solid rgba(148, 163, 184, 0.28)",
              color: "#93c5fd",
            }}
          >
            GLB: {readiness.loadedGlbCount}
          </span>
          <span
            data-testid="hud-triangle-count"
            style={{
              padding: "3px 7px",
              borderRadius: "6px",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
              background: "rgba(8, 14, 26, 0.85)",
              border: "1px solid rgba(148, 163, 184, 0.24)",
              color: "#cbd5e1",
            }}
          >
            TRIS: {telemetry.triangleCount.toLocaleString()}
          </span>
          <span
            style={{
              padding: "3px 7px",
              borderRadius: "6px",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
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

      {/* Top-Right HUD: Camera View Presets + 3D Instrumentation Toggles */}
      <div
        style={{
          position: "absolute",
          top: "12px",
          right: "12px",
          display: "flex",
          flexDirection: "column",
          alignItems: "flex-end",
          gap: "4px",
        }}
      >
        <div
          style={{
            display: "flex",
            gap: "3px",
            alignItems: "center",
            background: "rgba(8, 14, 26, 0.86)",
            padding: "3px 4px",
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
                padding: "3px 7px",
                borderRadius: "5px",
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
                fontSize: "0.66rem",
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
              padding: "3px 7px",
              borderRadius: "5px",
              border: "1px solid rgba(148, 163, 184, 0.2)",
              background: "transparent",
              color: "#8b9cb3",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
            }}
          >
            Center
          </button>
        </div>

        <div
          style={{
            display: "flex",
            gap: "4px",
            alignItems: "center",
            background: "rgba(8, 14, 26, 0.86)",
            padding: "3px 4px",
            borderRadius: "8px",
            border: "1px solid rgba(148, 163, 184, 0.22)",
          }}
        >
          <button
            type="button"
            data-testid="toggle-operator-mannequin"
            aria-pressed={mannequinVisible}
            onClick={toggleMannequin}
            title="Toggle Operator Anatomical Form"
            style={{
              padding: "3px 7px",
              borderRadius: "5px",
              border: mannequinVisible
                ? "1px solid rgba(94, 234, 212, 0.55)"
                : "1px solid rgba(148, 163, 184, 0.2)",
              background: mannequinVisible
                ? "rgba(94, 234, 212, 0.14)"
                : "transparent",
              color: mannequinVisible ? "#5eead4" : "#8b9cb3",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
            }}
          >
            Form
          </button>
          <button
            type="button"
            data-testid="toggle-3d-gizmo"
            aria-pressed={gizmoEnabled}
            onClick={toggleGizmo}
            title="Toggle 3D X/Y/Z Transform Gizmo"
            style={{
              padding: "3px 7px",
              borderRadius: "5px",
              border: gizmoEnabled
                ? "1px solid rgba(251, 191, 36, 0.55)"
                : "1px solid rgba(148, 163, 184, 0.2)",
              background: gizmoEnabled
                ? "rgba(251, 191, 36, 0.14)"
                : "transparent",
              color: gizmoEnabled ? "#fbbf24" : "#8b9cb3",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
            }}
          >
            Gizmo
          </button>
          <button
            type="button"
            data-testid="toggle-cad-callouts"
            aria-pressed={calloutsVisible}
            onClick={toggleCallouts}
            title="Toggle Projected CAD Spatial Callouts"
            style={{
              padding: "3px 7px",
              borderRadius: "5px",
              border: calloutsVisible
                ? "1px solid rgba(147, 197, 253, 0.55)"
                : "1px solid rgba(148, 163, 184, 0.2)",
              background: calloutsVisible
                ? "rgba(147, 197, 253, 0.14)"
                : "transparent",
              color: calloutsVisible ? "#93c5fd" : "#8b9cb3",
              fontFamily: "var(--mono, monospace)",
              fontSize: "0.66rem",
            }}
          >
            CAD
          </button>
        </div>
      </div>

      {/* Bottom-Left HUD: Spatial Telemetry + Cursor Probe + Diagnostic Legend */}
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
          gap: "3px",
          pointerEvents: "none",
        }}
      >
        <div
          data-testid="viewport-instrumentation-hud"
          style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}
        >
          {telemetry.cog ? (
            <span style={{ color: "#fbbf24" }}>
              CoG: {(telemetry.cog.totalGrams / 1000).toFixed(2)}kg ({telemetry.cog.frontPct}F/
              {telemetry.cog.rearPct}R) @ Y={Math.round(telemetry.cog.point.y * 1000)}mm
            </span>
          ) : (
            <span style={{ color: "#8b9cb3" }}>CoG: n/a</span>
          )}
          <span
            style={{
              color: telemetry.caliperCount > 0 ? "#fbbf24" : "#34d399",
            }}
          >
            Calipers: {telemetry.caliperCount}
          </span>
          {probeReadout ? (
            <span style={{ color: "#5eead4" }}>
              Probe [{probeReadout.worldMm.join(", ")}]mm · {probeReadout.materialSlot ?? "slot"}{" "}
              {probeReadout.nirReflectance !== null
                ? `· NIR ${probeReadout.nirReflectance}%`
                : ""}
            </span>
          ) : (
            <span style={{ color: "#8b9cb3" }}>Probe: hover gear for XYZ / NIR%</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ color: "#fbbf24" }}>● 10mm Amber: Soft-Goods / TightFit</span>
          <span style={{ color: "#f87171" }}>● Red: Rigid Block / Exceeds Bay</span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <span style={{ color: "#34d399" }}>━ PortLink OK</span>
          <span style={{ color: "#f87171" }}>━ PortLink Err</span>
          <span style={{ color: "#8b9cb3" }}>Drag Gizmo: Move · Drag Sky: Orbit · Wheel: Zoom</span>
        </div>
      </div>

      {/* Bottom-Right HUD: Selected Node / Zone Readout + Transform Δmm */}
      <div
        data-testid="viewport-selection-readout"
        style={{
          position: "absolute",
          bottom: "12px",
          right: "12px",
          minWidth: "225px",
          maxWidth: "310px",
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
            {(liveDragMm || selectedNode.override_transform) && (
              <div
                data-testid="selection-transform-readout"
                style={{
                  marginTop: "3px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "6px",
                  color: "#fbbf24",
                }}
              >
                <span>
                  ΔXYZ:{" "}
                  {(
                    liveDragMm ?? [
                      Math.round((selectedNode.override_transform?.[0] ?? 0) * 1000),
                      Math.round((selectedNode.override_transform?.[1] ?? 0) * 1000),
                      Math.round((selectedNode.override_transform?.[2] ?? 0) * 1000),
                    ]
                  ).join(" / ")}{" "}
                  mm
                </span>
                {selectedNode.override_transform && onOverrideTransform && (
                  <button
                    type="button"
                    data-testid="reset-override-transform"
                    onClick={() => onOverrideTransform(selectedNode.instance_id, null)}
                    style={{
                      pointerEvents: "auto",
                      padding: "1px 6px",
                      borderRadius: "4px",
                      border: "1px solid rgba(251, 191, 36, 0.55)",
                      background: "rgba(251, 191, 36, 0.14)",
                      color: "#fbbf24",
                      fontFamily: "var(--mono, monospace)",
                      fontSize: "0.64rem",
                      cursor: "pointer",
                    }}
                  >
                    Reset
                  </button>
                )}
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
