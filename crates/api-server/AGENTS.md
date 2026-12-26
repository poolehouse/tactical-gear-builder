# api-server AGENTS

- **Primary owner / phase:** Antigravity `/swarm` (`@price-poller`) Phase 3 integration; OpenCode owns migrations only.
- **Scope:** Axum routes, DTO wiring, persistence/poller integration; consume `core-engine`/`store`/`data-ingest` outputs.
- **Allowed deps:** `core-engine`, `data-ingest` (bootstrap), `store`, axum/tokio/tower/serde/sqlx stack as already declared.
- **Forbidden:** no solver reimplementation (use core-engine); no CN/CHN or unvetted marketplaces; no silent coercion on invalid data.
- **Spec 05 poller rules:** allowlist-only sources, polite 12-24h polling + 2s+ domain jitter, Shopify `.json`/JSON-LD `Offer` parsing only as allowed, retain `last_good_price_cents` on errors, strict-truth 1-4 sources + `direct_only_limited`.
- **Local test command:** `cargo test -p api-server`
