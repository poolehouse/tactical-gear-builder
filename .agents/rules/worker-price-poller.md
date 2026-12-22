---
trigger: glob
globs:
  - "crates/api-server/**"
---

# Worker: price-poller

- Poll only allowlisted dealer domains; reject unknown sources fail-closed.
- Poll politely every 12-24h with 2s+ domain jitter; no tight loops, no burst scraping.
- Accept pricing only from allowlisted adapters/parsers (Shopify `.json` + JSON-LD `Offer` paths as specified).
- On fetch/parse error, retain `last_good_price_cents` and record failure metadata; never overwrite with zero/null guesses.
- Enforce strict-truth source count 1-4 and set/propagate `direct_only_limited` when fewer than 4 vetted sources exist.
- Never ingest CN/CHN-origin items or unvetted marketplaces (Amazon/eBay). Preserve integer-cents (`i64`) money.

