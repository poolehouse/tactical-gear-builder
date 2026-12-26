---
trigger: glob
globs:
  - "frontend/src/components/bom/**"
---

# Worker: frontend-bom

- Render BOM from engine/API DTOs only; do not recompute compatibility. Money stays integer cents (`i64`) and formats at display edge.
- Show Live Market vs MSRP savings delta clearly (per line + totals) using vetted-source prices only.
- Vendor drawer shows 1-4 sources max, sorted lowest-to-highest price; mark selected/pinned source and show `direct_only_limited` when applicable.
- Show shipping threshold note when data provides it; never guess shipping/tax.
- Pin/override selection persists (local state/store) and is reflected in totals/exports.
- Markdown/CSV export must match on-screen BOM rows/totals and include source URLs/prices/timestamps when available.
