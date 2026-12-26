//! Pure, unit-tested price-quote parsers for allowlisted dealer feeds:
//! - Shopify `/products/<handle>.json` variant pricing (exact colorway/size match)
//! - HTML `<script type="application/ld+json">` Schema.org `Offer` blocks
//!
//! All monetary values are parsed into exact integer US cents (`i64`) without
//! floating-point arithmetic, and non-USD currencies fail closed.

use core_engine::pricing::Colorway;
use serde_json::Value;
use sha2::{Digest, Sha256};
use store::QuoteSourceType;
use thiserror::Error;
use url::Url;

/// Result of parsing a single allowlisted storefront payload.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedQuote {
    /// Unit price in integer US cents (`>= 0`).
    pub price_cents: i64,
    /// Always `"USD"`.
    pub currency: String,
    /// Reported stock status.
    pub in_stock: bool,
    /// Adapter that parsed the payload.
    pub source_type: QuoteSourceType,
    /// Matched variant or offer label, when present.
    pub matched_variant_title: Option<String>,
    /// Lowercase hex SHA-256 of the raw payload.
    pub raw_hash: String,
}

/// Fail-closed parser error modes.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ParseQuoteError {
    /// JSON syntax error.
    #[error("invalid JSON payload: {0}")]
    InvalidJson(String),
    /// Missing `product` or `variants` array in Shopify payload.
    #[error("missing product or variants in Shopify payload")]
    MissingShopifyProduct,
    /// No Shopify variant matched the requested colorway/size.
    #[error("no matching variant for colorway={colorway:?} size={size:?}")]
    VariantNotFound {
        /// Requested colorway.
        colorway: Option<Colorway>,
        /// Requested size.
        size: Option<String>,
    },
    /// No valid Schema.org USD `Offer` found in HTML JSON-LD blocks.
    #[error("no valid USD Schema.org Offer found in JSON-LD blocks")]
    NoValidOffer,
    /// Currency was missing or non-USD.
    #[error("unsupported or missing currency `{0}` (USD only)")]
    UnsupportedCurrency(String),
    /// Price string/number could not be parsed to integer US cents.
    #[error("invalid USD price `{0}`")]
    InvalidPrice(String),
    /// URL could not be mapped to a Shopify `.json` endpoint.
    #[error("invalid product URL `{0}`")]
    InvalidUrl(String),
}

/// Compute lowercase hex SHA-256 digest of `bytes`.
pub fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// Parse a USD decimal string (e.g. `"252.00"`, `"$1,249.50"`, `"199"`) into
/// exact integer cents (`i64`) without floating-point rounding.
pub fn parse_usd_cents_exact(raw: &str) -> Result<i64, ParseQuoteError> {
    let trimmed = raw.trim().trim_start_matches('$').trim();
    if trimmed.is_empty() || trimmed.starts_with('-') {
        return Err(ParseQuoteError::InvalidPrice(raw.to_owned()));
    }

    let clean: String = trimmed.chars().filter(|&c| c != ',').collect();
    if clean.is_empty() {
        return Err(ParseQuoteError::InvalidPrice(raw.to_owned()));
    }

    let mut parts = clean.split('.');
    let whole_str = parts.next().unwrap_or("");
    let frac_str = parts.next();
    if parts.next().is_some() {
        return Err(ParseQuoteError::InvalidPrice(raw.to_owned()));
    }

    let whole: i64 = if whole_str.is_empty() {
        if frac_str.is_some_and(|f| !f.is_empty()) {
            0
        } else {
            return Err(ParseQuoteError::InvalidPrice(raw.to_owned()));
        }
    } else {
        if !whole_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err(ParseQuoteError::InvalidPrice(raw.to_owned()));
        }
        whole_str
            .parse::<i64>()
            .map_err(|_| ParseQuoteError::InvalidPrice(raw.to_owned()))?
    };

    let cents: i64 = match frac_str {
        None => 0,
        Some("") => 0,
        Some(f) => {
            if !f.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ParseQuoteError::InvalidPrice(raw.to_owned()));
            }
            match f.len() {
                1 => {
                    let d = f
                        .parse::<i64>()
                        .map_err(|_| ParseQuoteError::InvalidPrice(raw.to_owned()))?;
                    d * 10
                }
                2 => f
                    .parse::<i64>()
                    .map_err(|_| ParseQuoteError::InvalidPrice(raw.to_owned()))?,
                _ => {
                    // Accept extra trailing zeros (e.g. "249.0000"), reject sub-cent precision.
                    if !f[2..].bytes().all(|b| b == b'0') {
                        return Err(ParseQuoteError::InvalidPrice(raw.to_owned()));
                    }
                    f[..2]
                        .parse::<i64>()
                        .map_err(|_| ParseQuoteError::InvalidPrice(raw.to_owned()))?
                }
            }
        }
    };

    whole
        .checked_mul(100)
        .and_then(|w| w.checked_add(cents))
        .ok_or_else(|| ParseQuoteError::InvalidPrice(raw.to_owned()))
}

/// Extract a USD price in integer cents from a JSON `Value` (string or JSON number).
fn value_to_usd_cents(val: &Value) -> Result<i64, ParseQuoteError> {
    match val {
        Value::String(s) => parse_usd_cents_exact(s),
        Value::Number(n) => parse_usd_cents_exact(&n.to_string()),
        _ => Err(ParseQuoteError::InvalidPrice(val.to_string())),
    }
}

/// Normalize a colorway/option token for exact canonical matching (case- and
/// separator-insensitive, e.g. `"Coyote Brown"` == `"coyote_brown"` == `"coyote-brown"`).
fn normalize_token(raw: &str) -> String {
    raw.chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

/// Known canonical aliases for each `Colorway` enum variant.
/// Intentionally strict so `"MultiCam Black"` does NOT match `Colorway::Multicam`.
fn colorway_aliases(colorway: Colorway) -> &'static [&'static str] {
    match colorway {
        Colorway::Multicam => &["multicam", "mc"],
        Colorway::CoyoteBrown => &["coyotebrown", "coyote", "cb"],
        Colorway::RangerGreen => &["rangergreen", "rg"],
        Colorway::WolfGrey => &["wolfgrey", "wolfgray", "wg"],
        Colorway::Black => &["black", "blk"],
        Colorway::WoodlandM81 => &["woodlandm81", "m81woodland", "m81", "woodland"],
    }
}

/// Return `true` if `token` matches `colorway` exactly under canonical token rules.
pub fn colorway_matches_token(colorway: Colorway, token: &str) -> bool {
    let norm = normalize_token(token);
    if norm.is_empty() {
        return false;
    }
    colorway_aliases(colorway).contains(&norm.as_str())
}

/// Detect whether `token` explicitly names *some* known colorway (used to reject
/// offers tagged with a conflicting colorway).
fn detect_known_colorway(token: &str) -> Option<Colorway> {
    let all = [
        Colorway::Multicam,
        Colorway::CoyoteBrown,
        Colorway::RangerGreen,
        Colorway::WolfGrey,
        Colorway::Black,
        Colorway::WoodlandM81,
    ];
    all.into_iter().find(|&cw| colorway_matches_token(cw, token))
}

fn size_matches_token(requested_size: &str, token: &str) -> bool {
    let req = normalize_token(requested_size);
    let tok = normalize_token(token);
    if req.is_empty() || tok.is_empty() {
        return false;
    }
    if req == tok {
        return true;
    }
    matches!(
        (req.as_str(), tok.as_str()),
        ("small", "s" | "sm")
            | ("medium", "m" | "md")
            | ("large", "l" | "lg")
            | ("xlarge", "xl" | "xlg")
    )
}

/// Build the Shopify `/products/<handle>.json` endpoint URL from a product URL.
pub fn shopify_json_url(product_url: &str) -> Result<String, ParseQuoteError> {
    let mut url =
        Url::parse(product_url.trim()).map_err(|_| ParseQuoteError::InvalidUrl(product_url.to_owned()))?;
    url.set_query(None);
    url.set_fragment(None);
    let path = url.path().trim_end_matches('/').to_owned();
    if path.ends_with(".json") {
        url.set_path(&path);
    } else {
        url.set_path(&format!("{path}.json"));
    }
    Ok(url.to_string())
}

/// Heuristic: whether a product URL looks like a Shopify `/products/<handle>` URL.
pub fn is_likely_shopify_product_url(product_url: &str) -> bool {
    if let Ok(url) = Url::parse(product_url.trim()) {
        let lower_path = url.path().to_ascii_lowercase();
        if lower_path.ends_with(".html") || lower_path.ends_with(".htm") {
            return false;
        }
        return lower_path.contains("/products/");
    }
    false
}

/// Parse a Shopify `/products/<handle>.json` (or `.js`) payload with exact
/// colorway and/or size variant matching.
pub fn parse_shopify_product_json(
    body: &str,
    colorway: Option<Colorway>,
    size: Option<&str>,
) -> Result<ParsedQuote, ParseQuoteError> {
    let root: Value =
        serde_json::from_str(body).map_err(|e| ParseQuoteError::InvalidJson(e.to_string()))?;

    let product = root.get("product").unwrap_or(&root);
    let variants = product
        .get("variants")
        .and_then(Value::as_array)
        .ok_or(ParseQuoteError::MissingShopifyProduct)?;

    if variants.is_empty() {
        return Err(ParseQuoteError::MissingShopifyProduct);
    }

    let mut candidates: Vec<(bool, i64, usize, Option<String>)> = Vec::new();
    for (idx, variant) in variants.iter().enumerate() {
        let mut tokens: Vec<String> = Vec::new();
        for key in ["option1", "option2", "option3"] {
            if let Some(s) = variant.get(key).and_then(Value::as_str) {
                tokens.push(s.to_owned());
            }
        }
        let title = variant.get("title").and_then(Value::as_str).map(str::to_owned);
        if let Some(ref t) = title {
            for part in t.split('/') {
                tokens.push(part.trim().to_owned());
            }
            tokens.push(t.clone());
        }

        if let Some(cw) = colorway {
            if !tokens.iter().any(|tok| colorway_matches_token(cw, tok)) {
                continue;
            }
        }
        if let Some(sz) = size {
            if !tokens.iter().any(|tok| size_matches_token(sz, tok)) {
                continue;
            }
        }

        let price_val = variant
            .get("price")
            .ok_or_else(|| ParseQuoteError::InvalidPrice("missing variant.price".to_owned()))?;
        let price_cents = value_to_usd_cents(price_val)?;

        let in_stock = if let Some(avail) = variant.get("available").and_then(Value::as_bool) {
            avail
        } else if let Some(qty) = variant.get("inventory_quantity").and_then(Value::as_i64) {
            let allow_backorder = variant
                .get("inventory_policy")
                .and_then(Value::as_str)
                .is_some_and(|p| p.eq_ignore_ascii_case("continue"));
            qty > 0 || allow_backorder
        } else {
            false
        };

        candidates.push((in_stock, price_cents, idx, title));
    }

    if candidates.is_empty() {
        return Err(ParseQuoteError::VariantNotFound {
            colorway,
            size: size.map(str::to_owned),
        });
    }

    // Prioritize in-stock, then lowest price, then original variant order.
    candidates.sort_by_key(|a| (!a.0, a.1, a.2));
    let (in_stock, price_cents, _, matched_variant_title) = candidates.remove(0);

    Ok(ParsedQuote {
        price_cents,
        currency: "USD".to_owned(),
        in_stock,
        source_type: QuoteSourceType::ShopifyJson,
        matched_variant_title,
        raw_hash: sha256_hex(body.as_bytes()),
    })
}

#[derive(Debug, Clone)]
struct CandidateOffer {
    colorway_exact: bool,
    in_stock: bool,
    price_cents: i64,
    order: usize,
    title: Option<String>,
}

/// Extract and parse `<script type="application/ld+json">` Schema.org `Offer`
/// blocks from an HTML document.
pub fn parse_json_ld_offers(
    html: &str,
    colorway: Option<Colorway>,
) -> Result<ParsedQuote, ParseQuoteError> {
    let blocks = extract_json_ld_blocks(html);
    if blocks.is_empty() {
        return Err(ParseQuoteError::NoValidOffer);
    }

    let mut offers = Vec::new();
    let mut seen_non_usd: Option<String> = None;

    for block in blocks {
        let Ok(val) = serde_json::from_str::<Value>(&block) else {
            continue;
        };
        collect_offers_from_value(
            &val,
            None,
            colorway,
            &mut offers,
            &mut seen_non_usd,
        );
    }

    if offers.is_empty() {
        if let Some(curr) = seen_non_usd {
            return Err(ParseQuoteError::UnsupportedCurrency(curr));
        }
        return Err(ParseQuoteError::NoValidOffer);
    }

    // Prefer exact colorway match, then in_stock, then lowest price_cents.
    offers.sort_by(|a, b| {
        (!a.colorway_exact, !a.in_stock, a.price_cents, a.order).cmp(&(
            !b.colorway_exact,
            !b.in_stock,
            b.price_cents,
            b.order,
        ))
    });
    let best = offers.remove(0);

    Ok(ParsedQuote {
        price_cents: best.price_cents,
        currency: "USD".to_owned(),
        in_stock: best.in_stock,
        source_type: QuoteSourceType::JsonLdOffer,
        matched_variant_title: best.title,
        raw_hash: sha256_hex(html.as_bytes()),
    })
}

/// Case-insensitive extractor for `<script ... type="application/ld+json" ...>...</script>`.
fn extract_json_ld_blocks(html: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let mut blocks = Vec::new();
    let mut cursor = 0;

    while let Some(rel_start) = lower[cursor..].find("<script") {
        let tag_start = cursor + rel_start;
        let Some(rel_tag_end) = lower[tag_start..].find('>') else {
            break;
        };
        let open_end = tag_start + rel_tag_end + 1;
        let open_tag_lower = &lower[tag_start..open_end];

        let Some(rel_close) = lower[open_end..].find("</script") else {
            break;
        };
        let close_start = open_end + rel_close;

        let is_json_ld = open_tag_lower.contains("application/ld+json");
        if is_json_ld {
            let content = html[open_end..close_start].trim();
            if !content.is_empty() {
                blocks.push(content.to_owned());
            }
        }
        cursor = close_start + "</script".len();
    }
    blocks
}

fn has_schema_type(obj: &serde_json::Map<String, Value>, target: &str) -> bool {
    match obj.get("@type") {
        Some(Value::String(s)) => type_matches(s, target),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(Value::as_str)
            .any(|s| type_matches(s, target)),
        _ => false,
    }
}

fn type_matches(raw: &str, target: &str) -> bool {
    let bare = raw.rsplit(['/', ':']).next().unwrap_or(raw);
    bare.eq_ignore_ascii_case(target)
}

fn collect_offers_from_value(
    val: &Value,
    inherited_color: Option<&str>,
    requested_colorway: Option<Colorway>,
    out: &mut Vec<CandidateOffer>,
    seen_non_usd: &mut Option<String>,
) {
    match val {
        Value::Array(items) => {
            for item in items {
                collect_offers_from_value(item, inherited_color, requested_colorway, out, seen_non_usd);
            }
        }
        Value::Object(map) => {
            if let Some(graph) = map.get("@graph") {
                collect_offers_from_value(graph, inherited_color, requested_colorway, out, seen_non_usd);
            }

            let local_color = map
                .get("color")
                .and_then(Value::as_str)
                .or(inherited_color);

            if has_schema_type(map, "Offer") || has_schema_type(map, "AggregateOffer") {
                try_push_offer(map, local_color, requested_colorway, out, seen_non_usd);
            }

            if let Some(offers_val) = map.get("offers") {
                collect_offers_from_value(
                    offers_val,
                    local_color,
                    requested_colorway,
                    out,
                    seen_non_usd,
                );
            }
            if let Some(variants_val) = map.get("hasVariant") {
                collect_offers_from_value(
                    variants_val,
                    local_color,
                    requested_colorway,
                    out,
                    seen_non_usd,
                );
            }
        }
        _ => {}
    }
}

fn try_push_offer(
    offer: &serde_json::Map<String, Value>,
    inherited_color: Option<&str>,
    requested_colorway: Option<Colorway>,
    out: &mut Vec<CandidateOffer>,
    seen_non_usd: &mut Option<String>,
) {
    // Nested AggregateOffer.offers are handled by the caller/recursion; if this
    // AggregateOffer has explicit nested `offers`, prefer those individual offers.
    if has_schema_type(offer, "AggregateOffer") && offer.contains_key("offers") {
        return;
    }

    let price_spec = offer.get("priceSpecification").and_then(Value::as_object);
    let currency = offer
        .get("priceCurrency")
        .and_then(Value::as_str)
        .or_else(|| price_spec.and_then(|ps| ps.get("priceCurrency")).and_then(Value::as_str));

    match currency {
        Some(curr) if curr.trim().eq_ignore_ascii_case("USD") => {}
        Some(other) => {
            *seen_non_usd = Some(other.trim().to_owned());
            return;
        }
        None => {
            *seen_non_usd = Some("missing".to_owned());
            return;
        }
    }

    let price_val = offer
        .get("price")
        .or_else(|| price_spec.and_then(|ps| ps.get("price")))
        .or_else(|| offer.get("lowPrice"));
    let Some(price_val) = price_val else {
        return;
    };
    let Ok(price_cents) = value_to_usd_cents(price_val) else {
        return;
    };

    let offer_color = offer
        .get("color")
        .and_then(Value::as_str)
        .or(inherited_color);
    let offer_name = offer.get("name").and_then(Value::as_str);

    let mut colorway_exact = false;
    if let Some(req_cw) = requested_colorway {
        let color_matches = offer_color.is_some_and(|c| colorway_matches_token(req_cw, c));
        let name_matches = offer_name.is_some_and(|n| {
            colorway_matches_token(req_cw, n)
                || n.split(['/', '-', '|'])
                    .any(|part| colorway_matches_token(req_cw, part))
        });

        if color_matches || name_matches {
            colorway_exact = true;
        } else if let Some(explicit) = offer_color {
            if let Some(other_cw) = detect_known_colorway(explicit) {
                if other_cw != req_cw {
                    return;
                }
            } else {
                // Unknown explicit color tag when a specific colorway was requested.
                return;
            }
        } else if let Some(name) = offer_name {
            let conflicting = name
                .split(['/', '-', '|'])
                .filter_map(detect_known_colorway)
                .any(|cw| cw != req_cw);
            if conflicting {
                return;
            }
        }
    }

    let in_stock = offer
        .get("availability")
        .and_then(Value::as_str)
        .is_some_and(schema_availability_in_stock);

    let title = offer_name
        .map(str::to_owned)
        .or_else(|| offer_color.map(str::to_owned));

    out.push(CandidateOffer {
        colorway_exact,
        in_stock,
        price_cents,
        order: out.len(),
        title,
    });
}

fn schema_availability_in_stock(raw: &str) -> bool {
    let bare = raw.rsplit(['/', ':']).next().unwrap_or(raw).trim();
    matches!(
        bare.to_ascii_lowercase().as_str(),
        "instock" | "onlineonly" | "limitedavailability" | "instoreonly"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_exact_usd_cents_without_floats() {
        assert_eq!(parse_usd_cents_exact("252.00").unwrap(), 25_200);
        assert_eq!(parse_usd_cents_exact("$1,249.50").unwrap(), 124_950);
        assert_eq!(parse_usd_cents_exact("199").unwrap(), 19_900);
        assert_eq!(parse_usd_cents_exact("19.9").unwrap(), 1_990);
        assert_eq!(parse_usd_cents_exact("24.9900").unwrap(), 2_499);
        assert!(parse_usd_cents_exact("-10.00").is_err());
        assert!(parse_usd_cents_exact("12.345").is_err());
        assert!(parse_usd_cents_exact("free").is_err());
    }

    #[test]
    fn shopify_json_matches_exact_colorway_and_size() {
        let json = r#"{
            "product": {
                "id": 1001,
                "title": "FCPC V5 Base",
                "variants": [
                    {
                        "id": 1,
                        "title": "MultiCam Black / Medium",
                        "option1": "MultiCam Black",
                        "option2": "Medium",
                        "price": "240.00",
                        "available": true
                    },
                    {
                        "id": 2,
                        "title": "MultiCam / Medium",
                        "option1": "MultiCam",
                        "option2": "Medium",
                        "price": "252.00",
                        "available": true
                    },
                    {
                        "id": 3,
                        "title": "MultiCam / Large",
                        "option1": "MultiCam",
                        "option2": "Large",
                        "price": "259.00",
                        "available": false
                    },
                    {
                        "id": 4,
                        "title": "Coyote Brown / Medium",
                        "option1": "Coyote Brown",
                        "option2": "Medium",
                        "price": "249.00",
                        "available": false
                    }
                ]
            }
        }"#;

        let mc_med = parse_shopify_product_json(json, Some(Colorway::Multicam), Some("Medium")).unwrap();
        assert_eq!(mc_med.price_cents, 25_200);
        assert!(mc_med.in_stock);
        assert_eq!(mc_med.source_type, QuoteSourceType::ShopifyJson);

        let mc_large = parse_shopify_product_json(json, Some(Colorway::Multicam), Some("Large")).unwrap();
        assert_eq!(mc_large.price_cents, 25_900);
        assert!(!mc_large.in_stock);

        let cb = parse_shopify_product_json(json, Some(Colorway::CoyoteBrown), None).unwrap();
        assert_eq!(cb.price_cents, 24_900);
        assert!(!cb.in_stock);

        // Missing colorway fails closed.
        let err = parse_shopify_product_json(json, Some(Colorway::RangerGreen), None).unwrap_err();
        assert!(matches!(err, ParseQuoteError::VariantNotFound { .. }));
    }

    #[test]
    fn json_ld_parses_schema_org_offers_and_rejects_non_usd() {
        let html = r#"
        <html>
          <head>
            <script type="application/ld+json">
            {
              "@context": "https://schema.org",
              "@graph": [
                {
                  "@type": "Product",
                  "name": "Mayflower APC",
                  "offers": [
                    {
                      "@type": "Offer",
                      "name": "Coyote Brown",
                      "price": "238.50",
                      "priceCurrency": "USD",
                      "availability": "https://schema.org/OutOfStock"
                    },
                    {
                      "@type": "Offer",
                      "name": "MultiCam",
                      "price": "248.00",
                      "priceCurrency": "USD",
                      "availability": "https://schema.org/InStock"
                    }
                  ]
                }
              ]
            }
            </script>
          </head>
        </html>"#;

        let mc = parse_json_ld_offers(html, Some(Colorway::Multicam)).unwrap();
        assert_eq!(mc.price_cents, 24_800);
        assert!(mc.in_stock);
        assert_eq!(mc.source_type, QuoteSourceType::JsonLdOffer);

        let cb = parse_json_ld_offers(html, Some(Colorway::CoyoteBrown)).unwrap();
        assert_eq!(cb.price_cents, 23_850);
        assert!(!cb.in_stock);

        let non_usd_html = r#"
        <script type="application/ld+json">
        {
          "@type": "Product",
          "offers": {
            "@type": "Offer",
            "price": "220.00",
            "priceCurrency": "EUR",
            "availability": "https://schema.org/InStock"
          }
        }
        </script>"#;
        let err = parse_json_ld_offers(non_usd_html, None).unwrap_err();
        assert!(matches!(err, ParseQuoteError::UnsupportedCurrency(ref c) if c == "EUR"));
    }
}
