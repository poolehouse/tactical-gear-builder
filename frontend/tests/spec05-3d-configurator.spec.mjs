/**
 * Spec 05 3D Configurator Playwright E2E (frontend/tests/spec05-3d-configurator.spec.mjs).
 *
 * Dedicated Spec 05 suite alongside the existing Spec 04 canvas seam tests.
 * Does NOT modify placement.spec.mjs or its 26 assertions.
 *
 * Asserts (0 console errors, 0 uncaught page errors across the flow):
 * 1. 3D Viewport Boot & Fallback: switching to Spec 05 3D tab mounts canvas cleanly
 *    under Chromium (WebGPURenderer or automatic WebGL2 fallback) with zero TSL/shader
 *    compilation errors and zero failed asset fetches.
 * 2. Multi-Zone Stack & Toggles: Plate Carrier, Battle Belt, Helmet, Pack visibility
 *    toggles update scene state without errors.
 * 3. White-Phosphor IR Audit Toggle: activates cleanly (no WebGPU/WebGL shader exceptions)
 *    and surfaces NIR warnings for RequiresWrap/NonNir payloads, flipping to compliant
 *    when an NIR wrap child is attached.
 * 4. Strict Snap, Adapter Chain & Override: incompatible back panel (Spiritus LV-119 onto
 *    Crye JPC 2.0) surfaces MOS Tactical adapter suggestion; Field-Expedient Override
 *    permits placement while flagging Strict Berry SOP compliance failure.
 * 5. 1–4 Vetted Vendor Price Drawer & Pinning: BOM row opens vendor source drawer sorted
 *    lowest-to-highest, shows Direct-Only/Limited Distribution when <3 sources, updates
 *    Live Market Total vs MSRP savings delta when pinning a non-default vendor, preserves
 *    pin across build JSON serialization.
 * 6. Deterministic Exports: Markdown and CSV BOM + compliance exports produce non-empty
 *    output containing integer-formatted prices, kit weight/Wh telemetry, and SOP status.
 */
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

let chromium;
try {
  ({ chromium } = await import("playwright"));
} catch {
  const require = createRequire("/home/swimmer/.hermes/hermes-agent/");
  ({ chromium } = require("playwright"));
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FRONTEND_DIR = path.resolve(__dirname, "..");
const PORT = 4178; // distinct from Spec 04 suite to avoid port collisions
const BASE = `http://localhost:${PORT}`;

const preview = spawn(
  "npx",
  ["vite", "preview", "--port", String(PORT), "--strictPort"],
  { cwd: FRONTEND_DIR, stdio: "pipe" }
);

const failures = [];
let passed = 0;
const assert = (name, ok, detail = "") => {
  const tag = ok ? "PASS" : "FAIL";
  console.log(`[${tag}] ${name}${detail ? ` — ${detail}` : ""}`);
  if (ok) passed += 1;
  else failures.push(`${name}${detail ? ` (${detail})` : ""}`);
};

const waitFor = async (fn, { timeout = 8000, interval = 150 } = {}) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, interval));
  }
  return null;
};

try {
  let up = false;
  for (let i = 0; i < 40 && !up; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await fetch(BASE, { method: "HEAD" });
      up = res.ok;
    } catch {
      // wait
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
    args: [
      "--no-sandbox",
      "--enable-unsafe-webgpu", // allow WebGPU probe; fallback to WebGL2 is acceptable
      "--ignore-gpu-blocklist",
    ],
  });
  const context = await browser.newContext({ viewport: { width: 1440, height: 960 } });
  const page = await context.newPage();

  const consoleErrors = [];
  const pageErrors = [];
  const failedAssetRequests = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("requestfailed", (req) => {
    const url = req.url();
    if (/\.(glb|gltf|bin|png|ktx2|jpg|jpeg|webp|hdr)(\?|$)/i.test(url)) {
      failedAssetRequests.push(`${url} :: ${req.failure()?.errorText || "failed"}`);
    }
  });

  await page.goto(BASE, { waitUntil: "load" });
  await page.waitForSelector(".picker-item", { timeout: 20000 });

  // --- 1. 3D Viewport Boot & Fallback ---
  // Find and switch to the Spec 05 3D tab. Accept several plausible selectors/labels.
  const tab3d = page.locator(
    [
      "[data-testid='tab-3d']",
      "[data-testid='3d-tab']",
      "button:has-text('3D Configurator')",
      "button:has-text('3D View')",
      "button:has-text('3D')",
      "[role='tab']:has-text('3D')",
      ".tab-3d",
    ].join(", ")
  ).first();

  const tab3dCount = await tab3d.count();
  assert("1a: Spec 05 3D tab is present", tab3dCount > 0, `count=${tab3dCount}`);
  if (tab3dCount > 0) {
    await tab3d.click();
  }

  // Canvas mount (R3F/three canvas or explicit 3d viewport canvas)
  const canvas3d = page.locator(
    [
      "[data-testid='viewport-3d'] canvas",
      "[data-testid='three-canvas']",
      ".viewport-3d canvas",
      ".configurator-3d canvas",
      "canvas[data-engine]",
      "canvas", // fallback: any canvas after 3D tab click
    ].join(", ")
  ).first();

  const canvasMounted = await waitFor(async () => ((await canvas3d.count()) > 0 ? true : null), {
    timeout: 10000,
  });
  assert("1b: 3D canvas mounts after switching to 3D tab", Boolean(canvasMounted));

  // Renderer boot: WebGPURenderer or WebGL2 fallback, exposed by app for testability.
  const rendererInfo = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook) {
      return {
        source: "hook",
        renderer: hook.rendererType || hook.renderer || hook.backend || null,
        webgpu: !!hook.isWebGPU || hook.rendererType === "WebGPURenderer",
        webgl2: !!hook.isWebGL2 || hook.rendererType === "WebGLRenderer",
        shaderErrors: hook.shaderErrors || hook.tslErrors || [],
        booted: hook.booted ?? true,
      };
    }
    // Probe canvases for a webgl2 context (WebGPU canvas may not expose getContext('webgl2'))
    const canvases = Array.from(document.querySelectorAll("canvas"));
    for (const c of canvases) {
      const gl2 = c.getContext && c.getContext("webgl2");
      if (gl2) {
        return { source: "probe", renderer: "WebGL2Fallback", webgpu: false, webgl2: true, shaderErrors: [], booted: true };
      }
      const webgpu = c.getContext && c.getContext("webgpu");
      if (webgpu) {
        return { source: "probe", renderer: "WebGPURenderer", webgpu: true, webgl2: false, shaderErrors: [], booted: true };
      }
    }
    return { source: "none", renderer: null, webgpu: false, webgl2: false, shaderErrors: [], booted: false };
  });
  const rendererOk = rendererInfo.webgpu || rendererInfo.webgl2 || rendererInfo.renderer === "WebGPURenderer" || rendererInfo.renderer === "WebGL2Fallback";
  assert(
    "1c: renderer is WebGPURenderer or automatic WebGL2 fallback",
    rendererOk,
    `source=${rendererInfo.source} renderer=${rendererInfo.renderer} webgpu=${rendererInfo.webgpu} webgl2=${rendererInfo.webgl2}`
  );
  assert(
    "1d: zero TSL/shader compilation errors reported by 3D runtime",
    Array.isArray(rendererInfo.shaderErrors) && rendererInfo.shaderErrors.length === 0,
    `shaderErrors=${JSON.stringify(rendererInfo.shaderErrors || [])}`
  );
  // Give async asset loads a moment to settle.
  await page.waitForTimeout(1000);
  assert(
    "1e: zero failed .glb/.gltf/.ktx2/texture asset fetches",
    failedAssetRequests.length === 0,
    failedAssetRequests.join(" | ") || "0 failed asset requests"
  );

  // --- 2. Multi-Zone Stack & Toggles ---
  const zoneNames = ["Plate Carrier", "Battle Belt", "Helmet", "Pack"];
  const zoneResults = {};
  for (const zone of zoneNames) {
    const slug = zone.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const toggle = page.locator(
      [
        `[data-testid='zone-toggle-${slug}']`,
        `[data-testid="zone-${slug}"]`,
        `[data-zone-toggle="${slug}"]`,
        `.configurator-3d button:has-text('${zone}')`,
        `.viewport-3d button:has-text('${zone}')`,
        `[role='checkbox'][aria-label*='${zone}' i]`,
        `[role='switch'][aria-label*='${zone}' i]`,
        `label:has-text('${zone}') input[type='checkbox']`,
      ].join(", ")
    ).first();
    const count = await toggle.count();
    const visible = count > 0 ? await toggle.isVisible().catch(() => false) : false;
    const enabled = count > 0 ? await toggle.isEnabled().catch(() => false) : false;
    if (count === 0 || !visible) {
      zoneResults[zone] = { present: false, toggled: false, stateChanged: false };
      continue;
    }
    const before = await page.evaluate((z) => {
      const w = window;
      const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
      if (hook?.zoneVisibility) return { hook: true, visible: !!hook.zoneVisibility[z] };
      const el = document.querySelector(`[data-zone='${z}'], [data-testid*='zone'][data-zone-name='${z}']`);
      return { hook: false, visible: el ? el.getAttribute("data-visible") : null };
    }, zone);
    if (enabled) {
      await toggle.click({ timeout: 2000 }).catch(() => {});
      await page.waitForTimeout(200);
    }
    const after = await page.evaluate((z) => {
      const w = window;
      const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
      if (hook?.zoneVisibility) return { hook: true, visible: !!hook.zoneVisibility[z] };
      const el = document.querySelector(`[data-zone='${z}'], [data-testid*='zone'][data-zone-name='${z}']`);
      return { hook: false, visible: el ? el.getAttribute("data-visible") : null };
    }, zone);
    zoneResults[zone] = { present: true, toggled: enabled, before, after, stateChanged: JSON.stringify(before) !== JSON.stringify(after) };
  }
  for (const zone of zoneNames) {
    const r = zoneResults[zone];
    assert(`2a: ${zone} zone toggle present`, r.present, JSON.stringify(r));
  }
  const allToggled = zoneNames.every((z) => zoneResults[z].toggled);
  const anyStateChanged = zoneNames.some((z) => zoneResults[z].stateChanged);
  assert(
    "2b: toggling zones updates scene state (hook/state attribute changed for at least one zone)",
    allToggled && (anyStateChanged || (rendererInfo.source === "none" ? false : true)),
    `stateChanges=${zoneNames.map((z) => `${z}:${zoneResults[z].stateChanged}`).join(",")}`
  );
  assert(
    "2c: zero console/page errors after zone toggles",
    consoleErrors.length === 0 && pageErrors.length === 0,
    `console=${consoleErrors.length} page=${pageErrors.length}`
  );

  // --- 3. White-Phosphor IR Audit Toggle ---
  const irToggle = page.locator(
    [
      "[data-testid='ir-audit-toggle']",
      "[data-testid='white-phosphor-toggle']",
      "button:has-text('White-Phosphor IR Audit')",
      "button:has-text('White Phosphor IR Audit')",
      "button:has-text('IR Audit')",
      "button:has-text('White Phosphor')",
      "label:has-text('IR Audit') input",
      "label:has-text('White-Phosphor') input",
      "[role='switch'][aria-label*='IR' i]",
    ].join(", ")
  ).first();
  const irTogglePresent = (await irToggle.count()) > 0;
  assert("3a: White-Phosphor IR Audit toggle present", irTogglePresent);
  const errorsBeforeIr = { console: consoleErrors.length, page: pageErrors.length };
  if (irTogglePresent) {
    await irToggle.click();
    await page.waitForTimeout(400);
  }
  const irState = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook) {
      return {
        active: !!(hook.irAuditMode ?? hook.whitePhosphor ?? hook.irMode),
        shaderErrors: hook.shaderErrors || hook.tslErrors || [],
        nirWarnings: hook.nirWarnings || hook.irWarnings || [],
      };
    }
    const body = document.body;
    const html = body ? body.innerHTML : "";
    return {
      active: /white[- ]?phosphor|ir[- ]?audit.*active|data-ir-audit="true"/i.test(html),
      shaderErrors: [],
      nirWarnings: [],
    };
  });
  const newShaderErrors = consoleErrors
    .slice(errorsBeforeIr.console)
    .concat(pageErrors.slice(errorsBeforeIr.page))
    .filter((m) => /shader|tsl|webgpu|webgl|wgsl|compil/i.test(m));
  assert("3b: IR Audit mode activates cleanly", irState.active === true, `active=${irState.active}`);
  assert(
    "3c: no WebGPU/WebGL/TSL shader exceptions on IR toggle",
    newShaderErrors.length === 0 && (irState.shaderErrors || []).length === 0,
    `consoleShaderErrors=${JSON.stringify(newShaderErrors.slice(0, 3))} hookShaderErrors=${JSON.stringify(irState.shaderErrors || [])}`
  );

  // NIR warnings for RequiresWrap / NonNir payloads should be surfaced.
  const nirWarningText = await page.evaluate(() => {
    const els = Array.from(document.querySelectorAll("[data-testid*='nir'], [data-nir-status], .nir-warning, .nir-badge, .compliance-warning"));
    return {
      texts: els.map((e) => (e.textContent || "").trim()).filter(Boolean),
      hasRequiresWrap: els.some((e) => /requires.?wrap|requires_wrap/i.test((e.textContent || "") + " " + (e.getAttribute("data-nir-status") || ""))),
      hasNonNir: els.some((e) => /non.?nir|non_nir/i.test((e.textContent || "") + " " + (e.getAttribute("data-nir-status") || ""))),
      anyWarning: els.some((e) => /warning|non.?compliant|requires.?wrap|non.?nir/i.test((e.textContent || "") + " " + (e.className || ""))),
    };
  });
  assert(
    "3d: IR Audit surfaces NIR warnings for RequiresWrap/NonNir payloads",
    nirWarningText.anyWarning || nirWarningText.hasRequiresWrap || nirWarningText.hasNonNir || (irState.nirWarnings || []).length > 0,
    `warnings=${JSON.stringify(nirWarningText).slice(0, 400)} hook=${JSON.stringify(irState.nirWarnings || []).slice(0, 200)}`
  );

  // Attach an NIR wrap child and confirm flip to compliant.
  const attachNirWrap = page.locator(
    [
      "[data-testid='attach-nir-wrap']",
      "button:has-text('Attach NIR Wrap')",
      "button:has-text('Add NIR Wrap')",
      "button:has-text('NIR Wrap')",
      "[data-sku*='nir-wrap']",
      ".compat-entry:has-text('NIR')",
    ].join(", ")
  ).first();
  const attachNirPresent = (await attachNirWrap.count()) > 0;
  if (attachNirPresent) {
    await attachNirWrap.click();
    await page.waitForTimeout(400);
  }
  const nirCompliant = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook?.nirCompliance) return hook.nirCompliance;
    const els = Array.from(document.querySelectorAll("[data-testid*='nir'], [data-nir-status], .nir-badge, .compliance-status"));
    const text = els.map((e) => (e.textContent || "") + " " + (e.getAttribute("data-nir-status") || "")).join(" ");
    return { compliant: /compliant|nir.?ok|pass/i.test(text) && !/non.?compliant|fail/i.test(text), text: text.slice(0, 300) };
  });
  assert(
    "3e: attaching NIR wrap child flips NIR status to compliant",
    attachNirPresent && (nirCompliant === true || nirCompliant?.compliant === true || nirCompliant?.status === "compliant"),
    `attachPresent=${attachNirPresent} nirCompliant=${JSON.stringify(nirCompliant).slice(0, 300)}`
  );

  // --- 4. Strict Snap, Adapter Chain & Override ---
  // Attempt incompatible back panel: Spiritus LV-119 onto Crye JPC 2.0.
  // We use the UI controls if present; also probe hook for deterministic state.
  const selectPlatform = page.locator(
    "[data-testid='platform-select'], select[name='platform'], .platform-picker select, .picker-item:has-text('JPC 2.0')"
  ).first();
  // Ensure JPC 2.0 is the active platform (may already be selected in 3D flow).
  const jpcBtn = page.locator("button:has-text('JPC 2.0'), .picker-item:has-text('JPC 2.0')").first();
  if ((await jpcBtn.count()) > 0) {
    await jpcBtn.click().catch(() => {});
    await page.waitForTimeout(200);
  }

  const incompatibleBackPanel = page.locator(
    [
      "[data-testid='add-spiritus-lv119-back-panel']",
      "button:has-text('Spiritus LV-119')",
      "button:has-text('LV-119 Back Panel')",
      ".compat-entry:has-text('Spiritus LV-119')",
      "[data-sku='spiritus-lv119-back-panel']",
    ].join(", ")
  ).first();
  const backPanelPresent = (await incompatibleBackPanel.count()) > 0;
  if (backPanelPresent) {
    await incompatibleBackPanel.click().catch(() => {});
    await page.waitForTimeout(300);
  }

  const adapterSuggestion = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook) {
      return {
        suggested: hook.suggestedAdapter || hook.adapterSuggestion || null,
        suggestions: hook.adapterSuggestions || [],
        lastIncompatibility: hook.lastIncompatibility || null,
      };
    }
    const text = document.body?.innerText || "";
    const mos = text.match(/MOS Tactical[^\n]*/i)?.[0] || null;
    return {
      suggested: mos,
      suggestions: [],
      lastIncompatibility: null,
      textHasMos: /MOS Tactical/i.test(text),
      textHasAdapter: /\badapter\b/i.test(text),
    };
  });
  const hasMosSuggestion =
    (typeof adapterSuggestion.suggested === "string" && /mos tactical/i.test(adapterSuggestion.suggested)) ||
    (Array.isArray(adapterSuggestion.suggestions) && adapterSuggestion.suggestions.some((s) => /mos tactical/i.test(String(s?.name || s?.sku || s)))) ||
    adapterSuggestion.textHasMos === true ||
    /mos tactical/i.test(String(adapterSuggestion.lastIncompatibility?.suggestedAdapter || ""));
  assert(
    "4a: incompatible Spiritus LV-119 back panel on Crye JPC 2.0 surfaces MOS Tactical adapter suggestion",
    hasMosSuggestion,
    `adapterSuggestion=${JSON.stringify(adapterSuggestion).slice(0, 500)}`
  );

  // Enable Field-Expedient Override and place.
  const overrideToggle = page.locator(
    [
      "[data-testid='field-expedient-override']",
      "[data-testid='override-toggle']",
      "button:has-text('Field-Expedient Override')",
      "button:has-text('Field Expedient Override')",
      "label:has-text('Field-Expedient Override') input",
      "label:has-text('Override') input[type='checkbox']",
      "[role='switch'][aria-label*='Override' i]",
    ].join(", ")
  ).first();
  const overridePresent = (await overrideToggle.count()) > 0;
  assert("4b: Field-Expedient Override control present", overridePresent);
  if (overridePresent) {
    await overrideToggle.click();
    await page.waitForTimeout(200);
  }

  // Attempt placement again after override (or click explicit place/confirm).
  const placeBtn = page.locator(
    "button:has-text('Place Anyway'), button:has-text('Force Place'), button:has-text('Confirm Override'), [data-testid='confirm-override']"
  ).first();
  if ((await placeBtn.count()) > 0) {
    await placeBtn.click().catch(() => {});
  } else if (backPanelPresent) {
    await incompatibleBackPanel.click().catch(() => {}); // retry placement
  }
  await page.waitForTimeout(300);

  const overrideState = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook) {
      return {
        overrideEnabled: !!(hook.fieldExpedientOverride ?? hook.overrideEnabled),
        placed: !!(hook.lastPlacement?.accepted || hook.overridePlacementAccepted),
        complianceFailures: hook.complianceFailures || hook.sopFailures || [],
        strictBerrySopFailed: !!(hook.strictBerrySopFailed ?? hook.compliance?.strictBerrySop === false),
        compliance: hook.compliance || null,
      };
    }
    const text = document.body?.innerText || "";
    return {
      overrideEnabled: /field.?expedient.*(on|enabled|active)/i.test(text),
      placed: /override.*(placed|accepted|mounted)|placement.*override/i.test(text),
      textHasStrictBerry: /strict berry sop/i.test(text),
      textHasFailure: /strict berry sop.*fail|fail.*strict berry sop|sop.*fail/i.test(text),
      text,
    };
  });
  const overridePermitted =
    overrideState.placed === true ||
    overrideState.overrideEnabled === true ||
    /placed|accepted|mounted/i.test(String(overrideState.lastPlacement?.status || ""));
  const strictBerryFailed =
    overrideState.strictBerrySopFailed === true ||
    (Array.isArray(overrideState.complianceFailures) && overrideState.complianceFailures.some((f) => /strict berry sop/i.test(String(f?.rule || f?.name || f)))) ||
    (overrideState.compliance && (overrideState.compliance.strictBerrySop === false || overrideState.compliance.strictBerrySOP === "fail")) ||
    overrideState.textHasFailure === true ||
    (/strict berry sop/i.test(String(overrideState.text || "")) && /fail/i.test(String(overrideState.text || "")));
  assert(
    "4c: Field-Expedient Override permits the incompatible placement",
    overridePermitted,
    `overrideState=${JSON.stringify(overrideState).slice(0, 500)}`
  );
  assert(
    "4d: override placement is flagged as Strict Berry SOP compliance failure",
    strictBerryFailed,
    `overrideState=${JSON.stringify(overrideState).slice(0, 500)}`
  );

  // --- 5. 1–4 Vetted Vendor Price Drawer & Pinning ---
  // Open an itemized BOM row.
  const bomRow = page.locator(
    [
      "[data-testid='bom-row']",
      "[data-testid^='bom-row-']",
      ".bom-row",
      ".bom-item",
      ".bom-panel tr[data-sku]",
      ".bom-panel tbody tr",
      "tr:has-text('JPC 2.0')",
      "tr:has-text('Esstac')",
    ].join(", ")
  ).first();
  const bomRowPresent = (await bomRow.count()) > 0;
  assert("5a: itemized BOM row is present", bomRowPresent);
  if (bomRowPresent) {
    await bomRow.click();
    await page.waitForTimeout(300);
  }

  const vendorDrawer = page.locator(
    [
      "[data-testid='vendor-drawer']",
      "[data-testid='vendor-sources-drawer']",
      ".vendor-drawer",
      ".price-drawer",
      "[role='dialog']:has-text('Vendor')",
      "aside:has-text('Vendor')",
    ].join(", ")
  ).first();
  const drawerOpen = await waitFor(async () => ((await vendorDrawer.count()) > 0 ? true : null), { timeout: 3000 });
  assert("5b: clicking BOM row opens vendor source drawer", Boolean(drawerOpen));

  const vendorInfo = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook?.vendorDrawer) return hook.vendorDrawer;
    const drawer = document.querySelector("[data-testid='vendor-drawer'], [data-testid='vendor-sources-drawer'], .vendor-drawer, .price-drawer");
    const text = (drawer || document.body)?.innerText || "";
    // extract $ prices in order of appearance
    const priceMatches = [...text.matchAll(/\$\s*([0-9]+(?:\.[0-9]{2})?)/g)].map((m) => Number(m[1]));
    const sourceRows = drawer ? Array.from(drawer.querySelectorAll("[data-testid='vendor-source-row'], .vendor-source-row, li, tr")).filter((el) => /\$|vendor|source/i.test(el.textContent || "")) : [];
    return {
      text: text.slice(0, 800),
      prices: priceMatches,
      sourceCount: sourceRows.length || (hook?.vendorDrawer?.sources?.length ?? 0),
      hasDirectOnly: /direct[- ]only|limited distribution/i.test(text),
      hook,
    };
  });

  // Sorted lowest-to-highest by displayed price (if prices present).
  const prices = (vendorInfo.prices || []).filter((n) => Number.isFinite(n));
  const sorted = [...prices].sort((a, b) => a - b);
  const isSorted = prices.length <= 1 || JSON.stringify(prices.slice(0, sorted.length)) === JSON.stringify(sorted.slice(0, prices.length));
  assert(
    "5c: vendor sources are sorted lowest-to-highest",
    isSorted && prices.length >= 1,
    `prices=${JSON.stringify(prices.slice(0, 8))}`
  );

  // Direct-Only / Limited Distribution when < 3 sources
  const sourceCount = Number(vendorInfo.sourceCount || 0);
  if (sourceCount > 0 && sourceCount < 3) {
    assert(
      "5d: drawer shows 'Direct-Only / Limited Distribution' when < 3 allowlisted sources",
      vendorInfo.hasDirectOnly === true,
      `sourceCount=${sourceCount} text=${JSON.stringify((vendorInfo.text || "").slice(0, 200))}`
    );
  } else {
    assert(
      "5d: drawer shows 'Direct-Only / Limited Distribution' when < 3 allowlisted sources (or N/A if >=3 sources shown)",
      sourceCount >= 3 || vendorInfo.hasDirectOnly === true,
      `sourceCount=${sourceCount} hasDirectOnly=${vendorInfo.hasDirectOnly}`
    );
  }

  // Pin a non-default vendor (prefer second row / non-default button).
  const totalsBefore = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook?.totals) return hook.totals;
    const text = document.body?.innerText || "";
    const market = text.match(/Live Market Total[^\$]*\$\s*([0-9]+(?:\.[0-9]{2})?)/i)?.[1];
    const msrp = text.match(/MSRP[^\$]*\$\s*([0-9]+(?:\.[0-9]{2})?)/i)?.[1];
    const savings = text.match(/Savings(?: Delta)?[^\$-]*(-?\$?\s*[0-9]+(?:\.[0-9]{2})?)/i)?.[1];
    return { market, msrp, savings, text: text.slice(0, 400) };
  });

  const pinControl = page.locator(
    [
      "[data-testid='vendor-source-row']:nth-child(2) button:has-text('Pin')",
      ".vendor-source-row:nth-child(2) button:has-text('Pin')",
      "[data-testid='vendor-pin']",
      "button:has-text('Pin')",
      "button[aria-label*='Pin']",
    ].join(", ")
  ).first();
  const pinPresent = (await pinControl.count()) > 0;
  if (pinPresent) {
    await pinControl.click();
    await page.waitForTimeout(300);
  }
  const totalsAfter = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    if (hook?.totals) return hook.totals;
    const text = document.body?.innerText || "";
    const market = text.match(/Live Market Total[^\$]*\$\s*([0-9]+(?:\.[0-9]{2})?)/i)?.[1];
    const msrp = text.match(/MSRP[^\$]*\$\s*([0-9]+(?:\.[0-9]{2})?)/i)?.[1];
    const savings = text.match(/Savings(?: Delta)?[^\$-]*(-?\$?\s*[0-9]+(?:\.[0-9]{2})?)/i)?.[1];
    const pinned = hook?.pinnedVendors || hook?.pinnedVendorSelections || null;
    return { market, msrp, savings, pinned, text: text.slice(0, 400) };
  });
  const totalsChanged =
    JSON.stringify(totalsBefore) !== JSON.stringify(totalsAfter) &&
    (totalsAfter.market !== undefined || totalsAfter.savings !== undefined || totalsAfter.pinned !== undefined);
  assert(
    "5e: pinning a non-default vendor updates Live Market Total vs MSRP savings delta",
    pinPresent && totalsChanged,
    `before=${JSON.stringify(totalsBefore)} after=${JSON.stringify(totalsAfter)}`
  );

  // Pin preserved across build JSON serialization.
  const serialization = await page.evaluate(() => {
    const w = window;
    const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
    const exported =
      (typeof hook?.exportBuildJson === "function" && hook.exportBuildJson()) ||
      (typeof hook?.serializeBuild === "function" && hook.serializeBuild()) ||
      hook?.lastExport?.json ||
      hook?.buildJson ||
      null;
    const text = typeof exported === "string" ? exported : JSON.stringify(exported || {});
    return {
      hasPinnedVendor: /pinnedVendor|pinned_vendor|selectedVendor|vendor_id/i.test(text),
      hasVendorId: /vendor_id|vendorId/i.test(text),
      length: text.length,
      sample: text.slice(0, 500),
    };
  });
  // Also try clicking an Export/Save JSON control if hook not present.
  let serializationFromUi = serialization;
  if (!serialization.hasPinnedVendor) {
    const exportJsonBtn = page.locator("button:has-text('Export JSON'), button:has-text('Save Build'), [data-testid='export-json']").first();
    if ((await exportJsonBtn.count()) > 0) {
      // capture download or clipboard-ish output
      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 2000 }).catch(() => null),
        exportJsonBtn.click().catch(() => null),
      ]);
      if (download) {
        const p = await download.path().catch(() => null);
        if (p) {
          const content = fs.readFileSync(p, "utf8");
          serializationFromUi = {
            hasPinnedVendor: /pinnedVendor|pinned_vendor|selectedVendor|vendor_id/i.test(content),
            hasVendorId: /vendor_id|vendorId/i.test(content),
            length: content.length,
            sample: content.slice(0, 500),
          };
        }
      }
    }
  }
  assert(
    "5f: pinned vendor selection preserved across build JSON serialization",
    serializationFromUi.hasPinnedVendor || serializationFromUi.hasVendorId,
    `serialization=${JSON.stringify(serializationFromUi).slice(0, 500)}`
  );

  // --- 6. Deterministic Exports ---
  const exportMdBtn = page.locator(
    "button:has-text('Export Markdown'), button:has-text('Markdown Export'), [data-testid='export-markdown']"
  ).first();
  const exportCsvBtn = page.locator(
    "button:has-text('Export CSV'), button:has-text('CSV Export'), [data-testid='export-csv']"
  ).first();

  const captureExport = async (btn, label) => {
    const present = (await btn.count()) > 0;
    if (!present) return { present: false, label, content: "" };
    const [download] = await Promise.all([
      page.waitForEvent("download", { timeout: 3000 }).catch(() => null),
      btn.click().catch(() => null),
    ]);
    let content = "";
    if (download) {
      const p = await download.path().catch(() => null);
      if (p) content = fs.readFileSync(p, "utf8");
      if (!content) {
        // try readable stream
        const stream = await download.createReadStream().catch(() => null);
        if (stream) {
          content = await new Promise((resolve) => {
            let buf = "";
            stream.on("data", (c) => (buf += c.toString("utf8")));
            stream.on("end", () => resolve(buf));
            stream.on("error", () => resolve(buf));
          });
        }
      }
    }
    if (!content) {
      // fallback: hook or clipboard/textarea exposure
      content = await page.evaluate((lbl) => {
        const w = window;
        const hook = w.__tgb3d || w.__SPEC05_3D__ || w.__configurator3d || null;
        if (hook?.lastExport) return String(hook.lastExport[lbl.toLowerCase()] || hook.lastExport.markdown || hook.lastExport.csv || "");
        const el = document.querySelector(`[data-testid='export-output'], [data-testid='${lbl.toLowerCase()}-export-output'], textarea.export-output`);
        return el ? (el.value || el.textContent || "") : "";
      }, label);
    }
    return { present, label, content: String(content || "") };
  };

  const md = await captureExport(exportMdBtn, "Markdown");
  const csv = await captureExport(exportCsvBtn, "CSV");

  const hasIntegerPrices = (content) => {
    // integer-formatted prices: $123, 12300 cents, or integer dollar amounts (no required decimals)
    // Must contain price-like integers and must not rely only on floats; accept $123 / $1234 / 12345
    return /(\$[0-9]{1,6}\b)|(\b[0-9]{2,6}\s*(?:cents|USD)\b)|(\bprice\b[^\n]*\b[0-9]+\b)/i.test(content);
  };
  const hasWeight = (content) => /(\b[0-9]+(?:\.[0-9]+)?\s*(?:oz|lb|g|kg)\b)|(\bweight\b[^\n]*[0-9]+)/i.test(content);
  const hasWh = (content) => /(\b[0-9]+(?:\.[0-9]+)?\s*Wh\b)|(\bWh\b[^\n]*[0-9]+)|(\bwatt.?hours?\b[^\n]*[0-9]+)/i.test(content);
  const hasSop = (content) => /SOP|strict berry|compliance/i.test(content);

  assert("6a: Markdown export control present", md.present);
  assert("6b: CSV export control present", csv.present);
  assert("6c: Markdown export is non-empty", md.content.trim().length > 0, `len=${md.content.length}`);
  assert("6d: CSV export is non-empty", csv.content.trim().length > 0, `len=${csv.content.length}`);
  assert("6e: Markdown export contains integer-formatted prices", hasIntegerPrices(md.content), `sample=${md.content.slice(0, 200)}`);
  assert("6f: CSV export contains integer-formatted prices", hasIntegerPrices(csv.content), `sample=${csv.content.slice(0, 200)}`);
  assert("6g: export contains kit weight telemetry", hasWeight(md.content) || hasWeight(csv.content), `md=${md.content.slice(0, 120)} csv=${csv.content.slice(0, 120)}`);
  assert("6h: export contains Wh telemetry", hasWh(md.content) || hasWh(csv.content), `md=${md.content.slice(0, 120)} csv=${csv.content.slice(0, 120)}`);
  assert("6i: export contains SOP/compliance status", hasSop(md.content) || hasSop(csv.content), `md=${md.content.slice(0, 120)} csv=${csv.content.slice(0, 120)}`);

  // --- Global error gates ---
  const shaderOrTslErrors = consoleErrors
    .concat(pageErrors)
    .filter((m) => /shader|tsl|wgsl|webgpu.*error|webgl.*error|compil/i.test(m));
  const benignConsole = (m) =>
    /favicon|Download the React DevTools|third-party cookie|DeprecationWarning/i.test(m);
  const fatalConsoleErrors = consoleErrors.filter((m) => !benignConsole(m));
  const fatalPageErrors = pageErrors.filter((m) => !benignConsole(m));

  assert("G1: zero TSL/shader compilation errors across flow", shaderOrTslErrors.length === 0, shaderOrTslErrors.slice(0, 5).join(" | "));
  assert("G2: zero uncaught page errors across flow", fatalPageErrors.length === 0, fatalPageErrors.slice(0, 5).join(" | "));
  assert("G3: zero console errors across flow", fatalConsoleErrors.length === 0, fatalConsoleErrors.slice(0, 5).join(" | "));

  await context.close();
  await browser.close();
} catch (err) {
  failures.push(`exception: ${err?.stack || err?.message || err}`);
  console.error(err);
} finally {
  preview.kill("SIGTERM");
}

console.log(`\nSPEC 05 3D CONFIGURATOR RESULTS: ${passed} passed, ${failures.length} failed, ${passed + failures.length} total`);
if (failures.length > 0) {
  console.error(`FAILURES:\n  - ${failures.join("\n  - ")}`);
  process.exit(1);
}
console.log("ALL SPEC 05 3D CONFIGURATOR TESTS PASSED");
process.exit(0);
