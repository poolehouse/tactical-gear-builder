import { useEffect, useMemo, useRef, useState } from "react";
import init, { Engine, Draft } from "./engine/engine";
import type {
  BuildNode,
  CatalogItemV5,
  Colorway,
  CompatReport,
  DraftState,
  KitSection,
  MaterialCoverage,
  OpResult,
  OperationalRole,
  PalsFootprint,
  PlatformSpec,
  PlatformSummary,
  PortAnchorDef,
  PresetSummary,
  RegulationPolicy,
  RigZone,
  RolePreset,
  SlotAddress,
  V5RegulationRule,
} from "./types";
import { firstFreeCell, sectionOfSlotId } from "./types";
import { PlatformPicker } from "./components/PlatformPicker";
import { LoadoutCanvas } from "./components/LoadoutCanvas";
import { SlotPanel } from "./components/SlotPanel";
import { ComponentBrowser } from "./components/ComponentBrowser";
import { BomPanel } from "./components/BomPanel";
import { colorwayLabel } from "./components/CompliancePanel";
import {
  Viewport3D,
  type ViewportReadinessSnapshot,
} from "./components/viewport/Viewport3D";
import { BomPanelV5 } from "./components/bom/BomPanelV5";
import { useBuildStore } from "./store/useBuildStore";

/** Typed enum values accepted by `Draft.set_compliance_context` — the same
 * snake_case strings the REST API takes (mirrors the core-engine enums). */
const COLORWAYS: readonly Colorway[] = [
  "multicam",
  "coyote_brown",
  "ranger_green",
  "wolf_grey",
  "black",
  "woodland_m81",
];

const POLICIES: readonly RegulationPolicy[] = [
  "us_army_ar670_1",
  "usmc_maradmin",
  "law_enforcement_patrol",
  "law_enforcement_swat",
];

const ROLES: readonly OperationalRole[] = [
  "breacher",
  "jtac",
  "drone_operator",
  "sniper_dm",
  "recce",
];

const POLICY_LABELS: Record<string, string> = {
  us_army_ar670_1: "US Army AR 670-1",
  usmc_maradmin: "USMC MARADMIN",
  law_enforcement_patrol: "LE Patrol",
  law_enforcement_swat: "LE SWAT",
};

const ROLE_LABELS: Record<string, string> = {
  breacher: "Breacher",
  jtac: "JTAC",
  drone_operator: "Drone Operator",
  sniper_dm: "Sniper / DM",
  recce: "Recce",
};

const RIG_ZONE_TOGGLES: readonly { zone: RigZone; label: string }[] = [
  { zone: "plate_carrier", label: "Plate Carrier" },
  { zone: "chest_rig", label: "Chest Rig" },
  { zone: "battle_belt", label: "Battle Belt" },
  { zone: "helmet", label: "Helmet" },
  { zone: "pack", label: "Pack" },
];

export type Status = { kind: "ok" | "error" | "info"; text: string } | null;
type AppMode = "2d" | "3d";

function flattenNodesV5(nodes: BuildNode[]): BuildNode[] {
  const out: BuildNode[] = [];
  for (const n of nodes) {
    out.push(n);
    if (n.children.length > 0) {
      out.push(...flattenNodesV5(n.children));
    }
  }
  return out;
}

function findNodeV5(nodes: BuildNode[], instanceId: string | null): BuildNode | null {
  if (!instanceId) return null;
  for (const n of nodes) {
    if (n.instance_id === instanceId) return n;
    const found = findNodeV5(n.children, instanceId);
    if (found) return found;
  }
  return null;
}

function hasRuleKind(
  rules: V5RegulationRule[],
  kind: "berry" | "nir" | "overrides" | "adapters"
): boolean {
  return rules.some((r) => {
    if (kind === "adapters") return r === "require_valid_adapter_chains";
    if (typeof r !== "object" || r === null) return false;
    if (kind === "berry") return "require_compliance_tier" in r;
    if (kind === "nir") return "require_nir_compliant" in r;
    if (kind === "overrides") return "max_override_placements" in r;
    return false;
  });
}

export function App() {
  const [mode, setMode] = useState<AppMode>("2d");
  const [viewportReadiness, setViewportReadiness] =
    useState<ViewportReadinessSnapshot | null>(null);

  // --- engine boot -----------------------------------------------------------
  const [engine, setEngine] = useState<Engine | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [platforms, setPlatforms] = useState<PlatformSummary[]>([]);

  // --- Spec 05 Zustand store -------------------------------------------------
  const v5Initialized = useBuildStore((s) => s.initialized);
  const catalogV5 = useBuildStore((s) => s.catalogV5);
  const presetsV5 = useBuildStore((s) => s.presetsV5);
  const activePresetId = useBuildStore((s) => s.activePresetId);
  const v5Build = useBuildStore((s) => s.build);
  const v5Evaluation = useBuildStore((s) => s.evaluation);
  const v5SelectedInstanceId = useBuildStore((s) => s.selectedInstanceId);
  const v5SelectedZoneEmpty = useBuildStore((s) => s.selectedZoneEmpty);
  const v5PendingSku = useBuildStore((s) => s.pendingSku);
  const nirAuditMode = useBuildStore((s) => s.nirAuditMode);
  const visibleZones = useBuildStore((s) => s.visibleZones);
  const showOperatorMannequin = useBuildStore((s) => s.showOperatorMannequin);
  const showTransformGizmo = useBuildStore((s) => s.showTransformGizmo);
  const showCadCallouts = useBuildStore((s) => s.showCadCallouts);
  const quotesBySku = useBuildStore((s) => s.quotesBySku);
  const quotesLoading = useBuildStore((s) => s.quotesLoading);
  const savedBuildId = useBuildStore((s) => s.savedBuildId);
  const savedVersion = useBuildStore((s) => s.savedVersion);
  const v5LastError = useBuildStore((s) => s.lastError);

  const initFromWasm = useBuildStore((s) => s.initFromWasm);
  const loadSopPreset = useBuildStore((s) => s.loadSopPreset);
  const selectPlatformV5 = useBuildStore((s) => s.selectPlatform);
  const setV5SelectedInstance = useBuildStore((s) => s.setSelectedInstance);
  const setV5SelectedZone = useBuildStore((s) => s.setSelectedZone);
  const setV5PendingSku = useBuildStore((s) => s.setPendingSku);
  const clearV5Error = useBuildStore((s) => s.clearError);
  const placeV5Node = useBuildStore((s) => s.placeNode);
  const removeV5Node = useBuildStore((s) => s.removeNode);
  const setNodeOverride = useBuildStore((s) => s.setNodeOverride);
  const setNodeOverrideTransform = useBuildStore((s) => s.setNodeOverrideTransform);
  const setVendorPin = useBuildStore((s) => s.setVendorPin);
  const applyAdapterSuggestion = useBuildStore((s) => s.applyAdapterSuggestion);
  const addPortLink = useBuildStore((s) => s.addPortLink);
  const removePortLink = useBuildStore((s) => s.removePortLink);
  const toggleNirAudit = useBuildStore((s) => s.toggleNirAudit);
  const toggleOperatorMannequin = useBuildStore((s) => s.toggleOperatorMannequin);
  const toggleTransformGizmo = useBuildStore((s) => s.toggleTransformGizmo);
  const toggleCadCallouts = useBuildStore((s) => s.toggleCadCallouts);
  const toggleZoneVisibility = useBuildStore((s) => s.toggleZoneVisibility);
  const setV5Rules = useBuildStore((s) => s.setRules);
  const setV5Colorway = useBuildStore((s) => s.setColorway);
  const setV5PolicyAndRole = useBuildStore((s) => s.setPolicyAndRole);
  const exportMarkdown = useBuildStore((s) => s.exportMarkdown);
  const exportCsv = useBuildStore((s) => s.exportCsv);
  const refreshLiveQuotes = useBuildStore((s) => s.refreshLiveQuotes);
  const saveBuildToServer = useBuildStore((s) => s.saveBuildToServer);

  useEffect(() => {
    let cancelled = false;
    init()
      .then(async () => {
        if (cancelled) return;
        const engine = Engine.embedded();
        setEngine(engine);
        setPlatforms(JSON.parse(engine.platforms()) as PlatformSummary[]);
        setPresets(JSON.parse(engine.presets()) as PresetSummary[]);
        await initFromWasm();
      })
      .catch((error: unknown) => {
        if (!cancelled) setBootError(String(error));
      });
    return () => {
      cancelled = true;
    };
  }, [initFromWasm]);

  // --- Spec 04 2D draft state ------------------------------------------------
  const draftRef = useRef<Draft | null>(null);
  const [platformSku, setPlatformSku] = useState<string | null>(null);
  const [state, setState] = useState<DraftState | null>(null);

  const [activeSection, setActiveSection] = useState<KitSection>("all");
  const [selectedSlotAddress, setSelectedSlotAddress] = useState<string | null>(
    null
  );
  const [selectedMountId, setSelectedMountId] = useState<string | null>(null);
  const [pendingSku, setPendingSku] = useState<string | null>(null);
  const [compat, setCompat] = useState<CompatReport | null>(null);
  const [status, setStatus] = useState<Status>(null);

  // --- Spec 04 role presets + compliance context ----------------------------
  const [presets, setPresets] = useState<PresetSummary[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState<string>("");
  const [ctx, setCtx] = useState<{ colorway: string; policy: string; role: string }>({
    colorway: "",
    policy: "",
    role: "",
  });

  // --- Spec 05 3D configurator UI local filters -----------------------------
  const [v5Search, setV5Search] = useState<string>("");
  const [v5OverridePlace, setV5OverridePlace] = useState<boolean>(false);
  const [portFromKey, setPortFromKey] = useState<string>("");
  const [portToKey, setPortToKey] = useState<string>("");

  const refreshState = () => {
    const draft = draftRef.current;
    if (!draft) return;
    setState(JSON.parse(draft.state()) as DraftState);
  };

  const startDraft = (sku: string) => {
    if (!engine) return;
    const spec = engine.platform(sku);
    if (spec === undefined) {
      setStatus({ kind: "error", text: `unknown platform sku \`${sku}\`` });
      return;
    }
    const parsed = JSON.parse(spec) as PlatformSpec;
    draftRef.current?.free();
    const draft = engine.create_draft(sku);
    draftRef.current = draft;
    setPlatformSku(sku);
    setState(JSON.parse(draft.state()) as DraftState);
    setActiveSection("all");
    setSelectedSlotAddress(parsed.slots[0]?.id ?? null);
    setSelectedMountId(null);
    setPendingSku(null);
    setCtx({ colorway: "", policy: "", role: "" });
    setSelectedPresetId("");
    setStatus({
      kind: "info",
      text: `Draft started on ${parsed.name}. Pick a slot, then drag or click a component onto 1\u00d71 MOLLE cuts.`,
    });
  };

  const selectPlatform = (sku: string) => {
    if (sku === platformSku && draftRef.current) {
      setStatus({
        kind: "info",
        text: `Already building on ${state?.platform.name ?? sku}. Use “Reset draft” to start over.`,
      });
      return;
    }
    startDraft(sku);
  };

  const resetDraft = () => {
    if (platformSku) startDraft(platformSku);
  };

  // --- Spec 04 slot list -----------------------------------------------------
  const slots: SlotAddress[] = useMemo(() => {
    if (!state) return [];
    const platformSlots: SlotAddress[] = state.platform.slots.map((slot) => ({
      address: slot.id,
      slot,
      host: { kind: "platform" },
    }));
    const childSlots: SlotAddress[] = state.mounted
      .filter((item) => !item.is_adapter)
      .flatMap((item) =>
        item.child_slots.map((slot) => ({
          address: `${item.mount_id}.${slot.id}`,
          slot,
          host: { kind: "mounted", mount_id: item.mount_id },
        }))
      );
    return [...platformSlots, ...childSlots];
  }, [state]);

  const selectedSlot = useMemo(
    () => slots.find((slot) => slot.address === selectedSlotAddress) ?? null,
    [slots, selectedSlotAddress]
  );

  useEffect(() => {
    if (!engine || !selectedSlot) {
      setCompat(null);
      return;
    }
    const report = engine.compatible_on_slot(JSON.stringify(selectedSlot.slot));
    setCompat(report === undefined ? null : (JSON.parse(report) as CompatReport));
  }, [engine, selectedSlot]);

  // --- Spec 04 draft operations ---------------------------------------------
  const equip = (slotAddress: string, sku: string, col: number, row: number) => {
    const draft = draftRef.current;
    if (!draft) return;
    const result = JSON.parse(draft.equip(slotAddress, sku, col, row)) as OpResult;
    refreshState();
    if (result.ok) {
      setPendingSku(null);
      setStatus({ kind: "ok", text: `Equipped \`${sku}\` on \`${slotAddress}\`.` });
    } else {
      setStatus({ kind: "error", text: result.error ?? "unknown failure" });
    }
  };

  const unequip = (mountId: string) => {
    const draft = draftRef.current;
    if (!draft) return;
    const result = JSON.parse(draft.unequip(mountId)) as OpResult;
    refreshState();
    if (result.ok) {
      setStatus({ kind: "ok", text: `Unequipped ${mountId}.` });
    } else {
      setStatus({ kind: "error", text: result.error ?? "unknown failure" });
    }
    if (selectedMountId === mountId) setSelectedMountId(null);
    if (selectedSlotAddress?.startsWith(`${mountId}.`)) {
      setSelectedSlotAddress(null);
    }
  };

  const applyComplianceContext = (
    colorway: string,
    policy: string,
    role: string
  ) => {
    const draft = draftRef.current;
    if (!draft) return;
    setCtx({ colorway, policy, role });
    const result = JSON.parse(
      draft.set_compliance_context(
        colorway || undefined,
        policy || undefined,
        role || undefined
      )
    ) as OpResult;
    refreshState();
    if (!result.ok) {
      setStatus({ kind: "error", text: result.error ?? "unknown failure" });
    }
  };

  const loadPreset = (presetId: string) => {
    if (!engine || !presetId) return;
    const raw = engine.preset(presetId);
    if (raw === undefined) {
      setStatus({ kind: "error", text: `unknown preset id \`${presetId}\`` });
      return;
    }
    const preset = JSON.parse(raw) as RolePreset;
    let draft: Draft;
    try {
      draft = engine.load_preset(presetId);
    } catch (error) {
      setStatus({ kind: "error", text: String(error) });
      return;
    }
    draftRef.current?.free();
    draftRef.current = draft;
    const parsed = JSON.parse(draft.state()) as DraftState;
    setState(parsed);
    setPlatformSku(parsed.platform.sku);
    setSelectedPresetId(presetId);
    setCtx({
      colorway: preset.default_colorway,
      policy: preset.policy,
      role: preset.role ?? "",
    });
    setActiveSection("all");
    setSelectedSlotAddress(parsed.platform.slots[0]?.id ?? null);
    setSelectedMountId(null);
    setPendingSku(null);
    setStatus({
      kind: "ok",
      text: `Loaded ${preset.name} — ${preset.placements.length} placements, validated under ${POLICY_LABELS[preset.policy] ?? preset.policy}.`,
    });
  };

  const equipSuggested = (sku: string) => {
    if (!engine || !state) return;
    for (const slot of slots) {
      const report = engine.compatible_on_slot(JSON.stringify(slot.slot));
      if (report === undefined) continue;
      const parsed = JSON.parse(report) as CompatReport;
      const entry = [...parsed.native_fit, ...parsed.requires_adapter].find(
        (candidate) => candidate.sku === sku
      );
      if (!entry) continue;
      const grid = slot.slot.pals_grid;
      if (grid && entry.pals_footprint) {
        const cell = firstFreeCell(
          grid,
          entry.pals_footprint.cols,
          entry.pals_footprint.rows,
          entry.material_coverage
        );
        if (!cell) continue;
        equip(slot.address, sku, cell[0], cell[1]);
        return;
      }
      equip(slot.address, sku, 0, 0);
      return;
    }
    setPendingSku(sku);
    setStatus({
      kind: "info",
      text: `\`${sku}\` does not fit any current slot — select a compatible slot, then place it from the component browser.`,
    });
  };

  const handleSelectSection = (section: KitSection) => {
    setActiveSection(section);
    if (section === "all" || !state) return;
    const matches = (addr: string) => {
      const sec = sectionOfSlotId(addr, state.mounted);
      return section === "sub_load" ? sec === "sub_load" || sec === "belt" : sec === section;
    };
    if (selectedSlotAddress && matches(selectedSlotAddress)) return;
    const firstInSec = slots.find((s) => matches(s.address));
    if (firstInSec) {
      setSelectedSlotAddress(firstInSec.address);
    }
  };

  const selectedMount = useMemo(
    () => state?.mounted.find((item) => item.mount_id === selectedMountId) ?? null,
    [state, selectedMountId]
  );

  // --- Spec 05 3D derived selectors -----------------------------------------
  const v5FlatNodes = useMemo(
    () => flattenNodesV5(v5Build.nodes),
    [v5Build.nodes]
  );

  const v5CatalogBySku = useMemo(() => {
    const map = new Map<string, CatalogItemV5>();
    if (catalogV5) {
      for (const item of catalogV5.items) map.set(item.sku_id, item);
    }
    return map;
  }, [catalogV5]);

  const v5Platforms = useMemo(
    () => catalogV5?.items.filter((item) => !item.mount_interface) ?? [],
    [catalogV5]
  );

  const v5Mountables = useMemo(() => {
    if (!catalogV5) return [];
    const q = v5Search.trim().toLowerCase();
    return catalogV5.items.filter((item) => {
      if (!item.mount_interface) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.sku_id.toLowerCase().includes(q) ||
        item.category.toLowerCase().includes(q) ||
        item.mount_interface.toLowerCase().includes(q)
      );
    });
  }, [catalogV5, v5Search]);

  const v5TargetNode = useMemo(() => {
    const selected = findNodeV5(v5Build.nodes, v5SelectedInstanceId);
    return selected ?? v5Build.nodes[0] ?? null;
  }, [v5Build.nodes, v5SelectedInstanceId]);

  const v5TargetItem = v5TargetNode
    ? v5CatalogBySku.get(v5TargetNode.sku_id) ?? null
    : null;

  const v5TargetZones = v5TargetItem?.mount_zones ?? [];
  const v5ActiveZone = useMemo(() => {
    if (!v5TargetZones.length) return null;
    return (
      v5TargetZones.find((z) => z.zone_empty === v5SelectedZoneEmpty) ??
      v5TargetZones[0]
    );
  }, [v5TargetZones, v5SelectedZoneEmpty]);

  const v5PortOptions = useMemo(() => {
    const opts: {
      key: string;
      instanceId: string;
      skuId: string;
      port: PortAnchorDef;
    }[] = [];
    for (const node of v5FlatNodes) {
      const item = v5CatalogBySku.get(node.sku_id);
      if (!item) continue;
      for (const port of item.port_anchors) {
        opts.push({
          key: `${node.instance_id}::${port.port_id}`,
          instanceId: node.instance_id,
          skuId: node.sku_id,
          port,
        });
      }
    }
    return opts;
  }, [v5FlatNodes, v5CatalogBySku]);

  const handleToggleRule = (
    kind: "berry" | "nir" | "overrides" | "adapters"
  ) => {
    const current = v5Build.rules;
    const active = hasRuleKind(current, kind);
    let next: V5RegulationRule[];
    if (active) {
      next = current.filter((r) => {
        if (kind === "adapters") return r !== "require_valid_adapter_chains";
        if (typeof r !== "object" || r === null) return true;
        if (kind === "berry") return !("require_compliance_tier" in r);
        if (kind === "nir") return !("require_nir_compliant" in r);
        if (kind === "overrides") return !("max_override_placements" in r);
        return true;
      });
    } else {
      const addition: V5RegulationRule =
        kind === "berry"
          ? { require_compliance_tier: ["us_berry"] }
          : kind === "nir"
            ? { require_nir_compliant: { allow_wrapped: true } }
            : kind === "overrides"
              ? { max_override_placements: 0 }
              : "require_valid_adapter_chains";
      next = [...current, addition];
    }
    setV5Rules(next);
  };

  // --- render --------------------------------------------------------------------
  if (bootError) {
    return (
      <div className="boot-error">
        <h1>Engine failed to load</h1>
        <p>{bootError}</p>
      </div>
    );
  }

  if (!engine) {
    return (
      <div className="boot-loading">
        <span className="led" aria-hidden="true" /> compiling engine&hellip;
      </div>
    );
  }

  return (
    <div className="app">
      <header className="app-header">
        <div className="app-title">
          <span className="prompt">$</span> tactical-gear-builder
          <span className="app-sub">
            // rust compatibility core &middot; wasm &middot; zero network calls
          </span>
        </div>
        <div className="app-actions">
          <div className="mode-toggle" role="tablist" aria-label="Builder Mode">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "2d"}
              className={`mode-btn ${mode === "2d" ? "is-active" : ""}`}
              onClick={() => setMode("2d")}
            >
              2D Flat-Lay (Spec 04)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "3d"}
              className={`mode-btn ${mode === "3d" ? "is-active" : ""}`}
              onClick={() => {
                setMode("3d");
                if (!v5Initialized) void initFromWasm();
              }}
            >
              3D Operator Configurator (Spec 05)
            </button>
          </div>
          {mode === "2d" && platformSku && (
            <>
              <span className="catalog-count">
                {platforms.length} platforms &middot; runs in your browser
              </span>
              <button className="btn btn-ghost" onClick={resetDraft}>
                Reset draft
              </button>
            </>
          )}
        </div>
      </header>

      {mode === "2d" ? (
        <>
          <div className="context-bar">
            <label className="ctx-group">
              <span className="ctx-label">role preset</span>
              <select
                className="ctx-select"
                value={selectedPresetId}
                disabled={!engine || presets.length === 0}
                onChange={(event) => setSelectedPresetId(event.target.value)}
              >
                <option value="">&mdash; manual build &mdash;</option>
                {presets.map((preset) => (
                  <option key={preset.preset_id} value={preset.preset_id}>
                    {preset.name} ({preset.placement_count} placements)
                  </option>
                ))}
              </select>
            </label>
            <button
              className="btn"
              disabled={!engine || !selectedPresetId}
              onClick={() => loadPreset(selectedPresetId)}
            >
              Load preset
            </button>
            <label className="ctx-group">
              <span className="ctx-label">colorway</span>
              <select
                className="ctx-select"
                value={ctx.colorway}
                disabled={!platformSku}
                onChange={(event) =>
                  applyComplianceContext(event.target.value, ctx.policy, ctx.role)
                }
              >
                <option value="">platform default</option>
                {COLORWAYS.map((colorway) => (
                  <option key={colorway} value={colorway}>
                    {colorwayLabel(colorway)}
                  </option>
                ))}
              </select>
            </label>
            <label className="ctx-group">
              <span className="ctx-label">regulation</span>
              <select
                className="ctx-select"
                value={ctx.policy}
                disabled={!platformSku}
                onChange={(event) =>
                  applyComplianceContext(ctx.colorway, event.target.value, ctx.role)
                }
              >
                <option value="">none</option>
                {POLICIES.map((policy) => (
                  <option key={policy} value={policy}>
                    {POLICY_LABELS[policy] ?? policy}
                  </option>
                ))}
              </select>
            </label>
            <label className="ctx-group">
              <span className="ctx-label">role</span>
              <select
                className="ctx-select"
                value={ctx.role}
                disabled={!platformSku}
                onChange={(event) =>
                  applyComplianceContext(ctx.colorway, ctx.policy, event.target.value)
                }
              >
                <option value="">none</option>
                {ROLES.map((role) => (
                  <option key={role} value={role}>
                    {ROLE_LABELS[role] ?? role}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <main className="app-grid">
            <PlatformPicker
              platforms={platforms}
              platformSku={platformSku}
              onSelect={selectPlatform}
            />

            <section className="canvas-pane">
              {state ? (
                <LoadoutCanvas
                  state={state}
                  slots={slots}
                  selectedSlot={selectedSlot}
                  selectedMountId={selectedMountId}
                  activeSection={activeSection}
                  pendingSku={pendingSku}
                  pendingFootprint={footprintOf(compat, pendingSku)}
                  pendingCoverage={coverageOf(compat, pendingSku)}
                  onSelectSection={handleSelectSection}
                  onSelectMount={(id) => {
                    setSelectedMountId(id);
                  }}
                  onCellClick={(slotAddress, col, row) => {
                    if (pendingSku) equip(slotAddress, pendingSku, col, row);
                  }}
                  onZoneClick={(slotAddress) => {
                    if (pendingSku) equip(slotAddress, pendingSku, 0, 0);
                  }}
                  onDropOnCell={(slotAddress, sku, col, row) => {
                    equip(slotAddress, sku, col, row);
                  }}
                  onDropOnZone={(slotAddress, sku) => {
                    equip(slotAddress, sku, 0, 0);
                  }}
                />
              ) : (
                <div className="canvas-empty">
                  Select a platform to start a loadout.
                </div>
              )}
              <StatusLine status={status} onDismiss={() => setStatus(null)} />
            </section>

            <section className="right-pane">
              <SlotPanel
                slots={slots}
                selectedSlotAddress={selectedSlotAddress}
                state={state}
                selectedMountId={selectedMountId}
                activeSection={activeSection}
                onSelectSlot={(address) => {
                  setSelectedSlotAddress(address);
                  setPendingSku(null);
                }}
                onSelectMount={(id) => setSelectedMountId(id)}
              />
              {state && (
                <ComponentBrowser
                  report={compat}
                  selectedSlot={selectedSlot}
                  pendingSku={pendingSku}
                  onPickComponent={(sku) => setPendingSku(sku)}
                  onClearPending={() => setPendingSku(null)}
                  onAutoPlace={(sku, cols, rows, coverage) => {
                    const grid = selectedSlot?.slot.pals_grid;
                    if (!selectedSlot || !grid) return;
                    const cell = firstFreeCell(grid, cols, rows, coverage);
                    if (cell) {
                      equip(selectedSlot.address, sku, cell[0], cell[1]);
                    } else {
                      setStatus({
                        kind: "error",
                        text: `No free ${cols}\u00d7${rows} cell block on \`${selectedSlot.address}\`.`,
                      });
                    }
                  }}
                />
              )}
            </section>
          </main>

          <BomPanel
            state={state}
            selectedMount={selectedMount}
            onUnequip={unequip}
            onSuggestedSku={equipSuggested}
          />
        </>
      ) : (
        <>
          <div className="context-bar v5-context-bar">
            <label className="ctx-group">
              <span className="ctx-label">SOP preset (Spec 05)</span>
              <select
                className="ctx-select"
                value={activePresetId ?? ""}
                onChange={(e) => {
                  if (e.target.value) loadSopPreset(e.target.value);
                }}
              >
                <option value="">&mdash; custom 3D build &mdash;</option>
                {presetsV5.map((preset) => (
                  <option key={preset.preset_id} value={preset.preset_id}>
                    {preset.name}
                  </option>
                ))}
              </select>
            </label>

            <label className="ctx-group">
              <span className="ctx-label">colorway</span>
              <select
                className="ctx-select"
                value={v5Build.colorway ?? "multicam"}
                onChange={(e) => setV5Colorway(e.target.value as Colorway)}
              >
                {COLORWAYS.map((cw) => (
                  <option key={cw} value={cw}>
                    {colorwayLabel(cw)}
                  </option>
                ))}
              </select>
            </label>

            <label className="ctx-group">
              <span className="ctx-label">regulation</span>
              <select
                className="ctx-select"
                value={v5Build.regulation_policy ?? ""}
                onChange={(e) =>
                  setV5PolicyAndRole(
                    (e.target.value || null) as RegulationPolicy | null,
                    v5Build.operational_role ?? null
                  )
                }
              >
                <option value="">none</option>
                {POLICIES.map((p) => (
                  <option key={p} value={p}>
                    {POLICY_LABELS[p] ?? p}
                  </option>
                ))}
              </select>
            </label>

            <label className="ctx-group">
              <span className="ctx-label">role</span>
              <select
                className="ctx-select"
                value={v5Build.operational_role ?? ""}
                onChange={(e) =>
                  setV5PolicyAndRole(
                    v5Build.regulation_policy ?? null,
                    (e.target.value || null) as OperationalRole | null
                  )
                }
              >
                <option value="">none</option>
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABELS[r] ?? r}
                  </option>
                ))}
              </select>
            </label>

            <div className="v5-toolbar-actions">
              <button
                type="button"
                className={`btn v5-nir-btn ${nirAuditMode ? "is-active" : ""}`}
                aria-pressed={nirAuditMode}
                onClick={() => toggleNirAudit()}
              >
                {nirAuditMode ? "P45 White-Phosphor NIR: ON" : "White-Phosphor NIR Audit"}
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void saveBuildToServer()}
                title="Explicitly save build to /api/v5/builds"
              >
                {savedBuildId ? `Update Build (v${savedVersion ?? 1})` : "Save Build"}
              </button>
            </div>
          </div>

          <div className="v5-rules-bar">
            <span className="ctx-label">Spec 05 Rules:</span>
            <label className="v5-rule-chip">
              <input
                type="checkbox"
                checked={hasRuleKind(v5Build.rules, "berry")}
                onChange={() => handleToggleRule("berry")}
              />
              <span>Require US Berry</span>
            </label>
            <label className="v5-rule-chip">
              <input
                type="checkbox"
                checked={hasRuleKind(v5Build.rules, "nir")}
                onChange={() => handleToggleRule("nir")}
              />
              <span>Require NIR (allow wrap)</span>
            </label>
            <label className="v5-rule-chip">
              <input
                type="checkbox"
                checked={hasRuleKind(v5Build.rules, "overrides")}
                onChange={() => handleToggleRule("overrides")}
              />
              <span>Max 0 Overrides</span>
            </label>
            <label className="v5-rule-chip">
              <input
                type="checkbox"
                checked={hasRuleKind(v5Build.rules, "adapters")}
                onChange={() => handleToggleRule("adapters")}
              />
              <span>Valid Adapter Chains (&le;4 hops)</span>
            </label>

            <div className="v5-zone-toggles" data-testid="zone-visibility-bar">
              <span className="ctx-label">Rig Stack:</span>
              {RIG_ZONE_TOGGLES.map(({ zone, label }) => {
                const isVisible = visibleZones[zone];
                return (
                  <button
                    key={zone}
                    type="button"
                    data-testid={`zone-toggle-${zone}`}
                    aria-pressed={isVisible}
                    data-visible={isVisible ? "true" : "false"}
                    className={`mode-btn v5-zone-btn ${isVisible ? "is-active" : ""}`}
                    onClick={() => toggleZoneVisibility(zone)}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          </div>

          {v5LastError && (
            <div className="status status-error" role="status" style={{ marginTop: 10 }}>
              <span className="status-text">{v5LastError}</span>
              <button
                className="status-dismiss"
                onClick={clearV5Error}
                aria-label="Dismiss"
              >
                &times;
              </button>
            </div>
          )}

          <main className="v5-grid">
            {/* Left column: Platforms + Target Node/Zone + PortLinks */}
            <aside className="pane v5-sidebar">
              <h2 className="pane-title">
                3D Platforms{" "}
                <span className="pane-count">// {v5Platforms.length}</span>
              </h2>
              <ul className="picker-list">
                {v5Platforms.map((plat) => {
                  const isActive = v5Evaluation?.platform_sku === plat.sku_id;
                  return (
                    <li key={plat.sku_id}>
                      <button
                        type="button"
                        className={`picker-item ${isActive ? "is-selected" : ""}`}
                        onClick={() => selectPlatformV5(plat.sku_id)}
                      >
                        <span className="picker-name">{plat.name}</span>
                        <span className="picker-meta">{plat.rig_zone}</span>
                      </button>
                    </li>
                  );
                })}
              </ul>

              <h3 className="picker-group-title" style={{ marginTop: 16 }}>
                Rig Hierarchy &amp; Target Zone
              </h3>
              <ul className="slot-list">
                {v5FlatNodes.map((node) => {
                  const item = v5CatalogBySku.get(node.sku_id);
                  const isSelected = v5TargetNode?.instance_id === node.instance_id;
                  return (
                    <li key={node.instance_id}>
                      <button
                        type="button"
                        className={`slot-row ${isSelected ? "is-selected" : ""}`}
                        onClick={() => {
                          setV5SelectedInstance(node.instance_id);
                          const firstZone = item?.mount_zones[0]?.zone_empty ?? null;
                          if (firstZone) setV5SelectedZone(firstZone, node.instance_id);
                        }}
                      >
                        <div className="slot-row-main">
                          <span className="slot-id">{node.instance_id}</span>
                          <span className="slot-interface">
                            {node.target_zone_empty ?? "root"}
                          </span>
                        </div>
                        <div className="slot-row-meta">
                          <span>{item?.name ?? node.sku_id}</span>
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>

              {v5TargetZones.length > 0 && v5TargetNode && (
                <>
                  <h3 className="picker-group-title" style={{ marginTop: 14 }}>
                    Mount Zones on {v5TargetNode.instance_id}
                  </h3>
                  <ul className="slot-list">
                    {v5TargetZones.map((zone) => {
                      const active = v5ActiveZone?.zone_empty === zone.zone_empty;
                      return (
                        <li key={zone.zone_empty}>
                          <button
                            type="button"
                            className={`slot-row ${active ? "is-selected" : ""}`}
                            onClick={() =>
                              setV5SelectedZone(zone.zone_empty, v5TargetNode.instance_id)
                            }
                          >
                            <div className="slot-row-main">
                              <span className="slot-id">{zone.zone_empty}</span>
                              <span className="slot-interface">{zone.interface}</span>
                            </div>
                            <div className="slot-row-meta">
                              <span>
                                {zone.pals_cols > 0
                                  ? `${zone.pals_cols}\u00d7${zone.pals_rows} PALS`
                                  : zone.internal_bay_mm
                                    ? `${zone.internal_bay_mm.length_mm}\u00d7${zone.internal_bay_mm.width_mm}\u00d7${zone.internal_bay_mm.height_mm} mm`
                                    : "socket / field"}
                              </span>
                            </div>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}

              <h3 className="picker-group-title" style={{ marginTop: 16 }}>
                sUAS / Comms Port Links ({v5Build.port_links.length})
              </h3>
              {v5PortOptions.length >= 2 ? (
                <div className="v5-port-form">
                  <select
                    className="ctx-select"
                    value={portFromKey}
                    onChange={(e) => setPortFromKey(e.target.value)}
                  >
                    <option value="">Source port...</option>
                    {v5PortOptions.map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.instanceId}.{o.port.port_id} ({o.port.port_type} / {o.port.direction})
                      </option>
                    ))}
                  </select>
                  <select
                    className="ctx-select"
                    value={portToKey}
                    onChange={(e) => setPortToKey(e.target.value)}
                  >
                    <option value="">Target port...</option>
                    {v5PortOptions.map((o) => (
                      <option key={o.key} value={o.key}>
                        {o.instanceId}.{o.port.port_id} ({o.port.port_type} / {o.port.direction})
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-mini"
                    disabled={!portFromKey || !portToKey}
                    onClick={() => {
                      const [from_instance, from_port] = portFromKey.split("::");
                      const [to_instance, to_port] = portToKey.split("::");
                      if (from_instance && from_port && to_instance && to_port) {
                        addPortLink({ from_instance, from_port, to_instance, to_port });
                      }
                    }}
                  >
                    Link Ports
                  </button>
                </div>
              ) : (
                <p className="slot-hint">
                  Mount 2+ items with power/RF/data ports to link them.
                </p>
              )}
              {v5Build.port_links.length > 0 && (
                <ul className="v5-port-links-list">
                  {v5Build.port_links.map((link, idx) => (
                    <li key={`${link.from_instance}-${link.from_port}-${link.to_instance}-${link.to_port}-${idx}`}>
                      <span className="v5-port-link-label">
                        {link.from_instance}.{link.from_port} &rarr; {link.to_instance}.{link.to_port}
                      </span>
                      <button
                        type="button"
                        className="btn btn-mini btn-danger"
                        onClick={() => removePortLink(idx)}
                      >
                        &times;
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </aside>

            {/* Center column: 3D WebGPU / TSL Viewport */}
            <section
              className="v5-viewport-pane"
              data-backend={viewportReadiness?.backend ?? "initializing"}
              data-loaded-glbs={String(viewportReadiness?.loadedGlbs ?? 0)}
              data-loaded-glb-urls={viewportReadiness?.loadedGlbUrls ?? ""}
              data-bounds-valid={viewportReadiness?.boundsValid ? "true" : "false"}
              data-ir-audit={nirAuditMode ? "on" : "off"}
              data-visible-zones={viewportReadiness?.visibleZones ?? ""}
            >
              <Viewport3D
                build={v5Build}
                evaluation={v5Evaluation}
                catalog={catalogV5}
                selectedInstanceId={v5SelectedInstanceId}
                selectedZoneEmpty={v5ActiveZone?.zone_empty ?? v5SelectedZoneEmpty}
                pendingSku={v5PendingSku}
                nirAuditMode={nirAuditMode}
                visibleZones={visibleZones}
                showOperatorMannequin={showOperatorMannequin}
                showTransformGizmo={showTransformGizmo}
                showCadCallouts={showCadCallouts}
                onToggleOperatorMannequin={() => toggleOperatorMannequin()}
                onToggleTransformGizmo={() => toggleTransformGizmo()}
                onToggleCadCallouts={() => toggleCadCallouts()}
                onOverrideTransform={setNodeOverrideTransform}
                onReadinessChange={setViewportReadiness}
                onSelectInstance={(id) => setV5SelectedInstance(id)}
                onSelectZone={(parentId, zoneEmpty) =>
                  setV5SelectedZone(zoneEmpty, parentId)
                }
                onPlacePalsCell={(parentId, zoneEmpty, col, row) => {
                  if (v5PendingSku) {
                    placeV5Node(
                      parentId,
                      zoneEmpty,
                      v5PendingSku,
                      [col, row],
                      v5OverridePlace
                    );
                  }
                }}
              />
            </section>

            {/* Right column: Spec 05 Component / sUAS / Wrap Catalog */}
            <aside className="pane v5-catalog-pane">
              <h2 className="pane-title">
                3D Component Catalog{" "}
                <span className="pane-count">// {v5Mountables.length}</span>
              </h2>
              <input
                type="search"
                className="search"
                placeholder="filter SKU, interface, sUAS..."
                value={v5Search}
                onChange={(e) => setV5Search(e.target.value)}
              />
              {v5PendingSku && (
                <div className="pending-banner">
                  <span>
                    Armed: <code>{v5PendingSku}</code> — click a 3D PALS cell on{" "}
                    <code>{v5ActiveZone?.zone_empty ?? "zone_front"}</code>
                  </span>
                  <button
                    type="button"
                    className="btn btn-mini"
                    onClick={() => setV5PendingSku(null)}
                  >
                    Cancel
                  </button>
                </div>
              )}
              <label className="v5-rule-chip" style={{ marginBottom: 8 }}>
                <input
                  type="checkbox"
                  checked={v5OverridePlace}
                  onChange={(e) => setV5OverridePlace(e.target.checked)}
                />
                <span>Field-expedient override on placement</span>
              </label>
              <ul className="compat-list">
                {v5Mountables.map((item) => {
                  const isPending = v5PendingSku === item.sku_id;
                  const canPlaceDirect = Boolean(v5TargetNode && v5ActiveZone);
                  const isPalsItem = Boolean(item.pals_footprint);
                  return (
                    <li key={item.sku_id} className="v5-catalog-row">
                      <div className={`compat-entry ${isPending ? "is-pending" : ""}`}>
                        <span className="compat-name">{item.name}</span>
                        <span className="compat-kind">
                          {item.mount_interface} &middot; {item.nir_status}
                        </span>
                        {item.pals_footprint && (
                          <span className="compat-footprint">
                            {item.pals_footprint.cols}&times;{item.pals_footprint.rows} PALS
                          </span>
                        )}
                        {item.suas_specs && item.suas_specs.payload_class !== "not_applicable" && (
                          <span className="compat-coverage">
                            sUAS: {item.suas_specs.payload_class}
                            {item.suas_specs.battery_wh > 0
                              ? ` (${item.suas_specs.battery_wh}Wh)`
                              : ""}
                          </span>
                        )}
                        <div className="v5-item-actions">
                          {isPalsItem && (
                            <button
                              type="button"
                              className="btn btn-mini"
                              onClick={() =>
                                setV5PendingSku(isPending ? null : item.sku_id)
                              }
                            >
                              {isPending ? "Cancel" : "Arm 3D Cell"}
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-mini"
                            disabled={!canPlaceDirect}
                            onClick={() => {
                              if (v5TargetNode && v5ActiveZone) {
                                placeV5Node(
                                  v5TargetNode.instance_id,
                                  v5ActiveZone.zone_empty,
                                  item.sku_id,
                                  undefined,
                                  v5OverridePlace
                                );
                              }
                            }}
                          >
                            Place on {v5ActiveZone?.zone_empty ?? "zone"}
                          </button>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </aside>
          </main>

          <BomPanelV5
            build={v5Build}
            evaluation={v5Evaluation}
            catalog={catalogV5}
            quotesBySku={quotesBySku}
            selectedInstanceId={v5SelectedInstanceId}
            onSelectInstance={setV5SelectedInstance}
            onSetVendorPin={setVendorPin}
            onSetNodeOverride={setNodeOverride}
            onRemoveNode={removeV5Node}
            onApplyAdapterSuggestion={applyAdapterSuggestion}
            onExportMarkdown={exportMarkdown}
            onExportCsv={exportCsv}
            onRefreshQuotes={(skus) => void refreshLiveQuotes(skus)}
            quotesLoading={quotesLoading}
          />
        </>
      )}

      <footer className="app-footer">
        <p>
          Same engine as the <code>axum</code> REST API (<code>core-engine</code>{" "}
          crate), compiled to WebAssembly with the catalog seed embedded at build
          time. PALS occupancy, material coverage overhang, adapter auto-injection,
          and 2D/3D section anchors are all computed client-side.
        </p>
      </footer>
    </div>
  );
}

/** Look up the PALS attachment footprint of a pending component from the current
 * compatibility report. */
function footprintOf(
  report: CompatReport | null,
  sku: string | null
): PalsFootprint | null {
  if (!report || !sku) return null;
  for (const entry of [
    ...report.native_fit,
    ...report.requires_adapter,
    ...report.incompatible,
  ]) {
    if (entry.sku === sku) return entry.pals_footprint ?? null;
  }
  return null;
}

/** Look up the Material Coverage footprint of a pending component from the
 * current compatibility report. */
function coverageOf(
  report: CompatReport | null,
  sku: string | null
): MaterialCoverage | null {
  if (!report || !sku) return null;
  for (const entry of [
    ...report.native_fit,
    ...report.requires_adapter,
    ...report.incompatible,
  ]) {
    if (entry.sku === sku) return entry.material_coverage ?? null;
  }
  return null;
}

function StatusLine({
  status,
  onDismiss,
}: {
  status: Status;
  onDismiss: () => void;
}) {
  if (!status) return <div className="status status-empty">&nbsp;</div>;
  return (
    <div className={`status status-${status.kind}`} role="status">
      <span className="status-text">{status.text}</span>
      <button className="status-dismiss" onClick={onDismiss} aria-label="Dismiss">
        &times;
      </button>
    </div>
  );
}
