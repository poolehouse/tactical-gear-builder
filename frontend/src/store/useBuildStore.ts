import { create } from "zustand";
import init, {
  catalog_v5,
  evaluate_build_v5,
  export_bom_csv_v5,
  export_bom_markdown_v5,
  presets_v5,
  validate_placement_v5,
} from "../engine/engine";
import type {
  AdapterSuggestion,
  BuildEvaluationV5,
  BuildNode,
  BuildTreeV5,
  BuildV5DetailResponse,
  BuildV5WriteResponse,
  CatalogItemV5,
  CatalogV5,
  Colorway,
  OperationalRole,
  PlacementValidationV5,
  PortLink,
  QuotesResponseV5,
  RegulationPolicy,
  RigZone,
  SopPresetV5,
  V5RegulationRule,
  VendorPin,
  VendorQuoteV5,
} from "../types";
import { SCHEMA_VERSION_V5 } from "../types";

export const DEFAULT_VISIBLE_ZONES: Record<RigZone, boolean> = {
  plate_carrier: true,
  chest_rig: true,
  battle_belt: true,
  helmet: true,
  pack: true,
};

const EMPTY_BUILD: BuildTreeV5 = {
  schema_version: SCHEMA_VERSION_V5,
  name: "New Spec 05 Build",
  colorway: "multicam",
  regulation_policy: null,
  operational_role: null,
  rules: [],
  nodes: [],
  port_links: [],
};

// --- Normalization helpers (Rust omits empty Vecs via skip_serializing_if) ---

function normalizeNode(node: BuildNode): BuildNode {
  return {
    ...node,
    field_expedient_override: Boolean(node.field_expedient_override),
    vendor_pin: node.vendor_pin ?? "auto_lowest",
    children: Array.isArray(node.children) ? node.children.map(normalizeNode) : [],
  };
}

function normalizeBuildTree(build: BuildTreeV5): BuildTreeV5 {
  return {
    ...build,
    schema_version: build.schema_version ?? SCHEMA_VERSION_V5,
    rules: Array.isArray(build.rules) ? build.rules : [],
    nodes: Array.isArray(build.nodes) ? build.nodes.map(normalizeNode) : [],
    port_links: Array.isArray(build.port_links) ? build.port_links : [],
  };
}

function normalizeCatalogItem(item: CatalogItemV5): CatalogItemV5 {
  return {
    ...item,
    mount_zones: Array.isArray(item.mount_zones)
      ? item.mount_zones.map((z) => ({
          ...z,
          pals_cols: z.pals_cols ?? 0,
          pals_rows: z.pals_rows ?? 0,
          blocked_cells: Array.isArray(z.blocked_cells) ? z.blocked_cells : [],
        }))
      : [],
    port_anchors: Array.isArray(item.port_anchors) ? item.port_anchors : [],
    capabilities: Array.isArray(item.capabilities) ? item.capabilities : [],
    allowed_colorways: Array.isArray(item.allowed_colorways) ? item.allowed_colorways : [],
    vendor_offers: Array.isArray(item.vendor_offers) ? item.vendor_offers : [],
    is_nir_wrap: Boolean(item.is_nir_wrap),
    manifest: item.manifest
      ? {
          ...item.manifest,
          required_empties: Array.isArray(item.manifest.required_empties)
            ? item.manifest.required_empties
            : [],
          required_material_slots: Array.isArray(item.manifest.required_material_slots)
            ? item.manifest.required_material_slots
            : [],
        }
      : null,
  };
}

function normalizeCatalog(cat: CatalogV5): CatalogV5 {
  return {
    items: Array.isArray(cat.items) ? cat.items.map(normalizeCatalogItem) : [],
    adapters: Array.isArray(cat.adapters) ? cat.adapters : [],
    presets: Array.isArray(cat.presets)
      ? cat.presets.map((p) => ({ ...p, build: normalizeBuildTree(p.build) }))
      : [],
  };
}

function normalizeEvaluation(evalRes: BuildEvaluationV5): BuildEvaluationV5 {
  return {
    ...evalRes,
    node_results: Array.isArray(evalRes.node_results)
      ? evalRes.node_results.map((n) => ({
          ...n,
          adapter_suggestions: Array.isArray(n.adapter_suggestions)
            ? n.adapter_suggestions
            : [],
          warnings: Array.isArray(n.warnings) ? n.warnings : [],
          errors: Array.isArray(n.errors) ? n.errors : [],
        }))
      : [],
    port_link_results: Array.isArray(evalRes.port_link_results)
      ? evalRes.port_link_results
      : [],
    bom: Array.isArray(evalRes.bom) ? evalRes.bom : [],
    compliance: evalRes.compliance
      ? {
          compliant: Boolean(evalRes.compliance.compliant),
          violations: Array.isArray(evalRes.compliance.violations)
            ? evalRes.compliance.violations
            : [],
          recommendations: Array.isArray(evalRes.compliance.recommendations)
            ? evalRes.compliance.recommendations
            : [],
        }
      : { compliant: true, violations: [], recommendations: [] },
    warnings: Array.isArray(evalRes.warnings) ? evalRes.warnings : [],
    errors: Array.isArray(evalRes.errors) ? evalRes.errors : [],
  };
}

function normalizePlacementValidation(res: PlacementValidationV5): PlacementValidationV5 {
  return {
    ...res,
    adapter_suggestions: Array.isArray(res.adapter_suggestions)
      ? res.adapter_suggestions
      : [],
    warnings: Array.isArray(res.warnings) ? res.warnings : [],
    errors: Array.isArray(res.errors) ? res.errors : [],
  };
}

// --- Tree manipulation helpers ----------------------------------------------

function collectInstanceIds(nodes: BuildNode[], out = new Set<string>()): Set<string> {
  for (const n of nodes) {
    out.add(n.instance_id);
    collectInstanceIds(n.children, out);
  }
  return out;
}

function nextInstanceId(build: BuildTreeV5, skuId: string): string {
  const existing = collectInstanceIds(build.nodes);
  const slug = skuId.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
  let counter = 1;
  while (existing.has(`${slug}-${counter}`)) {
    counter += 1;
  }
  return `${slug}-${counter}`;
}

function findNode(nodes: BuildNode[], instanceId: string): BuildNode | null {
  for (const n of nodes) {
    if (n.instance_id === instanceId) return n;
    const found = findNode(n.children, instanceId);
    if (found) return found;
  }
  return null;
}

function mapNodes(nodes: BuildNode[], fn: (node: BuildNode) => BuildNode): BuildNode[] {
  return nodes.map((n) => fn({ ...n, children: mapNodes(n.children, fn) }));
}

function insertChildNode(
  nodes: BuildNode[],
  parentInstanceId: string,
  child: BuildNode
): { nodes: BuildNode[]; inserted: boolean } {
  let inserted = false;
  const next = nodes.map((n) => {
    if (n.instance_id === parentInstanceId) {
      inserted = true;
      return { ...n, children: [...n.children, child] };
    }
    const res = insertChildNode(n.children, parentInstanceId, child);
    if (res.inserted) {
      inserted = true;
      return { ...n, children: res.nodes };
    }
    return n;
  });
  return { nodes: next, inserted };
}

function removeSubtree(
  nodes: BuildNode[],
  instanceId: string,
  removedIds = new Set<string>()
): { nodes: BuildNode[]; removedIds: Set<string>; extracted: BuildNode | null } {
  let extracted: BuildNode | null = null;
  const next: BuildNode[] = [];
  for (const n of nodes) {
    if (n.instance_id === instanceId) {
      extracted = n;
      collectInstanceIds([n], removedIds);
      continue;
    }
    const res = removeSubtree(n.children, instanceId, removedIds);
    if (res.extracted) extracted = res.extracted;
    next.push({ ...n, children: res.nodes });
  }
  return { nodes: next, removedIds, extracted };
}

function toVendorQuotesMap(
  quotesBySku: Record<string, QuotesResponseV5>
): Record<string, VendorQuoteV5[]> {
  const out: Record<string, VendorQuoteV5[]> = {};
  for (const [sku, resp] of Object.entries(quotesBySku)) {
    if (resp.sources.length > 0) {
      out[sku] = resp.sources.map((q) => ({
        vendor_id: q.vendor_id,
        vendor_name: q.vendor_name,
        price_cents: q.price_cents,
        in_stock: q.in_stock,
        shipping_cents: q.shipping_cents ?? null,
        shipping_note: q.shipping_note ?? null,
        stale: q.stale,
        last_checked_at: q.last_checked_at ?? null,
        product_url: q.product_url,
      }));
    }
  }
  return out;
}

function runEvaluateWasm(
  build: BuildTreeV5,
  catalog: CatalogV5 | null,
  quotesBySku: Record<string, QuotesResponseV5>
): BuildEvaluationV5 {
  const payload = {
    build,
    catalog: catalog ?? undefined,
    quotes: toVendorQuotesMap(quotesBySku),
  };
  const raw = evaluate_build_v5(JSON.stringify(payload));
  return normalizeEvaluation(JSON.parse(raw) as BuildEvaluationV5);
}

function findFirstFreePalsAnchor(
  catalog: CatalogV5 | null,
  build: BuildTreeV5,
  parentNode: BuildNode,
  zoneEmpty: string,
  candidateItem: CatalogItemV5
): [number, number] | null {
  if (!catalog || !candidateItem.pals_footprint) return null;
  const parentItem = catalog.items.find((i) => i.sku_id === parentNode.sku_id);
  const zone = parentItem?.mount_zones.find((z) => z.zone_empty === zoneEmpty);
  if (!zone || zone.pals_cols <= 0 || zone.pals_rows <= 0) return null;

  for (let row = 0; row < zone.pals_rows; row++) {
    for (let col = 0; col < zone.pals_cols; col++) {
      const candidate: BuildNode = {
        instance_id: "__probe__",
        sku_id: candidateItem.sku_id,
        colorway: build.colorway ?? null,
        rig_zone: candidateItem.rig_zone,
        parent_instance_id: parentNode.instance_id,
        target_zone_empty: zoneEmpty,
        grid_anchor: [col, row],
        field_expedient_override: false,
        override_transform: null,
        vendor_pin: "auto_lowest",
        children: [],
      };
      const check = normalizePlacementValidation(
        JSON.parse(
          validate_placement_v5(
            JSON.stringify({ build, candidate, catalog })
          )
        ) as PlacementValidationV5
      );
      if (check.pals_check?.valid) {
        return [col, row];
      }
    }
  }
  return [0, 0];
}

// --- Zustand Store ----------------------------------------------------------

export interface BuildStoreState {
  initialized: boolean;
  catalogV5: CatalogV5 | null;
  presetsV5: SopPresetV5[];
  activePresetId: string | null;
  build: BuildTreeV5;
  evaluation: BuildEvaluationV5 | null;
  selectedInstanceId: string | null;
  selectedZoneEmpty: string | null;
  pendingSku: string | null;
  nirAuditMode: boolean;
  visibleZones: Record<RigZone, boolean>;
  showOperatorMannequin: boolean;
  showTransformGizmo: boolean;
  showCadCallouts: boolean;
  quotesBySku: Record<string, QuotesResponseV5>;
  quotesLoading: boolean;
  savedBuildId: string | null;
  savedVersion: number | null;
  lastError: string | null;

  initFromWasm: () => Promise<void>;
  loadSopPreset: (presetId: string) => void;
  selectPlatform: (skuId: string) => void;
  setSelectedInstance: (instanceId: string | null) => void;
  setSelectedZone: (zoneEmpty: string | null, instanceId?: string | null) => void;
  setPendingSku: (sku: string | null) => void;
  clearError: () => void;

  placeNode: (
    parentInstanceId: string,
    zoneEmpty: string,
    skuId: string,
    gridAnchor?: [number, number] | null,
    override?: boolean
  ) => PlacementValidationV5 | null;
  removeNode: (instanceId: string) => void;
  setNodeOverride: (instanceId: string, enabled: boolean) => void;
  setNodeOverrideTransform: (
    instanceId: string,
    transform: [number, number, number, number, number, number, number] | null
  ) => void;
  setVendorPin: (instanceId: string, pin: VendorPin) => void;
  applyAdapterSuggestion: (
    targetInstanceId: string,
    suggestion: AdapterSuggestion
  ) => void;
  addPortLink: (link: PortLink) => void;
  removePortLink: (index: number) => void;
  toggleNirAudit: (enabled?: boolean) => void;
  toggleOperatorMannequin: (visible?: boolean) => void;
  toggleTransformGizmo: (enabled?: boolean) => void;
  toggleCadCallouts: (visible?: boolean) => void;
  toggleZoneVisibility: (zone: RigZone, visible?: boolean) => void;
  setAllZonesVisible: (visible: boolean) => void;
  setRules: (rules: V5RegulationRule[]) => void;
  setColorway: (colorway: Colorway | null) => void;
  setPolicyAndRole: (
    policy: RegulationPolicy | null,
    role: OperationalRole | null
  ) => void;

  previewPlacement: (candidate: BuildNode) => PlacementValidationV5;
  exportMarkdown: () => string;
  exportCsv: () => string;

  refreshLiveQuotes: (skus: string[]) => Promise<void>;
  saveBuildToServer: (name?: string) => Promise<BuildV5WriteResponse | null>;
  loadBuildFromServer: (id: string) => Promise<BuildV5DetailResponse | null>;
}

export const useBuildStore = create<BuildStoreState>((set, get) => ({
  initialized: false,
  catalogV5: null,
  presetsV5: [],
  activePresetId: null,
  build: EMPTY_BUILD,
  evaluation: null,
  selectedInstanceId: null,
  selectedZoneEmpty: null,
  pendingSku: null,
  nirAuditMode: false,
  visibleZones: { ...DEFAULT_VISIBLE_ZONES },
  showOperatorMannequin: true,
  showTransformGizmo: true,
  showCadCallouts: true,
  quotesBySku: {},
  quotesLoading: false,
  savedBuildId: null,
  savedVersion: null,
  lastError: null,

  initFromWasm: async () => {
    if (get().initialized && get().catalogV5) return;
    await init();
    const parsedCatalog = normalizeCatalog(JSON.parse(catalog_v5()) as CatalogV5);
    const rawPresets = JSON.parse(presets_v5()) as SopPresetV5[];
    const parsedPresets = rawPresets.map((p) => ({
      ...p,
      build: normalizeBuildTree(p.build),
    }));

    const initialPreset =
      parsedPresets.find((p) => p.preset_id === "strict-berry-sop") ??
      parsedPresets[0] ??
      null;
    const initialBuild = initialPreset
      ? normalizeBuildTree(structuredClone(initialPreset.build))
      : EMPTY_BUILD;
    const evaluation = runEvaluateWasm(
      initialBuild,
      parsedCatalog,
      get().quotesBySku
    );

    set({
      initialized: true,
      catalogV5: parsedCatalog,
      presetsV5: parsedPresets,
      activePresetId: initialPreset?.preset_id ?? null,
      build: initialBuild,
      evaluation,
      selectedInstanceId: initialBuild.nodes[0]?.instance_id ?? null,
      selectedZoneEmpty: null,
      pendingSku: null,
      lastError: null,
    });
  },

  loadSopPreset: (presetId) => {
    const { presetsV5, catalogV5, quotesBySku } = get();
    const preset =
      presetsV5.find((p) => p.preset_id === presetId) ??
      catalogV5?.presets.find((p) => p.preset_id === presetId);
    if (!preset) {
      set({ lastError: `Unknown Spec 05 SOP preset "${presetId}"` });
      return;
    }
    const nextBuild = normalizeBuildTree(structuredClone(preset.build));
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({
      activePresetId: presetId,
      build: nextBuild,
      evaluation,
      selectedInstanceId: nextBuild.nodes[0]?.instance_id ?? null,
      selectedZoneEmpty: null,
      pendingSku: null,
      savedBuildId: null,
      savedVersion: null,
      lastError: null,
    });
  },

  selectPlatform: (skuId) => {
    const { catalogV5, build, quotesBySku } = get();
    const item = catalogV5?.items.find((i) => i.sku_id === skuId);
    if (!item) {
      set({ lastError: `Unknown platform SKU "${skuId}"` });
      return;
    }
    const rootNode: BuildNode = {
      instance_id: "carrier-1",
      sku_id: item.sku_id,
      colorway: build.colorway ?? "multicam",
      rig_zone: item.rig_zone,
      parent_instance_id: null,
      target_zone_empty: null,
      grid_anchor: null,
      field_expedient_override: false,
      override_transform: null,
      vendor_pin: "auto_lowest",
      children: [],
    };
    const nextBuild: BuildTreeV5 = {
      ...build,
      schema_version: SCHEMA_VERSION_V5,
      name: item.name,
      nodes: [rootNode],
      port_links: [],
    };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({
      activePresetId: null,
      build: nextBuild,
      evaluation,
      selectedInstanceId: rootNode.instance_id,
      selectedZoneEmpty: item.mount_zones[0]?.zone_empty ?? null,
      pendingSku: null,
      savedBuildId: null,
      savedVersion: null,
      lastError: null,
    });
  },

  setSelectedInstance: (instanceId) => set({ selectedInstanceId: instanceId }),

  setSelectedZone: (zoneEmpty, instanceId) =>
    set((state) => ({
      selectedZoneEmpty: zoneEmpty,
      selectedInstanceId:
        instanceId !== undefined ? instanceId : state.selectedInstanceId,
    })),

  setPendingSku: (sku) => set({ pendingSku: sku }),

  clearError: () => set({ lastError: null }),

  placeNode: (parentInstanceId, zoneEmpty, skuId, gridAnchor, override) => {
    const { build, catalogV5, quotesBySku } = get();
    const parentNode = findNode(build.nodes, parentInstanceId);
    if (!parentNode) {
      set({ lastError: `Parent instance "${parentInstanceId}" not found` });
      return null;
    }
    const item = catalogV5?.items.find((i) => i.sku_id === skuId);
    if (!item) {
      set({ lastError: `Unknown catalog SKU "${skuId}"` });
      return null;
    }

    const resolvedAnchor =
      gridAnchor !== undefined
        ? gridAnchor
        : findFirstFreePalsAnchor(catalogV5, build, parentNode, zoneEmpty, item);

    const candidate: BuildNode = {
      instance_id: nextInstanceId(build, skuId),
      sku_id: skuId,
      colorway: build.colorway ?? null,
      rig_zone: item.rig_zone,
      parent_instance_id: parentInstanceId,
      target_zone_empty: zoneEmpty,
      grid_anchor: resolvedAnchor,
      field_expedient_override: Boolean(override),
      override_transform: null,
      vendor_pin: "auto_lowest",
      children: [],
    };

    const preview = normalizePlacementValidation(
      JSON.parse(
        validate_placement_v5(
          JSON.stringify({ build, candidate, catalog: catalogV5 ?? undefined })
        )
      ) as PlacementValidationV5
    );

    const inserted = insertChildNode(build.nodes, parentInstanceId, candidate);
    if (!inserted.inserted) {
      set({ lastError: `Failed to insert node under "${parentInstanceId}"` });
      return preview;
    }

    const nextBuild: BuildTreeV5 = { ...build, nodes: inserted.nodes };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);

    set({
      build: nextBuild,
      evaluation,
      selectedInstanceId: candidate.instance_id,
      selectedZoneEmpty: item.mount_zones[0]?.zone_empty ?? zoneEmpty,
      pendingSku: null,
      lastError: null,
    });
    return preview;
  },

  removeNode: (instanceId) => {
    const { build, catalogV5, quotesBySku, selectedInstanceId } = get();
    const res = removeSubtree(build.nodes, instanceId);
    if (res.removedIds.size === 0) return;

    const nextLinks = build.port_links.filter(
      (l) => !res.removedIds.has(l.from_instance) && !res.removedIds.has(l.to_instance)
    );
    const nextBuild: BuildTreeV5 = {
      ...build,
      nodes: res.nodes,
      port_links: nextLinks,
    };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    const nextSelected =
      selectedInstanceId && res.removedIds.has(selectedInstanceId)
        ? nextBuild.nodes[0]?.instance_id ?? null
        : selectedInstanceId;

    set({
      build: nextBuild,
      evaluation,
      selectedInstanceId: nextSelected,
      lastError: null,
    });
  },

  setNodeOverride: (instanceId, enabled) => {
    const { build, catalogV5, quotesBySku } = get();
    const nextNodes = mapNodes(build.nodes, (node) =>
      node.instance_id === instanceId
        ? { ...node, field_expedient_override: enabled }
        : node
    );
    const nextBuild: BuildTreeV5 = { ...build, nodes: nextNodes };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  setNodeOverrideTransform: (instanceId, transform) => {
    const { build, catalogV5, quotesBySku } = get();
    const nextNodes = mapNodes(build.nodes, (node) =>
      node.instance_id === instanceId
        ? { ...node, override_transform: transform }
        : node
    );
    const nextBuild: BuildTreeV5 = { ...build, nodes: nextNodes };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  setVendorPin: (instanceId, pin) => {
    const { build, catalogV5, quotesBySku } = get();
    const nextNodes = mapNodes(build.nodes, (node) =>
      node.instance_id === instanceId ? { ...node, vendor_pin: pin } : node
    );
    const nextBuild: BuildTreeV5 = { ...build, nodes: nextNodes };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  applyAdapterSuggestion: (targetInstanceId, suggestion) => {
    const { build, catalogV5, quotesBySku } = get();
    if (!suggestion.hops.length) return;

    const removed = removeSubtree(build.nodes, targetInstanceId);
    const targetNode = removed.extracted;
    if (!targetNode) return;

    const parentId = targetNode.parent_instance_id;
    const zoneEmpty = targetNode.target_zone_empty;
    if (!parentId || !zoneEmpty) return;

    // Build nested hop chain from parent -> hop[0] -> ... -> hop[k-1] -> targetNode
    let workingBuild: BuildTreeV5 = { ...build, nodes: removed.nodes };
    let currentParentId = parentId;
    let currentZone = zoneEmpty;
    let currentAnchor = targetNode.grid_anchor ?? null;

    const hopNodes: BuildNode[] = suggestion.hops.map((hop, index) => {
      const hopId = nextInstanceId(workingBuild, hop.sku_id);
      const item = catalogV5?.items.find((i) => i.sku_id === hop.sku_id);
      const node: BuildNode = {
        instance_id: hopId,
        sku_id: hop.sku_id,
        colorway: workingBuild.colorway ?? null,
        rig_zone: item?.rig_zone ?? targetNode.rig_zone,
        parent_instance_id: currentParentId,
        target_zone_empty: currentZone,
        grid_anchor: index === 0 ? currentAnchor : null,
        field_expedient_override: false,
        override_transform: null,
        vendor_pin: "auto_lowest",
        children: [],
      };
      // Register id to prevent collisions on subsequent hops
      workingBuild = {
        ...workingBuild,
        nodes: insertChildNode(workingBuild.nodes, currentParentId, node).nodes,
      };
      currentParentId = hopId;
      currentZone = item?.mount_zones[0]?.zone_empty ?? "zone_out";
      currentAnchor = null;
      return node;
    });

    const lastHop = hopNodes[hopNodes.length - 1];
    const reattachedTarget: BuildNode = {
      ...targetNode,
      parent_instance_id: lastHop.instance_id,
      target_zone_empty: currentZone,
      grid_anchor: null,
    };

    const finalInsert = insertChildNode(
      workingBuild.nodes,
      lastHop.instance_id,
      reattachedTarget
    );
    const nextBuild: BuildTreeV5 = {
      ...workingBuild,
      nodes: finalInsert.nodes,
    };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);

    set({
      build: nextBuild,
      evaluation,
      selectedInstanceId: reattachedTarget.instance_id,
      lastError: null,
    });
  },

  addPortLink: (link) => {
    const { build, catalogV5, quotesBySku } = get();
    const exists = build.port_links.some(
      (l) =>
        l.from_instance === link.from_instance &&
        l.from_port === link.from_port &&
        l.to_instance === link.to_instance &&
        l.to_port === link.to_port
    );
    if (exists) return;
    const nextBuild: BuildTreeV5 = {
      ...build,
      port_links: [...build.port_links, link],
    };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  removePortLink: (index) => {
    const { build, catalogV5, quotesBySku } = get();
    if (index < 0 || index >= build.port_links.length) return;
    const nextLinks = build.port_links.filter((_, idx) => idx !== index);
    const nextBuild: BuildTreeV5 = { ...build, port_links: nextLinks };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  toggleNirAudit: (enabled) =>
    set((state) => ({
      nirAuditMode: enabled !== undefined ? enabled : !state.nirAuditMode,
    })),

  toggleOperatorMannequin: (visible) =>
    set((state) => ({
      showOperatorMannequin:
        visible !== undefined ? visible : !state.showOperatorMannequin,
    })),

  toggleTransformGizmo: (enabled) =>
    set((state) => ({
      showTransformGizmo:
        enabled !== undefined ? enabled : !state.showTransformGizmo,
    })),

  toggleCadCallouts: (visible) =>
    set((state) => ({
      showCadCallouts:
        visible !== undefined ? visible : !state.showCadCallouts,
    })),

  toggleZoneVisibility: (zone, visible) =>
    set((state) => ({
      visibleZones: {
        ...state.visibleZones,
        [zone]: visible !== undefined ? visible : !state.visibleZones[zone],
      },
    })),

  setAllZonesVisible: (visible) =>
    set({
      visibleZones: {
        plate_carrier: visible,
        chest_rig: visible,
        battle_belt: visible,
        helmet: visible,
        pack: visible,
      },
    }),

  setRules: (rules) => {
    const { build, catalogV5, quotesBySku } = get();
    const nextBuild: BuildTreeV5 = { ...build, rules };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  setColorway: (colorway) => {
    const { build, catalogV5, quotesBySku } = get();
    const nextNodes = mapNodes(build.nodes, (node) => ({
      ...node,
      colorway,
    }));
    const nextBuild: BuildTreeV5 = {
      ...build,
      colorway,
      nodes: nextNodes,
    };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  setPolicyAndRole: (policy, role) => {
    const { build, catalogV5, quotesBySku } = get();
    const nextBuild: BuildTreeV5 = {
      ...build,
      regulation_policy: policy,
      operational_role: role,
    };
    const evaluation = runEvaluateWasm(nextBuild, catalogV5, quotesBySku);
    set({ build: nextBuild, evaluation, lastError: null });
  },

  previewPlacement: (candidate) => {
    const { build, catalogV5 } = get();
    const raw = validate_placement_v5(
      JSON.stringify({
        build,
        candidate,
        catalog: catalogV5 ?? undefined,
      })
    );
    return normalizePlacementValidation(JSON.parse(raw) as PlacementValidationV5);
  },

  exportMarkdown: () => {
    const { build, catalogV5, quotesBySku } = get();
    return export_bom_markdown_v5(
      JSON.stringify({
        build,
        catalog: catalogV5 ?? undefined,
        quotes: toVendorQuotesMap(quotesBySku),
        build_name: build.name ?? undefined,
      })
    );
  },

  exportCsv: () => {
    const { build, catalogV5, quotesBySku } = get();
    return export_bom_csv_v5(
      JSON.stringify({
        build,
        catalog: catalogV5 ?? undefined,
        quotes: toVendorQuotesMap(quotesBySku),
      })
    );
  },

  refreshLiveQuotes: async (skus) => {
    const uniqueSkus = Array.from(new Set(skus.map((s) => s.trim()).filter(Boolean)));
    if (uniqueSkus.length === 0) return;

    set({ quotesLoading: true, lastError: null });
    const nextQuotes = { ...get().quotesBySku };
    const colorway = get().build.colorway;
    const errors: string[] = [];

    await Promise.all(
      uniqueSkus.map(async (sku) => {
        try {
          const qs = new URLSearchParams({ sku });
          if (colorway) qs.set("colorway", colorway);
          const res = await fetch(`/api/v5/quotes?${qs.toString()}`);
          if (!res.ok) {
            const text = await res.text().catch(() => res.statusText);
            errors.push(`${sku}: ${res.status} ${text}`);
            return;
          }
          const data = (await res.json()) as QuotesResponseV5;
          nextQuotes[sku] = data;
        } catch (err) {
          errors.push(`${sku}: ${String(err)}`);
        }
      })
    );

    const { build, catalogV5 } = get();
    const evaluation = runEvaluateWasm(build, catalogV5, nextQuotes);
    set({
      quotesBySku: nextQuotes,
      quotesLoading: false,
      evaluation,
      lastError: errors.length > 0 ? `Quote refresh: ${errors.join("; ")}` : null,
    });
  },

  saveBuildToServer: async (name) => {
    const { build, savedBuildId, savedVersion, catalogV5 } = get();
    set({ lastError: null });
    try {
      const isUpdate = Boolean(savedBuildId && savedVersion !== null);
      const url = isUpdate
        ? `/api/v5/builds/${encodeURIComponent(savedBuildId!)}`
        : "/api/v5/builds";
      const method = isUpdate ? "PUT" : "POST";
      const body = isUpdate
        ? {
            expected_version: savedVersion,
            name: name ?? build.name ?? undefined,
            build,
          }
        : {
            name: name ?? build.name ?? undefined,
            build,
          };

      const res = await fetch(url, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const msg = await res.text().catch(() => res.statusText);
        set({ lastError: `Save failed (${res.status}): ${msg}` });
        return null;
      }
      const data = (await res.json()) as BuildV5WriteResponse;
      const evaluation = data.evaluation
        ? normalizeEvaluation(data.evaluation)
        : runEvaluateWasm(build, catalogV5, get().quotesBySku);
      set({
        savedBuildId: data.persisted ? (data.id ?? savedBuildId) : savedBuildId,
        savedVersion: data.persisted ? (data.version ?? savedVersion) : savedVersion,
        build: data.build ? normalizeBuildTree(data.build) : build,
        evaluation,
        lastError: data.persisted
          ? null
          : "Build did not persist because validation failed.",
      });
      return data;
    } catch (err) {
      set({ lastError: `Save failed: ${String(err)}` });
      return null;
    }
  },

  loadBuildFromServer: async (id) => {
    set({ lastError: null });
    try {
      const res = await fetch(`/api/v5/builds/${encodeURIComponent(id)}`);
      if (!res.ok) {
        const msg = await res.text().catch(() => res.statusText);
        set({ lastError: `Load failed (${res.status}): ${msg}` });
        return null;
      }
      const data = (await res.json()) as BuildV5DetailResponse;
      const nextBuild = normalizeBuildTree(data.build);
      const evaluation = normalizeEvaluation(data.evaluation);
      set({
        activePresetId: null,
        build: nextBuild,
        evaluation,
        savedBuildId: data.id,
        savedVersion: data.version,
        selectedInstanceId: nextBuild.nodes[0]?.instance_id ?? null,
        selectedZoneEmpty: null,
        pendingSku: null,
        lastError: null,
      });
      return data;
    } catch (err) {
      set({ lastError: `Load failed: ${String(err)}` });
      return null;
    }
  },
}));
