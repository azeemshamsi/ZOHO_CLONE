/**
 * Test copy only: opens the Customer App screens in a real (headless) Chrome as a temporary admin, clicks through
 * every tab and the staff actions, and reports PASS / FAIL, browser errors and failed API calls. Screenshots
 * (made-up data only; never one with an API key on screen) go to <MEDIA_DIR>/uicheck and are printed in the log
 * as base64 between "=== SHOT" markers. The temporary login and key are switched off at the end.
 *   NODE_PATH=/opt/ordexago-uicheck/node_modules node scripts/uiCheck.js
 */
require("../src/config/env");
const sandbox = require("../src/config/sandbox");
const host = (() => {
  try {
    return new URL(process.env.MONGODB_URI || "").hostname;
  } catch {
    return "";
  }
})();
if (!sandbox.on || !["127.0.0.1", "localhost"].includes(host)) {
  console.error("uiCheck: test copy only");
  process.exit(1);
}
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const mongoose = require("mongoose");
const { chromium } = require("playwright");

const APP = `http://127.0.0.1:${process.env.PORT || 8090}`;
const API = `${APP}/api/integration/v1`;
const SHOTS = path.join(require("../src/utils/integration/media").DIR, "uicheck");
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
};
let KEY = "";
async function call(method, p, { body, raw, headers = {} } = {}) {
  const h = { authorization: `Bearer ${KEY}`, ...headers };
  if (body !== undefined) h["content-type"] = "application/json";
  const r = await fetch(`${API}${p}`, { method, headers: h, body: raw || (body !== undefined ? JSON.stringify(body) : undefined) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}

// Base64 in short lines: the deploy log reader stops at very long lines.
function printShots(dir) {
  for (const f of fs.readdirSync(dir).sort()) {
    const b = fs.readFileSync(path.join(dir, f)).toString("base64");
    const parts = Math.ceil(b.length / 3000);
    for (let i = 0; i < parts; i++) console.log(`=== SHOT ${f} ${i + 1}/${parts} ${b.slice(i * 3000, (i + 1) * 3000)}`);
  }
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);
  const Organization = require("../src/models/Organization");
  const User = require("../src/models/User");
  const Membership = require("../src/models/Membership");
  const { AppKey } = require("../src/models/Integration_App");
  const C = require("../src/utils/integration/core");
  const org = await Organization.findOne({ name: "Wooden Twist India — TEST" });
  if (!org) throw new Error("no test company");
  fs.rmSync(SHOTS, { recursive: true, force: true });
  fs.mkdirSync(SHOTS, { recursive: true });

  // Temporary admin (random password never shown) and temporary key; both switched off at the end.
  let u = await User.findOne({ email: "ui-check@example.invalid" });
  if (!u) {
    u = new User({ name: "UI check", email: "ui-check@example.invalid", organization: org._id, verified: true });
    await require("../src/utils/password").setPassword(u, `${crypto.randomBytes(18).toString("base64")}aA1!`);
  }
  u.status = "active";
  await u.save();
  await Membership.updateOne({ user: u._id, organization: org._id }, { $set: { role: "admin", status: "active" } }, { upsert: true });
  const token = u.generateAuthToken(true);
  KEY = (await C.createKey(org._id, null, { name: "UI check (temporary)", scopes: ["read", "write"] })).key;

  // Fresh made-up requests to act on.
  const run = crypto.randomBytes(3).toString("hex");
  const phone = String(9200000000 + crypto.randomInt(0, 89999999));
  const mk = async (payment, lines, minutes = 0) => (await call("POST", "/sandbox/orders", { body: { phone, name: `UI ${run}`, payment, lines, minutes_ago: minutes } })).body.data;
  const o = await mk("cod_tagged", [{ sku: "TEST-CHAIR-01", price: 8999 }, { sku: "TEST-LAMP-04", price: 2499 }], 3 * 1440);
  for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${o.id}/advance`, { body: { to, days_ago: 1 } });
  const el = (await call("GET", `/orders/${o.id}/returns/eligibility?phone=${phone}`)).body.data;
  const browser = await chromium.launch({ args: ["--no-sandbox"] });
  const shotPage = await browser.newPage({ viewport: { width: 400, height: 300 } });
  await shotPage.setContent("<body style='background:#c8a27a;font:40px sans-serif;padding:40px'>Damaged leg (made-up photo)</body>");
  const photo = await shotPage.screenshot({ type: "jpeg" });
  await shotPage.close();
  // Photos only (videos are off): a second and third copy of the photo, made unique.
  const v1 = (await call("POST", "/uploads", { raw: Buffer.concat([photo, crypto.randomBytes(8)]), headers: { "content-type": "image/jpeg" } })).body.data;
  const p1 = (await call("POST", "/uploads", { raw: photo, headers: { "content-type": "image/jpeg" } })).body.data;
  const v2 = (await call("POST", "/uploads", { raw: Buffer.concat([photo, crypto.randomBytes(16)]), headers: { "content-type": "image/jpeg" } })).body.data;
  const r1 = (await call("POST", `/orders/${o.id}/returns`, { body: { phone, type: "return", reason: "damaged_in_transit", items: [{ line_id: el.lines[0].line_id, quantity: 1 }], note: "UI check: leg broken", media_ids: [v1.id, p1.id] } })).body.data;
  const r2 = (await call("POST", `/orders/${o.id}/returns`, { body: { phone, type: "replacement", reason: "defective", items: [{ line_id: el.lines[1].line_id, quantity: 1 }], media_ids: [v2.id] } })).body.data;
  const p2 = (await call("POST", "/uploads", { raw: photo, headers: { "content-type": "image/jpeg" } })).body.data;
  const rv = (await call("POST", `/orders/${o.id}/reviews`, { body: { phone, delivery_rating: 5, product_rating: 4, text: `UI check review ${run}`, media_ids: [p2.id] } })).body.data;
  const paid = await mk("prepaid_cashfree", [{ sku: "TEST-LAMP-04", price: 2499 }], 5);
  const cn = await call("POST", `/orders/${paid.id}/cancel`, { body: { phone, reason: "UI check" } });
  check("made-up data ready (2 requests, review, prepaid cancel)", r1?.id && r2?.id && rv?.id && cn.status === 200, `${r1?.number} ${r2?.number}`);

  // Browser, signed in as the temporary admin.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(([t, oid]) => {
    localStorage.setItem("mgi_token", t);
    localStorage.setItem("ordexago_org", oid);
  }, [token, String(org._id)]);
  const page = await ctx.newPage();
  const consoleErrors = [];
  const apiFails = [];
  page.on("console", (m) => m.type() === "error" && consoleErrors.push(m.text().slice(0, 200)));
  page.on("pageerror", (e) => consoleErrors.push(`page error: ${e.message.slice(0, 200)}`));
  page.on("response", (r) => {
    const u2 = new URL(r.url());
    if (u2.pathname.startsWith("/api/") && r.status() >= 400) apiFails.push(`${r.request().method()} ${u2.pathname} → ${r.status()}`);
  });
  page.on("dialog", (d) => d.accept(d.type() === "prompt" ? `UIREF-${run}` : undefined));
  let n = 0;
  const shot = async (name, pg = page) => {
    const f = path.join(SHOTS, `${String(++n).padStart(2, "0")}-${name}.jpg`);
    await pg.screenshot({ path: f, type: "jpeg", quality: 55, fullPage: false });
  };
  const toastOk = async () => page.waitForTimeout(700);
  const tab = async (label) => {
    await page.getByRole("button", { name: label, exact: true }).first().click();
    await page.waitForTimeout(800);
  };

  await page.goto(`${APP}/customer-app`, { waitUntil: "networkidle" });
  check("Customer App page opens", await page.getByText("Customer App").first().isVisible(), page.url());
  const tabs = ["Return requests", "Inwarding & QC", "Damaged stock", "Claims", "Cancellations", "Reviews", "Rules", "API keys", "Webhooks"];
  for (const t of tabs) check(`tab "${t}" shown to admin`, await page.getByRole("button", { name: t, exact: true }).isVisible());

  /* Return requests: open, media, approve → pickup → picked up → close, refund issued */
  await tab("Return requests");
  const row1 = page.locator("tr", { hasText: r1.number });
  check("new request listed under Waiting for you", await row1.isVisible(), r1.number);
  await shot("requests-list");
  await row1.getByRole("button", { name: "Open" }).click();
  await page.waitForTimeout(1200);
  const modal = page.locator(".modal").last();
  const closeModal = async () => {
    await modal.getByRole("button", { name: "Close" }).click();
    await page.waitForTimeout(300);
  };
  check("request opens with customer note", await page.getByText("UI check: leg broken").isVisible());
  const imgs = modal.locator("img[src*='/api/integration/v1/files/']");
  await imgs.nth(1).waitFor({ timeout: 8000 }).catch(() => {});
  check("customer's 2 photos shown", (await imgs.count()) === 2, `${await imgs.count()} shown`);
  check("no video player (photos only)", !(await modal.locator("video").count()));
  const vsrc = await imgs.first().getAttribute("src");
  const vr = await page.evaluate(async (s) => {
    const r = await fetch(s, { headers: { range: "bytes=0-1023" } });
    return { status: r.status, len: (await r.arrayBuffer()).byteLength };
  }, vsrc);
  check("photo link serves in parts (Range 206)", vr.status === 206 && vr.len === 1024, `HTTP ${vr.status}`);
  await shot("request-open");
  await modal.getByRole("button", { name: "Approve…" }).click();
  check("approve form offers store credit by default", (await modal.locator("select").inputValue()) === "store_credit");
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  check("approve → Approved, refund to issue shown", await page.getByText("Refund decided").isVisible());
  await modal.getByRole("button", { name: "Pickup booked elsewhere…" }).click();
  const inputs = modal.locator("input:not([type=number])");
  await inputs.nth(0).fill("Test Courier");
  await inputs.nth(1).fill(`UIAWB${run}`);
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  check("pickup booked saved with AWB", await page.getByText(`UIAWB${run}`).first().isVisible());
  await modal.getByRole("button", { name: "Picked up", exact: true }).click();
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  await modal.getByRole("button", { name: "Received at the warehouse…" }).click();
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  check("R4: received → waits for QC (refund not payable yet)", (await modal.getByRole("button", { name: "Quality check…" }).isVisible()) && (await modal.getByText("after the quality check").isVisible()));
  await modal.getByRole("button", { name: "Quality check…" }).click();
  await page.waitForTimeout(1200);
  check("R4: QC panel shows the line with Good / Bad", (await modal.getByRole("button", { name: "Good", exact: true }).first().isVisible()) && (await modal.getByRole("button", { name: "Bad", exact: true }).first().isVisible()) && (await modal.getByRole("button", { name: "Complete QC" }).isVisible()));
  await shot("qc-panel");
  await modal.getByRole("button", { name: "Complete QC" }).click();
  await page.waitForTimeout(1500);
  check("R4: QC done → refund to issue", await modal.getByText(/QC done/).first().isVisible());
  await modal.getByRole("button", { name: "I've issued it in Shopify / Cashfree" }).click();
  await toastOk();
  check("refund marked issued", await modal.getByText(/issued/).first().isVisible());
  await shot("request-closed");
  await closeModal();

  /* second request: reject needs a reason */
  await tab("Return requests");
  await page.locator("tr", { hasText: r2.number }).getByRole("button", { name: "Open" }).click();
  await page.waitForTimeout(800);
  await modal.getByRole("button", { name: "Reject…" }).click();
  check("reject can't be saved without a reason", await modal.getByRole("button", { name: "Save", exact: true }).isDisabled());
  await modal.locator("textarea").fill("Photo shows the lamp working (UI check)");
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  check("rejected", await modal.getByText("Rejected").first().isVisible());
  await closeModal();
  const STAGE_TABS = ["Accepted", "Pickup scheduled", "On the way back", "Received — QC to do", "Refund waits", "Refund to issue", "Completed", "Rejected", "Cancelled", "All", "Waiting for you"];
  for (const s of STAGE_TABS) {
    await page.getByRole("button", { name: new RegExp(`^${s}( \\d+)?$`) }).first().click();
    await page.waitForTimeout(500);
  }
  check("every stage tab loads", !apiFails.some((x) => x.includes("/app-requests/returns")), apiFails.filter((x) => x.includes("/app-requests/returns")).join("; "));
  const cnt = await page.getByRole("button", { name: /^Completed \d+$/ }).count();
  check("stage tabs show counts", cnt === 1);

  /* R2: new return from the list, edit, replacement order, cancel / reopen, search, from an order */
  const o4 = await mk("cod_tagged", [{ sku: "TEST-SHELF-03", price: 1999, quantity: 2 }], 3 * 1440);
  for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${o4.id}/advance`, { body: { to, days_ago: 1 } });
  await page.getByRole("button", { name: "New return", exact: true }).click();
  await page.waitForTimeout(400);
  const nm = page.locator(".modal").last();
  await nm.getByLabel("Order number or AWB").fill(o4.name);
  await nm.getByRole("button", { name: "Find order" }).click();
  await page.waitForTimeout(1000);
  check("R2: new return finds the order and its items", await nm.getByLabel("Quantity of TEST-SHELF-03").isVisible());
  await nm.getByLabel("Quantity of TEST-SHELF-03").fill("1");
  await nm.locator("label", { hasText: "Type" }).locator("select").selectOption("replacement");
  await shot("r2-new-return");
  await nm.getByRole("button", { name: "Make return" }).click();
  await page.waitForTimeout(1500);
  const dm = page.locator(".modal").last();
  check("R2: staff-made return opens, accepted", (await dm.getByText("Accepted").first().isVisible()) && (await dm.getByText("from staff").first().isVisible()));
  await dm.getByRole("button", { name: "Edit…" }).click();
  await page.waitForTimeout(1000);
  await dm.getByLabel("Quantity of TEST-SHELF-03").fill("2");
  await dm.locator("label", { hasText: "Why you changed it" }).locator("input").fill("UI check: both shelves");
  await dm.getByRole("button", { name: "Save changes" }).click();
  await page.waitForTimeout(1200);
  check("R2: edit saved and logged", await dm.getByText(/edited: .*items 1×TEST-SHELF-03 → 2×TEST-SHELF-03/).first().isVisible());
  // R3: book the courier pickup on the return (a portal courier: enter its AWB)
  await dm.getByRole("button", { name: "Book pickup…" }).click();
  await page.waitForTimeout(800);
  const csel = dm.locator("label", { hasText: "Courier" }).locator("select");
  const copt = await csel.locator("option", { hasText: "Portal courier (self-test)" }).getAttribute("value").catch(() => null);
  if (copt) await csel.selectOption(copt);
  await dm.locator("label", { hasText: "AWB" }).locator("input").fill(`UIRP${run}`);
  await dm.locator("label", { hasText: "Weight" }).locator("input").fill("3");
  await dm.getByLabel("Length").fill("50");
  await dm.getByLabel("Breadth").fill("40");
  await dm.getByLabel("Height").fill("30");
  await dm.getByRole("button", { name: "Book pickup", exact: true }).click();
  await page.waitForTimeout(1500);
  check("R3: pickup booked on the return, slip and cancel offered", (await dm.getByText(`UIRP${run}`).first().isVisible()) && (await dm.getByRole("button", { name: "Pickup slip" }).isVisible()) && (await dm.getByRole("button", { name: "Cancel pickup" }).isVisible()));
  await shot("r3-pickup");
  await dm.getByRole("button", { name: "Replacement order…" }).click();
  await dm.getByRole("button", { name: "Make replacement order" }).click();
  await page.waitForTimeout(1500);
  check("R2: replacement order made (#order-R1, challan ₹0)", (await dm.getByText(`${o4.name}-R1`).first().isVisible()) && (await dm.getByText(/delivery challan DC-\d+ \(₹0\)/).first().isVisible()));
  check("R2: no edit once the replacement is made", !(await dm.getByRole("button", { name: "Edit…" }).count()));
  await shot("r2-replacement");
  await dm.getByRole("button", { name: "Cancel return…" }).click();
  check("R2: cancel needs a reason", await dm.getByRole("button", { name: "Cancel return", exact: true }).isDisabled());
  await dm.locator("textarea").fill("UI check: customer kept it");
  await dm.getByRole("button", { name: "Cancel return", exact: true }).click();
  await page.waitForTimeout(1200);
  check("R2: cancelled, challan cancelled too", (await dm.getByText("Cancelled").first().isVisible()) && (await dm.getByText(/₹0, cancelled/).first().isVisible()));
  await dm.getByRole("button", { name: "Reopen…" }).click();
  await dm.locator("textarea").fill("UI check: reopened");
  await dm.getByRole("button", { name: "Reopen", exact: true }).click();
  await page.waitForTimeout(1200);
  check("R2: reopened → requested, reason in the history", (await dm.getByText("Requested").first().isVisible()) && (await dm.getByText(/reopened: UI check: reopened/).first().isVisible()));
  await dm.getByRole("button", { name: "Close", exact: true }).click();
  await page.waitForTimeout(300);
  await page.getByLabel("Search returns").fill(o4.name);
  await page.getByRole("button", { name: "Search", exact: true }).click();
  await page.getByRole("button", { name: /^All( \d+)?$/ }).first().click();
  await page.waitForTimeout(900);
  check("R2: search by order number", (await page.locator("tbody tr", { hasText: o4.name }).count()) >= 1 && !(await page.locator("tbody tr", { hasText: o.name }).count()));
  await page.goto(`${APP}/customer-app?newReturn=${encodeURIComponent(o4.name)}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(1000);
  check("R2: 'Create return' link from an order opens the form for it", await page.locator(".modal").last().getByText(o4.name).first().isVisible());
  await page.locator(".modal").last().getByRole("button", { name: "Close", exact: true }).click();

  /* Cancellations: mark refunded (asks for a reference) */
  await tab("Cancellations");
  const crow = page.locator("tr", { hasText: paid.name });
  check("prepaid cancel listed with refund needed", await crow.getByRole("button", { name: "Mark refunded" }).isVisible(), paid.name);
  await crow.getByRole("button", { name: "Mark refunded" }).click();
  await page.waitForTimeout(900);
  check("marked refunded with reference", await crow.getByText(`UIREF-${run}`).isVisible());
  await shot("cancellations");

  /* Reviews: approve */
  await tab("Reviews");
  const card = page.locator(".card .card", { hasText: `UI check review ${run}` });
  check("pending review shown with photo", (await card.isVisible()) && (await card.locator("img").count()) === 1);
  await shot("reviews");
  await card.getByRole("button", { name: "Approve (show in the app)" }).click();
  await page.waitForTimeout(800);
  await page.getByRole("button", { name: "Approved", exact: true }).click();
  await page.waitForTimeout(800);
  check("review approved", await page.locator(".card .card", { hasText: `UI check review ${run}` }).isVisible());

  /* R4: inwarding, damaged stock and claims screens open */
  await tab("Inwarding & QC");
  await page.getByRole("button", { name: "Open / continue today's sheet" }).click();
  await page.waitForTimeout(1000);
  check("R4: inwarding sheet opens with the scan box", (await page.getByText(/^RIM-\d{4}/).first().isVisible()) && (await page.getByPlaceholder(/Scan or type/).isVisible()));
  await shot("inwarding");
  await tab("Damaged stock");
  check("R4: damaged stock screen", await page.getByText(/never offered for sale/).isVisible());
  await tab("Claims");
  check("R4: claims screen", await page.getByRole("button", { name: "Sent", exact: true }).isVisible());
  check("R4: screens load without API errors", !apiFails.some((x) => /inward-sheets|damaged-stock|claims/.test(x)), apiFails.filter((x) => /inward-sheets|damaged-stock|claims/.test(x)).join("; "));

  /* Rules: change and put back */
  await tab("Rules");
  const photoReq = page.locator("label", { hasText: "Photos required" }).locator("input[type=checkbox]");
  const videoOk = page.locator("label", { hasText: "Accept videos" }).locator("input[type=checkbox]");
  check("rules: photos required, videos off", (await photoReq.isChecked()) && !(await videoOk.isChecked()) && !(await page.locator("label", { hasText: "Video required on every request" }).count()));
  const vmax = page.locator("label, .field", { hasText: "Video max MB" }).locator("input").first();
  check("rules show video limit 300 MB", (await vmax.inputValue()) === "300", await vmax.inputValue());
  await vmax.fill("250");
  await page.getByRole("button", { name: "Save rules" }).click();
  await toastOk();
  await tab("Reviews");
  await tab("Rules");
  check("rule change saved", (await vmax.inputValue()) === "250");
  await shot("rules");
  await vmax.fill("300");
  await page.getByRole("button", { name: "Save rules" }).click();
  await toastOk();
  check("rule put back to 300", (await call("GET", "/returns/policy")).body.data.uploads.video_max_mb === 300);

  /* R3: screens for the per-reason settings and the product rules */
  const win = page.getByLabel("Window for Defective");
  check("rules: per-reason settings shown", await win.isVisible());
  await win.fill("30");
  await page.getByRole("button", { name: "Save reason settings" }).click();
  await toastOk();
  const pol1 = (await call("GET", "/returns/policy")).body.data;
  check("rules: a reason's own window saved (the app sees 30 days for Defective)", pol1.reason_policies?.find((x) => x.code === "defective")?.window_days === 30, JSON.stringify(pol1.reason_policies?.find((x) => x.code === "defective")));
  await page.getByRole("button", { name: "Add rule" }).click();
  await page.getByLabel(/Rule \d+ name/).last().fill(`UI rule ${run}`);
  await page.getByLabel(/Rule \d+ values/).last().fill("ui-test-tag");
  await page.getByRole("button", { name: "Save product rules" }).click();
  await toastOk();
  const pol2 = (await call("GET", "/returns/policy")).body.data;
  check("rules: a product rule saved from the screen", (pol2.product_rules || []).some((x) => x.name === `UI rule ${run}`), JSON.stringify(pol2.product_rules?.map((x) => x.name)));
  await shot("r3-rules");
  // put both back
  await fetch(`${APP}/api/app-requests/policy`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-org": String(org._id) }, body: JSON.stringify({ returns: { reasonPolicies: [], rules: [] } }) });

  /* API keys: create (shown once — no screenshot while on screen), then switch off */
  await tab("API keys");
  await shot("keys");
  await page.getByPlaceholder("e.g. Customer app (India)").fill(`UI check key ${run}`);
  await page.getByRole("button", { name: "Create key" }).click();
  await page.waitForTimeout(800);
  const shown = await page.locator("input[readonly]").first().inputValue();
  check("new key shown once, test format", /^oxk_test_[A-Za-z0-9]{40}$/.test(shown), "value not printed");
  const okNew = await fetch(`${API}/me`, { headers: { authorization: `Bearer ${shown}` } });
  check("the key works", okNew.status === 200, `HTTP ${okNew.status}`);
  await page.getByRole("button", { name: "I've copied it" }).click();
  await page.waitForTimeout(400);
  check("switched-off keys hidden until asked", !(await page.locator("tr", { hasText: "Self-test read-only" }).count()));
  const krow = page.locator("tr", { hasText: `UI check key ${run}` });
  check("key listed by its first characters only", (await krow.innerText()).includes(shown.slice(0, 15)) && !(await krow.innerText()).includes(shown.slice(15)));
  await krow.getByRole("button", { name: "Switch off" }).click();
  await page.locator(".modal").getByRole("button", { name: "Switch off", exact: true }).click();
  await page.waitForTimeout(800);
  check("switched-off key leaves the list", !(await krow.count()));
  const offNew = await fetch(`${API}/me`, { headers: { authorization: `Bearer ${shown}` } });
  check("switched off → refused at once", offNew.status === 401, `HTTP ${offNew.status}`);
  await shot("keys-after");

  /* Webhooks */
  await tab("Webhooks");
  check("webhooks and recent deliveries shown", await page.getByText("Recent deliveries").isVisible());
  await shot("webhooks");

  /* Phone width */
  try {
    const m = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await m.addInitScript(([t, oid]) => {
      localStorage.setItem("mgi_token", t);
      localStorage.setItem("ordexago_org", oid);
    }, [token, String(org._id)]);
    const mp = await m.newPage();
    mp.on("pageerror", (e) => consoleErrors.push(`page error (phone): ${e.message.slice(0, 200)}`));
    await mp.goto(`${APP}/customer-app`, { waitUntil: "networkidle" });
    await mp.getByRole("button", { name: /^All( \d+)?$/ }).first().click();
    await mp.waitForTimeout(800);
    const over = await mp.evaluate(() => document.documentElement.scrollWidth - 390); // the phone's real width (a phone browser widens innerWidth to fit wide content)
    check("phone width: page doesn't scroll sideways", over <= 2, `${over}px wider`);
    await shot("phone-requests", mp);
    await mp.locator("tr", { hasText: r1.number }).getByRole("button", { name: r1.number }).click({ timeout: 8000 });
    await mp.waitForTimeout(1000);
    check("phone: request opens from its number", await mp.getByText("UI check: leg broken").isVisible());
    const wide = await mp.evaluate(() => { const m = document.querySelector(".modal"); return m ? Math.round(m.getBoundingClientRect().right - 390) : 999; });
    check("phone: request dialog fits the screen", wide <= 1, `${wide}px past the right edge`);
    check("phone: dialog close button on screen", await mp.locator(".modal").getByRole("button", { name: "Close" }).isVisible() && (await mp.locator(".modal").getByRole("button", { name: "Close" }).boundingBox()).x + 20 <= 390);
    check("phone: photo on screen", ((await mp.locator(".modal img").first().boundingBox())?.x ?? 999) + 40 <= 390);
    await shot("phone-request-open", mp);

  } catch (e) {
    check("phone width screens", false, e.message.split("\n")[0]);
  }
  /* M1 screens: Contacts (timeline, consent) and Templates (form with live rule check) */
  try {
    const cph = String(9300000000 + crypto.randomInt(0, 9999999));
    await call("POST", "/events", { body: { id: `ui_${run}_1`, kind: "cart_abandoned", phone: cph, name: "UI Contact", occurred_at: new Date(Date.now() - 60000).toISOString(), data: { value: 3499 } } });
    await call("POST", "/push-devices", { body: { phone: cph, token: `ExponentPushToken[uicheck${run}abcdef]`, platform: "android" } });
    await page.goto(`${APP}/marketing/contacts`, { waitUntil: "networkidle" });
    await page.getByPlaceholder("Name, email or phone").fill(cph.slice(-6));
    await page.waitForTimeout(1200);
    check("M1 Contacts: the app's contact is listed", await page.locator("tr", { hasText: cph }).isVisible(), cph);
    await page.locator("tr", { hasText: cph }).click();
    await page.waitForTimeout(1200);
    check("M1 Contacts: timeline shows the app event", await page.locator(".modal").getByText("cart abandoned").isVisible());
    check("M1 Contacts: app device listed", await page.locator(".modal").getByText("android").isVisible());
    await shot("m1-contact");
    await page.locator(".modal").getByRole("button", { name: "Close" }).first().click();
    await page.goto(`${APP}/marketing/templates`, { waitUntil: "networkidle" });
    await page.getByRole("button", { name: "+ New template" }).click();
    await page.waitForTimeout(500);
    const modal = page.locator(".modal");
    await modal.locator("textarea").fill("{{1}} your order is ready");
    await page.waitForTimeout(1500);
    check("M1 Templates: rule problems shown while typing", await modal.getByText(/start or end with a variable/).isVisible());
    await shot("m1-template-form");
    await modal.getByRole("button", { name: "Close" }).first().click();
    await page.goto(`${APP}/marketing/journey-builder`, { waitUntil: "networkidle" });
    check("M2 Journey builder: page and daily limit", await page.getByText(/Daily limit per person/).isVisible());
    await page.getByRole("button", { name: "New Journey" }).click();
    await page.waitForTimeout(500);
    check("M2 Journey builder: launch starters listed", await page.locator(".modal").getByText("COD confirmation (tag only)").isVisible());
    // A ready-made journey already in the list isn't offered again (27 Dec 2026): open that one instead.
    const ppCard = page.locator(".modal button.card", { hasText: "Post-purchase follow-up" });
    const fresh = (await ppCard.count()) > 0;
    if (fresh) await ppCard.click();
    else {
      check("M2 Journey builder: a journey already in the list isn't offered again", await page.locator(".modal").getByText(/Not shown because you already have them/).isVisible());
      await page.keyboard.press("Escape");
      await page.waitForTimeout(300);
      await page.locator("tr", { hasText: "Post-purchase follow-up" }).first().click();
    }
    await page.waitForTimeout(1500);
    check("M2 Journey builder: starter opens as a draft with what's missing", !fresh || (await page.locator(".modal").getByText(/Before it can be switched on/).isVisible()));
    check("M2 Journey builder: its steps (wait, check, WhatsApp)", await page.locator(".modal").getByText("Check & branch").first().isVisible());
    await shot("m2-journey-editor");
    if (fresh) await page.locator(".modal").getByRole("button", { name: "Archive" }).click().catch(() => {});
    await page.waitForTimeout(300);
    // M8: tracking page settings
    await page.goto(`${APP}/marketing/tracking-page`, { waitUntil: "networkidle" });
    check("M8 Tracking page: settings page with ratings", (await page.getByText("Google review link").isVisible()) && (await page.getByText("Latest delivery ratings").isVisible()));
    await shot("m8-tracking-page");
    // M9: inbox team page
    await page.goto(`${APP}/inbox/team`, { waitUntil: "networkidle" });
    check("M9 Inbox team: statistics, auto-assign, Meta callbacks", (await page.getByText("Typical first reply").first().isVisible()) && (await page.getByText(/Give each new unassigned chat/).isVisible()) && (await page.getByText("Meta data requests").isVisible()));
    await shot("m9-inbox-team");
    // Milestone 3: QC overdue tab on the returns board
    await page.goto(`${APP}/customer-app`, { waitUntil: "networkidle" });
    const qo = page.getByRole("button", { name: /QC overdue/ });
    check("M3 returns board: 'QC overdue' tab", await qo.isVisible());
    await qo.click();
    await page.waitForTimeout(1500);
    await shot("m3-qc-overdue");
    // M7: web push page
    await page.goto(`${APP}/marketing/web-push`, { waitUntil: "networkidle" });
    check("M7 Web push: set-up steps and the prompt", (await page.getByText("Set-up (once)").isVisible()) && (await page.getByText("Sign-up prompt").isVisible()));
    await shot("m7-web-push");
    await page.goto(`${APP}/customer-app`, { waitUntil: "networkidle" });
    // R7: returns analytics tab
    await page.getByRole("button", { name: "Analytics", exact: true }).first().click();
    await page.waitForTimeout(2500);
    check("R7 returns analytics: figures, months and top products", (await page.getByText("Top 10 products returned").isVisible()) && (await page.getByText("By month").isVisible()));
    await shot("r7-returns-analytics");
    const m2 = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await m2.addInitScript(([t, oid]) => {
      localStorage.setItem("mgi_token", t);
      localStorage.setItem("ordexago_org", oid);
    }, [token, String(org._id)]);
    const mp2 = await m2.newPage();
    mp2.on("pageerror", (e) => consoleErrors.push(`page error (phone): ${e.message.slice(0, 200)}`));
    await mp2.goto(`${APP}/marketing/contacts`, { waitUntil: "networkidle" });
    const over2 = await mp2.evaluate(() => document.documentElement.scrollWidth - 390);
    check("M1 phone width: Contacts doesn't scroll sideways", over2 <= 2, `${over2}px wider`);
    await mp2.goto(`${APP}/marketing/journey-builder`, { waitUntil: "networkidle" });
    const over4 = await mp2.evaluate(() => document.documentElement.scrollWidth - 390);
    check("M2 phone width: Journey builder doesn't scroll sideways", over4 <= 2, `${over4}px wider`);
    await mp2.goto(`${APP}/marketing/templates`, { waitUntil: "networkidle" });
    const over3 = await mp2.evaluate(() => document.documentElement.scrollWidth - 390);
    check("M1 phone width: Templates doesn't scroll sideways", over3 <= 2, `${over3}px wider`);
    await shot("m1-phone-templates", mp2);
    await m2.close();
  } catch (e) {
    check("M1 screens", false, e.message.split("\n")[0]);
  }
  const errs = consoleErrors.filter((e) => !/favicon|manifest/.test(e));
  check("no browser errors", !errs.length, errs.slice(0, 8).join(" | "));
  const unexpected = apiFails.filter((x) => !/\/api\/auth\/refresh/.test(x));
  check("no failed API calls", !unexpected.length, unexpected.slice(0, 8).join(" | "));
  await browser.close();

  // Clean up the temporary admin and keys.
  await User.updateOne({ _id: u._id }, { $set: { status: "inactive" } });
  await Membership.updateMany({ user: u._id }, { $set: { status: "inactive" } });
  await AppKey.updateMany({ name: /^UI check/, organization: org._id, active: true }, { $set: { active: false, revokedAt: new Date(), revokedByName: "ui-check" } });
  const fails = results.filter((r) => !r.ok);
  console.log(`== UI ${results.length - fails.length} passed, ${fails.length} failed`);
  printShots(SHOTS);
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error(`uiCheck crashed: ${e.stack || e.message}`);
  try {
    const User = require("../src/models/User");
    const { AppKey } = require("../src/models/Integration_App");
    await User.updateOne({ email: "ui-check@example.invalid" }, { $set: { status: "inactive" } });
    await AppKey.updateMany({ name: /^UI check/, active: true }, { $set: { active: false, revokedAt: new Date(), revokedByName: "ui-check" } });
    const SH = path.join(require("../src/utils/integration/media").DIR, "uicheck");
    printShots(SH);
  } catch {}
  process.exit(1);
});
