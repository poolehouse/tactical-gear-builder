//! Spec 05 persistence layer: allowlisted vendors, vendor listings, live/cached
//! vendor quotes (integer-cents USD), and versioned `saved_builds`.
//!
//! All writes and reads enforce Spec 05 invariants fail-closed:
//! - Reject `CN`/`CHN`/`China` regions and unvetted marketplaces (Amazon/eBay/etc.).
//! - Enforce USD-only integer-cents (`i64`) money (`price_cents >= 0`).
//! - Enforce foreign-key allowlist & domain matching between `vendor_allowlist`
//!   and `vendor_listings`.
//! - Retain `last_good_price_cents` + `observed_at` on poll failures (`stale = 1`)
//!   rather than zeroing valid quotes.
//! - Optimistic version checking on `saved_builds` returning
//!   [`StoreError::VersionConflict`] on stale edits.

use std::cmp::Reverse;

use core_engine::pricing::Colorway;
use core_engine::regulation::{OperationalRole, RegulationPolicy};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use url::Url;
use uuid::Uuid;

use crate::{
    STORE_SCHEMA_VERSION, Store, StoreError, corrupt, db, enum_wire, now_rfc3339,
    parse_optional_enum,
};

/// Unvetted marketplace hostnames rejected fail-closed at the store boundary.
const UNVETTED_MARKETPLACE_HOSTS: &[&str] = &[
    "amazon.com",
    "amazon.co.uk",
    "amazon.ca",
    "amazon.de",
    "amzn.to",
    "ebay.com",
    "ebay.co.uk",
    "ebay.ca",
    "aliexpress.com",
    "alibaba.com",
    "dhgate.com",
    "temu.com",
    "wish.com",
    "walmart.com",
    "etsy.com",
    "mercari.com",
    "poshmark.com",
    "shein.com",
    "rakuten.com",
];

/// Maximum number of active vendor listings / quote sources allowed per SKU.
pub const MAX_SOURCES_PER_SKU: usize = 4;

/// Minimum allowlisted sources required before `direct_only_limited` clears.
pub const MIN_FULL_COMPETITIVE_SOURCES: usize = 3;

/// Typed source adapter that produced a [`VendorQuoteRecord`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuoteSourceType {
    /// Seeded from curated catalog/pricing data.
    ManualSeed,
    /// Parsed from Shopify `/products/<handle>.json`.
    ShopifyJson,
    /// Parsed from HTML `<script type="application/ld+json">` Schema.org `Offer`.
    JsonLdOffer,
    /// Parsed from HTML microdata.
    HtmlMicrodata,
}

impl QuoteSourceType {
    /// Wire string stored in `vendor_quotes.source_type`.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::ManualSeed => "manual_seed",
            Self::ShopifyJson => "shopify_json",
            Self::JsonLdOffer => "json_ld_offer",
            Self::HtmlMicrodata => "html_microdata",
        }
    }

    /// Parse a wire string fail-closed (R2).
    pub fn from_wire(raw: &str) -> Result<Self, StoreError> {
        match raw {
            "manual_seed" => Ok(Self::ManualSeed),
            "shopify_json" => Ok(Self::ShopifyJson),
            "json_ld_offer" => Ok(Self::JsonLdOffer),
            "html_microdata" => Ok(Self::HtmlMicrodata),
            other => Err(corrupt(format!("invalid vendor_quotes.source_type `{other}`"))),
        }
    }
}

/// Input payload for upserting an allowlisted vendor.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewVendorAllowlist {
    /// Stable vendor identifier slug (e.g. `ferro_concepts_direct`).
    pub vendor_id: String,
    /// Human-readable storefront name.
    pub display_name: String,
    /// Canonical vendor base URL (`https://...` or `http://127.0.0.1:...` in tests).
    pub base_url: String,
    /// Shipping terms or DTC lead-time note.
    pub shipping_note: Option<String>,
    /// Country/region code (`US`, `DE`, `PL`, etc.; `CN`/`CHN` rejected).
    pub region: String,
    /// Whether this vendor is verified authorized/DTC.
    pub verified_authorized: bool,
}

/// Stored `vendor_allowlist` row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VendorAllowlistEntry {
    /// Stable vendor identifier slug.
    pub vendor_id: String,
    /// Human-readable storefront name.
    pub display_name: String,
    /// Canonical vendor base URL.
    pub base_url: String,
    /// Shipping terms or DTC lead-time note.
    pub shipping_note: Option<String>,
    /// Country/region code.
    pub region: String,
    /// Whether this vendor is verified authorized/DTC.
    pub verified_authorized: bool,
    /// Creation timestamp (RFC 3339).
    pub created_at: String,
    /// Update timestamp (RFC 3339).
    pub updated_at: String,
}

/// Input payload for upserting an allowlisted SKU listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewVendorListing {
    /// Catalog SKU slug.
    pub sku: String,
    /// Allowlisted vendor id (FK -> `vendor_allowlist.vendor_id`).
    pub vendor_id: String,
    /// Canonical product page URL belonging to `vendor_id`'s domain.
    pub product_url: String,
    /// Deterministic source rank (`1..=4`).
    pub source_rank: i64,
    /// Whether the SKU is DTC-only / manufacturer-direct.
    pub is_dtc_only: bool,
    /// Whether the listing is actively polled/served.
    pub active: bool,
    /// Optional operator notes.
    pub notes: Option<String>,
}

/// Stored `vendor_listings` row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VendorListing {
    /// Surrogate row id.
    pub id: i64,
    /// Catalog SKU slug.
    pub sku: String,
    /// Allowlisted vendor id.
    pub vendor_id: String,
    /// Product page URL.
    pub product_url: String,
    /// Source rank (`1..=4`).
    pub source_rank: i64,
    /// Whether the listing is DTC-only.
    pub is_dtc_only: bool,
    /// Whether the listing is active.
    pub active: bool,
    /// Optional notes.
    pub notes: Option<String>,
    /// Last received HTTP `ETag` header.
    pub etag: Option<String>,
    /// Last received HTTP `Last-Modified` header.
    pub last_modified: Option<String>,
    /// Timestamp of the last poll attempt (RFC 3339).
    pub last_checked_at: Option<String>,
    /// Error message from the last failed poll, if any.
    pub last_error: Option<String>,
    /// Whether the cached quote is currently stale due to a failed poll.
    pub stale: bool,
    /// Creation timestamp.
    pub created_at: String,
    /// Update timestamp.
    pub updated_at: String,
}

/// Active listing joined with its allowlist metadata for the background poller.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PollableListing {
    /// Listing metadata and conditional HTTP state.
    pub listing: VendorListing,
    /// Joined allowlist entry.
    pub vendor: VendorAllowlistEntry,
}

/// Input payload for recording a successful observed price quote.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewVendorQuote {
    /// Target `vendor_listings.id`.
    pub listing_id: i64,
    /// Catalog SKU slug (must match the listing).
    pub sku: String,
    /// Allowlisted vendor id (must match the listing).
    pub vendor_id: String,
    /// Price in US integer cents (`>= 0`).
    pub price_cents: i64,
    /// Currency code — must be `"USD"`.
    pub currency: String,
    /// Whether the vendor reports the item/variant in stock.
    pub in_stock: bool,
    /// Optional shipping cost in US integer cents (`>= 0`).
    pub shipping_cents: Option<i64>,
    /// Optional variant colorway.
    pub colorway: Option<Colorway>,
    /// Timestamp when the price was observed (RFC 3339).
    pub observed_at: String,
    /// Adapter/parser source type.
    pub source_type: QuoteSourceType,
    /// Optional SHA-256 hex digest of the raw response payload.
    pub raw_hash: Option<String>,
    /// Optional HTTP `ETag` from this response.
    pub etag: Option<String>,
    /// Optional HTTP `Last-Modified` from this response.
    pub last_modified: Option<String>,
}

/// Stored `vendor_quotes` row.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VendorQuoteRecord {
    /// Quote row id.
    pub id: i64,
    /// Listing id.
    pub listing_id: i64,
    /// SKU slug.
    pub sku: String,
    /// Vendor id.
    pub vendor_id: String,
    /// Integer cents USD (`>= 0`).
    pub price_cents: i64,
    /// Currency (`"USD"`).
    pub currency: String,
    /// Stock availability.
    pub in_stock: bool,
    /// Optional shipping cents (`>= 0`).
    pub shipping_cents: Option<i64>,
    /// Optional colorway variant.
    pub colorway: Option<Colorway>,
    /// Observation timestamp (RFC 3339).
    pub observed_at: String,
    /// Fetch timestamp (RFC 3339).
    pub fetched_at: String,
    /// Source parser type.
    pub source_type: QuoteSourceType,
    /// Whether this row is the active last-good quote for its listing/colorway.
    pub is_last_good: bool,
    /// Optional SHA-256 hex digest.
    pub raw_hash: Option<String>,
    /// Optional recorded error string.
    pub error: Option<String>,
}

/// One allowlisted vendor quote returned for `GET /api/v5/quotes`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkuVendorQuote {
    /// Listing id.
    pub listing_id: i64,
    /// SKU slug.
    pub sku: String,
    /// Allowlisted vendor id.
    pub vendor_id: String,
    /// Vendor display name.
    pub vendor_name: String,
    /// Canonical product page URL.
    pub product_url: String,
    /// Source rank (`1..=4`).
    pub source_rank: i64,
    /// Whether the listing is DTC-only.
    pub is_dtc_only: bool,
    /// Integer US cents (`>= 0`).
    pub price_cents: i64,
    /// Currency (`"USD"`).
    pub currency: String,
    /// Stock availability (`in_stock`).
    pub in_stock: bool,
    /// Optional shipping cost in US cents.
    pub shipping_cents: Option<i64>,
    /// Vendor shipping policy note.
    pub shipping_note: Option<String>,
    /// Colorway this quote applies to, when colorway-specific.
    pub colorway: Option<Colorway>,
    /// Source parser type.
    pub source_type: QuoteSourceType,
    /// Observation timestamp (RFC 3339).
    pub observed_at: String,
    /// Fetch timestamp (RFC 3339).
    pub fetched_at: String,
    /// Whether the listing's last poll failed and this is a retained fallback quote.
    pub stale: bool,
    /// Last poll attempt timestamp (RFC 3339).
    pub last_checked_at: Option<String>,
    /// Error from the last failed poll, if stale.
    pub last_error: Option<String>,
}

/// Aggregated quote lookup result for a SKU (and optional colorway).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SkuQuotesQueryResult {
    /// Number of active allowlisted listings configured for this SKU.
    pub active_listing_count: usize,
    /// Up to 4 allowlisted sources sorted lowest-to-highest (`in_stock` prioritized).
    pub sources: Vec<SkuVendorQuote>,
    /// True when fewer than 3 allowlisted sources exist.
    pub direct_only_limited: bool,
    /// True when quoted sources exist and every source is out of stock.
    pub all_out_of_stock: bool,
    /// True if any active listing for this SKU is marked stale.
    pub stale: bool,
    /// Most recent poll attempt timestamp across active listings for this SKU.
    pub last_checked_at: Option<String>,
    /// Shipping note from the top-ranked/cheapest source.
    pub shipping_note: Option<String>,
}

/// Input payload for creating a versioned `saved_builds` document.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct NewSavedBuild {
    /// Human-readable build name.
    pub name: String,
    /// Base platform SKU.
    pub platform_sku: String,
    /// Optional pinned catalog revision.
    pub catalog_version: Option<i64>,
    /// Optional configured colorway.
    pub colorway: Option<Colorway>,
    /// Optional regulation policy.
    pub regulation_policy: Option<RegulationPolicy>,
    /// Optional operational role.
    pub operational_role: Option<OperationalRole>,
    /// Canonical Spec 05 build tree JSON (`BuildTreeV5`).
    pub build_json: serde_json::Value,
    /// Canonical evaluated BOM/compliance JSON.
    pub bom_json: serde_json::Value,
    /// Total MSRP in integer US cents (`>= 0`).
    pub total_msrp_cents: i64,
    /// Total market cost in integer US cents (`>= 0`), when computed.
    pub total_market_cents: Option<i64>,
    /// Total savings in integer US cents (`>= 0`), when computed.
    pub savings_cents: Option<i64>,
    /// Whether any BOM line has fewer than 3 allowlisted sources.
    pub direct_only_limited: bool,
    /// Minimum/representative source count (`0..=4`).
    pub source_count: i64,
}

/// Input payload for updating a versioned `saved_builds` document under optimistic locking.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UpdateSavedBuild {
    /// Expected stored version (optimistic lock guard).
    pub expected_version: i64,
    /// Updated build name.
    pub name: String,
    /// Updated base platform SKU.
    pub platform_sku: String,
    /// Updated catalog revision.
    pub catalog_version: Option<i64>,
    /// Updated colorway.
    pub colorway: Option<Colorway>,
    /// Updated regulation policy.
    pub regulation_policy: Option<RegulationPolicy>,
    /// Updated operational role.
    pub operational_role: Option<OperationalRole>,
    /// Updated canonical `BuildTreeV5` JSON.
    pub build_json: serde_json::Value,
    /// Updated BOM/compliance JSON.
    pub bom_json: serde_json::Value,
    /// Updated total MSRP cents (`>= 0`).
    pub total_msrp_cents: i64,
    /// Updated total market cents (`>= 0`).
    pub total_market_cents: Option<i64>,
    /// Updated savings cents (`>= 0`).
    pub savings_cents: Option<i64>,
    /// Updated `direct_only_limited` flag.
    pub direct_only_limited: bool,
    /// Updated `source_count` (`0..=4`).
    pub source_count: i64,
}

/// Full persisted `saved_builds` row.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SavedBuildRecord {
    /// Build UUID.
    pub id: Uuid,
    /// Build display name.
    pub name: String,
    /// Base platform SKU.
    pub platform_sku: String,
    /// Optional catalog version.
    pub catalog_version: Option<i64>,
    /// Optional colorway.
    pub colorway: Option<Colorway>,
    /// Optional regulation policy.
    pub regulation_policy: Option<RegulationPolicy>,
    /// Optional operational role.
    pub operational_role: Option<OperationalRole>,
    /// Canonical Spec 05 build tree JSON.
    pub build_json: serde_json::Value,
    /// Canonical BOM/compliance JSON.
    pub bom_json: serde_json::Value,
    /// Total MSRP in US cents.
    pub total_msrp_cents: i64,
    /// Total market cost in US cents.
    pub total_market_cents: Option<i64>,
    /// Total savings in US cents.
    pub savings_cents: Option<i64>,
    /// Whether the build includes limited-source items (`< 3` allowlisted sources).
    pub direct_only_limited: bool,
    /// Source count (`0..=4`).
    pub source_count: i64,
    /// Storage schema version.
    pub schema_version: i64,
    /// Monotonic optimistic-lock version (`>= 1`).
    pub version: i64,
    /// Creation timestamp (RFC 3339).
    pub created_at: String,
    /// Last-update timestamp (RFC 3339).
    pub updated_at: String,
}

// --- validation helpers ---------------------------------------------------------------

/// Reject Chinese origin codes (`CN`, `CHN`, `China`) fail-closed.
pub fn validate_region_not_cn(region: &str) -> Result<(), StoreError> {
    let trimmed = region.trim();
    if trimmed.is_empty() {
        return Err(StoreError::Validation("vendor region cannot be empty".to_owned()));
    }
    let lower = trimmed.to_ascii_lowercase();
    let has_cn_token = lower
        .split(|c: char| !c.is_ascii_alphanumeric())
        .any(|tok| matches!(tok, "cn" | "chn" | "china"));
    if has_cn_token || lower.contains("china") {
        return Err(StoreError::Validation(format!(
            "Chinese-origin vendor region `{trimmed}` is rejected"
        )));
    }
    Ok(())
}

/// Validate that a URL is `http`/`https`, has a host, and does not point at an
/// unvetted open marketplace (Amazon, eBay, AliExpress, Walmart, etc.).
pub fn validate_vetted_url(raw_url: &str) -> Result<Url, StoreError> {
    let trimmed = raw_url.trim();
    let parsed = Url::parse(trimmed)
        .map_err(|e| StoreError::Validation(format!("invalid URL `{trimmed}`: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(StoreError::Validation(format!(
            "URL `{trimmed}` must use http or https scheme"
        )));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| StoreError::Validation(format!("URL `{trimmed}` has no host")))?
        .to_ascii_lowercase();
    if is_unvetted_marketplace_host(&host) {
        return Err(StoreError::Validation(format!(
            "unvetted marketplace host `{host}` in URL `{trimmed}` is rejected"
        )));
    }
    Ok(parsed)
}

/// True if `host` belongs to an unvetted open marketplace.
pub fn is_unvetted_marketplace_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    UNVETTED_MARKETPLACE_HOSTS
        .iter()
        .any(|bad| lower == *bad || lower.ends_with(&format!(".{bad}")))
}

/// Normalized `host[:port]` (stripping optional `www.` prefix) for domain matching
/// between `vendor_allowlist.base_url` and `vendor_listings.product_url`.
pub fn normalized_host_port(url: &Url) -> Result<String, StoreError> {
    let host = url
        .host_str()
        .ok_or_else(|| StoreError::Validation(format!("URL `{url}` has no host")))?
        .to_ascii_lowercase();
    let bare_host = host.strip_prefix("www.").unwrap_or(&host);
    Ok(match url.port() {
        Some(port) => format!("{bare_host}:{port}"),
        None => bare_host.to_owned(),
    })
}

/// Validate USD-only currency string.
pub fn validate_currency_usd(currency: &str) -> Result<(), StoreError> {
    if currency != "USD" {
        return Err(StoreError::Validation(format!(
            "unsupported currency `{currency}` (USD only)"
        )));
    }
    Ok(())
}

// --- repository implementation --------------------------------------------------------

impl Store {
    /// Upsert an allowlisted vendor row. Rejects `CN`/`CHN` regions, unvetted
    /// marketplace domains, and unverified vendors (`verified_authorized == false`).
    pub async fn upsert_vendor_allowlist(
        &self,
        vendor: &NewVendorAllowlist,
    ) -> Result<VendorAllowlistEntry, StoreError> {
        let vendor_id = vendor.vendor_id.trim();
        let display_name = vendor.display_name.trim();
        if vendor_id.is_empty() || display_name.is_empty() {
            return Err(StoreError::Validation(
                "vendor_id and display_name must be non-empty".to_owned(),
            ));
        }
        validate_region_not_cn(&vendor.region)?;
        let parsed_base = validate_vetted_url(&vendor.base_url)?;
        if !vendor.verified_authorized {
            return Err(StoreError::VendorNotAllowlisted(vendor_id.to_owned()));
        }
        if is_unvetted_marketplace_host(vendor_id)
            || vendor_id.to_ascii_lowercase().contains("amazon")
            || vendor_id.to_ascii_lowercase().contains("ebay")
        {
            return Err(StoreError::Validation(format!(
                "unvetted marketplace vendor_id `{vendor_id}` is rejected"
            )));
        }

        let now = now_rfc3339();
        let shipping_note = vendor
            .shipping_note
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        sqlx::query(
            "INSERT INTO vendor_allowlist (
                vendor_id, display_name, base_url, shipping_note, region,
                verified_authorized, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)
             ON CONFLICT (vendor_id) DO UPDATE SET
                display_name = excluded.display_name,
                base_url = excluded.base_url,
                shipping_note = excluded.shipping_note,
                region = excluded.region,
                verified_authorized = excluded.verified_authorized,
                updated_at = excluded.updated_at",
        )
        .bind(vendor_id)
        .bind(display_name)
        .bind(parsed_base.as_str().trim_end_matches('/'))
        .bind(shipping_note)
        .bind(vendor.region.trim())
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await
        .map_err(db)?;

        self.get_vendor_allowlist(vendor_id)
            .await?
            .ok_or_else(|| corrupt(format!("vendor `{vendor_id}` vanished after upsert")))
    }

    /// Fetch one allowlisted vendor by `vendor_id`.
    pub async fn get_vendor_allowlist(
        &self,
        vendor_id: &str,
    ) -> Result<Option<VendorAllowlistEntry>, StoreError> {
        let row = sqlx::query(
            "SELECT vendor_id, display_name, base_url, shipping_note, region,
                    verified_authorized, created_at, updated_at
             FROM vendor_allowlist WHERE vendor_id = ?",
        )
        .bind(vendor_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(db)?;
        row.as_ref().map(vendor_allowlist_from_row).transpose()
    }

    /// List all verified allowlisted vendors ordered by `vendor_id`.
    pub async fn list_vendor_allowlist(&self) -> Result<Vec<VendorAllowlistEntry>, StoreError> {
        let rows = sqlx::query(
            "SELECT vendor_id, display_name, base_url, shipping_note, region,
                    verified_authorized, created_at, updated_at
             FROM vendor_allowlist ORDER BY vendor_id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(db)?;
        rows.iter().map(vendor_allowlist_from_row).collect()
    }

    /// Upsert a SKU vendor listing after verifying:
    /// - `vendor_id` exists in `vendor_allowlist`, is `verified_authorized`, and is non-CN.
    /// - `product_url` is a vetted URL whose domain matches the vendor's `base_url`.
    /// - `source_rank` is in `1..=4`.
    /// - Active listings per SKU do not exceed 4.
    pub async fn upsert_vendor_listing(
        &self,
        listing: &NewVendorListing,
    ) -> Result<VendorListing, StoreError> {
        let sku = listing.sku.trim();
        let vendor_id = listing.vendor_id.trim();
        if sku.is_empty() || vendor_id.is_empty() {
            return Err(StoreError::Validation(
                "listing sku and vendor_id must be non-empty".to_owned(),
            ));
        }
        if !(1..=4).contains(&listing.source_rank) {
            return Err(StoreError::Validation(format!(
                "source_rank {} out of range 1..=4",
                listing.source_rank
            )));
        }

        let vendor = self
            .get_vendor_allowlist(vendor_id)
            .await?
            .ok_or_else(|| StoreError::VendorNotAllowlisted(vendor_id.to_owned()))?;
        if !vendor.verified_authorized {
            return Err(StoreError::VendorNotAllowlisted(vendor_id.to_owned()));
        }
        validate_region_not_cn(&vendor.region)?;

        let vendor_url = validate_vetted_url(&vendor.base_url)?;
        let product_url = validate_vetted_url(&listing.product_url)?;
        let expected_host = normalized_host_port(&vendor_url)?;
        let actual_host = normalized_host_port(&product_url)?;
        if expected_host != actual_host {
            return Err(StoreError::Validation(format!(
                "listing product_url host `{actual_host}` does not match allowlisted vendor `{vendor_id}` host `{expected_host}`"
            )));
        }

        let canonical_url = listing.product_url.trim();
        let existing_id: Option<i64> = sqlx::query_scalar(
            "SELECT id FROM vendor_listings WHERE sku = ? AND vendor_id = ? AND product_url = ?",
        )
        .bind(sku)
        .bind(vendor_id)
        .bind(canonical_url)
        .fetch_optional(&self.pool)
        .await
        .map_err(db)?;

        if existing_id.is_none() && listing.active {
            let active_count: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM vendor_listings WHERE sku = ? AND active = 1",
            )
            .bind(sku)
            .fetch_one(&self.pool)
            .await
            .map_err(db)?;
            if active_count >= MAX_SOURCES_PER_SKU as i64 {
                return Err(StoreError::Validation(format!(
                    "sku `{sku}` already has {MAX_SOURCES_PER_SKU} active allowlisted listings"
                )));
            }
        }

        let now = now_rfc3339();
        let notes = listing
            .notes
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());

        sqlx::query(
            "INSERT INTO vendor_listings (
                sku, vendor_id, product_url, source_rank, is_dtc_only, active,
                notes, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (sku, vendor_id, product_url) DO UPDATE SET
                source_rank = excluded.source_rank,
                is_dtc_only = excluded.is_dtc_only,
                active = excluded.active,
                notes = excluded.notes,
                updated_at = excluded.updated_at",
        )
        .bind(sku)
        .bind(vendor_id)
        .bind(canonical_url)
        .bind(listing.source_rank)
        .bind(i64::from(listing.is_dtc_only))
        .bind(i64::from(listing.active))
        .bind(notes)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await
        .map_err(db)?;

        let row = sqlx::query(
            "SELECT id, sku, vendor_id, product_url, source_rank, is_dtc_only, active,
                    notes, etag, last_modified, last_checked_at, last_error, stale,
                    created_at, updated_at
             FROM vendor_listings WHERE sku = ? AND vendor_id = ? AND product_url = ?",
        )
        .bind(sku)
        .bind(vendor_id)
        .bind(canonical_url)
        .fetch_one(&self.pool)
        .await
        .map_err(db)?;
        vendor_listing_from_row(&row)
    }

    /// Fetch one vendor listing by id.
    pub async fn get_vendor_listing(&self, listing_id: i64) -> Result<Option<VendorListing>, StoreError> {
        let row = sqlx::query(
            "SELECT id, sku, vendor_id, product_url, source_rank, is_dtc_only, active,
                    notes, etag, last_modified, last_checked_at, last_error, stale,
                    created_at, updated_at
             FROM vendor_listings WHERE id = ?",
        )
        .bind(listing_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(db)?;
        row.as_ref().map(vendor_listing_from_row).transpose()
    }

    /// List all active listings joined with verified allowlisted vendor records for polling.
    pub async fn list_pollable_listings(&self) -> Result<Vec<PollableListing>, StoreError> {
        let rows = sqlx::query(
            "SELECT l.id, l.sku, l.vendor_id, l.product_url, l.source_rank, l.is_dtc_only,
                    l.active, l.notes, l.etag, l.last_modified, l.last_checked_at,
                    l.last_error, l.stale, l.created_at, l.updated_at,
                    v.display_name, v.base_url, v.shipping_note, v.region,
                    v.verified_authorized, v.created_at AS v_created_at,
                    v.updated_at AS v_updated_at
             FROM vendor_listings l
             INNER JOIN vendor_allowlist v ON v.vendor_id = l.vendor_id
             WHERE l.active = 1
             ORDER BY l.sku ASC, l.source_rank ASC, l.id ASC",
        )
        .fetch_all(&self.pool)
        .await
        .map_err(db)?;

        let mut out = Vec::with_capacity(rows.len());
        for row in &rows {
            let listing = vendor_listing_from_row(row)?;
            let vendor = VendorAllowlistEntry {
                vendor_id: listing.vendor_id.clone(),
                display_name: row.try_get("display_name").map_err(db)?,
                base_url: row.try_get("base_url").map_err(db)?,
                shipping_note: row.try_get("shipping_note").map_err(db)?,
                region: row.try_get("region").map_err(db)?,
                verified_authorized: row.try_get::<i64, _>("verified_authorized").map_err(db)? == 1,
                created_at: row.try_get("v_created_at").map_err(db)?,
                updated_at: row.try_get("v_updated_at").map_err(db)?,
            };
            validate_region_not_cn(&vendor.region)?;
            let _ = validate_vetted_url(&vendor.base_url)?;
            let _ = validate_vetted_url(&listing.product_url)?;
            if !vendor.verified_authorized {
                return Err(corrupt(format!(
                    "listing {} references unverified vendor `{}`",
                    listing.id, vendor.vendor_id
                )));
            }
            out.push(PollableListing { listing, vendor });
        }
        Ok(out)
    }

    /// Record a successful quote observation for an allowlisted listing.
    ///
    /// Atomically clears `is_last_good` on prior quotes for `(listing_id, colorway)`,
    /// inserts the new `is_last_good = 1` row, and refreshes `vendor_listings` poll
    /// state (`stale = 0`, `last_error = NULL`, `etag`, `last_modified`, `last_checked_at`).
    pub async fn record_quote_success(
        &self,
        quote: &NewVendorQuote,
    ) -> Result<VendorQuoteRecord, StoreError> {
        validate_currency_usd(&quote.currency)?;
        if quote.price_cents < 0 {
            return Err(StoreError::Validation(format!(
                "price_cents {} must be >= 0",
                quote.price_cents
            )));
        }
        if let Some(shipping) = quote.shipping_cents {
            if shipping < 0 {
                return Err(StoreError::Validation(format!(
                    "shipping_cents {shipping} must be >= 0"
                )));
            }
        }

        let listing = self
            .get_vendor_listing(quote.listing_id)
            .await?
            .ok_or(StoreError::UnknownListing(quote.listing_id))?;
        if listing.sku != quote.sku || listing.vendor_id != quote.vendor_id {
            return Err(StoreError::Validation(format!(
                "quote ({}, {}) does not match listing {} ({}, {})",
                quote.sku, quote.vendor_id, listing.id, listing.sku, listing.vendor_id
            )));
        }
        let vendor = self
            .get_vendor_allowlist(&quote.vendor_id)
            .await?
            .ok_or_else(|| StoreError::VendorNotAllowlisted(quote.vendor_id.clone()))?;
        if !vendor.verified_authorized {
            return Err(StoreError::VendorNotAllowlisted(quote.vendor_id.clone()));
        }
        validate_region_not_cn(&vendor.region)?;

        let colorway_wire = quote
            .colorway
            .map(|c| enum_wire("colorway", c))
            .transpose()?;
        let now = now_rfc3339();
        let mut tx = self.pool.begin().await.map_err(db)?;

        match &colorway_wire {
            Some(cw) => {
                sqlx::query(
                    "UPDATE vendor_quotes SET is_last_good = 0
                     WHERE listing_id = ? AND colorway = ? AND is_last_good = 1",
                )
                .bind(quote.listing_id)
                .bind(cw)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
            }
            None => {
                sqlx::query(
                    "UPDATE vendor_quotes SET is_last_good = 0
                     WHERE listing_id = ? AND colorway IS NULL AND is_last_good = 1",
                )
                .bind(quote.listing_id)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
            }
        }

        let res = sqlx::query(
            "INSERT INTO vendor_quotes (
                listing_id, sku, vendor_id, price_cents, currency, in_stock,
                shipping_cents, colorway, observed_at, fetched_at, source_type,
                is_last_good, raw_hash, error
             ) VALUES (?, ?, ?, ?, 'USD', ?, ?, ?, ?, ?, ?, 1, ?, NULL)",
        )
        .bind(quote.listing_id)
        .bind(&quote.sku)
        .bind(&quote.vendor_id)
        .bind(quote.price_cents)
        .bind(i64::from(quote.in_stock))
        .bind(quote.shipping_cents)
        .bind(colorway_wire.as_deref())
        .bind(&quote.observed_at)
        .bind(&now)
        .bind(quote.source_type.as_str())
        .bind(quote.raw_hash.as_deref())
        .execute(&mut *tx)
        .await
        .map_err(db)?;

        let row_id = res.last_insert_rowid();

        sqlx::query(
            "UPDATE vendor_listings
             SET last_checked_at = ?,
                 etag = COALESCE(?, etag),
                 last_modified = COALESCE(?, last_modified),
                 last_error = NULL,
                 stale = 0,
                 updated_at = ?
             WHERE id = ?",
        )
        .bind(&now)
        .bind(quote.etag.as_deref())
        .bind(quote.last_modified.as_deref())
        .bind(&now)
        .bind(quote.listing_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

        let inserted = sqlx::query(
            "SELECT id, listing_id, sku, vendor_id, price_cents, currency, in_stock,
                    shipping_cents, colorway, observed_at, fetched_at, source_type,
                    is_last_good, raw_hash, error
             FROM vendor_quotes WHERE id = ?",
        )
        .bind(row_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;

        tx.commit().await.map_err(db)?;
        vendor_quote_from_row(&inserted)
    }

    /// Record an HTTP `304 Not Modified` poll response: retains the cached
    /// `is_last_good` quote, clears `stale`, and updates `last_checked_at`.
    pub async fn record_quote_not_modified(
        &self,
        listing_id: i64,
        checked_at: &str,
        etag: Option<&str>,
        last_modified: Option<&str>,
    ) -> Result<(), StoreError> {
        let now = now_rfc3339();
        let res = sqlx::query(
            "UPDATE vendor_listings
             SET last_checked_at = ?,
                 etag = COALESCE(?, etag),
                 last_modified = COALESCE(?, last_modified),
                 last_error = NULL,
                 stale = 0,
                 updated_at = ?
             WHERE id = ?",
        )
        .bind(checked_at)
        .bind(etag)
        .bind(last_modified)
        .bind(&now)
        .bind(listing_id)
        .execute(&self.pool)
        .await
        .map_err(db)?;
        if res.rows_affected() == 0 {
            return Err(StoreError::UnknownListing(listing_id));
        }
        Ok(())
    }

    /// Record a failed poll (HTTP 429/5xx, timeout, or parse failure).
    ///
    /// Fail-safe quote retention: existing `is_last_good = 1` quotes are NEVER
    /// zeroed or deleted; only `vendor_listings.stale = 1`, `last_checked_at`,
    /// and `last_error` are updated.
    pub async fn record_quote_failure(
        &self,
        listing_id: i64,
        checked_at: &str,
        error_message: &str,
    ) -> Result<(), StoreError> {
        let trimmed_err = error_message.trim();
        if trimmed_err.is_empty() {
            return Err(StoreError::Validation(
                "poll error_message must be non-empty".to_owned(),
            ));
        }
        let now = now_rfc3339();
        let res = sqlx::query(
            "UPDATE vendor_listings
             SET last_checked_at = ?,
                 last_error = ?,
                 stale = 1,
                 updated_at = ?
             WHERE id = ?",
        )
        .bind(checked_at)
        .bind(trimmed_err)
        .bind(&now)
        .bind(listing_id)
        .execute(&self.pool)
        .await
        .map_err(db)?;
        if res.rows_affected() == 0 {
            return Err(StoreError::UnknownListing(listing_id));
        }
        Ok(())
    }

    /// Return 1–4 allowlisted quotes for `sku` (and optional `colorway`), sorted
    /// lowest-to-highest with `in_stock` prioritized and cheapest OOS fallback.
    ///
    /// Emits `direct_only_limited: true` when fewer than 3 allowlisted sources exist.
    pub async fn get_quotes_for_sku(
        &self,
        sku: &str,
        colorway: Option<Colorway>,
    ) -> Result<SkuQuotesQueryResult, StoreError> {
        let listing_rows = sqlx::query(
            "SELECT l.id, l.sku, l.vendor_id, l.product_url, l.source_rank, l.is_dtc_only,
                    l.active, l.notes, l.etag, l.last_modified, l.last_checked_at,
                    l.last_error, l.stale, l.created_at, l.updated_at,
                    v.display_name, v.base_url, v.shipping_note, v.region,
                    v.verified_authorized
             FROM vendor_listings l
             INNER JOIN vendor_allowlist v ON v.vendor_id = l.vendor_id
             WHERE l.sku = ? AND l.active = 1
             ORDER BY l.source_rank ASC, l.id ASC",
        )
        .bind(sku)
        .fetch_all(&self.pool)
        .await
        .map_err(db)?;

        let mut sources = Vec::new();
        let mut any_stale = false;
        let mut latest_checked: Option<String> = None;

        for row in &listing_rows {
            let listing = vendor_listing_from_row(row)?;
            let vendor_name: String = row.try_get("display_name").map_err(db)?;
            let base_url: String = row.try_get("base_url").map_err(db)?;
            let shipping_note: Option<String> = row.try_get("shipping_note").map_err(db)?;
            let region: String = row.try_get("region").map_err(db)?;
            let verified: i64 = row.try_get("verified_authorized").map_err(db)?;
            if verified != 1 {
                return Err(corrupt(format!(
                    "listing {} references unverified vendor `{}`",
                    listing.id, listing.vendor_id
                )));
            }
            validate_region_not_cn(&region)?;
            let _ = validate_vetted_url(&base_url)?;
            let _ = validate_vetted_url(&listing.product_url)?;

            if listing.stale {
                any_stale = true;
            }
            if let Some(checked) = &listing.last_checked_at {
                let is_newer = match latest_checked.as_deref() {
                    None => true,
                    Some(prev) => checked.as_str() > prev,
                };
                if is_newer {
                    latest_checked = Some(checked.clone());
                }
            }

            let quote_row = match colorway {
                Some(cw) => {
                    let cw_wire = enum_wire("colorway", cw)?;
                    let exact = sqlx::query(
                        "SELECT id, listing_id, sku, vendor_id, price_cents, currency, in_stock,
                                shipping_cents, colorway, observed_at, fetched_at, source_type,
                                is_last_good, raw_hash, error
                         FROM vendor_quotes
                         WHERE listing_id = ? AND is_last_good = 1 AND colorway = ?
                         ORDER BY observed_at DESC, id DESC
                         LIMIT 1",
                    )
                    .bind(listing.id)
                    .bind(&cw_wire)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(db)?;
                    match exact {
                        Some(q) => Some(q),
                        None => sqlx::query(
                            "SELECT id, listing_id, sku, vendor_id, price_cents, currency, in_stock,
                                    shipping_cents, colorway, observed_at, fetched_at, source_type,
                                    is_last_good, raw_hash, error
                             FROM vendor_quotes
                             WHERE listing_id = ? AND is_last_good = 1 AND colorway IS NULL
                             ORDER BY observed_at DESC, id DESC
                             LIMIT 1",
                        )
                        .bind(listing.id)
                        .fetch_optional(&self.pool)
                        .await
                        .map_err(db)?,
                    }
                }
                None => sqlx::query(
                    "SELECT id, listing_id, sku, vendor_id, price_cents, currency, in_stock,
                            shipping_cents, colorway, observed_at, fetched_at, source_type,
                            is_last_good, raw_hash, error
                     FROM vendor_quotes
                     WHERE listing_id = ? AND is_last_good = 1
                     ORDER BY (colorway IS NULL) DESC, observed_at DESC, price_cents ASC, id DESC
                     LIMIT 1",
                )
                .bind(listing.id)
                .fetch_optional(&self.pool)
                .await
                .map_err(db)?,
            };

            if let Some(qrow) = quote_row {
                let quote = vendor_quote_from_row(&qrow)?;
                sources.push(SkuVendorQuote {
                    listing_id: listing.id,
                    sku: listing.sku,
                    vendor_id: listing.vendor_id,
                    vendor_name,
                    product_url: listing.product_url,
                    source_rank: listing.source_rank,
                    is_dtc_only: listing.is_dtc_only,
                    price_cents: quote.price_cents,
                    currency: quote.currency,
                    in_stock: quote.in_stock,
                    shipping_cents: quote.shipping_cents,
                    shipping_note,
                    colorway: quote.colorway,
                    source_type: quote.source_type,
                    observed_at: quote.observed_at,
                    fetched_at: quote.fetched_at,
                    stale: listing.stale,
                    last_checked_at: listing.last_checked_at,
                    last_error: listing.last_error,
                });
            }
        }

        // Prioritize in_stock=true, then lowest price_cents, then source_rank, then vendor_id.
        sources.sort_by(|a, b| {
            (Reverse(a.in_stock), a.price_cents, a.source_rank, &a.vendor_id).cmp(&(
                Reverse(b.in_stock),
                b.price_cents,
                b.source_rank,
                &b.vendor_id,
            ))
        });
        sources.truncate(MAX_SOURCES_PER_SKU);

        let direct_only_limited = sources.len() < MIN_FULL_COMPETITIVE_SOURCES;
        let all_out_of_stock = !sources.is_empty() && sources.iter().all(|q| !q.in_stock);
        let shipping_note = sources.first().and_then(|s| s.shipping_note.clone());

        Ok(SkuQuotesQueryResult {
            active_listing_count: listing_rows.len(),
            sources,
            direct_only_limited,
            all_out_of_stock,
            stale: any_stale,
            last_checked_at: latest_checked,
            shipping_note,
        })
    }

    /// Create a versioned `saved_builds` document (`version = 1`).
    pub async fn create_saved_build(
        &self,
        build: &NewSavedBuild,
    ) -> Result<SavedBuildRecord, StoreError> {
        validate_saved_build_numbers(
            build.total_msrp_cents,
            build.total_market_cents,
            build.savings_cents,
            build.source_count,
        )?;
        let name = build.name.trim();
        let platform_sku = build.platform_sku.trim();
        if name.is_empty() || platform_sku.is_empty() {
            return Err(StoreError::Validation(
                "saved build name and platform_sku must be non-empty".to_owned(),
            ));
        }

        let id = Uuid::new_v4();
        let now = now_rfc3339();
        let build_json = serde_json::to_string(&build.build_json)
            .map_err(|e| corrupt(format!("build_json serialization: {e}")))?;
        let bom_json = serde_json::to_string(&build.bom_json)
            .map_err(|e| corrupt(format!("bom_json serialization: {e}")))?;

        sqlx::query(
            "INSERT INTO saved_builds (
                id, name, platform_sku, catalog_version, colorway, regulation_policy,
                operational_role, build_json, bom_json, total_msrp_cents,
                total_market_cents, savings_cents, direct_only_limited, source_count,
                schema_version, version, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)",
        )
        .bind(id.to_string())
        .bind(name)
        .bind(platform_sku)
        .bind(build.catalog_version)
        .bind(
            build
                .colorway
                .map(|c| enum_wire("colorway", c))
                .transpose()?,
        )
        .bind(
            build
                .regulation_policy
                .map(|p| enum_wire("regulation_policy", p))
                .transpose()?,
        )
        .bind(
            build
                .operational_role
                .map(|r| enum_wire("operational_role", r))
                .transpose()?,
        )
        .bind(&build_json)
        .bind(&bom_json)
        .bind(build.total_msrp_cents)
        .bind(build.total_market_cents)
        .bind(build.savings_cents)
        .bind(i64::from(build.direct_only_limited))
        .bind(build.source_count)
        .bind(STORE_SCHEMA_VERSION)
        .bind(&now)
        .bind(&now)
        .execute(&self.pool)
        .await
        .map_err(db)?;

        self.get_saved_build(id)
            .await?
            .ok_or_else(|| corrupt("saved_build row vanished immediately after insert"))
    }

    /// Fetch one `saved_builds` row fail-closed (R2).
    pub async fn get_saved_build(&self, id: Uuid) -> Result<Option<SavedBuildRecord>, StoreError> {
        let row = sqlx::query(
            "SELECT id, name, platform_sku, catalog_version, colorway, regulation_policy,
                    operational_role, build_json, bom_json, total_msrp_cents,
                    total_market_cents, savings_cents, direct_only_limited, source_count,
                    schema_version, version, created_at, updated_at
             FROM saved_builds WHERE id = ?",
        )
        .bind(id.to_string())
        .fetch_optional(&self.pool)
        .await
        .map_err(db)?;
        row.as_ref().map(saved_build_from_row).transpose()
    }

    /// Update a `saved_builds` row behind an optimistic-lock `expected_version`
    /// guard. Returns [`StoreError::VersionConflict`] on stale version or
    /// [`StoreError::UnknownBuild`] if the id does not exist.
    pub async fn update_saved_build(
        &self,
        id: Uuid,
        update: &UpdateSavedBuild,
    ) -> Result<SavedBuildRecord, StoreError> {
        validate_saved_build_numbers(
            update.total_msrp_cents,
            update.total_market_cents,
            update.savings_cents,
            update.source_count,
        )?;
        let name = update.name.trim();
        let platform_sku = update.platform_sku.trim();
        if name.is_empty() || platform_sku.is_empty() {
            return Err(StoreError::Validation(
                "saved build name and platform_sku must be non-empty".to_owned(),
            ));
        }

        let now = now_rfc3339();
        let build_json = serde_json::to_string(&update.build_json)
            .map_err(|e| corrupt(format!("build_json serialization: {e}")))?;
        let bom_json = serde_json::to_string(&update.bom_json)
            .map_err(|e| corrupt(format!("bom_json serialization: {e}")))?;

        let mut tx = self.pool.begin().await.map_err(db)?;
        let result = sqlx::query(
            "UPDATE saved_builds SET
                name = ?,
                platform_sku = ?,
                catalog_version = ?,
                colorway = ?,
                regulation_policy = ?,
                operational_role = ?,
                build_json = ?,
                bom_json = ?,
                total_msrp_cents = ?,
                total_market_cents = ?,
                savings_cents = ?,
                direct_only_limited = ?,
                source_count = ?,
                version = version + 1,
                updated_at = ?
             WHERE id = ? AND version = ?",
        )
        .bind(name)
        .bind(platform_sku)
        .bind(update.catalog_version)
        .bind(
            update
                .colorway
                .map(|c| enum_wire("colorway", c))
                .transpose()?,
        )
        .bind(
            update
                .regulation_policy
                .map(|p| enum_wire("regulation_policy", p))
                .transpose()?,
        )
        .bind(
            update
                .operational_role
                .map(|r| enum_wire("operational_role", r))
                .transpose()?,
        )
        .bind(&build_json)
        .bind(&bom_json)
        .bind(update.total_msrp_cents)
        .bind(update.total_market_cents)
        .bind(update.savings_cents)
        .bind(i64::from(update.direct_only_limited))
        .bind(update.source_count)
        .bind(&now)
        .bind(id.to_string())
        .bind(update.expected_version)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

        if result.rows_affected() == 0 {
            let current: Option<i64> =
                sqlx::query_scalar("SELECT version FROM saved_builds WHERE id = ?")
                    .bind(id.to_string())
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db)?;
            return match current {
                Some(current_version) => Err(StoreError::VersionConflict { current_version }),
                None => Err(StoreError::UnknownBuild(id)),
            };
        }

        let row = sqlx::query(
            "SELECT id, name, platform_sku, catalog_version, colorway, regulation_policy,
                    operational_role, build_json, bom_json, total_msrp_cents,
                    total_market_cents, savings_cents, direct_only_limited, source_count,
                    schema_version, version, created_at, updated_at
             FROM saved_builds WHERE id = ?",
        )
        .bind(id.to_string())
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        let record = saved_build_from_row(&row)?;
        tx.commit().await.map_err(db)?;
        Ok(record)
    }

    /// Look up whether a SKU has any active allowlisted listings or exists in the active catalog.
    pub async fn has_active_listings_for_sku(&self, sku: &str) -> Result<bool, StoreError> {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM vendor_listings WHERE sku = ? AND active = 1",
        )
        .bind(sku)
        .fetch_one(&self.pool)
        .await
        .map_err(db)?;
        Ok(count > 0)
    }

    /// Helper exposing the underlying pool transactionally if needed internally.
    #[allow(dead_code)]
    fn _pool_ref(&self) -> &SqlitePool {
        &self.pool
    }
}

/// Validate money & source count bounds on `saved_builds`.
fn validate_saved_build_numbers(
    total_msrp_cents: i64,
    total_market_cents: Option<i64>,
    savings_cents: Option<i64>,
    source_count: i64,
) -> Result<(), StoreError> {
    if total_msrp_cents < 0 {
        return Err(StoreError::Validation(format!(
            "total_msrp_cents {total_msrp_cents} must be >= 0"
        )));
    }
    if let Some(m) = total_market_cents {
        if m < 0 {
            return Err(StoreError::Validation(format!(
                "total_market_cents {m} must be >= 0"
            )));
        }
    }
    if let Some(s) = savings_cents {
        if s < 0 {
            return Err(StoreError::Validation(format!(
                "savings_cents {s} must be >= 0"
            )));
        }
    }
    if !(0..=MAX_SOURCES_PER_SKU as i64).contains(&source_count) {
        return Err(StoreError::Validation(format!(
            "source_count {source_count} out of range 0..={MAX_SOURCES_PER_SKU}"
        )));
    }
    Ok(())
}

// --- row parsers (R2 fail-closed) ------------------------------------------------------

fn vendor_allowlist_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<VendorAllowlistEntry, StoreError> {
    let vendor_id: String = row.try_get("vendor_id").map_err(db)?;
    let display_name: String = row.try_get("display_name").map_err(db)?;
    let base_url: String = row.try_get("base_url").map_err(db)?;
    let region: String = row.try_get("region").map_err(db)?;
    let verified_raw: i64 = row.try_get("verified_authorized").map_err(db)?;
    let verified_authorized = match verified_raw {
        0 => false,
        1 => true,
        other => {
            return Err(corrupt(format!(
                "vendor_allowlist `{vendor_id}` invalid verified_authorized={other}"
            )));
        }
    };
    Ok(VendorAllowlistEntry {
        vendor_id,
        display_name,
        base_url,
        shipping_note: row.try_get("shipping_note").map_err(db)?,
        region,
        verified_authorized,
        created_at: row.try_get("created_at").map_err(db)?,
        updated_at: row.try_get("updated_at").map_err(db)?,
    })
}

fn vendor_listing_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<VendorListing, StoreError> {
    let id: i64 = row.try_get("id").map_err(db)?;
    let source_rank: i64 = row.try_get("source_rank").map_err(db)?;
    if !(1..=4).contains(&source_rank) {
        return Err(corrupt(format!(
            "vendor_listings {id} invalid source_rank={source_rank}"
        )));
    }
    Ok(VendorListing {
        id,
        sku: row.try_get("sku").map_err(db)?,
        vendor_id: row.try_get("vendor_id").map_err(db)?,
        product_url: row.try_get("product_url").map_err(db)?,
        source_rank,
        is_dtc_only: parse_bool_int("is_dtc_only", row.try_get("is_dtc_only").map_err(db)?)?,
        active: parse_bool_int("active", row.try_get("active").map_err(db)?)?,
        notes: row.try_get("notes").map_err(db)?,
        etag: row.try_get("etag").map_err(db)?,
        last_modified: row.try_get("last_modified").map_err(db)?,
        last_checked_at: row.try_get("last_checked_at").map_err(db)?,
        last_error: row.try_get("last_error").map_err(db)?,
        stale: parse_bool_int("stale", row.try_get("stale").map_err(db)?)?,
        created_at: row.try_get("created_at").map_err(db)?,
        updated_at: row.try_get("updated_at").map_err(db)?,
    })
}

fn vendor_quote_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<VendorQuoteRecord, StoreError> {
    let id: i64 = row.try_get("id").map_err(db)?;
    let price_cents: i64 = row.try_get("price_cents").map_err(db)?;
    if price_cents < 0 {
        return Err(corrupt(format!(
            "vendor_quotes {id} negative price_cents={price_cents}"
        )));
    }
    let currency: String = row.try_get("currency").map_err(db)?;
    if currency != "USD" {
        return Err(corrupt(format!(
            "vendor_quotes {id} non-USD currency `{currency}`"
        )));
    }
    let shipping_cents: Option<i64> = row.try_get("shipping_cents").map_err(db)?;
    if let Some(s) = shipping_cents {
        if s < 0 {
            return Err(corrupt(format!(
                "vendor_quotes {id} negative shipping_cents={s}"
            )));
        }
    }
    let in_stock_raw: Option<i64> = row.try_get("in_stock").map_err(db)?;
    let in_stock = match in_stock_raw {
        None | Some(0) => false,
        Some(1) => true,
        Some(other) => {
            return Err(corrupt(format!(
                "vendor_quotes {id} invalid in_stock={other}"
            )));
        }
    };
    let source_type_raw: String = row.try_get("source_type").map_err(db)?;
    let colorway_raw: Option<String> = row.try_get("colorway").map_err(db)?;

    Ok(VendorQuoteRecord {
        id,
        listing_id: row.try_get("listing_id").map_err(db)?,
        sku: row.try_get("sku").map_err(db)?,
        vendor_id: row.try_get("vendor_id").map_err(db)?,
        price_cents,
        currency,
        in_stock,
        shipping_cents,
        colorway: parse_optional_enum("colorway", colorway_raw)?,
        observed_at: row.try_get("observed_at").map_err(db)?,
        fetched_at: row.try_get("fetched_at").map_err(db)?,
        source_type: QuoteSourceType::from_wire(&source_type_raw)?,
        is_last_good: parse_bool_int("is_last_good", row.try_get("is_last_good").map_err(db)?)?,
        raw_hash: row.try_get("raw_hash").map_err(db)?,
        error: row.try_get("error").map_err(db)?,
    })
}

fn saved_build_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<SavedBuildRecord, StoreError> {
    let id_raw: String = row.try_get("id").map_err(db)?;
    let id = Uuid::parse_str(&id_raw)
        .map_err(|_| corrupt(format!("saved_build id `{id_raw}` is not a UUID")))?;
    let schema_version: i64 = row.try_get("schema_version").map_err(db)?;
    if schema_version != STORE_SCHEMA_VERSION {
        return Err(corrupt(format!(
            "saved_build {id} has unsupported schema_version {schema_version}"
        )));
    }
    let build_json_raw: String = row.try_get("build_json").map_err(db)?;
    let build_json: serde_json::Value = serde_json::from_str(&build_json_raw)
        .map_err(|e| corrupt(format!("saved_build {id} corrupt build_json: {e}")))?;
    let bom_json_raw: String = row.try_get("bom_json").map_err(db)?;
    let bom_json: serde_json::Value = serde_json::from_str(&bom_json_raw)
        .map_err(|e| corrupt(format!("saved_build {id} corrupt bom_json: {e}")))?;

    let total_msrp_cents: i64 = row.try_get("total_msrp_cents").map_err(db)?;
    let total_market_cents: Option<i64> = row.try_get("total_market_cents").map_err(db)?;
    let savings_cents: Option<i64> = row.try_get("savings_cents").map_err(db)?;
    let source_count: i64 = row.try_get("source_count").map_err(db)?;
    if total_msrp_cents < 0
        || total_market_cents.is_some_and(|v| v < 0)
        || savings_cents.is_some_and(|v| v < 0)
        || !(0..=MAX_SOURCES_PER_SKU as i64).contains(&source_count)
    {
        return Err(corrupt(format!(
            "saved_build {id} has invalid money/source_count invariants"
        )));
    }

    Ok(SavedBuildRecord {
        id,
        name: row.try_get("name").map_err(db)?,
        platform_sku: row.try_get("platform_sku").map_err(db)?,
        catalog_version: row.try_get("catalog_version").map_err(db)?,
        colorway: parse_optional_enum("colorway", row.try_get("colorway").map_err(db)?)?,
        regulation_policy: parse_optional_enum(
            "regulation_policy",
            row.try_get("regulation_policy").map_err(db)?,
        )?,
        operational_role: parse_optional_enum(
            "operational_role",
            row.try_get("operational_role").map_err(db)?,
        )?,
        build_json,
        bom_json,
        total_msrp_cents,
        total_market_cents,
        savings_cents,
        direct_only_limited: parse_bool_int(
            "direct_only_limited",
            row.try_get("direct_only_limited").map_err(db)?,
        )?,
        source_count,
        schema_version,
        version: row.try_get("version").map_err(db)?,
        created_at: row.try_get("created_at").map_err(db)?,
        updated_at: row.try_get("updated_at").map_err(db)?,
    })
}

fn parse_bool_int(field: &str, raw: i64) -> Result<bool, StoreError> {
    match raw {
        0 => Ok(false),
        1 => Ok(true),
        other => Err(corrupt(format!("invalid boolean integer {field}={other}"))),
    }
}

/// Expose `enum_wire` helper check for tests if needed.
#[allow(dead_code)]
fn _check_colorway_wire(c: Colorway) -> Result<String, StoreError> {
    enum_wire("colorway", c)
}
