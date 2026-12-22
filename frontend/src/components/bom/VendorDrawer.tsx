import { useEffect, useMemo, useState } from "react";
import type {
  BomLineItemV5,
  CatalogItemV5,
  QuotesResponseV5,
  SkuVendorQuote,
  VendorPin,
  VendorQuoteV5,
} from "../../types";
import {
  formatCentsUsd,
  formatVendorPin,
  isPinnedVendor,
  isSafeHttpUrl,
} from "./formatters";

interface DisplayVendorSource {
  vendor_id: string;
  vendor_name: string;
  price_cents: number;
  in_stock: boolean;
  shipping_cents?: number | null;
  shipping_note?: string | null;
  stale: boolean;
  last_checked_at?: string | null;
  last_error?: string | null;
  product_url: string;
  is_dtc_only?: boolean;
  source_rank?: number;
  source_type?: string;
}

function normalizeSources(
  quoteResp: QuotesResponseV5 | undefined,
  catalogItem: CatalogItemV5 | undefined
): DisplayVendorSource[] {
  const raw: DisplayVendorSource[] =
    quoteResp && quoteResp.sources.length > 0
      ? quoteResp.sources.map((s: SkuVendorQuote) => ({
          vendor_id: s.vendor_id,
          vendor_name: s.vendor_name,
          price_cents: s.price_cents,
          in_stock: s.in_stock,
          shipping_cents: s.shipping_cents,
          shipping_note: s.shipping_note,
          stale: s.stale,
          last_checked_at: s.last_checked_at,
          last_error: s.last_error,
          product_url: s.product_url,
          is_dtc_only: s.is_dtc_only,
          source_rank: s.source_rank,
          source_type: s.source_type,
        }))
      : (catalogItem?.vendor_offers ?? []).map((q: VendorQuoteV5) => ({
          vendor_id: q.vendor_id,
          vendor_name: q.vendor_name,
          price_cents: q.price_cents,
          in_stock: q.in_stock,
          shipping_cents: q.shipping_cents,
          shipping_note: q.shipping_note,
          stale: q.stale,
          last_checked_at: q.last_checked_at,
          product_url: q.product_url,
        }));

  // Sort lowest-to-highest with in_stock prioritized, capped at 4 allowlisted sources.
  return [...raw]
    .sort((a, b) => {
      if (a.in_stock !== b.in_stock) return a.in_stock ? -1 : 1;
      if (a.price_cents !== b.price_cents) return a.price_cents - b.price_cents;
      return a.vendor_id.localeCompare(b.vendor_id);
    })
    .slice(0, 4);
}

export interface VendorDrawerProps {
  line: BomLineItemV5;
  catalogItem?: CatalogItemV5;
  quoteResp?: QuotesResponseV5;
  quotesLoading?: boolean;
  onSetVendorPin: (instanceId: string, pin: VendorPin) => void;
  onRefreshQuotes?: (skus: string[]) => void;
  onClose: () => void;
}

export function VendorDrawer({
  line,
  catalogItem,
  quoteResp,
  quotesLoading,
  onSetVendorPin,
  onRefreshQuotes,
  onClose,
}: VendorDrawerProps) {
  const [targetScope, setTargetScope] = useState<string>("__all__");

  useEffect(() => {
    setTargetScope("__all__");
  }, [line.sku_id, line.instance_ids.join(",")]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const sources = useMemo(
    () => normalizeSources(quoteResp, catalogItem),
    [quoteResp, catalogItem]
  );

  const pinnedVendorId = isPinnedVendor(line.vendor_pin);
  const isAutoLowest = line.vendor_pin === "auto_lowest";
  const directOnlyLimited =
    quoteResp?.direct_only_limited ??
    (line.direct_only_limited || (sources.length > 0 && sources.length < 3));
  const anyStale =
    Boolean(quoteResp?.stale) || line.stale || sources.some((s) => s.stale);
  const allOutOfStock =
    Boolean(quoteResp?.all_out_of_stock) ||
    (sources.length > 0 && sources.every((s) => !s.in_stock));
  const headerLastChecked =
    quoteResp?.last_checked_at ??
    sources.find((s) => Boolean(s.last_checked_at))?.last_checked_at ??
    null;
  const headerShippingNote = quoteResp?.shipping_note ?? line.shipping_note ?? null;

  const applyPin = (pin: VendorPin) => {
    if (targetScope === "__all__" || line.instance_ids.length <= 1) {
      for (const id of line.instance_ids) {
        onSetVendorPin(id, pin);
      }
    } else {
      onSetVendorPin(targetScope, pin);
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 90,
        background: "rgba(4, 8, 16, 0.72)",
        display: "flex",
        justifyContent: "flex-end",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <aside
        role="dialog"
        aria-label={`Vendor sources for ${line.sku_id}`}
        style={{
          width: "min(480px, 95vw)",
          height: "100%",
          background: "var(--surface)",
          borderLeft: "1px solid var(--border-strong)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "-12px 0 36px rgba(0, 0, 0, 0.55)",
        }}
      >
        <header
          style={{
            padding: "14px 16px",
            borderBottom: "1px solid var(--border)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
            gap: "12px",
          }}
        >
          <div style={{ minWidth: 0 }}>
            <div
              style={{
                fontFamily: "var(--mono)",
                fontSize: "0.7rem",
                textTransform: "uppercase",
                letterSpacing: "0.12em",
                color: "var(--accent)",
              }}
            >
              Allowlisted Vendor Sources (1–4 Max)
            </div>
            <h3
              style={{
                margin: "4px 0 2px",
                fontSize: "1rem",
                color: "var(--heading)",
              }}
            >
              {line.name}
            </h3>
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
                alignItems: "center",
                fontFamily: "var(--mono)",
                fontSize: "0.74rem",
                color: "var(--text-dim)",
              }}
            >
              <code>{line.sku_id}</code>
              <span>MSRP: {formatCentsUsd(line.msrp_cents)}</span>
              <span>Qty: {line.quantity}</span>
              <span>Mode: {formatVendorPin(line.vendor_pin)}</span>
            </div>
          </div>

          <button
            type="button"
            className="btn btn-ghost"
            onClick={onClose}
            aria-label="Close vendor drawer"
          >
            Close
          </button>
        </header>

        <div
          style={{
            padding: "12px 16px",
            overflowY: "auto",
            flex: 1,
            display: "flex",
            flexDirection: "column",
            gap: "12px",
          }}
        >
          {/* Warning & sourcing metadata strip */}
          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
            {directOnlyLimited && (
              <span
                data-testid="direct-only-badge"
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.68rem",
                  padding: "2px 8px",
                  borderRadius: "4px",
                  border: "1px solid rgba(251, 191, 36, 0.45)",
                  background: "rgba(251, 191, 36, 0.1)",
                  color: "var(--amber)",
                }}
              >
                Direct-Only / Limited Distribution (&lt; 3 allowlisted sources)
              </span>
            )}
            {anyStale && (
              <span
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.68rem",
                  padding: "2px 8px",
                  borderRadius: "4px",
                  border: "1px solid rgba(251, 191, 36, 0.45)",
                  background: "rgba(251, 191, 36, 0.1)",
                  color: "var(--amber)",
                }}
              >
                stale quote retained
              </span>
            )}
            {allOutOfStock && (
              <span
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.68rem",
                  padding: "2px 8px",
                  borderRadius: "4px",
                  border: "1px solid rgba(248, 113, 113, 0.45)",
                  background: "rgba(248, 113, 113, 0.1)",
                  color: "var(--red)",
                }}
              >
                all_out_of_stock
              </span>
            )}
            {headerLastChecked && (
              <span
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.68rem",
                  color: "var(--text-dim)",
                }}
              >
                last_checked_at: {headerLastChecked}
              </span>
            )}
          </div>

          {headerShippingNote && (
            <div
              style={{
                padding: "8px 10px",
                background: "var(--bg-soft)",
                border: "1px solid var(--border)",
                borderRadius: "6px",
                fontSize: "0.78rem",
                color: "var(--text)",
              }}
            >
              <strong
                style={{
                  fontFamily: "var(--mono)",
                  fontSize: "0.68rem",
                  color: "var(--text-dim)",
                  textTransform: "uppercase",
                  marginRight: "6px",
                }}
              >
                Shipping note:
              </strong>
              <span>{headerShippingNote}</span>
            </div>
          )}

          {/* Action bar: Auto (Lowest), instance target selector, Refresh Quotes */}
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              gap: "8px",
              alignItems: "center",
              justifyContent: "space-between",
              padding: "8px 10px",
              background: "var(--bg-soft)",
              border: "1px solid var(--border)",
              borderRadius: "6px",
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
              <button
                type="button"
                className="btn btn-mini"
                style={{
                  borderColor: isAutoLowest ? "var(--accent)" : undefined,
                  color: isAutoLowest ? "var(--accent)" : undefined,
                  background: isAutoLowest ? "var(--accent-soft)" : undefined,
                }}
                onClick={() => applyPin("auto_lowest")}
              >
                {isAutoLowest ? "✓ Auto (Lowest)" : "Auto (Lowest)"}
              </button>

              {line.instance_ids.length > 1 && (
                <label
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    fontFamily: "var(--mono)",
                    fontSize: "0.7rem",
                    color: "var(--text-dim)",
                  }}
                >
                  Apply to:
                  <select
                    className="ctx-select"
                    style={{ padding: "2px 6px", fontSize: "0.7rem" }}
                    value={targetScope}
                    onChange={(e) => setTargetScope(e.target.value)}
                  >
                    <option value="__all__">
                      All {line.instance_ids.length} instances
                    </option>
                    {line.instance_ids.map((id) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            {onRefreshQuotes && (
              <button
                type="button"
                className="btn btn-mini"
                disabled={Boolean(quotesLoading)}
                onClick={() => onRefreshQuotes([line.sku_id])}
              >
                {quotesLoading ? "Refreshing…" : "Refresh Quotes"}
              </button>
            )}
          </div>

          {/* Source list */}
          {sources.length === 0 ? (
            <div
              style={{
                padding: "14px",
                background: "var(--bg-soft)",
                border: "1px dashed var(--border-strong)",
                borderRadius: "6px",
                fontSize: "0.82rem",
                color: "var(--text-dim)",
              }}
            >
              No cached or live allowlisted vendor quotes loaded for{" "}
              <code>{line.sku_id}</code> yet. Line defaults to deterministic MSRP
              baseline ({formatCentsUsd(line.msrp_cents)}).
              {onRefreshQuotes && " Click Refresh Quotes to query `/api/v5/quotes`."}
            </div>
          ) : (
            <ul
              style={{
                listStyle: "none",
                margin: 0,
                padding: 0,
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              {sources.map((src) => {
                const isPinnedThis = pinnedVendorId === src.vendor_id;
                const isResolvedThis = line.resolved_vendor_id === src.vendor_id;
                const savingsUnit = Math.max(0, line.msrp_cents - src.price_cents);
                const overMsrp = src.price_cents - line.msrp_cents;

                return (
                  <li
                    key={src.vendor_id}
                    style={{
                      padding: "10px 12px",
                      background: isResolvedThis
                        ? "rgba(94, 234, 212, 0.06)"
                        : "var(--bg-soft)",
                      border: `1px solid ${
                        isPinnedThis || isResolvedThis
                          ? "var(--accent-line)"
                          : "var(--border)"
                      }`,
                      borderRadius: "8px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "baseline",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <strong style={{ color: "var(--heading)", fontSize: "0.9rem" }}>
                          {src.vendor_name}
                        </strong>
                        <code style={{ fontSize: "0.7rem" }}>{src.vendor_id}</code>
                        {isPinnedThis && (
                          <span
                            style={{
                              fontFamily: "var(--mono)",
                              fontSize: "0.64rem",
                              padding: "1px 6px",
                              borderRadius: "999px",
                              background: "var(--accent-soft)",
                              border: "1px solid var(--accent-line)",
                              color: "var(--accent)",
                            }}
                          >
                            pinned
                          </span>
                        )}
                        {!isPinnedThis && isResolvedThis && (
                          <span
                            style={{
                              fontFamily: "var(--mono)",
                              fontSize: "0.64rem",
                              padding: "1px 6px",
                              borderRadius: "999px",
                              background: "rgba(94, 234, 212, 0.12)",
                              color: "var(--accent)",
                            }}
                          >
                            selected (auto_lowest)
                          </span>
                        )}
                      </div>

                      <div
                        style={{
                          fontFamily: "var(--mono)",
                          fontSize: "0.92rem",
                          fontWeight: 600,
                          color: "var(--heading)",
                        }}
                      >
                        {formatCentsUsd(src.price_cents)}
                      </div>
                    </div>

                    <div
                      style={{
                        display: "flex",
                        flexWrap: "wrap",
                        gap: "8px",
                        alignItems: "center",
                        fontFamily: "var(--mono)",
                        fontSize: "0.7rem",
                      }}
                    >
                      <span style={{ color: src.in_stock ? "var(--accent)" : "var(--red)" }}>
                        {src.in_stock ? "● In Stock" : "○ Out of Stock"}
                      </span>
                      {savingsUnit > 0 ? (
                        <span style={{ color: "var(--accent)" }}>
                          -{formatCentsUsd(savingsUnit)} vs MSRP
                        </span>
                      ) : overMsrp > 0 ? (
                        <span style={{ color: "var(--amber)" }}>
                          +{formatCentsUsd(overMsrp)} over MSRP
                        </span>
                      ) : (
                        <span style={{ color: "var(--text-dim)" }}>At MSRP</span>
                      )}
                      {src.is_dtc_only && (
                        <span style={{ color: "var(--violet)" }}>DTC</span>
                      )}
                      {src.stale && (
                        <span style={{ color: "var(--amber)" }}>⚠ STALE</span>
                      )}
                      {src.shipping_cents != null && (
                        <span style={{ color: "var(--text-dim)" }}>
                          +{formatCentsUsd(src.shipping_cents)} shipping (reported)
                        </span>
                      )}
                    </div>

                    {src.shipping_note && (
                      <div
                        style={{
                          fontSize: "0.75rem",
                          color: "var(--text-dim)",
                        }}
                      >
                        Shipping: {src.shipping_note}
                      </div>
                    )}

                    {src.last_checked_at && (
                      <div
                        style={{
                          fontFamily: "var(--mono)",
                          fontSize: "0.68rem",
                          color: src.stale ? "var(--amber)" : "var(--text-dim)",
                        }}
                      >
                        Checked: {src.last_checked_at}
                        {src.last_error ? ` · ${src.last_error}` : ""}
                      </div>
                    )}

                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: "8px",
                        marginTop: "2px",
                      }}
                    >
                      {isSafeHttpUrl(src.product_url) ? (
                        <a
                          href={src.product_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          style={{
                            fontFamily: "var(--mono)",
                            fontSize: "0.72rem",
                            color: "var(--accent)",
                            textDecoration: "underline",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          View vendor listing ↗
                        </a>
                      ) : (
                        <span
                          style={{
                            fontFamily: "var(--mono)",
                            fontSize: "0.7rem",
                            color: "var(--text-dim)",
                          }}
                        >
                          No external URL
                        </span>
                      )}

                      <button
                        type="button"
                        className="btn btn-mini"
                        disabled={isPinnedThis && (targetScope !== "__all__" ? false : line.instance_ids.length === 1)}
                        style={{
                          borderColor: isPinnedThis ? "var(--accent)" : undefined,
                          color: isPinnedThis ? "var(--accent)" : undefined,
                        }}
                        onClick={() => applyPin({ pinned: src.vendor_id })}
                      >
                        {isPinnedThis ? "✓ Pinned" : "Pin Vendor"}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </aside>
    </div>
  );
}
