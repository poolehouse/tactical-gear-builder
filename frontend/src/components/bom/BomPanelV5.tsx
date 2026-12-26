import { useMemo, useState } from "react";
import type {
  AdapterSuggestion,
  BomLineItemV5,
  BuildEvaluationV5,
  BuildTreeV5,
  CatalogV5,
  QuotesResponseV5,
  VendorPin,
} from "../../types";
import {
  flattenBuildNodes,
  formatBatteryWh,
  formatCentsUsd,
  formatComplianceTier,
  formatNirStatus,
  formatPortLinkError,
  formatPortType,
  formatRigZone,
  formatRuleCodeDetail,
  formatRuleCodeName,
  formatVendorPin,
  formatWeightGrams,
  isPinnedVendor,
} from "./formatters";
import { NodeInspectorV5 } from "./NodeInspectorV5";
import { VendorDrawer } from "./VendorDrawer";

export interface BomPanelV5Props {
  build: BuildTreeV5;
  evaluation: BuildEvaluationV5 | null;
  catalog: CatalogV5 | null;
  quotesBySku: Record<string, QuotesResponseV5>;
  selectedInstanceId: string | null;
  onSelectInstance: (instanceId: string | null) => void;
  onSetVendorPin: (instanceId: string, pin: VendorPin) => void;
  onSetNodeOverride: (instanceId: string, enabled: boolean) => void;
  onRemoveNode: (instanceId: string) => void;
  onApplyAdapterSuggestion: (
    targetInstanceId: string,
    suggestion: AdapterSuggestion
  ) => void;
  onExportMarkdown: () => string;
  onExportCsv: () => string;
  onRefreshQuotes?: (skus: string[]) => void;
  quotesLoading?: boolean;
}

function downloadTextBlob(content: string, mimeType: string, filename: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function slugifyBuildName(name?: string | null): string {
  const raw = (name ?? "spec05-build")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return raw || "spec05-build";
}

export function BomPanelV5({
  build,
  evaluation,
  catalog,
  quotesBySku,
  selectedInstanceId,
  onSelectInstance,
  onSetVendorPin,
  onSetNodeOverride,
  onRemoveNode,
  onApplyAdapterSuggestion,
  onExportMarkdown,
  onExportCsv,
  onRefreshQuotes,
  quotesLoading,
}: BomPanelV5Props) {
  const [drawerTarget, setDrawerTarget] = useState<{
    skuId: string;
    instanceId: string;
  } | null>(null);
  const [exportPreviewMode, setExportPreviewMode] = useState<"none" | "md" | "csv">(
    "none"
  );
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);

  const flatNodes = useMemo(() => flattenBuildNodes(build.nodes), [build.nodes]);
  const nodesById = useMemo(() => {
    const map = new Map<string, (typeof flatNodes)[number]>();
    for (const n of flatNodes) map.set(n.instance_id, n);
    return map;
  }, [flatNodes]);

  const catalogBySku = useMemo(() => {
    const map = new Map<string, NonNullable<CatalogV5>["items"][number]>();
    if (catalog) {
      for (const item of catalog.items) map.set(item.sku_id, item);
    }
    return map;
  }, [catalog]);

  const activeDrawerLine: BomLineItemV5 | null = useMemo(() => {
    if (!drawerTarget || !evaluation) return null;
    return (
      evaluation.bom.find(
        (line) =>
          line.sku_id === drawerTarget.skuId &&
          line.instance_ids.includes(drawerTarget.instanceId)
      ) ??
      evaluation.bom.find((line) => line.sku_id === drawerTarget.skuId) ??
      null
    );
  }, [drawerTarget, evaluation]);

  const exportPreviewText = useMemo(() => {
    if (exportPreviewMode === "md") return onExportMarkdown();
    if (exportPreviewMode === "csv") return onExportCsv();
    return "";
  }, [exportPreviewMode, onExportMarkdown, onExportCsv, evaluation, build, quotesBySku]);

  if (!evaluation) {
    return (
      <section className="pane" aria-label="Spec 05 BOM Panel">
        <h2 className="pane-title">Bill of Materials // Spec 05</h2>
        <p className="slot-hint">Evaluating build via WASM core-engine…</p>
      </section>
    );
  }

  const allUniqueSkus = Array.from(new Set(evaluation.bom.map((l) => l.sku_id)));
  const fileBase = slugifyBuildName(build.name ?? evaluation.platform_sku);
  const marketDeltaCents =
    evaluation.live_market_total_cents != null
      ? evaluation.live_market_total_cents - evaluation.total_msrp_cents
      : null;

  const handleCopy = async (kind: "md" | "csv") => {
    const content = kind === "md" ? onExportMarkdown() : onExportCsv();
    try {
      await navigator.clipboard.writeText(content);
      setCopyFeedback(`Copied ${kind.toUpperCase()}`);
    } catch {
      setCopyFeedback(`Clipboard blocked — use Preview ${kind.toUpperCase()}`);
    }
    window.setTimeout(() => setCopyFeedback(null), 2200);
  };

  return (
    <section
      className="dock-main"
      aria-label="Spec 05 Bill of Materials and Diagnostics"
      style={{ marginTop: "16px", display: "flex", flexDirection: "column", gap: "16px" }}
    >
      {/* Telemetry Summary Strip */}
      <div className="pane" style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <h2 className="pane-title" style={{ margin: 0 }}>
              Spec 05 BOM &amp; Telemetry{" "}
              <span className="pane-count">// {evaluation.bom.length} lines</span>
            </h2>
            <span
              className={`compliance-status ${
                evaluation.valid ? "is-compliant" : "is-violation"
              }`}
              style={{ margin: 0, padding: "2px 8px", fontSize: "0.7rem" }}
            >
              {evaluation.valid ? "BUILD VALID" : "BUILD INVALID"}
            </span>
            {evaluation.direct_only_limited && (
              <span
                data-testid="bom-direct-only-banner"
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.7rem",
                  padding: "2px 8px",
                  borderRadius: "6px",
                  border: "1px solid rgba(251, 191, 36, 0.45)",
                  background: "rgba(251, 191, 36, 0.1)",
                  color: "var(--amber)",
                }}
              >
                ⚠ Direct-Only / Limited Distribution (&lt; 3 allowlisted sources on 1+ SKU)
              </span>
            )}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
            {onRefreshQuotes && (
              <button
                type="button"
                className="btn"
                disabled={Boolean(quotesLoading) || allUniqueSkus.length === 0}
                onClick={() => onRefreshQuotes(allUniqueSkus)}
              >
                {quotesLoading ? "Refreshing Quotes…" : "Refresh Live Quotes"}
              </button>
            )}
          </div>
        </div>

        <div
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))",
            gap: "8px",
          }}
        >
          <TelemetryCard
            label="MSRP Baseline"
            value={formatCentsUsd(evaluation.total_msrp_cents)}
          />
          <TelemetryCard
            label="Live Market Total"
            value={
              evaluation.live_market_total_cents != null
                ? formatCentsUsd(evaluation.live_market_total_cents)
                : "Offline (MSRP)"
            }
            tone={evaluation.live_market_total_cents != null ? "accent" : "dim"}
          />
          <TelemetryCard
            label="Savings vs MSRP"
            value={
              evaluation.savings_vs_msrp_cents != null
                ? evaluation.savings_vs_msrp_cents > 0
                  ? `-${formatCentsUsd(evaluation.savings_vs_msrp_cents)}`
                  : marketDeltaCents != null && marketDeltaCents > 0
                  ? `+${formatCentsUsd(marketDeltaCents)}`
                  : "$0.00"
                : "—"
            }
            tone={
              evaluation.savings_vs_msrp_cents != null &&
              evaluation.savings_vs_msrp_cents > 0
                ? "accent"
                : marketDeltaCents != null && marketDeltaCents > 0
                ? "amber"
                : "dim"
            }
          />
          <TelemetryCard
            label="Total Weight"
            value={formatWeightGrams(evaluation.total_weight_grams)}
          />
          <TelemetryCard
            label="Total Battery"
            value={formatBatteryWh(evaluation.total_battery_wh)}
            tone={evaluation.total_battery_wh > 0 ? "accent" : "dim"}
          />
          <TelemetryCard
            label="PALS Overrides"
            value={String(evaluation.override_count)}
            tone={evaluation.override_count > 0 ? "amber" : "default"}
          />
        </div>
      </div>

      {/* Main BOM Table + Export Controls */}
      <div className="bom">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
            marginBottom: "10px",
          }}
        >
          <h3 className="pane-title" style={{ margin: 0 }}>
            Bill of Materials
          </h3>

          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "6px",
              alignItems: "center",
            }}
          >
            <button
              type="button"
              className="btn btn-mini"
              onClick={() =>
                downloadTextBlob(
                  onExportMarkdown(),
                  "text/markdown;charset=utf-8",
                  `${fileBase}-bom.md`
                )
              }
            >
              Download .md
            </button>
            <button
              type="button"
              className="btn btn-mini"
              onClick={() =>
                downloadTextBlob(
                  onExportCsv(),
                  "text/csv;charset=utf-8",
                  `${fileBase}-bom.csv`
                )
              }
            >
              Download .csv
            </button>
            <button
              type="button"
              className="btn btn-mini btn-ghost"
              onClick={() => void handleCopy("md")}
            >
              Copy MD
            </button>
            <button
              type="button"
              className="btn btn-mini btn-ghost"
              onClick={() => void handleCopy("csv")}
            >
              Copy CSV
            </button>
            <button
              type="button"
              className="btn btn-mini btn-ghost"
              style={{
                borderColor: exportPreviewMode === "md" ? "var(--accent)" : undefined,
                color: exportPreviewMode === "md" ? "var(--accent)" : undefined,
              }}
              onClick={() =>
                setExportPreviewMode((m) => (m === "md" ? "none" : "md"))
              }
            >
              {exportPreviewMode === "md" ? "Hide MD" : "Preview MD"}
            </button>
            <button
              type="button"
              className="btn btn-mini btn-ghost"
              style={{
                borderColor: exportPreviewMode === "csv" ? "var(--accent)" : undefined,
                color: exportPreviewMode === "csv" ? "var(--accent)" : undefined,
              }}
              onClick={() =>
                setExportPreviewMode((m) => (m === "csv" ? "none" : "csv"))
              }
            >
              {exportPreviewMode === "csv" ? "Hide CSV" : "Preview CSV"}
            </button>
            {copyFeedback && (
              <span
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.7rem",
                  color: "var(--accent)",
                }}
              >
                {copyFeedback}
              </span>
            )}
          </div>
        </div>

        {evaluation.bom.length === 0 ? (
          <p className="slot-hint">No items in build tree.</p>
        ) : (
          <div className="bom-table-wrap">
            <table className="bom-table">
              <thead>
                <tr>
                  <th>Qty</th>
                  <th>SKU</th>
                  <th>Name / Tier / NIR</th>
                  <th>Zone / RigZone</th>
                  <th className="bom-num">Weight / Wh</th>
                  <th className="bom-num">MSRP</th>
                  <th className="bom-num">Live Market / Vendor</th>
                  <th className="bom-num">Savings Delta</th>
                  <th>Status</th>
                  <th>Vendors</th>
                </tr>
              </thead>
              <tbody>
                {evaluation.bom.map((line) => {
                  const firstId = line.instance_ids[0] ?? null;
                  const isSelected = Boolean(
                    selectedInstanceId && line.instance_ids.includes(selectedInstanceId)
                  );
                  const pinnedVendor = isPinnedVendor(line.vendor_pin);
                  const quoteResp = quotesBySku[line.sku_id];
                  const catalogItem = catalogBySku.get(line.sku_id);
                  const sourceCount =
                    quoteResp?.source_count ?? catalogItem?.vendor_offers.length ?? 0;
                  const lineWeight = line.weight_grams * line.quantity;
                  const lineWh = line.battery_wh * line.quantity;
                  const zoneEmpties = Array.from(
                    new Set(
                      line.instance_ids
                        .map((id) => nodesById.get(id)?.target_zone_empty)
                        .filter((z): z is string => Boolean(z))
                    )
                  );
                  const lineDeltaCents =
                    line.line_live_cents != null
                      ? line.line_live_cents - line.line_msrp_cents
                      : null;

                  return (
                    <tr
                      key={`${line.sku_id}::${formatVendorPin(line.vendor_pin)}`}
                      className={line.is_adapter ? "bom-adapter" : ""}
                      style={{
                        background: isSelected ? "rgba(94, 234, 212, 0.06)" : undefined,
                        cursor: firstId ? "pointer" : undefined,
                      }}
                      onClick={() => {
                        if (firstId) onSelectInstance(firstId);
                      }}
                    >
                      <td style={{ fontFamily: "var(--mono)" }}>{line.quantity}</td>
                      <td>
                        <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                          <code>{line.sku_id}</code>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: "3px" }}>
                            {line.is_adapter && (
                              <span
                                style={{
                                  fontFamily: "var(--mono)",
                                  fontSize: "0.62rem",
                                  color: "var(--amber)",
                                }}
                              >
                                adapter
                              </span>
                            )}
                            {line.instance_ids.map((instId) => (
                              <button
                                key={instId}
                                type="button"
                                className="btn btn-mini btn-ghost"
                                style={{
                                  padding: "1px 5px",
                                  fontSize: "0.62rem",
                                  borderColor:
                                    selectedInstanceId === instId
                                      ? "var(--accent)"
                                      : undefined,
                                  color:
                                    selectedInstanceId === instId
                                      ? "var(--accent)"
                                      : "var(--text-dim)",
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectInstance(instId);
                                }}
                              >
                                {instId}
                              </button>
                            ))}
                          </div>
                        </div>
                      </td>
                      <td>
                        <div style={{ color: "var(--heading)", fontWeight: 500 }}>
                          {line.name}
                        </div>
                        <div
                          style={{
                            fontFamily: "var(--mono)",
                            fontSize: "0.66rem",
                            color: "var(--text-dim)",
                          }}
                        >
                          {formatComplianceTier(line.compliance_tier)} ·{" "}
                          {formatNirStatus(line.nir_status)}
                        </div>
                      </td>
                      <td>
                        <div style={{ fontSize: "0.76rem" }}>
                          {formatRigZone(line.rig_zone)}
                        </div>
                        {zoneEmpties.length > 0 && (
                          <div
                            style={{
                              fontFamily: "var(--mono)",
                              fontSize: "0.66rem",
                              color: "var(--text-dim)",
                            }}
                          >
                            {zoneEmpties.join(", ")}
                          </div>
                        )}
                      </td>
                      <td className="bom-num">
                        <div>{lineWeight.toLocaleString("en-US")} g</div>
                        {lineWh > 0 && (
                          <div style={{ color: "var(--accent)", fontSize: "0.68rem" }}>
                            {formatBatteryWh(lineWh)}
                          </div>
                        )}
                      </td>
                      <td className="bom-num">
                        <div>{formatCentsUsd(line.line_msrp_cents)}</div>
                        {line.quantity > 1 && (
                          <div style={{ color: "var(--text-dim)", fontSize: "0.66rem" }}>
                            {formatCentsUsd(line.msrp_cents)} ea
                          </div>
                        )}
                      </td>
                      <td className="bom-num bom-vendor">
                        {line.line_live_cents != null && line.live_unit_price_cents != null ? (
                          <div>
                            <div style={{ color: "var(--heading)" }}>
                              {line.resolved_vendor_name ?? line.resolved_vendor_id ?? "Quoted"}{" "}
                              @ {formatCentsUsd(line.line_live_cents)}
                            </div>
                            {line.quantity > 1 && (
                              <div style={{ fontSize: "0.66rem" }}>
                                {formatCentsUsd(line.live_unit_price_cents)} ea
                              </div>
                            )}
                          </div>
                        ) : (
                          <span>— MSRP baseline —</span>
                        )}
                        <div style={{ fontSize: "0.64rem", marginTop: "2px" }}>
                          <span
                            style={{
                              color: pinnedVendor ? "var(--violet)" : "var(--text-dim)",
                            }}
                          >
                            {pinnedVendor
                              ? `pinned(${pinnedVendor})`
                              : "auto_lowest"}
                          </span>
                        </div>
                        {line.shipping_note && (
                          <div
                            style={{
                              fontSize: "0.64rem",
                              color: "var(--text-dim)",
                              whiteSpace: "normal",
                              maxWidth: "200px",
                              marginLeft: "auto",
                            }}
                          >
                            {line.shipping_note}
                          </div>
                        )}
                      </td>
                      <td className="bom-num bom-save">
                        {line.line_savings_cents != null && line.line_savings_cents > 0 ? (
                          <span>-{formatCentsUsd(line.line_savings_cents)}</span>
                        ) : lineDeltaCents != null && lineDeltaCents > 0 ? (
                          <span style={{ color: "var(--amber)" }}>
                            +{formatCentsUsd(lineDeltaCents)}
                          </span>
                        ) : line.line_live_cents != null ? (
                          <span style={{ color: "var(--text-dim)" }}>$0.00</span>
                        ) : (
                          <span style={{ color: "var(--text-dim)" }}>—</span>
                        )}
                      </td>
                      <td>
                        <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                          {line.in_stock === true && (
                            <Badge label="In Stock" tone="accent" />
                          )}
                          {line.in_stock === false && (
                            <Badge label="Out of Stock" tone="red" />
                          )}
                          {line.in_stock == null && (
                            <Badge label="MSRP Only" tone="dim" />
                          )}
                          {(line.stale || quoteResp?.stale) && (
                            <Badge label="Stale" tone="amber" />
                          )}
                          {(line.direct_only_limited || quoteResp?.direct_only_limited) && (
                            <Badge label="Direct-Only / Limited Distribution" tone="amber" />
                          )}
                        </div>
                      </td>
                      <td>
                        <button
                          type="button"
                          className="btn btn-mini"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (firstId) {
                              setDrawerTarget({
                                skuId: line.sku_id,
                                instanceId: firstId,
                              });
                            }
                          }}
                        >
                          Vendors{sourceCount > 0 ? ` (${Math.min(4, sourceCount)})` : ""}
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot>
                <tr className="bom-totals">
                  <td colSpan={4}>Build Totals</td>
                  <td className="bom-num">
                    <div>{evaluation.total_weight_grams.toLocaleString("en-US")} g</div>
                    {evaluation.total_battery_wh > 0 && (
                      <div style={{ color: "var(--accent)", fontSize: "0.68rem" }}>
                        {formatBatteryWh(evaluation.total_battery_wh)}
                      </div>
                    )}
                  </td>
                  <td className="bom-num">
                    {formatCentsUsd(evaluation.total_msrp_cents)}
                  </td>
                  <td className="bom-num">
                    {evaluation.live_market_total_cents != null
                      ? formatCentsUsd(evaluation.live_market_total_cents)
                      : formatCentsUsd(evaluation.total_msrp_cents)}
                  </td>
                  <td className="bom-num bom-save">
                    {evaluation.savings_vs_msrp_cents != null &&
                    evaluation.savings_vs_msrp_cents > 0
                      ? `-${formatCentsUsd(evaluation.savings_vs_msrp_cents)}`
                      : marketDeltaCents != null && marketDeltaCents > 0
                      ? `+${formatCentsUsd(marketDeltaCents)}`
                      : "—"}
                  </td>
                  <td colSpan={2} />
                </tr>
              </tfoot>
            </table>
          </div>
        )}

        {exportPreviewMode !== "none" && (
          <div style={{ marginTop: "12px" }}>
            <div
              style={{
                fontFamily: "var(--mono)",
                fontSize: "0.7rem",
                color: "var(--text-dim)",
                marginBottom: "4px",
                textTransform: "uppercase",
              }}
            >
              Live {exportPreviewMode === "md" ? "Markdown" : "RFC-4180 CSV"} Export Preview (WASM)
            </div>
            <pre
              style={{
                margin: 0,
                padding: "10px 12px",
                background: "var(--bg-soft)",
                border: "1px solid var(--border)",
                borderRadius: "6px",
                fontFamily: "var(--mono)",
                fontSize: "0.72rem",
                color: "var(--text)",
                overflowX: "auto",
                maxHeight: "260px",
                overflowY: "auto",
              }}
            >
              {exportPreviewText}
            </pre>
          </div>
        )}
      </div>

      {/* Diagnostics & Node Inspector Grid */}
      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))",
          gap: "16px",
          alignItems: "start",
        }}
      >
        {/* Node Inspector */}
        <NodeInspectorV5
          build={build}
          nodeResults={evaluation.node_results}
          catalog={catalog}
          selectedInstanceId={selectedInstanceId}
          onSelectInstance={onSelectInstance}
          onSetNodeOverride={onSetNodeOverride}
          onRemoveNode={onRemoveNode}
          onApplyAdapterSuggestion={onApplyAdapterSuggestion}
        />

        {/* PortLink Validation & Compliance Diagnostics */}
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {/* PortLinks */}
          <div className="pane">
            <h3 className="pane-title">
              PortLink Validation{" "}
              <span className="pane-count">
                // {evaluation.port_link_results.length} links
              </span>
            </h3>
            {evaluation.port_link_results.length === 0 ? (
              <p className="slot-hint" style={{ margin: 0 }}>
                No logical power/RF/data PortLinks configured on this build.
              </p>
            ) : (
              <div className="bom-table-wrap">
                <table className="bom-table">
                  <thead>
                    <tr>
                      <th>From</th>
                      <th>To</th>
                      <th>PortType</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {evaluation.port_link_results.map((plr, idx) => (
                      <tr
                        key={`${plr.link.from_instance}.${plr.link.from_port}->${plr.link.to_instance}.${plr.link.to_port}-${idx}`}
                      >
                        <td style={{ fontFamily: "var(--mono)", fontSize: "0.72rem" }}>
                          {plr.link.from_instance}.{plr.link.from_port}
                        </td>
                        <td style={{ fontFamily: "var(--mono)", fontSize: "0.72rem" }}>
                          {plr.link.to_instance}.{plr.link.to_port}
                        </td>
                        <td style={{ fontFamily: "var(--mono)", fontSize: "0.72rem" }}>
                          {plr.port_type ? formatPortType(plr.port_type) : "—"}
                        </td>
                        <td>
                          {plr.valid ? (
                            <Badge label="VALID" tone="accent" />
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                              <Badge label="INVALID" tone="red" />
                              {plr.error && (
                                <span
                                  style={{
                                    fontFamily: "var(--mono)",
                                    fontSize: "0.66rem",
                                    color: "var(--red)",
                                  }}
                                >
                                  {formatPortLinkError(plr.error)}
                                </span>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* ComplianceReport (Spec 04 + Spec 05) */}
          <div className="compliance pane">
            <h3 className="pane-title">
              Compliance &amp; SOP Audit{" "}
              <span className="pane-count">
                // {build.rules.length} rule{build.rules.length === 1 ? "" : "s"}
              </span>
            </h3>

            {(() => {
              const violations = evaluation.compliance.violations;
              const recs = evaluation.compliance.recommendations;
              if (!evaluation.compliance.compliant) {
                return (
                  <p className="compliance-status is-violation">
                    Non-compliant — {violations.length} blocking violation
                    {violations.length === 1 ? "" : "s"}
                  </p>
                );
              }
              if (recs.length > 0) {
                return (
                  <p className="compliance-status is-advisory">
                    Compliant — {recs.length} advisory{recs.length === 1 ? "" : "s"}
                  </p>
                );
              }
              return <p className="compliance-status is-compliant">Compliant</p>;
            })()}

            {evaluation.compliance.violations.length > 0 && (
              <ul className="issue-list">
                {evaluation.compliance.violations.map((issue, idx) => {
                  const detail = formatRuleCodeDetail(issue.code);
                  return (
                    <li key={`v-${idx}`} className="issue is-violation">
                      <div className="issue-heading">
                        <span className="issue-name">
                          {formatRuleCodeName(issue.code)}
                        </span>
                        {detail && <span className="issue-detail">{detail}</span>}
                      </div>
                      <p className="issue-message">{issue.message}</p>
                      {issue.suggested_skus.length > 0 && (
                        <div className="issue-suggestions">
                          <span className="issue-suggestions-label">suggested:</span>
                          {issue.suggested_skus.map((sku) => (
                            <code key={sku}>{sku}</code>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {evaluation.compliance.recommendations.length > 0 && (
              <ul className="issue-list">
                {evaluation.compliance.recommendations.map((rec, idx) => {
                  const detail = formatRuleCodeDetail(rec.code);
                  return (
                    <li key={`r-${idx}`} className="issue is-recommendation">
                      <div className="issue-heading">
                        <span className="issue-name">
                          {formatRuleCodeName(rec.code)}
                        </span>
                        {detail && <span className="issue-detail">{detail}</span>}
                      </div>
                      <p className="issue-message">{rec.message}</p>
                      {rec.suggested_skus.length > 0 && (
                        <div className="issue-suggestions">
                          <span className="issue-suggestions-label">suggested:</span>
                          {rec.suggested_skus.map((sku) => (
                            <code key={sku}>{sku}</code>
                          ))}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}

            {evaluation.compliance.violations.length === 0 &&
              evaluation.compliance.recommendations.length === 0 && (
                <p className="issue-clean">
                  Clean build — zero Spec 04/05 violations or advisories.
                </p>
              )}

            {evaluation.errors.length > 0 && (
              <div style={{ marginTop: "8px" }}>
                <div
                  style={{
                    fontFamily: "var(--mono)",
                    fontSize: "0.68rem",
                    color: "var(--red)",
                    textTransform: "uppercase",
                  }}
                >
                  Build Errors
                </div>
                <ul
                  style={{
                    margin: "4px 0 0",
                    paddingLeft: "18px",
                    color: "var(--red)",
                    fontSize: "0.76rem",
                  }}
                >
                  {evaluation.errors.map((err, idx) => (
                    <li key={idx}>{err}</li>
                  ))}
                </ul>
              </div>
            )}

            {evaluation.warnings.length > 0 && (
              <ul className="warning-list">
                {evaluation.warnings.map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </div>

      {/* Serialized BuildTreeV5 JSON (vendor_pin & graph persistence) */}
      <details className="raw-json" data-testid="build-json-v5">
        <summary>Serialized BuildTreeV5 JSON (vendor_pin &amp; graph)</summary>
        <pre>{JSON.stringify(build, null, 2)}</pre>
      </details>

      {/* Vendor Drawer */}
      {activeDrawerLine && (
        <VendorDrawer
          line={activeDrawerLine}
          catalogItem={catalogBySku.get(activeDrawerLine.sku_id)}
          quoteResp={quotesBySku[activeDrawerLine.sku_id]}
          quotesLoading={quotesLoading}
          onSetVendorPin={onSetVendorPin}
          onRefreshQuotes={onRefreshQuotes}
          onClose={() => setDrawerTarget(null)}
        />
      )}
    </section>
  );
}

function TelemetryCard({
  label,
  value,
  tone = "default",
}: {
  label: string;
  value: string;
  tone?: "default" | "accent" | "amber" | "dim";
}) {
  const color =
    tone === "accent"
      ? "var(--accent)"
      : tone === "amber"
      ? "var(--amber)"
      : tone === "dim"
      ? "var(--text-dim)"
      : "var(--heading)";

  return (
    <div
      style={{
        padding: "8px 10px",
        background: "var(--bg-soft)",
        border: "1px solid var(--border)",
        borderRadius: "8px",
      }}
    >
      <div
        style={{
          fontFamily: "var(--mono)",
          fontSize: "0.64rem",
          textTransform: "uppercase",
          letterSpacing: "0.1em",
          color: "var(--text-dim)",
        }}
      >
        {label}
      </div>
      <div
        style={{
          fontFamily: "var(--mono)",
          fontSize: "0.94rem",
          fontWeight: 600,
          color,
          marginTop: "2px",
        }}
      >
        {value}
      </div>
    </div>
  );
}

function Badge({
  label,
  tone,
}: {
  label: string;
  tone: "accent" | "amber" | "red" | "dim";
}) {
  const styles =
    tone === "accent"
      ? {
          color: "var(--accent)",
          border: "1px solid var(--accent-line)",
          background: "var(--accent-soft)",
        }
      : tone === "amber"
      ? {
          color: "var(--amber)",
          border: "1px solid rgba(251, 191, 36, 0.45)",
          background: "rgba(251, 191, 36, 0.1)",
        }
      : tone === "red"
      ? {
          color: "var(--red)",
          border: "1px solid rgba(248, 113, 113, 0.45)",
          background: "rgba(248, 113, 113, 0.1)",
        }
      : {
          color: "var(--text-dim)",
          border: "1px solid var(--border)",
          background: "transparent",
        };

  return (
    <span
      style={{
        display: "inline-block",
        fontFamily: "var(--mono)",
        fontSize: "0.64rem",
        padding: "1px 6px",
        borderRadius: "4px",
        whiteSpace: "nowrap",
        width: "fit-content",
        ...styles,
      }}
    >
      {label}
    </span>
  );
}
