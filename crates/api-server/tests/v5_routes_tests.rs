//! Spec 05 API & offline mock-HTTP poller integration tests.
//!
//! Zero live internet calls: HTTP polling tests bind an ephemeral local
//! `axum` server on `127.0.0.1:0` and exercise `HyperHttpClient` over loopback.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::body::{Body, to_bytes};
use axum::extract::State as AxumState;
use axum::http::{HeaderMap, Request, StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::get as axum_get;
use axum::Router;
use core_engine::pricing::Colorway;
use core_engine::schema::v5::{
    BuildNode, BuildTreeV5, RigZone, SCHEMA_VERSION_V5, V5RegulationRule, VendorPin,
};
use serde_json::Value;
use store::{
    NewVendorAllowlist, NewVendorListing, NewVendorQuote, QuoteSourceType, Store, StoreError,
};
use tower::ServiceExt;

use api_server::poller::{HyperHttpClient, PollerConfig, PricePoller};
use api_server::v5::seed_v5_vendors_from_ingest;
use api_server::{AppState, build_router, load_catalog};

const JPC_V5: &str = "crye-jpc-2-0";
const KYWI_DOUBLE: &str = "esstac-kywi-556-double";

async fn persisted_app() -> (Router, Arc<Store>, tempfile::TempDir) {
    let catalog = load_catalog(None).expect("catalog bootstrap");
    let dir = tempfile::tempdir().expect("temp dir");
    let url = format!("sqlite://{}?mode=rwc", dir.path().join("v5-api.db").display());
    let store = Arc::new(Store::connect_and_migrate(&url).await.expect("connect + migrate"));
    store.ensure_seeded(&catalog).await.expect("seed");
    let app = build_router(AppState::with_store(catalog, store.clone()));
    (app, store, dir)
}

async fn send_raw(app: &Router, request: Request<Body>) -> (StatusCode, HeaderMap, Vec<u8>) {
    let response = app.clone().oneshot(request).await.expect("router call");
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = to_bytes(response.into_body(), usize::MAX)
        .await
        .expect("response body");
    (status, headers, bytes.to_vec())
}

async fn send_json(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let (status, _, bytes) = send_raw(app, request).await;
    let body = if bytes.is_empty() {
        Value::Null
    } else {
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()))
    };
    (status, body)
}

async fn get(app: &Router, uri: &str) -> (StatusCode, Value) {
    send_json(app, Request::builder().uri(uri).body(Body::empty()).unwrap()).await
}

async fn post_json(app: &Router, uri: &str, body: Value) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap();
    send_json(app, req).await
}

async fn put_json(app: &Router, uri: &str, body: Value) -> (StatusCode, Value) {
    let req = Request::builder()
        .method("PUT")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_vec(&body).unwrap()))
        .unwrap();
    send_json(app, req).await
}

fn valid_v5_build(pin_kywi: VendorPin) -> BuildTreeV5 {
    BuildTreeV5 {
        schema_version: SCHEMA_VERSION_V5,
        name: Some("Spec 05 Recce Carrier".to_owned()),
        colorway: Some(Colorway::Multicam),
        regulation_policy: None,
        operational_role: None,
        rules: vec![V5RegulationRule::RequireValidAdapterChains],
        nodes: vec![BuildNode {
            instance_id: "carrier-1".to_owned(),
            sku_id: JPC_V5.to_owned(),
            colorway: Some(Colorway::Multicam),
            rig_zone: RigZone::PlateCarrier,
            parent_instance_id: None,
            target_zone_empty: None,
            grid_anchor: None,
            field_expedient_override: false,
            override_transform: None,
            vendor_pin: VendorPin::AutoLowest,
            children: vec![BuildNode {
                instance_id: "pouch-1".to_owned(),
                sku_id: KYWI_DOUBLE.to_owned(),
                colorway: Some(Colorway::Multicam),
                rig_zone: RigZone::PlateCarrier,
                parent_instance_id: Some("carrier-1".to_owned()),
                target_zone_empty: Some("zone_front".to_owned()),
                grid_anchor: Some((0, 0)),
                field_expedient_override: false,
                override_transform: None,
                vendor_pin: pin_kywi,
                children: Vec::new(),
            }],
        }],
        port_links: Vec::new(),
    }
}

#[tokio::test]
async fn mock_http_poller_parses_shopify_and_json_ld_and_handles_500_stale_fallback() {
    let (app, store, _dir) = persisted_app().await;

    #[derive(Clone)]
    struct MockServerState {
        mode: Arc<AtomicUsize>,
    }

    async fn shopify_handler(
        AxumState(st): AxumState<MockServerState>,
        headers: HeaderMap,
    ) -> impl IntoResponse {
        match st.mode.load(Ordering::SeqCst) {
            0 => (
                StatusCode::OK,
                [
                    (header::CONTENT_TYPE, "application/json"),
                    (header::ETAG, "\"shop-v1\""),
                ],
                r#"{"product":{"variants":[{"id":1,"title":"MultiCam","price":"229.00","available":true}]}}"#,
            )
                .into_response(),
            1 => {
                assert_eq!(
                    headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()),
                    Some("\"shop-v1\"")
                );
                StatusCode::NOT_MODIFIED.into_response()
            }
            _ => (StatusCode::INTERNAL_SERVER_ERROR, "upstream 500").into_response(),
        }
    }

    async fn json_ld_handler(AxumState(st): AxumState<MockServerState>) -> impl IntoResponse {
        match st.mode.load(Ordering::SeqCst) {
            0 | 1 => (
                StatusCode::OK,
                [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
                r#"<html><head><script type="application/ld+json">{"@type":"Product","offers":{"@type":"Offer","price":"235.50","priceCurrency":"USD","availability":"https://schema.org/InStock"}}</script></head></html>"#,
            )
                .into_response(),
            _ => (StatusCode::TOO_MANY_REQUESTS, "rate limited").into_response(),
        }
    }

    let mock_state = MockServerState {
        mode: Arc::new(AtomicUsize::new(0)),
    };
    let mock_router = Router::new()
        .route("/products/jpc-2-0.json", axum_get(shopify_handler))
        .route("/jpc-2-0.html", axum_get(json_ld_handler))
        .with_state(mock_state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_handle = tokio::spawn(async move {
        axum::serve(listener, mock_router).await.unwrap();
    });

    let base_url = format!("http://{addr}");
    store
        .upsert_vendor_allowlist(&NewVendorAllowlist {
            vendor_id: "crye_mock_shopify".to_owned(),
            display_name: "Mock Shopify Dealer".to_owned(),
            base_url: base_url.clone(),
            shipping_note: Some("Free CONUS shipping over $150".to_owned()),
            region: "US".to_owned(),
            verified_authorized: true,
        })
        .await
        .unwrap();
    store
        .upsert_vendor_allowlist(&NewVendorAllowlist {
            vendor_id: "op_mock_jsonld".to_owned(),
            display_name: "Mock JSON-LD Dealer".to_owned(),
            base_url: base_url.clone(),
            shipping_note: Some("Flat $9.95 shipping".to_owned()),
            region: "US".to_owned(),
            verified_authorized: true,
        })
        .await
        .unwrap();

    store
        .upsert_vendor_listing(&NewVendorListing {
            sku: JPC_V5.to_owned(),
            vendor_id: "crye_mock_shopify".to_owned(),
            product_url: format!("{base_url}/products/jpc-2-0"),
            source_rank: 1,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();
    store
        .upsert_vendor_listing(&NewVendorListing {
            sku: JPC_V5.to_owned(),
            vendor_id: "op_mock_jsonld".to_owned(),
            product_url: format!("{base_url}/jpc-2-0.html"),
            source_rank: 2,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();

    let poller = PricePoller::new(
        store.clone(),
        HyperHttpClient,
        PollerConfig {
            min_domain_delay: Duration::from_millis(1),
            max_jitter: Duration::from_millis(0),
            ..PollerConfig::default()
        },
    );

    // Cycle 1: 200 OK for both Shopify .json and HTML JSON-LD.
    let c1 = poller.poll_all_once().await.unwrap();
    assert_eq!(c1.updated, 2);

    let (status, body) = get(&app, &format!("/api/v5/quotes?sku={JPC_V5}")).await;
    assert_eq!(status, StatusCode::OK, "body: {body:?}");
    assert_eq!(body["source_count"], 2);
    assert_eq!(body["direct_only_limited"], true);
    assert_eq!(body["stale"], false);
    assert_eq!(body["shipping_note"], "Free CONUS shipping over $150");
    let sources = body["sources"].as_array().unwrap();
    assert_eq!(sources[0]["vendor_id"], "crye_mock_shopify");
    assert_eq!(sources[0]["price_cents"], 22_900);
    assert_eq!(sources[0]["source_type"], "shopify_json");
    assert_eq!(sources[1]["vendor_id"], "op_mock_jsonld");
    assert_eq!(sources[1]["price_cents"], 23_550);
    assert_eq!(sources[1]["source_type"], "json_ld_offer");

    // Cycle 2: 304 Not Modified on Shopify + 200 on JSON-LD.
    mock_state.mode.store(1, Ordering::SeqCst);
    let c2 = poller.poll_all_once().await.unwrap();
    assert_eq!(c2.not_modified, 1);
    assert_eq!(c2.updated, 1);

    // Cycle 3: 500 and 429 failures -> last_good prices preserved, stale=true.
    mock_state.mode.store(2, Ordering::SeqCst);
    let c3 = poller.poll_all_once().await.unwrap();
    assert_eq!(c3.failed_stale, 2);

    let (status, body) = get(&app, &format!("/api/v5/quotes?sku={JPC_V5}")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["stale"], true);
    assert!(body["last_checked_at"].as_str().is_some());
    assert_eq!(body["sources"][0]["price_cents"], 22_900);
    assert_eq!(body["sources"][1]["price_cents"], 23_550);

    server_handle.abort();
}

#[tokio::test]
async fn quotes_endpoint_prioritizes_in_stock_oos_fallback_and_direct_only_flag() {
    let (app, store, _dir) = persisted_app().await;

    for (id, name, url) in [
        ("v1", "Vendor One", "https://v1.example.com"),
        ("v2", "Vendor Two", "https://v2.example.com"),
        ("v3", "Vendor Three", "https://v3.example.com"),
    ] {
        store
            .upsert_vendor_allowlist(&NewVendorAllowlist {
                vendor_id: id.to_owned(),
                display_name: name.to_owned(),
                base_url: url.to_owned(),
                shipping_note: Some(format!("{name} shipping")),
                region: "US".to_owned(),
                verified_authorized: true,
            })
            .await
            .unwrap();
    }

    // Two OOS sources for an item -> cheapest OOS comes first, direct_only_limited=true.
    let l1 = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "v1".to_owned(),
            product_url: "https://v1.example.com/kywi".to_owned(),
            source_rank: 1,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();
    let l2 = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "v2".to_owned(),
            product_url: "https://v2.example.com/kywi".to_owned(),
            source_rank: 2,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();

    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l1.id,
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "v1".to_owned(),
            price_cents: 5_500,
            currency: "USD".to_owned(),
            in_stock: false,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T01:00:00Z".to_owned(),
            source_type: QuoteSourceType::ManualSeed,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await
        .unwrap();
    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l2.id,
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "v2".to_owned(),
            price_cents: 4_900,
            currency: "USD".to_owned(),
            in_stock: false,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T01:00:00Z".to_owned(),
            source_type: QuoteSourceType::ManualSeed,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await
        .unwrap();

    let (status, body) = get(
        &app,
        &format!("/api/v5/quotes?sku={KYWI_DOUBLE}&colorway=multicam"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["direct_only_limited"], true);
    assert_eq!(body["all_out_of_stock"], true);
    assert_eq!(body["sources"][0]["vendor_id"], "v2");
    assert_eq!(body["sources"][0]["price_cents"], 4_900);

    // Add 3rd source (in_stock, pricier) -> prioritized over OOS and clears direct_only_limited.
    let l3 = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "v3".to_owned(),
            product_url: "https://v3.example.com/kywi".to_owned(),
            source_rank: 3,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();
    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l3.id,
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "v3".to_owned(),
            price_cents: 5_200,
            currency: "USD".to_owned(),
            in_stock: true,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T02:00:00Z".to_owned(),
            source_type: QuoteSourceType::ShopifyJson,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await
        .unwrap();

    let (status, body) = get(
        &app,
        &format!("/api/v5/quotes?sku={KYWI_DOUBLE}&colorway=multicam"),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["source_count"], 3);
    assert_eq!(body["direct_only_limited"], false);
    assert_eq!(body["all_out_of_stock"], false);
    assert_eq!(body["sources"][0]["vendor_id"], "v3");
    assert_eq!(body["sources"][0]["in_stock"], true);

    // Missing param / unknown SKU / invalid colorway.
    let (status, _) = get(&app, "/api/v5/quotes").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let (status, _) = get(&app, "/api/v5/quotes?sku=unknown-ghost-sku").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = get(&app, &format!("/api/v5/quotes?sku={KYWI_DOUBLE}&colorway=neon")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn builds_v5_crud_optimistic_locking_vendor_pin_and_export() {
    let (app, store, _dir) = persisted_app().await;

    // Seed two allowlisted vendors with different prices for KYWI_DOUBLE.
    for (id, name, url) in [
        ("esstac_direct", "Esstac Direct", "https://esstac.com"),
        ("skd_tactical", "SKD Tactical", "https://www.skdtac.com"),
    ] {
        store
            .upsert_vendor_allowlist(&NewVendorAllowlist {
                vendor_id: id.to_owned(),
                display_name: name.to_owned(),
                base_url: url.to_owned(),
                shipping_note: Some("Standard CONUS".to_owned()),
                region: "US".to_owned(),
                verified_authorized: true,
            })
            .await
            .unwrap();
    }
    let l_esstac = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "esstac_direct".to_owned(),
            product_url: "https://esstac.com/5-56-double-kywi-shorty".to_owned(),
            source_rank: 1,
            is_dtc_only: true,
            active: true,
            notes: None,
        })
        .await
        .unwrap();
    let l_skd = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "skd_tactical".to_owned(),
            product_url: "https://www.skdtac.com/esstac-kywi".to_owned(),
            source_rank: 2,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();
    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l_esstac.id,
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "esstac_direct".to_owned(),
            price_cents: 5_200,
            currency: "USD".to_owned(),
            in_stock: true,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T01:00:00Z".to_owned(),
            source_type: QuoteSourceType::ManualSeed,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await
        .unwrap();
    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l_skd.id,
            sku: KYWI_DOUBLE.to_owned(),
            vendor_id: "skd_tactical".to_owned(),
            price_cents: 4_800,
            currency: "USD".to_owned(),
            in_stock: true,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T01:00:00Z".to_owned(),
            source_type: QuoteSourceType::ShopifyJson,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await
        .unwrap();

    // POST /api/v5/builds with VendorPin::Pinned("esstac_direct") preserves override (5200 vs 4800).
    let pinned_build = valid_v5_build(VendorPin::Pinned("esstac_direct".to_owned()));
    let (status, created) = post_json(
        &app,
        "/api/v5/builds",
        serde_json::to_value(&pinned_build).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "body: {created:?}");
    assert_eq!(created["persisted"], true);
    assert_eq!(created["valid"], true);
    assert_eq!(created["version"], 1);
    let build_id = created["id"].as_str().unwrap().to_owned();

    let bom = created["evaluation"]["bom"].as_array().unwrap();
    let kywi_line = bom.iter().find(|l| l["sku_id"] == KYWI_DOUBLE).unwrap();
    assert_eq!(kywi_line["vendor_pin"]["pinned"], "esstac_direct");
    assert_eq!(kywi_line["resolved_vendor_id"], "esstac_direct");
    assert_eq!(kywi_line["live_unit_price_cents"], 5_200);
    assert_eq!(kywi_line["direct_only_limited"], true);

    // GET /api/v5/builds/{id} replays the saved build + live quotes.
    let (status, detail) = get(&app, &format!("/api/v5/builds/{build_id}")).await;
    assert_eq!(status, StatusCode::OK, "body: {detail:?}");
    assert_eq!(detail["version"], 1);
    assert_eq!(
        detail["build"]["nodes"][0]["children"][0]["vendor_pin"]["pinned"],
        "esstac_direct"
    );

    // PUT /api/v5/builds/{id} switches KYWI to AutoLowest (picks cheaper 4800 skd_tactical), v1 -> v2.
    let auto_build = valid_v5_build(VendorPin::AutoLowest);
    let (status, updated) = put_json(
        &app,
        &format!("/api/v5/builds/{build_id}"),
        serde_json::json!({
            "expected_version": 1,
            "name": "Spec 05 Recce Auto",
            "build": auto_build,
        }),
    )
    .await;
    assert_eq!(status, StatusCode::OK, "body: {updated:?}");
    assert_eq!(updated["persisted"], true);
    assert_eq!(updated["version"], 2);
    let bom2 = updated["evaluation"]["bom"].as_array().unwrap();
    let kywi2 = bom2.iter().find(|l| l["sku_id"] == KYWI_DOUBLE).unwrap();
    assert_eq!(kywi2["vendor_pin"], "auto_lowest");
    assert_eq!(kywi2["resolved_vendor_id"], "skd_tactical");
    assert_eq!(kywi2["live_unit_price_cents"], 4_800);

    // Stale expected_version=1 returns 409 Conflict.
    let (status, conflict) = put_json(
        &app,
        &format!("/api/v5/builds/{build_id}"),
        serde_json::json!({
            "expected_version": 1,
            "build": valid_v5_build(VendorPin::AutoLowest),
        }),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(conflict["error"], "version_conflict");
    assert_eq!(conflict["current_version"], 2);

    // Semantic invalid placement (unknown target_zone_empty) returns 200 with persisted=false.
    let mut invalid_build = valid_v5_build(VendorPin::AutoLowest);
    invalid_build.nodes[0].children[0].target_zone_empty = Some("nonexistent_zone".to_owned());
    let (status, invalid_resp) = post_json(
        &app,
        "/api/v5/builds",
        serde_json::to_value(&invalid_build).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(invalid_resp["persisted"], false);
    assert_eq!(invalid_resp["valid"], false);

    // Export Markdown & CSV by build_id.
    let md_req = Request::builder()
        .method("POST")
        .uri("/api/v5/builds/export?format=md")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_vec(&serde_json::json!({ "build_id": build_id })).unwrap(),
        ))
        .unwrap();
    let (status, headers, md_bytes) = send_raw(&app, md_req).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers[header::CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("text/markdown"));
    let md_text = String::from_utf8(md_bytes).unwrap();
    assert!(md_text.contains("Spec 05 Recce Auto"));
    assert!(md_text.contains("skd_tactical"));
    assert!(md_text.contains("$48.00"));

    let csv_req = Request::builder()
        .method("POST")
        .uri("/api/v5/builds/export?format=csv")
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_vec(&serde_json::json!({ "build_id": build_id })).unwrap(),
        ))
        .unwrap();
    let (status, headers, csv_bytes) = send_raw(&app, csv_req).await;
    assert_eq!(status, StatusCode::OK);
    assert!(headers[header::CONTENT_TYPE]
        .to_str()
        .unwrap()
        .starts_with("text/csv"));
    let csv_text = String::from_utf8(csv_bytes).unwrap();
    assert!(csv_text.contains("row_type,sku_id,name"));
    assert!(csv_text.contains("esstac-kywi-556-double"));
    assert!(csv_text.contains("skd_tactical"));

    // Unvetted marketplace vendor_pin is rejected fail-closed.
    let bad_pin_build = valid_v5_build(VendorPin::Pinned("amazon".to_owned()));
    let (status, bad_pin_resp) = post_json(
        &app,
        "/api/v5/builds",
        serde_json::to_value(&bad_pin_build).unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(bad_pin_resp["error"].as_str().unwrap().contains("amazon"));

    // Corrupt build_json fails closed (R2).
    sqlx::query("UPDATE saved_builds SET build_json = '{corrupt' WHERE id = ?")
        .bind(&build_id)
        .execute(store.pool())
        .await
        .unwrap();
    let (status, corrupt_resp) = get(&app, &format!("/api/v5/builds/{build_id}")).await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
    assert_eq!(corrupt_resp["error"], "corrupt_or_invalid_record");
}

#[tokio::test]
async fn seed_v5_vendors_from_ingest_populates_allowlist_and_listings_fail_closed() {
    let (_app, store, _dir) = persisted_app().await;
    seed_v5_vendors_from_ingest(&store)
        .await
        .expect("canonical CSV allowlist and listings seed cleanly");

    let vendors = store.list_vendor_allowlist().await.unwrap();
    assert!(vendors.len() >= 10);
    assert!(vendors.iter().all(|v| v.verified_authorized));

    let pollable = store.list_pollable_listings().await.unwrap();
    assert!(pollable.len() >= 15);
    assert!(pollable.iter().any(|p| p.listing.sku == "ferro-fcpc-v5"));

    // Reject CN/unvetted marketplace even in direct store API calls.
    let bad = store
        .upsert_vendor_allowlist(&NewVendorAllowlist {
            vendor_id: "bad_cn".to_owned(),
            display_name: "Bad CN".to_owned(),
            base_url: "https://example.com".to_owned(),
            shipping_note: None,
            region: "CHN".to_owned(),
            verified_authorized: true,
        })
        .await;
    assert!(matches!(bad, Err(StoreError::Validation(_))));

    let _unused: BTreeMap<String, String> = BTreeMap::new();
}
