import type {
  AdapterSuggestion,
  BuildNode,
  BuildTreeV5,
  CatalogItemV5,
  CatalogV5,
  NodeEvaluationV5,
  SuasFitmentStatus,
} from "../../types";
import {
  flattenBuildNodes,
  formatBatteryWh,
  formatCentsUsd,
  formatComplianceTier,
  formatInterface,
  formatNirStatus,
  formatRigZone,
  formatSuasPayloadClass,
  formatVendorPin,
} from "./formatters";

export interface NodeInspectorV5Props {
  build: BuildTreeV5;
  nodeResults: NodeEvaluationV5[];
  catalog: CatalogV5 | null;
  selectedInstanceId: string | null;
  onSelectInstance: (instanceId: string | null) => void;
  onSetNodeOverride: (instanceId: string, enabled: boolean) => void;
  onRemoveNode: (instanceId: string) => void;
  onApplyAdapterSuggestion: (
    targetInstanceId: string,
    suggestion: AdapterSuggestion
  ) => void;
}

function renderFitmentPanel(fit: SuasFitmentStatus) {
  if ("exact_fit" in fit) {
    const f = fit.exact_fit;
    return (
      <div
        style={{
          padding: "8px 10px",
          borderRadius: "6px",
          background: "rgba(94, 234, 212, 0.08)",
          border: "1px solid var(--accent-line)",
          fontSize: "0.76rem",
        }}
      >
        <div
          style={{
            fontFamily: "var(--mono)",
            fontWeight: 600,
            color: "var(--accent)",
            marginBottom: "4px",
          }}
        >
          sUAS Fitment: ExactFit (min clearance {f.min_clearance_mm} mm)
        </div>
        <div style={{ fontFamily: "var(--mono)", fontSize: "0.7rem", color: "var(--text-dim)" }}>
          Item [{f.item_sorted_mm.join(" × ")}] mm vs Bay [{f.bay_sorted_mm.join(" × ")}] mm ·
          Clearances [{f.clearances_mm.join(", ")}] mm
        </div>
      </div>
    );
  }
  if ("tight_fit" in fit) {
    const f = fit.tight_fit;
    return (
      <div
        style={{
          padding: "8px 10px",
          borderRadius: "6px",
          background: "rgba(251, 191, 36, 0.08)",
          border: "1px solid rgba(251, 191, 36, 0.45)",
          fontSize: "0.76rem",
        }}
      >
        <div
          style={{
            fontFamily: "var(--mono)",
            fontWeight: 600,
            color: "var(--amber)",
            marginBottom: "4px",
          }}
        >
          sUAS Fitment: TightFit (min clearance {f.min_clearance_mm} mm &lt; 5 mm)
        </div>
        <div style={{ fontFamily: "var(--mono)", fontSize: "0.7rem", color: "var(--text-dim)" }}>
          Item [{f.item_sorted_mm.join(" × ")}] mm vs Bay [{f.bay_sorted_mm.join(" × ")}] mm ·
          Clearances [{f.clearances_mm.join(", ")}] mm
        </div>
      </div>
    );
  }
  const f = fit.exceeds_envelope;
  return (
    <div
      style={{
        padding: "8px 10px",
        borderRadius: "6px",
        background: "rgba(248, 113, 113, 0.09)",
        border: "1px solid rgba(248, 113, 113, 0.45)",
        fontSize: "0.76rem",
      }}
    >
      <div
        style={{
          fontFamily: "var(--mono)",
          fontWeight: 600,
          color: "var(--red)",
          marginBottom: "4px",
        }}
      >
        sUAS Fitment: ExceedsEnvelope (overflow [{f.overflow_mm.join(", ")}] mm)
      </div>
      <div style={{ fontFamily: "var(--mono)", fontSize: "0.7rem", color: "var(--text-dim)" }}>
        Item [{f.item_sorted_mm.join(" × ")}] mm vs Bay [{f.bay_sorted_mm.join(" × ")}] mm
      </div>
    </div>
  );
}

export function NodeInspectorV5({
  build,
  nodeResults,
  catalog,
  selectedInstanceId,
  onSelectInstance,
  onSetNodeOverride,
  onRemoveNode,
  onApplyAdapterSuggestion,
}: NodeInspectorV5Props) {
  const flatNodes = flattenBuildNodes(build.nodes);
  const selectedNode: BuildNode | null =
    flatNodes.find((n) => n.instance_id === selectedInstanceId) ?? null;
  const nodeEval: NodeEvaluationV5 | null = selectedInstanceId
    ? nodeResults.find((n) => n.instance_id === selectedInstanceId) ?? null
    : null;
  const catalogItem: CatalogItemV5 | null = selectedNode
    ? catalog?.items.find((i) => i.sku_id === selectedNode.sku_id) ?? null
    : null;

  return (
    <div className="inspector" style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "8px",
          flexWrap: "wrap",
        }}
      >
        <h3 className="pane-title" style={{ margin: 0 }}>
          Node Inspector{" "}
          {selectedNode && (
            <span className="pane-count">// {selectedNode.instance_id}</span>
          )}
        </h3>
        {flatNodes.length > 0 && (
          <select
            aria-label="Select build node to inspect"
            className="ctx-select"
            style={{ maxWidth: "210px", padding: "4px 8px", fontSize: "0.74rem" }}
            value={selectedInstanceId ?? ""}
            onChange={(e) => onSelectInstance(e.target.value || null)}
          >
            <option value="">-- select node --</option>
            {flatNodes.map((n) => {
              const ev = nodeResults.find((r) => r.instance_id === n.instance_id);
              const tag = ev && !ev.valid ? " [ERR]" : n.field_expedient_override ? " [OVR]" : "";
              return (
                <option key={n.instance_id} value={n.instance_id}>
                  {n.instance_id} ({n.sku_id}){tag}
                </option>
              );
            })}
          </select>
        )}
      </div>

      {!selectedNode ? (
        <p className="slot-hint" style={{ margin: 0 }}>
          Select a rig component in the 3D viewport, BOM row, or dropdown above to
          inspect PALS collisions, sUAS fitment, NIR wrap status, and multi-hop
          adapter paths.
        </p>
      ) : (
        <>
          <dl className="inspector-rows" style={{ margin: 0 }}>
            <div>
              <dt>sku</dt>
              <dd>
                <code>{selectedNode.sku_id}</code>
                {catalogItem && (
                  <span style={{ marginLeft: "6px", color: "var(--heading)" }}>
                    {catalogItem.name}
                  </span>
                )}
              </dd>
            </div>
            <div>
              <dt>zone</dt>
              <dd>
                {formatRigZone(selectedNode.rig_zone)}
                {selectedNode.target_zone_empty && (
                  <>
                    {" "}
                    · <code>{selectedNode.target_zone_empty}</code>
                  </>
                )}
              </dd>
            </div>
            {(nodeEval?.parent_instance_id ?? selectedNode.parent_instance_id) && (
              <div>
                <dt>parent</dt>
                <dd>
                  <button
                    type="button"
                    className="btn btn-mini btn-ghost"
                    onClick={() =>
                      onSelectInstance(
                        nodeEval?.parent_instance_id ??
                          selectedNode.parent_instance_id ??
                          null
                      )
                    }
                  >
                    {nodeEval?.parent_instance_id ?? selectedNode.parent_instance_id}
                  </button>
                </dd>
              </div>
            )}
            {selectedNode.grid_anchor && (
              <div>
                <dt>pals</dt>
                <dd>
                  col {selectedNode.grid_anchor[0]}, row {selectedNode.grid_anchor[1]}
                  {catalogItem?.pals_footprint && (
                    <span style={{ color: "var(--text-dim)", marginLeft: "6px" }}>
                      ({catalogItem.pals_footprint.cols}×{catalogItem.pals_footprint.rows})
                    </span>
                  )}
                </dd>
              </div>
            )}
            {catalogItem && (
              <div>
                <dt>tier</dt>
                <dd>{formatComplianceTier(catalogItem.compliance_tier)}</dd>
              </div>
            )}
            <div>
              <dt>vendor</dt>
              <dd>
                <code>{formatVendorPin(selectedNode.vendor_pin)}</code>
              </dd>
            </div>
            {catalogItem && (
              <div>
                <dt>nir</dt>
                <dd style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
                  <span>{formatNirStatus(catalogItem.nir_status)}</span>
                  {nodeEval && (
                    <span
                      style={{
                        fontFamily: "var(--mono)",
                        fontSize: "0.68rem",
                        padding: "1px 6px",
                        borderRadius: "4px",
                        border: `1px solid ${
                          nodeEval.effective_nir_compliant
                            ? "var(--accent-line)"
                            : "rgba(251, 191, 36, 0.45)"
                        }`,
                        color: nodeEval.effective_nir_compliant
                          ? "var(--accent)"
                          : "var(--amber)",
                      }}
                    >
                      {nodeEval.wrapped_by_instance_id
                        ? `Wrapped by ${nodeEval.wrapped_by_instance_id} ✓`
                        : nodeEval.effective_nir_compliant
                        ? "Effective NIR: Pass"
                        : catalogItem.nir_status === "requires_wrap"
                        ? "Requires NIR Wrap"
                        : "Effective NIR: Non-Compliant"}
                    </span>
                  )}
                </dd>
              </div>
            )}
            {catalogItem?.suas_specs && (
              <div>
                <dt>suas</dt>
                <dd style={{ fontFamily: "var(--mono)", fontSize: "0.74rem" }}>
                  {formatSuasPayloadClass(catalogItem.suas_specs.payload_class)}
                  {catalogItem.suas_specs.battery_wh > 0 &&
                    ` · ${formatBatteryWh(catalogItem.suas_specs.battery_wh)}`}
                  {catalogItem.suas_specs.internal_bay_mm &&
                    ` · Bay ${catalogItem.suas_specs.internal_bay_mm.length_mm}×${catalogItem.suas_specs.internal_bay_mm.width_mm}×${catalogItem.suas_specs.internal_bay_mm.height_mm} mm`}
                </dd>
              </div>
            )}
          </dl>

          {/* PALS Placement Check + field_expedient_override toggle */}
          {(nodeEval?.pals_check || selectedNode.parent_instance_id || selectedNode.field_expedient_override) && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "var(--bg-soft)",
                border: `1px solid ${
                  nodeEval?.pals_check && !nodeEval.pals_check.valid
                    ? "rgba(248, 113, 113, 0.45)"
                    : nodeEval?.pals_check?.override_used
                    ? "rgba(251, 191, 36, 0.45)"
                    : "var(--border)"
                }`,
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "7px",
                    fontFamily: "var(--mono)",
                    fontSize: "0.74rem",
                    color: selectedNode.field_expedient_override
                      ? "var(--amber)"
                      : "var(--heading)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={selectedNode.field_expedient_override}
                    onChange={(e) =>
                      onSetNodeOverride(selectedNode.instance_id, e.target.checked)
                    }
                  />
                  field_expedient_override
                </label>

                {nodeEval?.pals_check && (
                  <span
                    style={{
                      fontFamily: "var(--mono)",
                      fontSize: "0.68rem",
                      color: !nodeEval.pals_check.valid
                        ? "var(--red)"
                        : nodeEval.pals_check.override_used
                        ? "var(--amber)"
                        : "var(--accent)",
                    }}
                  >
                    {!nodeEval.pals_check.valid
                      ? "PALS COLLISION"
                      : nodeEval.pals_check.override_used
                      ? "OVERRIDE ACTIVE"
                      : "PALS CLEAN"}
                  </span>
                )}
              </div>

              {nodeEval?.pals_check &&
                (nodeEval.pals_check.colliding_cells.length > 0 ||
                  nodeEval.pals_check.blocked_cells_hit.length > 0 ||
                  nodeEval.pals_check.out_of_bounds_cells.length > 0) && (
                  <div
                    style={{
                      fontFamily: "var(--mono)",
                      fontSize: "0.7rem",
                      color: nodeEval.pals_check.valid ? "var(--amber)" : "var(--red)",
                    }}
                  >
                    {nodeEval.pals_check.colliding_cells.length > 0 && (
                      <div>
                        Colliding cells:{" "}
                        {nodeEval.pals_check.colliding_cells
                          .map(([c, r]) => `(${c},${r})`)
                          .join(" ")}
                      </div>
                    )}
                    {nodeEval.pals_check.blocked_cells_hit.length > 0 && (
                      <div>
                        Blocked cells:{" "}
                        {nodeEval.pals_check.blocked_cells_hit
                          .map(([c, r]) => `(${c},${r})`)
                          .join(" ")}
                      </div>
                    )}
                    {nodeEval.pals_check.out_of_bounds_cells.length > 0 && (
                      <div>
                        Out-of-bounds:{" "}
                        {nodeEval.pals_check.out_of_bounds_cells
                          .map(([c, r]) => `(${c},${r})`)
                          .join(" ")}
                      </div>
                    )}
                  </div>
                )}
            </div>
          )}

          {/* sUAS InternalBay Fitment */}
          {nodeEval?.suas_fitment && renderFitmentPanel(nodeEval.suas_fitment)}

          {/* Multi-hop Adapter Suggestions */}
          {nodeEval && nodeEval.adapter_suggestions.length > 0 && (
            <div
              style={{
                padding: "8px 10px",
                borderRadius: "6px",
                background: "rgba(251, 191, 36, 0.07)",
                border: "1px solid rgba(251, 191, 36, 0.4)",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.7rem",
                  textTransform: "uppercase",
                  letterSpacing: "0.08em",
                  color: "var(--amber)",
                }}
              >
                Interface Mismatch — Adapter Path Suggestions
              </div>
              {nodeEval.adapter_suggestions.map((sug, idx) => (
                <div
                  key={`${sug.from_interface}-${sug.to_interface}-${idx}`}
                  style={{
                    padding: "6px 8px",
                    background: "var(--bg-soft)",
                    border: "1px solid var(--border)",
                    borderRadius: "6px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "5px",
                  }}
                >
                  <div
                    style={{
                      fontFamily: "var(--mono)",
                      fontSize: "0.7rem",
                      color: "var(--heading)",
                    }}
                  >
                    {sug.depth}-hop: {formatInterface(sug.from_interface)} →{" "}
                    {formatInterface(sug.to_interface)} (+{sug.added_weight_grams} g, +
                    {formatCentsUsd(sug.added_msrp_cents)})
                  </div>
                  <div
                    style={{
                      fontFamily: "var(--mono)",
                      fontSize: "0.68rem",
                      color: "var(--text-dim)",
                    }}
                  >
                    {sug.hops.map((h) => h.sku_id).join(" → ")}
                  </div>
                  <div>
                    <button
                      type="button"
                      className="suggestion-chip"
                      onClick={() =>
                        onApplyAdapterSuggestion(selectedNode.instance_id, sug)
                      }
                    >
                      Apply Adapter Path ({sug.depth} hop{sug.depth === 1 ? "" : "s"})
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* Node Errors & Warnings */}
          {nodeEval && nodeEval.errors.length > 0 && (
            <ul
              style={{
                margin: 0,
                paddingLeft: "18px",
                color: "var(--red)",
                fontSize: "0.76rem",
              }}
            >
              {nodeEval.errors.map((err, idx) => (
                <li key={idx}>{err}</li>
              ))}
            </ul>
          )}
          {nodeEval && nodeEval.warnings.length > 0 && (
            <ul className="warning-list" style={{ margin: 0 }}>
              {nodeEval.warnings.map((w, idx) => (
                <li key={idx}>{w}</li>
              ))}
            </ul>
          )}

          <div>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => onRemoveNode(selectedNode.instance_id)}
            >
              Remove {selectedNode.instance_id}
              {selectedNode.children.length > 0 &&
                ` (+${selectedNode.children.length} direct child${
                  selectedNode.children.length === 1 ? "" : "ren"
                })`}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
