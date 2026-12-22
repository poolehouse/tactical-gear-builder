-- 0002_spec05_vendor_quotes_saved_builds.sql
-- Spec 05 Section 6 (data/bootstrap layer): vetted vendor allowlist/listings,
-- quoted prices (integer cents), and saved build snapshots.
--
-- Notes:
-- - Money is stored as integer cents (i64 in app layer; SQLite INTEGER).
-- - Source-of-truth vendor URLs must come from allowlisted vendors.
-- - This migration is additive and does not alter existing Spec 04 tables.

BEGIN TRANSACTION;

CREATE TABLE IF NOT EXISTS vendor_allowlist (
    vendor_id TEXT PRIMARY KEY,
    display_name TEXT NOT NULL,
    base_url TEXT NOT NULL,
    shipping_note TEXT,
    region TEXT NOT NULL DEFAULT 'US',
    verified_authorized INTEGER NOT NULL CHECK (verified_authorized IN (0, 1)),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE TABLE IF NOT EXISTS vendor_listings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT NOT NULL,
    vendor_id TEXT NOT NULL REFERENCES vendor_allowlist(vendor_id) ON DELETE RESTRICT,
    product_url TEXT NOT NULL,
    source_rank INTEGER NOT NULL DEFAULT 1 CHECK (source_rank >= 1 AND source_rank <= 4),
    is_dtc_only INTEGER NOT NULL DEFAULT 0 CHECK (is_dtc_only IN (0, 1)),
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
    notes TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (sku, vendor_id, product_url)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_vendor_listings_sku_active_rank
    ON vendor_listings (sku, active, source_rank, vendor_id);

CREATE TABLE IF NOT EXISTS vendor_quotes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    listing_id INTEGER NOT NULL REFERENCES vendor_listings(id) ON DELETE CASCADE,
    sku TEXT NOT NULL,
    vendor_id TEXT NOT NULL REFERENCES vendor_allowlist(vendor_id) ON DELETE RESTRICT,
    price_cents INTEGER NOT NULL CHECK (price_cents >= 0),
    currency TEXT NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
    in_stock INTEGER CHECK (in_stock IN (0, 1)),
    shipping_cents INTEGER CHECK (shipping_cents >= 0),
    observed_at TEXT NOT NULL,
    fetched_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    source_type TEXT NOT NULL DEFAULT 'manual_seed' CHECK (
        source_type IN ('manual_seed', 'shopify_json', 'json_ld_offer', 'html_microdata')
    ),
    is_last_good INTEGER NOT NULL DEFAULT 1 CHECK (is_last_good IN (0, 1)),
    raw_hash TEXT,
    error TEXT,
    CHECK (error IS NULL OR length(trim(error)) > 0)
) STRICT;

CREATE INDEX IF NOT EXISTS idx_vendor_quotes_sku_observed
    ON vendor_quotes (sku, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_quotes_listing_observed
    ON vendor_quotes (listing_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_vendor_quotes_last_good
    ON vendor_quotes (sku, vendor_id, is_last_good, observed_at DESC);

CREATE TABLE IF NOT EXISTS saved_builds (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    platform_sku TEXT NOT NULL,
    catalog_version INTEGER,
    colorway TEXT,
    regulation_policy TEXT,
    operational_role TEXT,
    build_json TEXT NOT NULL,
    bom_json TEXT NOT NULL,
    total_msrp_cents INTEGER NOT NULL CHECK (total_msrp_cents >= 0),
    total_market_cents INTEGER CHECK (total_market_cents >= 0),
    savings_cents INTEGER CHECK (savings_cents >= 0),
    direct_only_limited INTEGER NOT NULL DEFAULT 0 CHECK (direct_only_limited IN (0, 1)),
    source_count INTEGER NOT NULL DEFAULT 0 CHECK (source_count >= 0 AND source_count <= 4),
    schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
) STRICT;

CREATE INDEX IF NOT EXISTS idx_saved_builds_updated
    ON saved_builds (updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_saved_builds_platform
    ON saved_builds (platform_sku);

COMMIT;
