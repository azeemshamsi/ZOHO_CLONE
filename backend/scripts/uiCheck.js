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
  const tabs = ["Return requests", "Cancellations", "Reviews", "Rules", "API keys", "Webhooks"];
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
  await modal.getByRole("button", { name: "Pickup booked…" }).click();
  const inputs = modal.locator("input:not([type=number])");
  await inputs.nth(0).fill("Test Courier");
  await inputs.nth(1).fill(`UIAWB${run}`);
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  check("pickup booked saved with AWB", await page.getByText(`UIAWB${run}`).first().isVisible());
  await modal.getByRole("button", { name: "Picked up", exact: true }).click();
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  await modal.getByRole("button", { name: "Close (received / replaced)…" }).click();
  await modal.getByRole("button", { name: "Save", exact: true }).click();
  await toastOk();
  check("closed", await modal.getByText("Closed").first().isVisible());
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
  for (const s of ["Approved", "Pickup booked", "Picked up", "Closed", "Rejected", "Withdrawn by customer", "All"]) {
    await page.getByRole("button", { name: s, exact: true }).first().click();
    await page.waitForTimeout(500);
  }
  check("every status filter loads", !apiFails.some((x) => x.includes("/app-requests/returns")), apiFails.filter((x) => x.includes("/app-requests/returns")).join("; "));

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
    await mp.getByRole("button", { name: "All", exact: true }).first().click();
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
