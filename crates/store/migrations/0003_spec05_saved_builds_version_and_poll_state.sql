-- 0003_spec05_saved_builds_version_and_poll_state.sql
-- Additive Spec 05 columns on top of 0002_spec05_vendor_quotes_saved_builds.sql:
-- - `saved_builds.version` for optimistic locking (`409` on stale version)
-- - `vendor_quotes.colorway` for variant-specific colorway quotes
-- - `vendor_listings` conditional HTTP (`etag`, `last_modified`) and stale-quote poll state

ALTER TABLE saved_builds
    ADD COLUMN version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1);

ALTER TABLE vendor_quotes
    ADD COLUMN colorway TEXT CHECK (
        colorway IS NULL
        OR colorway IN (
            'multicam', 'coyote_brown', 'ranger_green', 'wolf_grey',
            'black', 'woodland_m81'
        )
    );

CREATE INDEX IF NOT EXISTS idx_vendor_quotes_sku_colorway_last_good
    ON vendor_quotes (sku, colorway, is_last_good, observed_at DESC);

ALTER TABLE vendor_listings ADD COLUMN etag TEXT;
ALTER TABLE vendor_listings ADD COLUMN last_modified TEXT;
ALTER TABLE vendor_listings ADD COLUMN last_checked_at TEXT;
ALTER TABLE vendor_listings ADD COLUMN last_error TEXT;
ALTER TABLE vendor_listings
    ADD COLUMN stale INTEGER NOT NULL DEFAULT 0 CHECK (stale IN (0, 1));
