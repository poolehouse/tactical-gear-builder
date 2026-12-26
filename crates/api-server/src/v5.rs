//! Spec 05 REST routes (`/api/v5/*`):
//! - `GET  /api/v5/quotes?sku=...&colorway=...`
//! - `POST /api/v5/builds`
//! - `GET  /api/v5/builds/{id}`
//! - `PUT  /api/v5/builds/{id}`
//! - `POST /api/v5/builds/export?format=md|csv`

use std::collections::{BTreeMap, BTreeSet, HashMap};

use axum::extract::{Path as PathParam, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::Json;
use core_engine::pricing::Colorway;
use core_engine::regulation::{OperationalRole, RegulationPolicy};
use core_engine::schema::v5::{BuildNode, BuildTreeV5, VendorPin, VendorQuoteV5};
use core_engine::v5::{
    BuildEvaluationV5, evaluate_build_v5, export_bom_csv_v5, export_bom_markdown_v5,
};
use serde::{Deserialize, Serialize};
use store::{
    MAX_SOURCES_PER_SKU, NewSavedBuild, NewVendorAllowlist, NewVendorListing, SkuVendorQuote,
    Store, UpdateSavedBuild, is_unvetted_marketplace_host,
};
use uuid::Uuid;

use crate::{ApiError, AppState, require_store, store_error};

/// `GET /api/v5/quotes` response payload.
#[derive(Debug, Clone, Serialize)]
pub struct QuotesResponseV5 {
    /// Requested SKU slug.
    pub sku: String,
    /// Optional requested colorway filter.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub colorway: Option<Colorway>,
    /// 1–4 allowlisted vendor quotes sorted lowest-to-highest (`in_stock`
    /// prioritized; cheapest out-of-stock fallback when sold out everywhere).
    pub sources: Vec<SkuVendorQuote>,
    /// Number of returned quote sources (`0..=4`).
    pub source_count: usize,
    /// True when fewer than 3 allowlisted sources exist.
    pub direct_only_limited: bool,
    /// True when quotes exist and every source is out of stock.
    pub all_out_of_stock: bool,
    /// True when any active listing for this SKU failed its last poll and
    /// retained a cached fallback quote.
    pub stale: bool,
    /// Most recent poll attempt timestamp (RFC 3339).
    pub last_checked_at: Option<String>,
    /// Shipping policy note from the top-ranked/cheapest source.
    pub shipping_note: Option<String>,
}

/// Request body accepted by `POST /api/v5/builds`.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum CreateBuildV5Payload {
    /// Wrapped envelope `{ "name": "...", "build": BuildTreeV5 }`.
    Wrapped {
        /// Optional build display name.
        #[serde(default)]
        name: Option<String>,
        /// Canonical Spec 05 build tree.
        build: BuildTreeV5,
    },
    /// Direct `BuildTreeV5` JSON document.
    Direct(BuildTreeV5),
}

impl CreateBuildV5Payload {
    fn into_parts(self) -> (Option<String>, BuildTreeV5) {
        match self {
            Self::Wrapped { name, build } => (name, build),
            Self::Direct(build) => (build.name.clone(), build),
        }
    }
}

/// Request body accepted by `PUT /api/v5/builds/{id}`.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum UpdateBuildV5Payload {
    /// Wrapped envelope `{ "expected_version": N, "name": "...", "build": BuildTreeV5 }`.
    Wrapped {
        /// Optimistic-lock expected version.
        expected_version: i64,
        /// Optional replacement name.
        #[serde(default)]
        name: Option<String>,
        /// Replacement `BuildTreeV5` document.
        build: BuildTreeV5,
    },
    /// Flat `{ "expected_version": N, ...BuildTreeV5 }`.
    Direct {
        /// Optimistic-lock expected version.
        expected_version: i64,
        /// Replacement `BuildTreeV5` fields.
        #[serde(flatten)]
        build: BuildTreeV5,
    },
}

impl UpdateBuildV5Payload {
    fn into_parts(self) -> (i64, Option<String>, BuildTreeV5) {
        match self {
            Self::Wrapped {
                expected_version,
                name,
                build,
            } => (expected_version, name, build),
            Self::Direct {
                expected_version,
                build,
            } => (expected_version, build.name.clone(), build),
        }
    }
}

/// `POST`/`PUT /api/v5/builds...` response payload.
#[derive(Debug, Clone, Serialize)]
pub struct BuildV5WriteResponse {
    /// Whether the build was persisted to SQLite.
    pub persisted: bool,
    /// Whether the build tree passed Spec 05 evaluation.
    pub valid: bool,
    /// Persisted build UUID (`persisted: true` only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<Uuid>,
    /// Monotonic optimistic-lock version (`persisted: true` only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,
    /// Build name (`persisted: true` only).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// Active catalog revision when persisted.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog_version: Option<i64>,
    /// Creation timestamp (RFC 3339).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<String>,
    /// Last-update timestamp (RFC 3339).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
    /// Persisted `BuildTreeV5` (preserving `vendor_pin` overrides).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub build: Option<BuildTreeV5>,
    /// Full Spec 05 evaluation & BOM telemetry.
    pub evaluation: BuildEvaluationV5,
}

/// `GET /api/v5/builds/{id}` response payload.
#[derive(Debug, Clone, Serialize)]
pub struct BuildV5DetailResponse {
    /// Saved build UUID.
    pub id: Uuid,
    /// Build name.
    pub name: String,
    /// Monotonic optimistic-lock version.
    pub version: i64,
    /// Root platform SKU.
    pub platform_sku: String,
    /// Optional catalog version.
    pub catalog_version: Option<i64>,
    /// Optional colorway.
    pub colorway: Option<Colorway>,
    /// Optional regulation policy.
    pub regulation_policy: Option<RegulationPolicy>,
    /// Optional operational role.
    pub operational_role: Option<OperationalRole>,
    /// Total MSRP in integer US cents.
    pub total_msrp_cents: i64,
    /// Total market cost in integer US cents.
    pub total_market_cents: Option<i64>,
    /// Total savings vs MSRP in integer US cents.
    pub savings_cents: Option<i64>,
    /// True when fewer than 3 allowlisted sources exist for any quoted SKU.
    pub direct_only_limited: bool,
    /// Representative source count (`0..=4`).
    pub source_count: i64,
    /// Creation timestamp (RFC 3339).
    pub created_at: String,
    /// Update timestamp (RFC 3339).
    pub updated_at: String,
    /// Persisted `BuildTreeV5` document.
    pub build: BuildTreeV5,
    /// Live Spec 05 evaluation against cached vendor quotes.
    pub evaluation: BuildEvaluationV5,
}

/// Request body accepted by `POST /api/v5/builds/export`.
#[derive(Debug, Clone, Deserialize)]
#[serde(untagged)]
pub enum ExportBuildV5Payload {
    /// Export an already-persisted build by UUID.
    ByBuildId {
        /// Persisted `saved_builds.id`.
        build_id: Uuid,
        /// Optional report title override.
        #[serde(default)]
        name: Option<String>,
    },
    /// Export a submitted wrapped build tree.
    Wrapped {
        /// Optional report title.
        #[serde(default)]
        name: Option<String>,
        /// Canonical `BuildTreeV5`.
        build: BuildTreeV5,
    },
    /// Export a directly submitted `BuildTreeV5`.
    Direct(BuildTreeV5),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExportFormat {
    Markdown,
    Csv,
}

/// `GET /api/v5/quotes?sku=...&colorway=...`
pub async fn get_quotes_v5(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
) -> Result<Json<QuotesResponseV5>, ApiError> {
    let store = require_store(&state)?;
    let sku = params
        .get("sku")
        .map(|s| s.trim())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::MissingParam("sku".to_owned()))?
        .to_owned();

    let colorway = match params.get("colorway").map(|s| s.trim()).filter(|s| !s.is_empty()) {
        None => None,
        Some(raw) => Some(parse_colorway(raw)?),
    };

    let result = store
        .get_quotes_for_sku(&sku, colorway)
        .await
        .map_err(store_error)?;

    if result.active_listing_count == 0 && !is_known_sku(&state, &sku) {
        return Err(ApiError::UnknownSku(sku));
    }

    let source_count = result.sources.len();
    Ok(Json(QuotesResponseV5 {
        sku,
        colorway,
        sources: result.sources,
        source_count,
        direct_only_limited: result.direct_only_limited,
        all_out_of_stock: result.all_out_of_stock,
        stale: result.stale,
        last_checked_at: result.last_checked_at,
        shipping_note: result.shipping_note,
    }))
}

/// `POST /api/v5/builds`
pub async fn create_build_v5(
    State(state): State<AppState>,
    Json(payload): Json<CreateBuildV5Payload>,
) -> Result<(StatusCode, Json<BuildV5WriteResponse>), ApiError> {
    let store = require_store(&state)?;
    let (explicit_name, build) = payload.into_parts();
    validate_vendor_pins(&build.nodes)?;
    let (live_quotes, source_count) = collect_live_quotes_for_build(Some(store), &build).await?;
    let evaluation = evaluate_build_v5(state.v5_catalog(), &build, &live_quotes);

    if !evaluation.valid {
        return Ok((
            StatusCode::OK,
            Json(BuildV5WriteResponse {
                persisted: false,
                valid: false,
                id: None,
                version: None,
                name: None,
                catalog_version: None,
                created_at: None,
                updated_at: None,
                build: None,
                evaluation,
            }),
        ));
    }

    let build_name = resolve_build_name(explicit_name, &build, &evaluation);
    let platform_sku = resolve_platform_sku(&build, &evaluation)?;
    let active_cat_ver = store.active_catalog_version().await.map_err(store_error)?;
    let catalog_version = (active_cat_ver > 0).then_some(active_cat_ver);

    let build_json = serde_json::to_value(&build)
        .map_err(|e| ApiError::InvalidBody(format!("serializing build: {e}")))?;
    let bom_json = serde_json::to_value(&evaluation)
        .map_err(|e| ApiError::Catalog(format!("serializing evaluation: {e}")))?;

    let record = store
        .create_saved_build(&NewSavedBuild {
            name: build_name,
            platform_sku,
            catalog_version,
            colorway: build.colorway,
            regulation_policy: build.regulation_policy,
            operational_role: build.operational_role,
            build_json,
            bom_json,
            total_msrp_cents: evaluation.total_msrp_cents,
            total_market_cents: evaluation.live_market_total_cents,
            savings_cents: evaluation.savings_vs_msrp_cents,
            direct_only_limited: evaluation.direct_only_limited,
            source_count,
        })
        .await
        .map_err(store_error)?;

    Ok((
        StatusCode::CREATED,
        Json(BuildV5WriteResponse {
            persisted: true,
            valid: true,
            id: Some(record.id),
            version: Some(record.version),
            name: Some(record.name),
            catalog_version: record.catalog_version,
            created_at: Some(record.created_at),
            updated_at: Some(record.updated_at),
            build: Some(build),
            evaluation,
        }),
    ))
}

/// `GET /api/v5/builds/{id}`
pub async fn get_build_v5(
    State(state): State<AppState>,
    PathParam(id): PathParam<Uuid>,
) -> Result<Json<BuildV5DetailResponse>, ApiError> {
    let store = require_store(&state)?;
    let record = store
        .get_saved_build(id)
        .await
        .map_err(store_error)?
        .ok_or(ApiError::UnknownBuild(id))?;

    let build: BuildTreeV5 = serde_json::from_value(record.build_json.clone()).map_err(|e| {
        ApiError::CorruptOrInvalidRecord {
            detail: format!("saved_build {id} build_json failed BuildTreeV5 parse: {e}"),
        }
    })?;

    let (live_quotes, _) = collect_live_quotes_for_build(Some(store), &build).await?;
    let evaluation = evaluate_build_v5(state.v5_catalog(), &build, &live_quotes);
    if !evaluation.valid {
        return Err(ApiError::CorruptOrInvalidRecord {
            detail: format!(
                "saved_build {id} no longer evaluates cleanly: {:?}",
                evaluation.errors
            ),
        });
    }

    Ok(Json(BuildV5DetailResponse {
        id: record.id,
        name: record.name,
        version: record.version,
        platform_sku: record.platform_sku,
        catalog_version: record.catalog_version,
        colorway: record.colorway,
        regulation_policy: record.regulation_policy,
        operational_role: record.operational_role,
        total_msrp_cents: record.total_msrp_cents,
        total_market_cents: record.total_market_cents,
        savings_cents: record.savings_cents,
        direct_only_limited: record.direct_only_limited,
        source_count: record.source_count,
        created_at: record.created_at,
        updated_at: record.updated_at,
        build,
        evaluation,
    }))
}

/// `PUT /api/v5/builds/{id}`
pub async fn update_build_v5(
    State(state): State<AppState>,
    PathParam(id): PathParam<Uuid>,
    Json(payload): Json<UpdateBuildV5Payload>,
) -> Result<Json<BuildV5WriteResponse>, ApiError> {
    let store = require_store(&state)?;
    let existing = store
        .get_saved_build(id)
        .await
        .map_err(store_error)?
        .ok_or(ApiError::UnknownBuild(id))?;

    let (expected_version, explicit_name, build) = payload.into_parts();
    if expected_version != existing.version {
        return Err(ApiError::VersionConflict {
            current_version: existing.version,
        });
    }
    validate_vendor_pins(&build.nodes)?;

    let (live_quotes, source_count) = collect_live_quotes_for_build(Some(store), &build).await?;
    let evaluation = evaluate_build_v5(state.v5_catalog(), &build, &live_quotes);

    if !evaluation.valid {
        return Ok(Json(BuildV5WriteResponse {
            persisted: false,
            valid: false,
            id: None,
            version: None,
            name: None,
            catalog_version: None,
            created_at: None,
            updated_at: None,
            build: None,
            evaluation,
        }));
    }

    let build_name = explicit_name
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| existing.name.clone());
    let platform_sku = resolve_platform_sku(&build, &evaluation)?;

    let build_json = serde_json::to_value(&build)
        .map_err(|e| ApiError::InvalidBody(format!("serializing build: {e}")))?;
    let bom_json = serde_json::to_value(&evaluation)
        .map_err(|e| ApiError::Catalog(format!("serializing evaluation: {e}")))?;

    let updated = store
        .update_saved_build(
            id,
            &UpdateSavedBuild {
                expected_version,
                name: build_name,
                platform_sku,
                catalog_version: existing.catalog_version,
                colorway: build.colorway,
                regulation_policy: build.regulation_policy,
                operational_role: build.operational_role,
                build_json,
                bom_json,
                total_msrp_cents: evaluation.total_msrp_cents,
                total_market_cents: evaluation.live_market_total_cents,
                savings_cents: evaluation.savings_vs_msrp_cents,
                direct_only_limited: evaluation.direct_only_limited,
                source_count,
            },
        )
        .await
        .map_err(store_error)?;

    Ok(Json(BuildV5WriteResponse {
        persisted: true,
        valid: true,
        id: Some(updated.id),
        version: Some(updated.version),
        name: Some(updated.name),
        catalog_version: updated.catalog_version,
        created_at: Some(updated.created_at),
        updated_at: Some(updated.updated_at),
        build: Some(build),
        evaluation,
    }))
}

/// `POST /api/v5/builds/export?format=md|csv`
pub async fn export_build_v5(
    State(state): State<AppState>,
    Query(params): Query<HashMap<String, String>>,
    Json(payload): Json<ExportBuildV5Payload>,
) -> Result<Response, ApiError> {
    let format = match params.get("format").map(|s| s.trim()) {
        None => ExportFormat::Markdown,
        Some(raw) => match raw.to_ascii_lowercase().as_str() {
            "md" | "markdown" => ExportFormat::Markdown,
            "csv" => ExportFormat::Csv,
            _ => {
                return Err(ApiError::InvalidParam {
                    param: "format".to_owned(),
                    value: raw.to_owned(),
                });
            }
        },
    };

    let (title, build) = match payload {
        ExportBuildV5Payload::ByBuildId { build_id, name } => {
            let store = require_store(&state)?;
            let record = store
                .get_saved_build(build_id)
                .await
                .map_err(store_error)?
                .ok_or(ApiError::UnknownBuild(build_id))?;
            let build: BuildTreeV5 =
                serde_json::from_value(record.build_json).map_err(|e| {
                    ApiError::CorruptOrInvalidRecord {
                        detail: format!(
                            "saved_build {build_id} build_json failed BuildTreeV5 parse: {e}"
                        ),
                    }
                })?;
            let title = name.unwrap_or(record.name);
            (Some(title), build)
        }
        ExportBuildV5Payload::Wrapped { name, build } => (name.or_else(|| build.name.clone()), build),
        ExportBuildV5Payload::Direct(build) => (build.name.clone(), build),
    };

    let (live_quotes, _) = collect_live_quotes_for_build(state.store().map(|s| s.as_ref()), &build).await?;
    validate_vendor_pins(&build.nodes)?;
    let evaluation = evaluate_build_v5(state.v5_catalog(), &build, &live_quotes);

    match format {
        ExportFormat::Markdown => {
            let body = export_bom_markdown_v5(&evaluation, title.as_deref());
            Ok((
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/markdown; charset=utf-8")],
                body,
            )
                .into_response())
        }
        ExportFormat::Csv => {
            let body = export_bom_csv_v5(&evaluation);
            Ok((
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/csv; charset=utf-8")],
                body,
            )
                .into_response())
        }
    }
}

/// Seed `vendor_allowlist` and `vendor_listings` from `crates/data-ingest/data/`
/// via the fail-closed Spec 05 CSV loader.
pub async fn seed_v5_vendors_from_ingest(store: &Store) -> Result<(), ApiError> {
    let validated = data_ingest::v5_loader::validate_catalog_metadata_only()
        .map_err(|e| ApiError::Catalog(format!("v5 ingest validation failed: {e}")))?;

    for v in &validated.vendors {
        let verified = v.verified_authorized.trim().eq_ignore_ascii_case("true");
        store
            .upsert_vendor_allowlist(&NewVendorAllowlist {
                vendor_id: v.vendor_id.clone(),
                display_name: v.display_name.clone(),
                base_url: v.base_url.clone(),
                shipping_note: v.shipping_note.clone(),
                region: v.region.clone(),
                verified_authorized: verified,
            })
            .await
            .map_err(store_error)?;
    }

    for l in &validated.listings {
        let source_rank: i64 = l.source_rank.trim().parse().map_err(|_| {
            ApiError::Catalog(format!("invalid source_rank `{}` in vendor_listings", l.source_rank))
        })?;
        let is_dtc_only = l.is_dtc_only.trim().eq_ignore_ascii_case("true");
        store
            .upsert_vendor_listing(&NewVendorListing {
                sku: l.sku.clone(),
                vendor_id: l.vendor_id.clone(),
                product_url: l.product_url.clone(),
                source_rank,
                is_dtc_only,
                active: true,
                notes: l.notes.clone(),
            })
            .await
            .map_err(store_error)?;
    }

    Ok(())
}

// --- helpers ---------------------------------------------------------------------------

fn parse_colorway(raw: &str) -> Result<Colorway, ApiError> {
    serde_json::from_value(serde_json::Value::String(raw.to_owned())).map_err(|_| {
        ApiError::InvalidParam {
            param: "colorway".to_owned(),
            value: raw.to_owned(),
        }
    })
}

fn is_known_sku(state: &AppState, sku: &str) -> bool {
    state.catalog().platform(sku).is_some()
        || state.catalog().component(sku).is_some()
        || state.catalog().adapter(sku).is_some()
        || state.v5_catalog().item(sku).is_some()
}

fn collect_skus_recursive(nodes: &[BuildNode], out: &mut BTreeSet<String>) {
    for node in nodes {
        if !node.sku_id.trim().is_empty() {
            out.insert(node.sku_id.clone());
        }
        collect_skus_recursive(&node.children, out);
    }
}

async fn collect_live_quotes_for_build(
    store: Option<&Store>,
    build: &BuildTreeV5,
) -> Result<(BTreeMap<String, Vec<VendorQuoteV5>>, i64), ApiError> {
    let mut map = BTreeMap::new();
    let Some(store) = store else {
        return Ok((map, 0));
    };

    let mut skus = BTreeSet::new();
    collect_skus_recursive(&build.nodes, &mut skus);

    let mut min_sources: Option<usize> = None;
    for sku in skus {
        let res = store
            .get_quotes_for_sku(&sku, build.colorway)
            .await
            .map_err(store_error)?;
        if !res.sources.is_empty() {
            min_sources = Some(min_sources.map_or(res.sources.len(), |m| m.min(res.sources.len())));
            let v5_quotes = res
                .sources
                .into_iter()
                .map(|q| VendorQuoteV5 {
                    vendor_id: q.vendor_id,
                    vendor_name: q.vendor_name,
                    price_cents: q.price_cents,
                    in_stock: q.in_stock,
                    shipping_cents: q.shipping_cents,
                    shipping_note: q.shipping_note,
                    stale: q.stale,
                    last_checked_at: q.last_checked_at,
                    product_url: q.product_url,
                })
                .collect();
            map.insert(sku, v5_quotes);
        }
    }

    let source_count = min_sources
        .unwrap_or(0)
        .min(MAX_SOURCES_PER_SKU) as i64;
    Ok((map, source_count))
}

fn resolve_build_name(
    explicit_name: Option<String>,
    build: &BuildTreeV5,
    eval: &BuildEvaluationV5,
) -> String {
    explicit_name
        .or_else(|| build.name.clone())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            eval.platform_sku
                .as_ref()
                .map(|sku| format!("Build ({sku})"))
                .unwrap_or_else(|| "Spec 05 Build".to_owned())
        })
}

fn resolve_platform_sku(
    build: &BuildTreeV5,
    eval: &BuildEvaluationV5,
) -> Result<String, ApiError> {
    eval.platform_sku
        .clone()
        .or_else(|| build.nodes.first().map(|n| n.sku_id.clone()))
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ApiError::InvalidBody("build contains no root platform_sku".to_owned()))
}

fn validate_vendor_pins(nodes: &[BuildNode]) -> Result<(), ApiError> {
    for node in nodes {
        if let VendorPin::Pinned(ref vendor_id) = node.vendor_pin {
            let trimmed = vendor_id.trim();
            let lower = trimmed.to_ascii_lowercase();
            if trimmed.is_empty()
                || is_unvetted_marketplace_host(&lower)
                || lower.contains("amazon")
                || lower.contains("ebay")
                || lower.contains("aliexpress")
                || lower.contains("temu")
                || lower.contains("walmart")
            {
                return Err(ApiError::Validation(format!(
                    "unvetted or empty vendor_pin `{vendor_id}` is rejected"
                )));
            }
        }
        validate_vendor_pins(&node.children)?;
    }
    Ok(())
}
