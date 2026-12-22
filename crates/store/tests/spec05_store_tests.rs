//! Spec 05 store integration tests: allowlist/origin/marketplace gating,
//! vendor_listings constraints, vendor_quotes fail-safe retention & sorting,
//! direct_only_limited signaling, and saved_builds optimistic locking.

use core_engine::pricing::Colorway;
use store::{
    NewSavedBuild, NewVendorAllowlist, NewVendorListing, NewVendorQuote, QuoteSourceType, Store,
    StoreError, UpdateSavedBuild,
};

async fn fresh_store() -> (tempfile::TempDir, Store) {
    let dir = tempfile::tempdir().expect("temp dir");
    let url = format!("sqlite://{}?mode=rwc", dir.path().join("spec05.db").display());
    let store = Store::connect_and_migrate(&url).await.expect("connect + migrate");
    (dir, store)
}

fn sample_vendor(id: &str, name: &str, base_url: &str) -> NewVendorAllowlist {
    NewVendorAllowlist {
        vendor_id: id.to_owned(),
        display_name: name.to_owned(),
        base_url: base_url.to_owned(),
        shipping_note: Some("Free CONUS shipping over $150".to_owned()),
        region: "US".to_owned(),
        verified_authorized: true,
    }
}

#[tokio::test]
async fn allowlist_rejects_cn_origin_and_unvetted_marketplaces() {
    let (_dir, store) = fresh_store().await;

    for bad_region in ["CN", "CHN", "China", "cn-gd"] {
        let mut v = sample_vendor("bad_vendor", "Bad Vendor", "https://example.com");
        v.region = bad_region.to_owned();
        let err = store
            .upsert_vendor_allowlist(&v)
            .await
            .expect_err("CN origin must fail closed");
        assert!(matches!(err, StoreError::Validation(_)), "got {err:?}");
    }

    for bad_url in [
        "https://www.amazon.com/dp/B001",
        "https://smile.amazon.com/test",
        "https://www.ebay.com/itm/123",
        "https://www.aliexpress.com/item/1.html",
        "https://www.walmart.com/ip/1",
    ] {
        let v = sample_vendor("legit_id", "Marketplace", bad_url);
        let err = store
            .upsert_vendor_allowlist(&v)
            .await
            .expect_err("unvetted marketplace must fail closed");
        assert!(matches!(err, StoreError::Validation(_)), "got {err:?}");
    }

    let mut unverified = sample_vendor("unverified_vendor", "Unverified", "https://example.com");
    unverified.verified_authorized = false;
    assert!(matches!(
        store.upsert_vendor_allowlist(&unverified).await,
        Err(StoreError::VendorNotAllowlisted(_))
    ));
}

#[tokio::test]
async fn listings_enforce_allowlist_domain_match_and_max_four_sources() {
    let (_dir, store) = fresh_store().await;

    // Listing for unknown vendor fails closed.
    let err = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: "crye-jpc-2-0".to_owned(),
            vendor_id: "ghost_vendor".to_owned(),
            product_url: "https://example.com/jpc".to_owned(),
            source_rank: 1,
            is_dtc_only: true,
            active: true,
            notes: None,
        })
        .await
        .expect_err("unknown vendor must fail");
    assert!(matches!(err, StoreError::VendorNotAllowlisted(_)));

    // Seed 5 allowlisted vendors.
    for i in 1..=5 {
        let id = format!("vendor_{i}");
        let url = format!("https://vendor{i}.example.com");
        store
            .upsert_vendor_allowlist(&sample_vendor(&id, &format!("Vendor {i}"), &url))
            .await
            .expect("seed vendor");
    }

    // Domain mismatch is rejected even if vendor_id is allowlisted.
    let err = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: "crye-jpc-2-0".to_owned(),
            vendor_id: "vendor_1".to_owned(),
            product_url: "https://www.amazon.com/dp/B0123".to_owned(),
            source_rank: 1,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .expect_err("cross-domain / marketplace URL must fail");
    assert!(matches!(err, StoreError::Validation(_)));

    // 4 active listings succeed; 5th fails closed.
    for i in 1..=4 {
        store
            .upsert_vendor_listing(&NewVendorListing {
                sku: "crye-jpc-2-0".to_owned(),
                vendor_id: format!("vendor_{i}"),
                product_url: format!("https://vendor{i}.example.com/products/jpc-2-0"),
                source_rank: i,
                is_dtc_only: false,
                active: true,
                notes: None,
            })
            .await
            .expect("listing within 1..=4");
    }
    let err = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: "crye-jpc-2-0".to_owned(),
            vendor_id: "vendor_5".to_owned(),
            product_url: "https://vendor5.example.com/products/jpc-2-0".to_owned(),
            source_rank: 4,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .expect_err("5th active listing exceeds cap of 4");
    assert!(matches!(err, StoreError::Validation(_)));
}

#[tokio::test]
async fn quotes_prioritize_in_stock_fallback_oos_and_retain_stale_last_good() {
    let (_dir, store) = fresh_store().await;

    for (id, name, url) in [
        ("skd", "SKD Tactical", "https://www.skdtac.com"),
        ("opt", "OP Tactical", "https://www.optactical.com"),
        ("ferro", "Ferro Direct", "https://ferroconcepts.com"),
    ] {
        store
            .upsert_vendor_allowlist(&sample_vendor(id, name, url))
            .await
            .unwrap();
    }

    let l_skd = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: "ferro-fcpc-v5".to_owned(),
            vendor_id: "skd".to_owned(),
            product_url: "https://www.skdtac.com/fcpc-v5".to_owned(),
            source_rank: 1,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();
    let l_opt = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: "ferro-fcpc-v5".to_owned(),
            vendor_id: "opt".to_owned(),
            product_url: "https://www.optactical.com/fcpc-v5".to_owned(),
            source_rank: 2,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();

    // Reject non-USD currency fail-closed.
    let bad_currency = store
        .record_quote_success(&NewVendorQuote {
            listing_id: l_skd.id,
            sku: "ferro-fcpc-v5".to_owned(),
            vendor_id: "skd".to_owned(),
            price_cents: 24_900,
            currency: "EUR".to_owned(),
            in_stock: true,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T00:00:00Z".to_owned(),
            source_type: QuoteSourceType::ShopifyJson,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await;
    assert!(matches!(bad_currency, Err(StoreError::Validation(_))));

    // Seed 2 sources (<3 => direct_only_limited: true).
    // Cheaper source is OOS, pricier source is in_stock => in_stock wins first.
    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l_skd.id,
            sku: "ferro-fcpc-v5".to_owned(),
            vendor_id: "skd".to_owned(),
            price_cents: 23_500,
            currency: "USD".to_owned(),
            in_stock: false,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T01:00:00Z".to_owned(),
            source_type: QuoteSourceType::JsonLdOffer,
            raw_hash: None,
            etag: Some("\"etag-1\"".to_owned()),
            last_modified: None,
        })
        .await
        .unwrap();
    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l_opt.id,
            sku: "ferro-fcpc-v5".to_owned(),
            vendor_id: "opt".to_owned(),
            price_cents: 24_900,
            currency: "USD".to_owned(),
            in_stock: true,
            shipping_cents: Some(995),
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T01:05:00Z".to_owned(),
            source_type: QuoteSourceType::ShopifyJson,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await
        .unwrap();

    let q = store
        .get_quotes_for_sku("ferro-fcpc-v5", Some(Colorway::Multicam))
        .await
        .unwrap();
    assert_eq!(q.sources.len(), 2);
    assert!(q.direct_only_limited, "<3 allowlisted sources -> direct_only_limited");
    assert!(!q.all_out_of_stock);
    assert!(!q.stale);
    assert_eq!(q.sources[0].vendor_id, "opt");
    assert!(q.sources[0].in_stock);
    assert_eq!(q.sources[0].price_cents, 24_900);
    assert_eq!(q.sources[1].vendor_id, "skd");
    assert!(!q.sources[1].in_stock);

    // Poll failure on OPT retains last_good_price_cents (24_900) and marks stale = true.
    store
        .record_quote_failure(l_opt.id, "2026-12-22T02:00:00Z", "HTTP 429 Too Many Requests")
        .await
        .unwrap();
    let q_stale = store
        .get_quotes_for_sku("ferro-fcpc-v5", Some(Colorway::Multicam))
        .await
        .unwrap();
    assert!(q_stale.stale);
    assert_eq!(q_stale.sources[0].price_cents, 24_900);
    assert!(q_stale.sources[0].stale);
    assert_eq!(
        q_stale.sources[0].last_checked_at.as_deref(),
        Some("2026-12-22T02:00:00Z")
    );

    // 304 Not Modified clears stale while retaining price.
    store
        .record_quote_not_modified(l_opt.id, "2026-12-22T03:00:00Z", None, None)
        .await
        .unwrap();
    let q_fresh = store
        .get_quotes_for_sku("ferro-fcpc-v5", Some(Colorway::Multicam))
        .await
        .unwrap();
    assert!(!q_fresh.stale);
    assert_eq!(q_fresh.sources[0].price_cents, 24_900);

    // Adding a 3rd allowlisted source clears direct_only_limited.
    let l_ferro = store
        .upsert_vendor_listing(&NewVendorListing {
            sku: "ferro-fcpc-v5".to_owned(),
            vendor_id: "ferro".to_owned(),
            product_url: "https://ferroconcepts.com/products/fcpc-v5-base".to_owned(),
            source_rank: 3,
            is_dtc_only: false,
            active: true,
            notes: None,
        })
        .await
        .unwrap();
    store
        .record_quote_success(&NewVendorQuote {
            listing_id: l_ferro.id,
            sku: "ferro-fcpc-v5".to_owned(),
            vendor_id: "ferro".to_owned(),
            price_cents: 25_200,
            currency: "USD".to_owned(),
            in_stock: true,
            shipping_cents: None,
            colorway: Some(Colorway::Multicam),
            observed_at: "2026-12-22T03:10:00Z".to_owned(),
            source_type: QuoteSourceType::ShopifyJson,
            raw_hash: None,
            etag: None,
            last_modified: None,
        })
        .await
        .unwrap();
    let q3 = store
        .get_quotes_for_sku("ferro-fcpc-v5", Some(Colorway::Multicam))
        .await
        .unwrap();
    assert_eq!(q3.sources.len(), 3);
    assert!(!q3.direct_only_limited);
}

#[tokio::test]
async fn saved_builds_crud_and_optimistic_locking_409() {
    let (_dir, store) = fresh_store().await;

    let created = store
        .create_saved_build(&NewSavedBuild {
            name: "Recce FCPC".to_owned(),
            platform_sku: "ferro-fcpc-v5".to_owned(),
            catalog_version: Some(1),
            colorway: Some(Colorway::Multicam),
            regulation_policy: None,
            operational_role: None,
            build_json: serde_json::json!({ "platform": "ferro-fcpc-v5", "nodes": [] }),
            bom_json: serde_json::json!({ "lines": [] }),
            total_msrp_cents: 25_200,
            total_market_cents: Some(24_900),
            savings_cents: Some(300),
            direct_only_limited: true,
            source_count: 2,
        })
        .await
        .expect("create saved build");
    assert_eq!(created.version, 1);
    assert_eq!(created.total_msrp_cents, 25_200);
    assert_eq!(created.total_market_cents, Some(24_900));
    assert!(created.direct_only_limited);

    let fetched = store
        .get_saved_build(created.id)
        .await
        .expect("get saved build")
        .expect("exists");
    assert_eq!(fetched, created);

    // First update succeeds: version 1 -> 2.
    let updated = store
        .update_saved_build(
            created.id,
            &UpdateSavedBuild {
                expected_version: 1,
                name: "Recce FCPC v2".to_owned(),
                platform_sku: "ferro-fcpc-v5".to_owned(),
                catalog_version: Some(1),
                colorway: Some(Colorway::CoyoteBrown),
                regulation_policy: None,
                operational_role: None,
                build_json: serde_json::json!({ "platform": "ferro-fcpc-v5", "nodes": [1] }),
                bom_json: serde_json::json!({ "lines": [1] }),
                total_msrp_cents: 30_000,
                total_market_cents: Some(28_000),
                savings_cents: Some(2_000),
                direct_only_limited: false,
                source_count: 3,
            },
        )
        .await
        .expect("update version 1 -> 2");
    assert_eq!(updated.version, 2);
    assert_eq!(updated.name, "Recce FCPC v2");
    assert!(!updated.direct_only_limited);

    // Stale expected_version = 1 conflicts.
    let err = store
        .update_saved_build(
            created.id,
            &UpdateSavedBuild {
                expected_version: 1,
                name: "Stale".to_owned(),
                platform_sku: "ferro-fcpc-v5".to_owned(),
                catalog_version: Some(1),
                colorway: None,
                regulation_policy: None,
                operational_role: None,
                build_json: serde_json::json!({}),
                bom_json: serde_json::json!({}),
                total_msrp_cents: 100,
                total_market_cents: None,
                savings_cents: None,
                direct_only_limited: false,
                source_count: 0,
            },
        )
        .await
        .expect_err("stale version must conflict");
    assert!(matches!(err, StoreError::VersionConflict { current_version: 2 }));

    // Corrupt build_json fails closed on read.
    sqlx::query("UPDATE saved_builds SET build_json = '{bad' WHERE id = ?")
        .bind(created.id.to_string())
        .execute(store.pool())
        .await
        .unwrap();
    assert!(matches!(
        store.get_saved_build(created.id).await,
        Err(StoreError::CorruptOrInvalidRecord { .. })
    ));
}
