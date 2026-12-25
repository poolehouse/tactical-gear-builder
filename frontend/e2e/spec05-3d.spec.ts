/**
 * End-to-end Playwright test suite for Spec 05 3D Operator Configurator
 * (`frontend/e2e/spec05-3d.spec.ts`).
 *
 * Runnable via:
 *   node --experimental-strip-types e2e/spec05-3d.spec.ts
 *
 * Verifies all 6 Spec 05 Phase 4B scenarios against `vite preview` with:
 * - 0 console errors
 * - 0 uncaught page errors
 * - 0 failed `/models/*.glb` or `/basis/*` network requests
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let chromium: typeof import("playwright").chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  const require = createRequire("/home/swimmer/.hermes/hermes-agent/");
  ({ chromium } = require("playwright"));
}

interface QuoteSourceFixture {
  listing_id: number;
  sku: string;
  vendor_id: string;
  vendor_name: string;
  product_url: string;
  source_rank: number;
  is_dtc_only: boolean;
  price_cents: number;
  currency: string;
  in_stock: boolean;
  shipping_cents: number | null;
  shipping_note: string | null;
  colorway: string | null;
  source_type: string;
  observed_at: string;
  fetched_at: string;
  stale: boolean;
  last_checked_at: string | null;
  last_error: string | null;
}

interface QuotesResponseFixture {
  sku: string;
  colorway: string | null;
  sources: QuoteSourceFixture[];
  source_count: number;
  direct_only_limited: boolean;
  all_out_of_stock: boolean;
  stale: boolean;
  last_checked_at: string | null;
  shipping_note: string | null;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, "..");
const PORT = 4178;
const BASE = `http://localhost:${PORT}`;

const preview = spawn(
  "npx",
  ["vite", "preview", "--port", String(PORT), "--strictPort"],
  { cwd: FRONTEND_DIR, stdio: "pipe" }
);

const failures: string[] = [];
const assert = (name: string, ok: boolean, detail = "") => {
  const tag = ok ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures.push(`${name}${detail ? ` (${detail})` : ""}`);
};

function makeDeterministicQuotes(sku: string, colorway: string | null): QuotesResponseFixture {
  const ts = "2026-12-22T00:00:00Z";
  if (sku === "crye-jpc-2-0") {
    const sources: QuoteSourceFixture[] = [
      {
        listing_id: 101,
        sku,
        vendor_id: "op_tactical",
        vendor_name: "OP Tactical",
        product_url: "https://www.optactical.com/crye-jpc-2-0",
        source_rank: 1,
        is_dtc_only: false,
        price_cents: 21900,
        currency: "USD",
        in_stock: true,
        shipping_cents: 995,
        shipping_note: "Flat rate ground",
        colorway,
        source_type: "shopify_json",
        observed_at: ts,
        fetched_at: ts,
        stale: false,
        last_checked_at: ts,
        last_error: null,
      },
      {
        listing_id: 102,
        sku,
        vendor_id: "skd_tactical",
        vendor_name: "SKD Tactical",
        product_url: "https://www.skdtac.com/crye-jpc-2-0",
        source_rank: 2,
        is_dtc_only: false,
        price_cents: 22900,
        currency: "USD",
        in_stock: true,
        shipping_cents: 0,
        shipping_note: "Free over $150",
        colorway,
        source_type: "json_ld_offer",
        observed_at: ts,
        fetched_at: ts,
        stale: false,
        last_checked_at: ts,
        last_error: null,
      },
      {
        listing_id: 103,
        sku,
        vendor_id: "aotac",
        vendor_name: "AOTAC",
        product_url: "https://www.aotac.com/crye-jpc-2-0",
        source_rank: 3,
        is_dtc_only: false,
        price_cents: 23500,
        currency: "USD",
        in_stock: true,
        shipping_cents: 0,
        shipping_note: null,
        colorway,
        source_type: "manual_seed",
        observed_at: ts,
        fetched_at: ts,
        stale: false,
        last_checked_at: ts,
        last_error: null,
      },
      {
        listing_id: 104,
        sku,
        vendor_id: "crye_precision_direct",
        vendor_name: "Crye Precision Direct",
        product_url: "https://www.cryeprecision.com/jpc-2-0",
        source_rank: 4,
        is_dtc_only: true,
        price_cents: 24100,
        currency: "USD",
        in_stock: true,
        shipping_cents: 0,
        shipping_note: "Factory direct",
        colorway,
        source_type: "html_microdata",
        observed_at: ts,
        fetched_at: ts,
        stale: false,
        last_checked_at: ts,
        last_error: null,
      },
    ];
    return {
      sku,
      colorway,
      sources,
      source_count: sources.length,
      direct_only_limited: false,
      all_out_of_stock: false,
      stale: false,
      last_checked_at: ts,
      shipping_note: "Multi-vendor allowlisted feed",
    };
  }

  if (sku === "esstac-556-triple-kywi-placard") {
    const sources: QuoteSourceFixture[] = [
      {
        listing_id: 201,
        sku,
        vendor_id: "skd_tactical",
        vendor_name: "SKD Tactical",
        product_url: "https://www.skdtac.com/esstac-556-triple-kywi",
        source_rank: 1,
        is_dtc_only: false,
        price_cents: 6100,
        currency: "USD",
        in_stock: true,
        shipping_cents: 750,
        shipping_note: "USPS Ground",
        colorway,
        source_type: "shopify_json",
        observed_at: ts,
        fetched_at: ts,
        stale: false,
        last_checked_at: ts,
        last_error: null,
      },
      {
        listing_id: 202,
        sku,
        vendor_id: "esstac_direct",
        vendor_name: "Esstac Direct",
        product_url: "https://esstac.com/5-56-triple-kywi-shorty",
        source_rank: 2,
        is_dtc_only: true,
        price_cents: 6500,
        currency: "USD",
        in_stock: true,
        shipping_cents: 0,
        shipping_note: "Direct-Only DTC lead time 3-5 days",
        colorway,
        source_type: "shopify_json",
        observed_at: ts,
        fetched_at: ts,
        stale: false,
        last_checked_at: ts,
        last_error: null,
      },
    ];
    return {
      sku,
      colorway,
      sources,
      source_count: sources.length,
      direct_only_limited: true,
      all_out_of_stock: false,
      stale: false,
      last_checked_at: ts,
      shipping_note: "Limited distribution (<3 allowlisted sources)",
    };
  }

  // Default 1-source DTC-only quote for any other SKU
  const sources: QuoteSourceFixture[] = [
    {
      listing_id: 900,
      sku,
      vendor_id: "manufacturer_direct",
      vendor_name: "Manufacturer Direct",
      product_url: `https://example.mil/${sku}`,
      source_rank: 1,
      is_dtc_only: true,
      price_cents: 4500,
      currency: "USD",
      in_stock: true,
      shipping_cents: 0,
      shipping_note: "DTC only",
      colorway,
      source_type: "manual_seed",
      observed_at: ts,
      fetched_at: ts,
      stale: false,
      last_checked_at: ts,
      last_error: null,
    },
  ];
  return {
    sku,
    colorway,
    sources,
    source_count: 1,
    direct_only_limited: true,
    all_out_of_stock: false,
    stale: false,
    last_checked_at: ts,
    shipping_note: "DTC only",
  };
}

try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await fetch(BASE, { method: "HEAD" });
      up = res.ok;
    } catch {
      // wait for preview server
    }
  }
  if (!up) throw new Error("vite preview did not start");

  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_PATH ||
    (fs.existsSync("/usr/bin/google-chrome")
      ? "/usr/bin/google-chrome"
      : fs.existsSync("/usr/bin/chromium")
        ? "/usr/bin/chromium"
        : undefined);

  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ["--no-sandbox"],
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 960 },
    acceptDownloads: true,
  });
  const page = await context.newPage();

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedAssetRequests: string[] = [];
  const loadedGlbUrls: string[] = [];
  const quoteRequests: string[] = [];

  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => {
    pageErrors.push(String(err));
  });
  page.on("requestfailed", (req) => {
    const url = req.url();
    if (url.includes("/models/") || url.includes("/basis/")) {
      failedAssetRequests.push(`FAILED ${url}: ${req.failure()?.errorText ?? "unknown"}`);
    }
  });
  page.on("response", (res) => {
    const url = res.url();
    if (url.includes("/models/") && url.endsWith(".glb")) {
      if (res.status() === 200) {
        loadedGlbUrls.push(url);
      } else {
        failedAssetRequests.push(`HTTP ${res.status()} ${url}`);
      }
    } else if (url.includes("/models/") || url.includes("/basis/")) {
      if (res.status() >= 400) {
        failedAssetRequests.push(`HTTP ${res.status()} ${url}`);
      }
    }
  });

  await page.route("**/api/v5/quotes*", async (route) => {
    const reqUrl = new URL(route.request().url());
    const sku = reqUrl.searchParams.get("sku") ?? "";
    const colorway = reqUrl.searchParams.get("colorway");
    quoteRequests.push(sku);
    const payload = makeDeterministicQuotes(sku, colorway);
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify(payload),
    });
  });

  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForSelector(".picker-item", { timeout: 20000 });

  // =========================================================================
  // Scenario 1: 3D Boot & Real GLB Load
  // =========================================================================
  await page.click("button[role='tab']:has-text('3D Operator Configurator (Spec 05)')");
  await page.waitForSelector("[data-testid='viewport-3d'] canvas", { timeout: 15000 });

  // Wait until real GLB loading + bounds validation settle
  await page.waitForFunction(
    () => {
      const vp = document.querySelector("[data-testid='viewport-3d']");
      if (!vp) return false;
      const loaded = Number(vp.getAttribute("data-loaded-glbs") ?? "0");
      const bounds = vp.getAttribute("data-bounds-valid");
      return loaded > 0 && bounds === "true";
    },
    null,
    { timeout: 15000 }
  );

  const viewportEl = page.locator("[data-testid='viewport-3d']");
  const canvasBox = await viewportEl.locator("canvas").boundingBox();
  const viewportText = (await viewportEl.textContent()) ?? "";
  const dataBackend = await viewportEl.getAttribute("data-backend");
  const loadedGlbCount = Number((await viewportEl.getAttribute("data-loaded-glbs")) ?? "0");
  const boundsValid = await viewportEl.getAttribute("data-bounds-valid");

  assert(
    "scenario 1a: 3D viewport canvas mounts with WebGPU or WebGL2 Fallback",
    Boolean(
      canvasBox &&
        canvasBox.width > 100 &&
        canvasBox.height > 100 &&
        (viewportText.includes("WebGPU") ||
          viewportText.includes("WebGL2 Fallback") ||
          dataBackend === "WebGPU" ||
          dataBackend === "WebGL2 Fallback")
    ),
    `backend=${dataBackend ?? "n/a"}, canvas=${Math.round(canvasBox?.width ?? 0)}x${Math.round(canvasBox?.height ?? 0)}`
  );

  assert(
    "scenario 1b: real .glb assets load with HTTP 200 and non-zero bounds",
    loadedGlbUrls.length > 0 && loadedGlbCount > 0 && boundsValid === "true",
    `http200_glbs=${loadedGlbUrls.length}, data-loaded-glbs=${loadedGlbCount}, data-bounds-valid=${boundsValid}`
  );

  // Scenario 1c: 3D Instrumentation Suite active (CoG, Tri budget, CAD callouts, toggles)
  const instActive = await viewportEl.getAttribute("data-instrumentation");
  const instHudText = (await page.locator("[data-testid='viewport-instrumentation-hud']").textContent()) ?? "";
  const trisText = (await page.locator("[data-testid='hud-triangle-count']").textContent()) ?? "";
  const calloutCount = await page.locator("[data-testid='cad-callout-overlay'] [data-callout-kind]").count();
  const parsedTris = Number((trisText.match(/TRIS:\s*([\d,]+)/)?.[1] ?? "0").replace(/,/g, ""));

  assert(
    "scenario 1c: 3D instrumentation suite renders CoG telemetry, triangle counter, and projected CAD callouts",
    instActive === "active" &&
      instHudText.includes("CoG:") &&
      instHudText.includes("Calipers:") &&
      parsedTris > 100 &&
      calloutCount >= 2,
    `inst=${instActive}, tris=${parsedTris}, callouts=${calloutCount}, hud=${instHudText}`
  );

  // Scenario 1d: Toggle Operator Mannequin (Form), 3D Gizmo, and CAD Callouts cleanly
  for (const [btnTestId, attrName] of [
    ["toggle-operator-mannequin", "data-mannequin"],
    ["toggle-3d-gizmo", "data-gizmo"],
    ["toggle-cad-callouts", "data-callouts"],
  ] as const) {
    const toggleBtn = page.locator(`[data-testid='${btnTestId}']`);
    const before = await viewportEl.getAttribute(attrName);
    await toggleBtn.click();
    const afterOff = await viewportEl.getAttribute(attrName);
    await toggleBtn.click();
    const afterOn = await viewportEl.getAttribute(attrName);
    assert(
      `scenario 1d: ${btnTestId} toggles ${attrName} cleanly`,
      before === "on" && afterOff === "off" && afterOn === "on",
      `${before} -> ${afterOff} -> ${afterOn}`
    );
  }

  // =========================================================================
  // Scenario 2: Multi-Zone Rig Stack
  // =========================================================================
  await page.waitForSelector("[data-testid='zone-visibility-bar']", { timeout: 5000 });
  const zoneSpecs: { zone: string; label: string }[] = [
    { zone: "plate_carrier", label: "Plate Carrier" },
    { zone: "battle_belt", label: "Battle Belt" },
    { zone: "helmet", label: "Helmet" },
    { zone: "pack", label: "Pack" },
  ];

  for (const { zone, label } of zoneSpecs) {
    const btn = page.locator(`[data-testid='zone-toggle-${zone}']`);
    const initiallyVisible = (await btn.getAttribute("data-visible")) === "true";
    await btn.click();
    const afterHide = await btn.getAttribute("data-visible");
    const pressedAfterHide = await btn.getAttribute("aria-pressed");
    const zonesAttrHide = (await viewportEl.getAttribute("data-visible-zones")) ?? "";

    // Toggle back on
    await btn.click();
    const afterShow = await btn.getAttribute("data-visible");
    const pressedAfterShow = await btn.getAttribute("aria-pressed");
    const zonesAttrShow = (await viewportEl.getAttribute("data-visible-zones")) ?? "";

    assert(
      `scenario 2: Multi-Zone Rig Stack toggles ${label} (${zone}) visibility cleanly`,
      initiallyVisible &&
        afterHide === "false" &&
        pressedAfterHide === "false" &&
        !zonesAttrHide.split(",").includes(zone) &&
        afterShow === "true" &&
        pressedAfterShow === "true" &&
        zonesAttrShow.split(",").includes(zone),
      `visible-zones off=${zonesAttrHide} -> on=${zonesAttrShow}`
    );
  }

  // =========================================================================
  // Scenario 3: White-Phosphor IR Audit & NIR Wrap Flip
  // =========================================================================
  await page.click("button.v5-nir-btn");
  await page.waitForSelector("[data-testid='nir-audit-legend']", { timeout: 5000 });
  const nirAttr = await viewportEl.getAttribute("data-ir-audit");
  const irAzimuth = page.locator("[data-testid='ir-spotlight-azimuth']");
  if ((await irAzimuth.count()) > 0) {
    await irAzimuth.fill("45");
  }
  assert(
    "scenario 3a: White-Phosphor IR Audit toggles cleanly with legend, spotlight control, and zero shader errors",
    nirAttr === "on" && consoleErrors.length === 0,
    `data-ir-audit=${nirAttr}`
  );

  // Enable Require NIR (allow wrap)
  const nirRuleCheckbox = page.locator(
    "label.v5-rule-chip:has-text('Require NIR (allow wrap)') input[type='checkbox']"
  );
  if (!(await nirRuleCheckbox.isChecked())) {
    await nirRuleCheckbox.check();
  }

  // Select carrier-1 and zone_front, then place bare hsgi-taco-556 (RequiresWrap)
  await page.click(".slot-row:has(.slot-id:text-is('carrier-1'))");
  await page.click(".slot-row:has(.slot-id:text-is('zone_front'))");
  const tacoPlaceBtn = page
    .locator(".v5-catalog-row:has-text('HSGI Polymer TACO 5.56') button:has-text('Place on zone_front')")
    .first();
  await tacoPlaceBtn.click();

  const complianceTextBeforeWrap = (await page.textContent(".compliance")) ?? "";
  assert(
    "scenario 3b: bare RequiresWrap hsgi-taco-556 triggers NIR compliance violation",
    complianceTextBeforeWrap.includes("Non-compliant") &&
      complianceTextBeforeWrap.includes("hsgi-taco-556"),
    `compliance=${complianceTextBeforeWrap.slice(0, 140)}`
  );

  // hsgi-taco-556 becomes selected with zone_wrap active; attach beez-nir-wrap
  const wrapPlaceBtn = page
    .locator(".v5-catalog-row:has-text('Beez Combat Systems Predator NIR Wrap') button:has-text('Place on zone_wrap')")
    .first();
  await wrapPlaceBtn.click();

  const complianceTextAfterWrap = (await page.textContent(".compliance")) ?? "";
  assert(
    "scenario 3c: attaching beez-nir-wrap onto zone_wrap flips NIR compliance to passing",
    !complianceTextAfterWrap.includes("Non-compliant") &&
      complianceTextAfterWrap.includes("Compliant"),
    `compliance=${complianceTextAfterWrap.slice(0, 140)}`
  );

  // Turn IR Audit off before next scenario
  await page.click("button.v5-nir-btn");
  assert(
    "scenario 3d: toggling IR Audit off restores data-ir-audit=off",
    (await viewportEl.getAttribute("data-ir-audit")) === "off"
  );

  // =========================================================================
  // Scenario 4: Strict Snap, Adapter Chain & Override
  // =========================================================================
  // Ensure crye-jpc-2-0 (carrier-1) is selected and mount spiritus-lv119-back-panel onto port_zipper_rear
  await page.click(".slot-row:has(.slot-id:text-is('carrier-1'))");
  await page.click(".slot-row:has(.slot-id:text-is('port_zipper_rear'))");
  const lv119PlaceBtn = page
    .locator(".v5-catalog-row:has-text('Spiritus Systems LV-119 Zip-On Back Panel') button:has-text('Place on port_zipper_rear')")
    .first();
  await lv119PlaceBtn.click();

  const inspectorTextMismatch = (await page.textContent(".inspector")) ?? "";
  assert(
    "scenario 4a: direct mount of LV-119 back panel on Crye port_zipper_rear surfaces adapter suggestion chain",
    inspectorTextMismatch.includes("crye-zip8-to-pals-adapter") &&
      inspectorTextMismatch.includes("velcro-hook-to-lv119-zip-adapter"),
    `inspector=${inspectorTextMismatch.slice(0, 180)}`
  );

  await page.click("button.suggestion-chip:has-text('Apply Adapter Path')");
  const bomHeaderTextAfterAdapter = (await page.textContent("[aria-label='Spec 05 Bill of Materials and Diagnostics']")) ?? "";
  assert(
    "scenario 4b: one-click Apply Adapter Path resolves mismatch and makes build valid",
    bomHeaderTextAfterAdapter.includes("BUILD VALID") &&
      bomHeaderTextAfterAdapter.includes("crye-zip8-to-pals-adapter") &&
      bomHeaderTextAfterAdapter.includes("velcro-hook-to-lv119-zip-adapter")
  );

  // Test Field-Expedient Override permitting colliding PALS placement while failing Strict Berry SOP (Max 0 Overrides)
  // Select carrier-1 -> zone_front, place two suas-pack-bay (4x4 on 6x6 grid -> 2nd collides at (0,0))
  await page.click(".slot-row:has(.slot-id:text-is('carrier-1'))");
  await page.click(".slot-row:has(.slot-id:text-is('zone_front'))");
  const packBayBtn = page
    .locator(".v5-catalog-row:has-text('sUAS Tactical Internal Bay Pouch') button:has-text('Place on zone_front')")
    .first();
  await packBayBtn.click();
  // Select carrier-1 -> zone_front again so second pack-bay targets carrier-1.zone_front
  await page.click(".slot-row:has(.slot-id:text-is('carrier-1'))");
  await page.click(".slot-row:has(.slot-id:text-is('zone_front'))");
  await packBayBtn.click();

  const inspectorCollision = (await page.textContent(".inspector")) ?? "";
  assert(
    "scenario 4c: colliding 4x4 placement on 6x6 zone_front without override reports PALS COLLISION",
    inspectorCollision.includes("PALS COLLISION")
  );

  // Enable field_expedient_override on the colliding node
  await page
    .locator(".inspector label:has-text('field_expedient_override') input[type='checkbox']")
    .check();

  const inspectorOverride = (await page.textContent(".inspector")) ?? "";
  const complianceOverride = (await page.textContent(".compliance")) ?? "";
  const bomStripOverride =
    (await page.textContent("[aria-label='Spec 05 Bill of Materials and Diagnostics']")) ?? "";
  assert(
    "scenario 4d: Field-Expedient Override permits physical placement (BUILD VALID) while failing Max 0 Overrides",
    inspectorOverride.includes("OVERRIDE ACTIVE") &&
      bomStripOverride.includes("BUILD VALID") &&
      complianceOverride.includes("Non-compliant") &&
      complianceOverride.includes("Max Override Placements"),
    `override_compliance=${complianceOverride.slice(0, 140)}`
  );

  // Reset cleanly back to Strict Berry SOP for scenarios 5 & 6
  await page.locator(".v5-context-bar select.ctx-select").first().selectOption("strict-berry-sop");

  // =========================================================================
  // Scenario 5: 1–4 Vetted Vendor Price Drawer & Pinning
  // =========================================================================
  await page.click("button:has-text('Refresh Live Quotes')");
  await page.waitForFunction(
    () => {
      const el = document.querySelector("[aria-label='Spec 05 Bill of Materials and Diagnostics']");
      return el ? !el.textContent?.includes("Offline (MSRP)") : false;
    },
    null,
    { timeout: 10000 }
  );

  assert(
    "scenario 5a: Refresh Live Quotes fetches intercepted /api/v5/quotes* routes",
    quoteRequests.includes("crye-jpc-2-0") &&
      quoteRequests.includes("esstac-556-triple-kywi-placard"),
    `requested=${Array.from(new Set(quoteRequests)).join(",")}`
  );

  // Check 4-source sorting on crye-jpc-2-0 (not direct_only_limited)
  await page
    .locator(".bom-table tbody tr:has-text('crye-jpc-2-0') button:has-text('Vendors')")
    .click();
  await page.waitForSelector("[role='dialog']", { timeout: 5000 });
  const jpcDrawer = page.locator("[role='dialog']");
  const jpcPrices = await jpcDrawer.locator("ul li").evaluateAll((items) =>
    items.map((li) => {
      const text = li.textContent ?? "";
      const match = text.match(/\$(\d+\.\d{2})/);
      return match ? Math.round(Number(match[1]) * 100) : -1;
    })
  );
  const jpcSorted = [...jpcPrices].sort((a, b) => a - b);
  const jpcDirectBadgeCount = await jpcDrawer.locator("[data-testid='direct-only-badge']").count();
  assert(
    "scenario 5b-1: 4-source SKU (crye-jpc-2-0) lists 4 sources sorted lowest-to-highest without Direct-Only badge",
    jpcPrices.length === 4 &&
      JSON.stringify(jpcPrices) === JSON.stringify(jpcSorted) &&
      jpcDirectBadgeCount === 0,
    `prices_cents=${JSON.stringify(jpcPrices)}`
  );
  await jpcDrawer.locator("button[aria-label='Close vendor drawer']").click();

  // Open vendor drawer on esstac-556-triple-kywi-placard (2 sources -> direct_only_limited: true)
  await page
    .locator(".bom-table tbody tr:has-text('esstac-556-triple-kywi-placard') button:has-text('Vendors')")
    .click();
  await page.waitForSelector("[role='dialog']", { timeout: 5000 });

  const drawer = page.locator("[role='dialog']");
  const directBadgeText = (await drawer.locator("[data-testid='direct-only-badge']").textContent()) ?? "";
  const drawerPrices = await drawer.locator("ul li").evaluateAll((items) =>
    items.map((li) => {
      const text = li.textContent ?? "";
      const match = text.match(/\$(\d+\.\d{2})/);
      return match ? Math.round(Number(match[1]) * 100) : -1;
    })
  );
  const sortedPrices = [...drawerPrices].sort((a, b) => a - b);

  assert(
    "scenario 5b-2: VendorDrawer lists 1-4 sources sorted lowest-to-highest with Direct-Only / Limited Distribution badge",
    drawerPrices.length >= 1 &&
      drawerPrices.length <= 4 &&
      JSON.stringify(drawerPrices) === JSON.stringify(sortedPrices) &&
      directBadgeText.includes("Direct-Only / Limited Distribution"),
    `prices_cents=${JSON.stringify(drawerPrices)}, badge=${directBadgeText}`
  );

  // Capture Live Market Total & Savings vs MSRP before pinning alternate vendor
  const bomTotalsRow = page.locator(".bom-table tfoot tr.bom-totals");
  const beforeTotalsText = (await bomTotalsRow.textContent()) ?? "";

  // Pin the 2nd (higher-priced) vendor: Esstac Direct ($65.00 vs SKD $61.00)
  await drawer.locator("ul li:has-text('Esstac Direct') button:has-text('Pin Vendor')").click();
  await drawer.locator("button[aria-label='Close vendor drawer']").click();

  const afterPinBom =
    (await page.textContent("[aria-label='Spec 05 Bill of Materials and Diagnostics']")) ?? "";
  const afterTotalsText = (await bomTotalsRow.textContent()) ?? "";
  assert(
    "scenario 5c: pinning alternate vendor updates Live Market Total and savings delta",
    beforeTotalsText !== afterTotalsText && afterPinBom.includes("pinned(esstac_direct)"),
    `before=${beforeTotalsText.replace(/\s+/g, " ")} -> after=${afterTotalsText.replace(/\s+/g, " ")}`
  );

  // Check serialized BuildTreeV5 JSON persistence
  const buildJsonEl = page.locator("details[data-testid='build-json-v5']");
  const hasBuildJsonEl = (await buildJsonEl.count()) > 0;
  let parsedPinMatches = false;
  if (hasBuildJsonEl) {
    await buildJsonEl.locator("summary").click().catch(() => {});
    const rawJson = (await buildJsonEl.locator("pre").textContent()) ?? "{}";
    const parsed = JSON.parse(rawJson) as {
      nodes?: Array<{
        children?: Array<{ instance_id?: string; vendor_pin?: unknown }>;
      }>;
    };
    const placardNode = parsed.nodes?.[0]?.children?.find(
      (c) => c.instance_id === "placard-1"
    );
    parsedPinMatches =
      JSON.stringify(placardNode?.vendor_pin) === JSON.stringify({ pinned: "esstac_direct" });
  }
  assert(
    "scenario 5d: pinned vendor persists in serialized BuildTreeV5 JSON",
    hasBuildJsonEl && parsedPinMatches,
    hasBuildJsonEl ? `parsedPinMatches=${parsedPinMatches}` : "missing details[data-testid='build-json-v5']"
  );

  // =========================================================================
  // Scenario 6: Deterministic Exports (Markdown & CSV)
  // =========================================================================
  const [mdDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.click("button:has-text('Download .md')"),
  ]);
  const mdPath = await mdDownload.path();
  const mdContent = mdPath ? fs.readFileSync(mdPath, "utf8") : "";

  const [csvDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.click("button:has-text('Download .csv')"),
  ]);
  const csvPath = await csvDownload.path();
  const csvContent = csvPath ? fs.readFileSync(csvPath, "utf8") : "";

  // Also verify live preview toggles work cleanly
  await page.click("button:has-text('Preview MD')");
  const mdPreview = (await page.locator(".bom pre").textContent()) ?? "";
  await page.click("button:has-text('Preview CSV')");
  const csvPreview = (await page.locator(".bom pre").textContent()) ?? "";

  assert(
    "scenario 6a: Markdown export contains currency ($), weight (g), battery (Wh), and compliance diagnostics",
    mdContent.length > 100 &&
      mdContent.includes("$") &&
      mdContent.includes(" g") &&
      mdContent.includes("Wh") &&
      mdContent.includes("Compliance") &&
      mdContent === mdPreview,
    `len=${mdContent.length}`
  );

  assert(
    "scenario 6b: CSV export contains currency ($), weight/Wh telemetry, pinned vendor, and compliance summary",
    csvContent.length > 100 &&
      csvContent.includes("$") &&
      csvContent.includes("weight_grams") &&
      csvContent.includes("battery_wh") &&
      csvContent.includes("pinned:esstac_direct") &&
      csvContent.includes("compliant=") &&
      csvContent === csvPreview,
    `len=${csvContent.length}`
  );

  // =========================================================================
  // Global Invariants: 0 console errors, 0 page errors, 0 failed GLB/Basis reqs
  // =========================================================================
  assert(
    "global: zero console errors",
    consoleErrors.length === 0,
    consoleErrors.join("; ")
  );
  assert(
    "global: zero uncaught page errors",
    pageErrors.length === 0,
    pageErrors.join("; ")
  );
  assert(
    "global: zero failed /models/*.glb or /basis/* network requests",
    failedAssetRequests.length === 0,
    failedAssetRequests.join("; ")
  );

  await browser.close();
} catch (err) {
  failures.push(`exception: ${(err as Error)?.message ?? String(err)}`);
  console.error(err);
} finally {
  preview.kill("SIGTERM");
}

if (failures.length > 0) {
  console.error(`\n${failures.length} FAILURE(S):\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log("\nALL SPEC 05 3D PLAYWRIGHT E2E TESTS PASSED");
process.exit(0);
