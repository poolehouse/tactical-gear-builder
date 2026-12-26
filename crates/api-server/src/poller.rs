//! Polite background price poller for allowlisted dealer listings.
//!
//! Enforces:
//! - Allowlist-only, non-CN, non-marketplace URL validation before any network call.
//! - Configurable 12–24h scheduled interval with `>= 2s` per-domain rate limit
//!   plus randomized jitter.
//! - Conditional `If-None-Match` (`ETag`) and `If-Modified-Since` headers,
//!   handling `304 Not Modified` without mutating cached quotes.
//! - Fail-safe quote retention: HTTP 429/5xx, timeouts, or parse failures keep
//!   `last_good_price_cents` + `observed_at` intact and mark `stale = true`.

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;

use http::{HeaderMap, HeaderValue, Method, Request, StatusCode};
use http_body_util::{BodyExt, Empty};
use hyper::body::Bytes;
use hyper_util::rt::TokioIo;
use rand::Rng;
use store::{
    NewVendorQuote, PollableListing, Store, StoreError, normalized_host_port,
    validate_region_not_cn, validate_vetted_url,
};
use thiserror::Error;
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio::time::Instant;
use url::Url;

use crate::parsers::{
    ParseQuoteError, ParsedQuote, is_likely_shopify_product_url, parse_json_ld_offers,
    parse_shopify_product_json, shopify_json_url,
};

/// Minimum allowed background polling interval (12 hours).
pub const MIN_POLL_INTERVAL_SECS: u64 = 12 * 3600;
/// Maximum allowed background polling interval (24 hours).
pub const MAX_POLL_INTERVAL_SECS: u64 = 24 * 3600;
/// Minimum per-domain politeness delay (2 seconds).
pub const MIN_DOMAIN_DELAY_SECS: u64 = 2;

/// Configuration for the polite background price poller.
#[derive(Debug, Clone)]
pub struct PollerConfig {
    /// Interval between full poll cycles (clamped to 12–24h in [`Self::from_env`]).
    pub poll_interval: Duration,
    /// Minimum delay between consecutive requests to the same domain (`>= 2s` in prod).
    pub min_domain_delay: Duration,
    /// Maximum random jitter added on top of `min_domain_delay`.
    pub max_jitter: Duration,
    /// Per-request HTTP timeout.
    pub request_timeout: Duration,
    /// `User-Agent` header sent to allowlisted storefronts.
    pub user_agent: String,
}

impl Default for PollerConfig {
    fn default() -> Self {
        Self {
            poll_interval: Duration::from_secs(MIN_POLL_INTERVAL_SECS),
            min_domain_delay: Duration::from_secs(MIN_DOMAIN_DELAY_SECS),
            max_jitter: Duration::from_millis(500),
            request_timeout: Duration::from_secs(15),
            user_agent: "tactical-gear-builder-poller/0.1 (+allowlisted-only)".to_owned(),
        }
    }
}

impl PollerConfig {
    /// Read poller settings from environment variables (`PRICE_POLL_INTERVAL_SECS`),
    /// clamping the schedule to 12–24 hours and enforcing `>= 2s` per-domain delay.
    pub fn from_env() -> Self {
        let interval_secs = std::env::var("PRICE_POLL_INTERVAL_SECS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(MIN_POLL_INTERVAL_SECS)
            .clamp(MIN_POLL_INTERVAL_SECS, MAX_POLL_INTERVAL_SECS);
        Self {
            poll_interval: Duration::from_secs(interval_secs),
            ..Self::default()
        }
    }
}

/// Outbound HTTP GET specification passed to [`HttpClient`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpRequestSpec {
    /// Target URL.
    pub url: String,
    /// Optional `If-None-Match` value from the last cached response.
    pub if_none_match: Option<String>,
    /// Optional `If-Modified-Since` value from the last cached response.
    pub if_modified_since: Option<String>,
    /// `User-Agent` string.
    pub user_agent: String,
    /// Timeout for the request.
    pub timeout: Duration,
}

/// HTTP response captured by [`HttpClient`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpResponseData {
    /// Numeric HTTP status code.
    pub status: u16,
    /// `ETag` response header, if present.
    pub etag: Option<String>,
    /// `Last-Modified` response header, if present.
    pub last_modified: Option<String>,
    /// `Content-Type` response header, if present.
    pub content_type: Option<String>,
    /// UTF-8 response body.
    pub body: String,
}

/// Transport-layer failures during polling.
#[derive(Debug, Error)]
pub enum PollTransportError {
    /// URL parsing or host extraction failed.
    #[error("invalid URL: {0}")]
    InvalidUrl(String),
    /// URL scheme is unsupported by the configured transport.
    #[error("unsupported URL scheme `{0}`")]
    UnsupportedScheme(String),
    /// Network or HTTP protocol error.
    #[error("HTTP transport error: {0}")]
    Transport(String),
    /// Request exceeded `timeout`.
    #[error("HTTP request timed out")]
    Timeout,
}

/// Boxed future alias for [`HttpClient::get`].
pub type HttpGetFuture<'a> =
    Pin<Box<dyn Future<Output = Result<HttpResponseData, PollTransportError>> + Send + 'a>>;

/// Pluggable HTTP client abstraction so tests can exercise real local HTTP
/// servers or deterministic mocks with zero live internet calls.
pub trait HttpClient: Send + Sync {
    /// Issue an HTTP GET request with optional conditional cache headers.
    fn get<'a>(&'a self, req: HttpRequestSpec) -> HttpGetFuture<'a>;
}

/// Default HTTP/1.1 client backed by `hyper` and `tokio::net::TcpStream`.
#[derive(Debug, Default, Clone)]
pub struct HyperHttpClient;

impl HttpClient for HyperHttpClient {
    fn get<'a>(&'a self, req: HttpRequestSpec) -> HttpGetFuture<'a> {
        Box::pin(async move { hyper_get(req).await })
    }
}

async fn hyper_get(req: HttpRequestSpec) -> Result<HttpResponseData, PollTransportError> {
    let url = Url::parse(&req.url).map_err(|e| PollTransportError::InvalidUrl(e.to_string()))?;
    if url.scheme() != "http" {
        return Err(PollTransportError::UnsupportedScheme(
            url.scheme().to_owned(),
        ));
    }
    let host = url
        .host_str()
        .ok_or_else(|| PollTransportError::InvalidUrl("missing host".to_owned()))?
        .to_owned();
    let port = url.port_or_known_default().unwrap_or(80);
    let authority = if let Some(explicit_port) = url.port() {
        format!("{host}:{explicit_port}")
    } else {
        host.clone()
    };
    let path_and_query = match url.query() {
        Some(q) => format!("{}?{q}", url.path()),
        None => url.path().to_owned(),
    };

    let fut = async {
        let stream = TcpStream::connect((host.as_str(), port))
            .await
            .map_err(|e| PollTransportError::Transport(e.to_string()))?;
        let io = TokioIo::new(stream);
        let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
            .await
            .map_err(|e| PollTransportError::Transport(e.to_string()))?;
        tokio::spawn(async move {
            let _ = conn.await;
        });

        let mut builder = Request::builder()
            .method(Method::GET)
            .uri(path_and_query)
            .header("Host", authority)
            .header("User-Agent", &req.user_agent)
            .header("Accept", "application/json, text/html;q=0.9");
        if let Some(ref etag) = req.if_none_match {
            builder = builder.header("If-None-Match", etag);
        }
        if let Some(ref lm) = req.if_modified_since {
            builder = builder.header("If-Modified-Since", lm);
        }

        let http_req = builder
            .body(Empty::<Bytes>::new())
            .map_err(|e| PollTransportError::Transport(e.to_string()))?;
        let resp = sender
            .send_request(http_req)
            .await
            .map_err(|e| PollTransportError::Transport(e.to_string()))?;

        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let collected = resp
            .into_body()
            .collect()
            .await
            .map_err(|e| PollTransportError::Transport(e.to_string()))?;
        let body = String::from_utf8_lossy(&collected.to_bytes()).into_owned();

        Ok(HttpResponseData {
            status,
            etag: header_str(&headers, "etag"),
            last_modified: header_str(&headers, "last-modified"),
            content_type: header_str(&headers, "content-type"),
            body,
        })
    };

    tokio::time::timeout(req.timeout, fut)
        .await
        .map_err(|_| PollTransportError::Timeout)?
}

fn header_str(headers: &HeaderMap<HeaderValue>, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
}

/// Outcome of polling a single listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PollOutcome {
    /// New valid quote recorded in SQLite (`stale = false`).
    Updated {
        /// Listing id.
        listing_id: i64,
        /// Observed integer US cents.
        price_cents: i64,
        /// Stock status.
        in_stock: bool,
    },
    /// Server responded `304 Not Modified`; cached quote retained and marked fresh.
    NotModified {
        /// Listing id.
        listing_id: i64,
    },
    /// HTTP 429/5xx, transport error, or parse failure; retained last-good quote and marked `stale = true`.
    FailedRetainedStale {
        /// Listing id.
        listing_id: i64,
        /// Failure detail.
        error: String,
    },
}

/// Summary of one full poll cycle across active allowlisted listings.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PollCycleReport {
    /// Number of listings updated with fresh quotes.
    pub updated: usize,
    /// Number of listings validated via HTTP 304 Not Modified.
    pub not_modified: usize,
    /// Number of listings that failed and fell back to retained stale quotes.
    pub failed_stale: usize,
    /// Per-listing outcomes.
    pub outcomes: Vec<PollOutcome>,
}

/// Polite, allowlist-gated background price poller.
pub struct PricePoller<C: HttpClient> {
    store: Arc<Store>,
    client: C,
    config: PollerConfig,
    last_domain_request: Mutex<HashMap<String, Instant>>,
}

impl<C: HttpClient> PricePoller<C> {
    /// Construct a new poller over `store`, `client`, and `config`.
    pub fn new(store: Arc<Store>, client: C, config: PollerConfig) -> Self {
        Self {
            store,
            client,
            config,
            last_domain_request: Mutex::new(HashMap::new()),
        }
    }

    /// Run one full poll pass over every active allowlisted listing in `store`.
    pub async fn poll_all_once(&self) -> Result<PollCycleReport, StoreError> {
        let listings = self.store.list_pollable_listings().await?;
        let mut report = PollCycleReport::default();

        for item in listings {
            let outcome = self.poll_listing(&item).await?;
            match &outcome {
                PollOutcome::Updated { .. } => report.updated += 1,
                PollOutcome::NotModified { .. } => report.not_modified += 1,
                PollOutcome::FailedRetainedStale { .. } => report.failed_stale += 1,
            }
            report.outcomes.push(outcome);
        }

        Ok(report)
    }

    /// Poll a single allowlisted listing politely and persist the result fail-safely.
    pub async fn poll_listing(&self, item: &PollableListing) -> Result<PollOutcome, StoreError> {
        let checked_at = chrono::Utc::now().to_rfc3339();
        if let Err(err) = validate_pollable_item(item) {
            let msg = format!("allowlist check failed: {err}");
            self.store
                .record_quote_failure(item.listing.id, &checked_at, &msg)
                .await?;
            return Ok(PollOutcome::FailedRetainedStale {
                listing_id: item.listing.id,
                error: msg,
            });
        }

        let domain = match Url::parse(&item.listing.product_url)
            .ok()
            .and_then(|u| normalized_host_port(&u).ok())
        {
            Some(d) => d,
            None => {
                let msg = "invalid product_url domain".to_owned();
                self.store
                    .record_quote_failure(item.listing.id, &checked_at, &msg)
                    .await?;
                return Ok(PollOutcome::FailedRetainedStale {
                    listing_id: item.listing.id,
                    error: msg,
                });
            }
        };

        let result = self.fetch_and_parse(item, &domain).await;
        match result {
            Ok(FetchParseResult::NotModified { etag, last_modified }) => {
                self.store
                    .record_quote_not_modified(
                        item.listing.id,
                        &checked_at,
                        etag.as_deref(),
                        last_modified.as_deref(),
                    )
                    .await?;
                Ok(PollOutcome::NotModified {
                    listing_id: item.listing.id,
                })
            }
            Ok(FetchParseResult::Parsed {
                quote,
                etag,
                last_modified,
            }) => {
                self.store
                    .record_quote_success(&NewVendorQuote {
                        listing_id: item.listing.id,
                        sku: item.listing.sku.clone(),
                        vendor_id: item.listing.vendor_id.clone(),
                        price_cents: quote.price_cents,
                        currency: quote.currency,
                        in_stock: quote.in_stock,
                        shipping_cents: None,
                        colorway: None,
                        observed_at: checked_at.clone(),
                        source_type: quote.source_type,
                        raw_hash: Some(quote.raw_hash),
                        etag,
                        last_modified,
                    })
                    .await?;
                Ok(PollOutcome::Updated {
                    listing_id: item.listing.id,
                    price_cents: quote.price_cents,
                    in_stock: quote.in_stock,
                })
            }
            Err(err_msg) => {
                self.store
                    .record_quote_failure(item.listing.id, &checked_at, &err_msg)
                    .await?;
                Ok(PollOutcome::FailedRetainedStale {
                    listing_id: item.listing.id,
                    error: err_msg,
                })
            }
        }
    }

    async fn enforce_domain_delay(&self, domain: &str) {
        let jitter_ms = if self.config.max_jitter.is_zero() {
            0
        } else {
            let max_ms = self.config.max_jitter.as_millis().min(u128::from(u64::MAX)) as u64;
            rand::thread_rng().gen_range(0..=max_ms)
        };
        let required_gap = self.config.min_domain_delay + Duration::from_millis(jitter_ms);

        let sleep_dur = {
            let guard = self.last_domain_request.lock().await;
            if let Some(&last) = guard.get(domain) {
                let elapsed = Instant::now().saturating_duration_since(last);
                if elapsed < required_gap {
                    Some(required_gap - elapsed)
                } else {
                    None
                }
            } else {
                None
            }
        };

        if let Some(d) = sleep_dur {
            tokio::time::sleep(d).await;
        }

        let mut guard = self.last_domain_request.lock().await;
        guard.insert(domain.to_owned(), Instant::now());
    }

    async fn send_conditional_get(
        &self,
        url: &str,
        domain: &str,
        item: &PollableListing,
    ) -> Result<HttpResponseData, String> {
        self.enforce_domain_delay(domain).await;
        self.client
            .get(HttpRequestSpec {
                url: url.to_owned(),
                if_none_match: item.listing.etag.clone(),
                if_modified_since: item.listing.last_modified.clone(),
                user_agent: self.config.user_agent.clone(),
                timeout: self.config.request_timeout,
            })
            .await
            .map_err(|e| e.to_string())
    }

    async fn fetch_and_parse(
        &self,
        item: &PollableListing,
        domain: &str,
    ) -> Result<FetchParseResult, String> {
        let url = &item.listing.product_url;
        let try_shopify =
            url.trim_end().ends_with(".json") || is_likely_shopify_product_url(url);

        if try_shopify {
            let json_url = shopify_json_url(url).map_err(|e| e.to_string())?;
            let resp = self.send_conditional_get(&json_url, domain, item).await?;

            if resp.status == StatusCode::NOT_MODIFIED.as_u16() {
                return Ok(FetchParseResult::NotModified {
                    etag: resp.etag,
                    last_modified: resp.last_modified,
                });
            }
            if resp.status == StatusCode::TOO_MANY_REQUESTS.as_u16() || resp.status >= 500 {
                return Err(format!("HTTP {} from {json_url}", resp.status));
            }
            if resp.status == StatusCode::OK.as_u16() {
                match parse_shopify_product_json(&resp.body, None, None) {
                    Ok(quote) => {
                        return Ok(FetchParseResult::Parsed {
                            quote,
                            etag: resp.etag,
                            last_modified: resp.last_modified,
                        });
                    }
                    Err(ParseQuoteError::InvalidJson(_))
                        if resp.body.trim_start().starts_with('<') =>
                    {
                        // Storefront served HTML instead of JSON: try JSON-LD on same body.
                        let quote = parse_json_ld_offers(&resp.body, None)
                            .map_err(|e| e.to_string())?;
                        return Ok(FetchParseResult::Parsed {
                            quote,
                            etag: resp.etag,
                            last_modified: resp.last_modified,
                        });
                    }
                    Err(e) => return Err(e.to_string()),
                }
            }
            if resp.status != StatusCode::NOT_FOUND.as_u16() || url.trim_end().ends_with(".json") {
                return Err(format!("HTTP {} from {json_url}", resp.status));
            }
            // Fall through to HTML JSON-LD if `/products/<handle>.json` returned 404.
        }

        let resp = self.send_conditional_get(url, domain, item).await?;
        if resp.status == StatusCode::NOT_MODIFIED.as_u16() {
            return Ok(FetchParseResult::NotModified {
                etag: resp.etag,
                last_modified: resp.last_modified,
            });
        }
        if resp.status == StatusCode::TOO_MANY_REQUESTS.as_u16()
            || resp.status >= 500
            || resp.status != StatusCode::OK.as_u16()
        {
            return Err(format!("HTTP {} from {url}", resp.status));
        }

        let quote = parse_json_ld_offers(&resp.body, None).map_err(|e| e.to_string())?;
        Ok(FetchParseResult::Parsed {
            quote,
            etag: resp.etag,
            last_modified: resp.last_modified,
        })
    }
}

enum FetchParseResult {
    NotModified {
        etag: Option<String>,
        last_modified: Option<String>,
    },
    Parsed {
        quote: ParsedQuote,
        etag: Option<String>,
        last_modified: Option<String>,
    },
}

fn validate_pollable_item(item: &PollableListing) -> Result<(), StoreError> {
    if !item.vendor.verified_authorized {
        return Err(StoreError::VendorNotAllowlisted(
            item.vendor.vendor_id.clone(),
        ));
    }
    validate_region_not_cn(&item.vendor.region)?;
    let vendor_url = validate_vetted_url(&item.vendor.base_url)?;
    let product_url = validate_vetted_url(&item.listing.product_url)?;
    let expected = normalized_host_port(&vendor_url)?;
    let actual = normalized_host_port(&product_url)?;
    if expected != actual {
        return Err(StoreError::Validation(format!(
            "domain mismatch: `{actual}` != `{expected}`"
        )));
    }
    Ok(())
}

/// Spawn the polite background price poller loop on the `tokio` runtime.
pub fn spawn_price_poller(store: Arc<Store>, config: PollerConfig) -> tokio::task::JoinHandle<()> {
    let interval_dur = config.poll_interval;
    let poller = PricePoller::new(store, HyperHttpClient, config);
    tokio::spawn(async move {
        let mut ticker = tokio::time::interval(interval_dur);
        loop {
            ticker.tick().await;
            let _ = poller.poll_all_once().await;
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use store::{NewVendorAllowlist, NewVendorListing};

    type MockHandler =
        Box<dyn Fn(&HttpRequestSpec) -> Result<HttpResponseData, PollTransportError> + Send + Sync>;

    struct MockHttpClient {
        calls: AtomicUsize,
        last_if_none_match: Mutex<Option<String>>,
        handler: MockHandler,
    }

    impl MockHttpClient {
        fn new<F>(f: F) -> Self
        where
            F: Fn(&HttpRequestSpec) -> Result<HttpResponseData, PollTransportError>
                + Send
                + Sync
                + 'static,
        {
            Self {
                calls: AtomicUsize::new(0),
                last_if_none_match: Mutex::new(None),
                handler: Box::new(f),
            }
        }
    }

    impl HttpClient for MockHttpClient {
        fn get<'a>(&'a self, req: HttpRequestSpec) -> HttpGetFuture<'a> {
            Box::pin(async move {
                self.calls.fetch_add(1, Ordering::SeqCst);
                *self.last_if_none_match.lock().await = req.if_none_match.clone();
                (self.handler)(&req)
            })
        }
    }

    async fn setup_store() -> (tempfile::TempDir, Arc<Store>, i64) {
        let dir = tempfile::tempdir().unwrap();
        let url = format!("sqlite://{}?mode=rwc", dir.path().join("poll.db").display());
        let store = Arc::new(Store::connect_and_migrate(&url).await.unwrap());
        store
            .upsert_vendor_allowlist(&NewVendorAllowlist {
                vendor_id: "ferro_concepts_direct".to_owned(),
                display_name: "Ferro Concepts Direct".to_owned(),
                base_url: "http://mock-ferro.local".to_owned(),
                shipping_note: Some("Free CONUS shipping over $150".to_owned()),
                region: "US".to_owned(),
                verified_authorized: true,
            })
            .await
            .unwrap();
        let listing = store
            .upsert_vendor_listing(&NewVendorListing {
                sku: "ferro-fcpc-v5".to_owned(),
                vendor_id: "ferro_concepts_direct".to_owned(),
                product_url: "http://mock-ferro.local/products/fcpc-v5-base".to_owned(),
                source_rank: 1,
                is_dtc_only: true,
                active: true,
                notes: None,
            })
            .await
            .unwrap();
        (dir, store, listing.id)
    }

    #[tokio::test]
    async fn poller_uses_conditional_headers_and_retains_last_good_on_429() {
        let (_dir, store, _listing_id) = setup_store().await;
        let phase = Arc::new(AtomicUsize::new(0));
        let phase_clone = phase.clone();

        let client = MockHttpClient::new(move |req| {
            assert!(req.url.ends_with("/products/fcpc-v5-base.json"));
            match phase_clone.load(Ordering::SeqCst) {
                0 => Ok(HttpResponseData {
                    status: 200,
                    etag: Some("\"v1-etag\"".to_owned()),
                    last_modified: Some("Tue, 22 Dec 2026 00:00:00 GMT".to_owned()),
                    content_type: Some("application/json".to_owned()),
                    body: r#"{"product":{"variants":[{"id":1,"title":"MultiCam","price":"252.00","available":true}]}}"#.to_owned(),
                }),
                1 => {
                    assert_eq!(req.if_none_match.as_deref(), Some("\"v1-etag\""));
                    Ok(HttpResponseData {
                        status: 304,
                        etag: None,
                        last_modified: None,
                        content_type: None,
                        body: String::new(),
                    })
                }
                _ => Ok(HttpResponseData {
                    status: 429,
                    etag: None,
                    last_modified: None,
                    content_type: None,
                    body: "rate limited".to_owned(),
                }),
            }
        });

        let poller = PricePoller::new(
            store.clone(),
            client,
            PollerConfig {
                min_domain_delay: Duration::from_millis(1),
                max_jitter: Duration::from_millis(0),
                ..PollerConfig::default()
            },
        );

        // Phase 0: 200 OK -> quote cached.
        let r0 = poller.poll_all_once().await.unwrap();
        assert_eq!(r0.updated, 1);
        let q0 = store.get_quotes_for_sku("ferro-fcpc-v5", None).await.unwrap();
        assert_eq!(q0.sources[0].price_cents, 25_200);
        assert!(!q0.stale);

        // Phase 1: 304 Not Modified -> conditional header verified, quote preserved & fresh.
        phase.store(1, Ordering::SeqCst);
        let r1 = poller.poll_all_once().await.unwrap();
        assert_eq!(r1.not_modified, 1);
        let q1 = store.get_quotes_for_sku("ferro-fcpc-v5", None).await.unwrap();
        assert_eq!(q1.sources[0].price_cents, 25_200);
        assert!(!q1.stale);

        // Phase 2: 429 Too Many Requests -> last_good_price_cents retained, marked stale.
        phase.store(2, Ordering::SeqCst);
        let r2 = poller.poll_all_once().await.unwrap();
        assert_eq!(r2.failed_stale, 1);
        let q2 = store.get_quotes_for_sku("ferro-fcpc-v5", None).await.unwrap();
        assert!(q2.stale);
        assert_eq!(q2.sources[0].price_cents, 25_200);
        assert!(q2.sources[0].last_error.as_deref().unwrap().contains("429"));
    }

    #[tokio::test]
    async fn poller_enforces_at_least_two_second_per_domain_delay() {
        let (_dir, store, _) = setup_store().await;
        // Add a second SKU on the exact same domain.
        store
            .upsert_vendor_listing(&NewVendorListing {
                sku: "ferro-slickster".to_owned(),
                vendor_id: "ferro_concepts_direct".to_owned(),
                product_url: "http://mock-ferro.local/products/the-slickster".to_owned(),
                source_rank: 1,
                is_dtc_only: true,
                active: true,
                notes: None,
            })
            .await
            .unwrap();

        let default_cfg = PollerConfig::from_env();
        assert!(default_cfg.poll_interval >= Duration::from_secs(12 * 3600));
        assert!(default_cfg.poll_interval <= Duration::from_secs(24 * 3600));
        assert!(default_cfg.min_domain_delay >= Duration::from_secs(2));

        let client = MockHttpClient::new(|_| {
            Ok(HttpResponseData {
                status: 200,
                etag: None,
                last_modified: None,
                content_type: Some("application/json".to_owned()),
                body: r#"{"product":{"variants":[{"id":1,"title":"Default","price":"164.00","available":true}]}}"#.to_owned(),
            })
        });
        let poller = PricePoller::new(
            store,
            client,
            PollerConfig {
                min_domain_delay: Duration::from_secs(2),
                max_jitter: Duration::from_millis(50),
                ..PollerConfig::default()
            },
        );
        let start = Instant::now();
        let report = poller.poll_all_once().await.unwrap();
        let elapsed = start.elapsed();
        assert_eq!(report.updated, 2);
        assert!(
            elapsed >= Duration::from_secs(2),
            "expected >= 2s domain delay, elapsed {elapsed:?}"
        );
    }
}
