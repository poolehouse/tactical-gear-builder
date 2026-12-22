import type {
  BuildNode,
  ComplianceRuleCode,
  ComplianceTier,
  InterfaceStandard,
  NirStatus,
  PortDirection,
  PortLinkError,
  PortType,
  RigZone,
  SuasPayloadClass,
  VendorPin,
} from "../../types";

/**
 * Format integer US cents (`i64`) deterministically at the display edge.
 * Never performs floating-point arithmetic on currency values.
 */
export function formatCentsUsd(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.trunc(cents) : 0;
  const neg = safe < 0;
  const abs = Math.abs(safe);
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  const formatted = `$${dollars.toLocaleString("en-US")}.${String(rem).padStart(2, "0")}`;
  return neg ? `-${formatted}` : formatted;
}

export function formatWeightGrams(grams: number): string {
  const safe = Math.max(0, Math.round(grams));
  if (safe >= 1000) {
    return `${safe.toLocaleString("en-US")} g (${(safe / 1000).toFixed(2)} kg)`;
  }
  return `${safe.toLocaleString("en-US")} g`;
}

export function formatBatteryWh(wh: number): string {
  return `${(Number.isFinite(wh) ? wh : 0).toFixed(1)} Wh`;
}

export function formatRigZone(zone: RigZone): string {
  switch (zone) {
    case "plate_carrier":
      return "Plate Carrier";
    case "chest_rig":
      return "Chest Rig";
    case "battle_belt":
      return "Battle Belt";
    case "helmet":
      return "Helmet";
    case "pack":
      return "Pack";
  }
}

export function formatComplianceTier(tier: ComplianceTier): string {
  switch (tier) {
    case "us_berry":
      return "US Berry";
    case "us_usmca":
      return "US / USMCA";
    case "nato_allied":
      return "NATO Allied";
  }
}

export function formatNirStatus(status: NirStatus): string {
  switch (status) {
    case "mil_dtl32439b_verified":
      return "MIL-DTL-32439B NIR";
    case "manufacturer_stated_nir":
      return "Mfr Stated NIR";
    case "non_nir":
      return "Non-NIR";
    case "requires_wrap":
      return "Requires Wrap";
  }
}

export function formatInterface(iface: InterfaceStandard): string {
  switch (iface) {
    case "pals1_inch":
      return '1" PALS/MOLLE';
    case "crye_zip8":
      return "Crye Zip #8";
    case "ucas_zip10":
      return "UCAS Zip #10";
    case "spiritus_lv119_zip":
      return "Spiritus LV-119 Zip";
    case "swift_clip1_inch":
      return '1" SwiftClip';
    case "first_spear_tubes":
      return "FirstSpear Tubes";
    case "velcro_loop_field":
      return "Velcro Loop Field";
    case "velcro_hook_field":
      return "Velcro Hook Field";
    case "internal_bay":
      return "Internal Bay";
  }
}

export function formatPortType(portType: PortType): string {
  switch (portType) {
    case "usb_c_power_data":
      return "USB-C Power/Data";
    case "xt60_battery":
      return "XT60 Battery";
    case "xt30_battery":
      return "XT30 Battery";
    case "sma_rf_antenna":
      return "SMA RF Antenna";
    case "rp_sma_rf_antenna":
      return "RP-SMA RF Antenna";
    case "u94_ptt_audio":
      return "U-94 PTT Audio";
    case "fischer6_pin":
      return "Fischer 6-Pin";
    case "glenair_eud":
      return "Glenair EUD";
  }
}

export function formatPortDirection(dir: PortDirection): string {
  switch (dir) {
    case "in":
      return "IN";
    case "out":
      return "OUT";
    case "bidirectional":
      return "BI-DIR";
  }
}

export function formatSuasPayloadClass(cls: SuasPayloadClass): string {
  switch (cls) {
    case "not_applicable":
      return "N/A";
    case "airframe":
      return "Airframe";
    case "controller":
      return "Controller (GCS)";
    case "battery":
      return "Battery";
    case "sensor_payload":
      return "Sensor Payload";
    case "radio_relay":
      return "Radio Relay";
    case "carry_case":
      return "Carry Case / Bay";
  }
}

export function formatVendorPin(pin: VendorPin): string {
  if (pin === "auto_lowest") return "auto_lowest";
  return `pinned(${pin.pinned})`;
}

export function isPinnedVendor(pin: VendorPin): string | null {
  if (typeof pin === "object" && pin !== null && "pinned" in pin) {
    return pin.pinned;
  }
  return null;
}

export function formatPortLinkError(err: PortLinkError): string {
  if ("unknown_instance" in err) {
    return `Unknown instance "${err.unknown_instance.instance_id}"`;
  }
  if ("self_link" in err) {
    return `Self-link on "${err.self_link.instance_id}.${err.self_link.port_id}"`;
  }
  if ("unknown_port" in err) {
    return `Unknown port "${err.unknown_port.port_id}" on "${err.unknown_port.instance_id}"`;
  }
  if ("port_type_mismatch" in err) {
    return `Type mismatch: ${formatPortType(err.port_type_mismatch.from_type)} vs ${formatPortType(err.port_type_mismatch.to_type)}`;
  }
  if ("incompatible_direction" in err) {
    return `Direction incompatible: ${formatPortDirection(err.incompatible_direction.from_direction)} -> ${formatPortDirection(err.incompatible_direction.to_direction)}`;
  }
  return "Invalid port link";
}

export function formatRuleCodeName(code: ComplianceRuleCode): string {
  const raw = typeof code === "string" ? code : Object.keys(code)[0] ?? "Rule";
  return raw.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
}

export function formatRuleCodeDetail(code: ComplianceRuleCode): string | null {
  if (typeof code === "string") return null;
  if ("DisallowedColorway" in code) {
    return `chosen ${code.DisallowedColorway.chosen} · allowed ${code.DisallowedColorway.allowed.join(", ")}`;
  }
  if ("InsufficientRifleMagCapacity" in code) {
    return `min ${code.InsufficientRifleMagCapacity.minimum} · found ${code.InsufficientRifleMagCapacity.found}`;
  }
  if ("RecommendRifleMagCapacity" in code) {
    return `recommended ${code.RecommendRifleMagCapacity.recommended} · found ${code.RecommendRifleMagCapacity.found}`;
  }
  if ("MissingCapability" in code) {
    const cap = code.MissingCapability.capability;
    return `missing ${typeof cap === "string" ? cap : JSON.stringify(cap)}`;
  }
  if ("MissingAnyCapability" in code) {
    return `missing any of ${code.MissingAnyCapability.capabilities.map((c) => (typeof c === "string" ? c : JSON.stringify(c))).join(", ")}`;
  }
  if ("UnsupportedPlatformCategory" in code) {
    return `allowed ${code.UnsupportedPlatformCategory.allowed.join(", ")} · found ${code.UnsupportedPlatformCategory.found ?? "none"}`;
  }
  if ("RecommendPlatformCategory" in code) {
    return `suggested ${code.RecommendPlatformCategory.suggested.join(", ")} · found ${code.RecommendPlatformCategory.found ?? "none"}`;
  }
  if ("ProneProfileStacking" in code) {
    return `on ${code.ProneProfileStacking.slot_id}`;
  }
  if ("ComplianceTierViolation" in code) {
    const v = code.ComplianceTierViolation;
    return `${v.instance_id} (${v.sku_id}) · found ${formatComplianceTier(v.found)} · allowed ${v.allowed.map(formatComplianceTier).join(", ")}`;
  }
  if ("NirComplianceViolation" in code) {
    const v = code.NirComplianceViolation;
    return `${v.instance_id} (${v.sku_id}) · ${formatNirStatus(v.status)}${v.allow_wrapped ? " (wrap allowed)" : ""}`;
  }
  if ("MaxTotalWeightExceeded" in code) {
    const v = code.MaxTotalWeightExceeded;
    return `actual ${v.actual_grams} g > max ${v.max_grams} g`;
  }
  if ("MaxOverridePlacementsExceeded" in code) {
    const v = code.MaxOverridePlacementsExceeded;
    return `actual ${v.actual_overrides} > max ${v.max_overrides}`;
  }
  if ("InvalidAdapterChain" in code) {
    const v = code.InvalidAdapterChain;
    return `${v.instance_id}: ${formatInterface(v.from_interface)} -> ${formatInterface(v.to_interface)}`;
  }
  if ("SuasEnvelopeExceeded" in code) {
    const v = code.SuasEnvelopeExceeded;
    return `${v.instance_id} (${v.sku_id}) · overflow [${v.overflow_mm.join(", ")}] mm`;
  }
  if ("SuasTightFit" in code) {
    const v = code.SuasTightFit;
    return `${v.instance_id} (${v.sku_id}) · min clearance ${v.min_clearance_mm} mm`;
  }
  if ("InvalidPortLink" in code) {
    const v = code.InvalidPortLink;
    return `${v.from_instance}.${v.from_port} -> ${v.to_instance}.${v.to_port}`;
  }
  if ("PalsPlacementCollision" in code) {
    const v = code.PalsPlacementCollision;
    return `${v.instance_id} (${v.sku_id}) · cells ${v.colliding_cells.map(([c, r]) => `(${c},${r})`).join(" ")}`;
  }
  return null;
}

export function flattenBuildNodes(nodes: BuildNode[]): BuildNode[] {
  const out: BuildNode[] = [];
  const walk = (list: BuildNode[]) => {
    for (const node of list) {
      out.push(node);
      if (node.children.length > 0) walk(node.children);
    }
  };
  walk(nodes);
  return out;
}

export function isSafeHttpUrl(url: string): boolean {
  const trimmed = url.trim().toLowerCase();
  return trimmed.startsWith("https://") || trimmed.startsWith("http://");
}
