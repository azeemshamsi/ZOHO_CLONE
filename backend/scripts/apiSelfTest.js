/**
 * Test copy only: calls every customer-app API endpoint on this server (made-up data), checks the answers,
 * checks signed webhook deliveries end to end, and prints PASS / FAIL lines. Uses temporary API keys created
 * here (never printed) and switches them off at the end.
 *   node scripts/apiSelfTest.js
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
  console.error("apiSelfTest: test copy only");
  process.exit(1);
}
const crypto = require("crypto");
const mongoose = require("mongoose");
const BASE = `http://127.0.0.1:${process.env.PORT || 8090}/api/integration/v1`;
const PUBLIC = `${(process.env.APP_URL || "").replace(/\/$/, "")}/api/integration/v1`;
const results = [];
let KEY = "";
const EXAMPLES = new Map();
const trim = (v, d = 0) => (Array.isArray(v) ? v.slice(0, 2).map((x) => trim(x, d + 1)) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === "events" && Array.isArray(x) ? x.slice(0, 2) : trim(x, d + 1)])) : v);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(method, path, { body, key = KEY, headers = {}, raw } = {}) {
  const h = { ...(key ? { authorization: `Bearer ${key}` } : {}), ...headers };
  let payload;
  if (raw) payload = raw;
  else if (body !== undefined) {
    h["content-type"] = "application/json";
    payload = JSON.stringify(body);
  }
  const r = await fetch(`${BASE}${path}`, { method, headers: h, body: payload });
  let j = null;
  const text = await r.text();
  try {
    j = JSON.parse(text);
  } catch {
    j = { raw: text.slice(0, 200) };
  }
  // One example per endpoint + status for the hand-over document (made-up data; no keys).
  const route = `${method} ${path.split("?")[0].replace(/[a-f0-9]{24}/g, "{id}").replace(/%23\d+|\/\d{10,}/g, (m) => (m.startsWith("/") ? "/{ref}" : "{ref}"))}`;
  const ek = `${route} ${r.status}`;
  if (!EXAMPLES.has(ek) && !raw && route.indexOf("/sandbox/webhook-echo") < 0) EXAMPLES.set(ek, { method, path, request: body ?? null, idempotency: headers["idempotency-key"] ? true : undefined, status: r.status, response: trim(j) });
  return { status: r.status, body: j, headers: r.headers };
}
function check(name, ok, detail = "") {
  results.push({ name, ok: !!ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}
async function expect(name, method, path, status, opts = {}, more) {
  const r = await call(method, path, opts);
  let ok = r.status === status;
  let note = `HTTP ${r.status}${r.body?.error ? ` ${r.body.error.code}` : ""}`;
  if (ok && more) {
    const m = more(r);
    if (m !== true) (ok = false), (note += ` · ${m}`);
  }
  check(name, ok, note);
  return r;
}

async function main() {
  await mongoose.connect(process.env.MONGODB_URI);
  const Organization = require("../src/models/Organization");
  const { AppKey } = require("../src/models/Integration_App");
  const C = require("../src/utils/integration/core");
  const org = await Organization.findOne({ name: "Wooden Twist India — TEST" });
  // Start from the default return rules (a run that stopped half-way may have left test rules behind).
  await require("../src/models/Integration_App").AppPolicy.updateOne({ organization: org?._id }, { $set: { "returns.reasonPolicies": [], "returns.rules": [] } });
  if (!org) throw new Error("no test company — run testSetup first");
  const { key } = await C.createKey(org._id, null, { name: "Self-test (temporary)", scopes: ["read", "write"] });
  const { key: roKey } = await C.createKey(org._id, null, { name: "Self-test read-only (temporary)", scopes: ["read"] });
  KEY = key;
  const runId = crypto.randomBytes(4).toString("hex");
  // Phone numbers unique to this run (made-up), so earlier runs don't change the counts.
  const base = 9100000000 + crypto.randomInt(0, 89999999);
  const PH = (i) => String(base + i);

  console.log(`== Customer-app API self-test on ${BASE} (${new Date().toISOString()})`);
  // Fresh made-up orders for this run (so it can run again and again)
  const mk = async (phone, payment, lines, minutes_ago = 0, tags = []) => (await call("POST", "/sandbox/orders", { body: { phone, name: `Run ${runId}`, payment, lines, minutes_ago, tags } })).body.data;

  /* auth */
  await expect("openapi.json is public", "GET", "/openapi.json", 200, { key: "" }, (r) => (r.body.openapi === "3.0.3" ? true : "not OpenAPI 3"));
  await expect("no key → 401", "GET", "/me", 401, { key: "" });
  await expect("live-format key on test → 401 wrong_environment", "GET", "/me", 401, { key: `oxk_live_${"a".repeat(40)}` }, (r) => (r.body.error.code === "wrong_environment" ? true : r.body.error.code));
  await expect("unknown key → 401", "GET", "/me", 401, { key: `oxk_test_${"b".repeat(40)}` });
  await expect("GET /me", "GET", "/me", 200, {}, (r) => (r.body.sandbox === true ? true : "not sandbox"));

  let hook = null;
  /* webhooks first so staff actions produce events */
  const echoUrl = `${PUBLIC}/sandbox/webhook-echo`;
  await expect("webhook: http URL refused → 400", "POST", "/webhooks", 400, { body: { url: "http://example.com/hook", events: ["*"] } });
  await expect("webhook: private address refused → 400", "POST", "/webhooks", 400, { body: { url: "https://127.0.0.1/hook", events: ["*"] } });
  // a run that was stopped part-way leaves its echo webhook on: switch those off (each would deliver every event again)
  for (const h of ((await call("GET", "/webhooks")).body.data || []).filter((x) => x.active && x.url === echoUrl)) await call("DELETE", `/webhooks/${h.id}`);
  const wh = await call("POST", "/webhooks", { body: { url: echoUrl, events: ["*"] } });
  check("register webhook (secret shown once)", wh.status === 201 && /^whsec_/.test(wh.body.data?.secret || ""), `HTTP ${wh.status}${wh.body.error ? ` ${wh.body.error.message}` : ""}`);
  if (wh.status === 201) {
    hook = wh.body.data;
    await expect("list webhooks hides the secret", "GET", "/webhooks", 200, {}, (r) => (r.body.data.some((h) => h.id === hook.id && !h.secret) ? true : "secret shown"));
    await expect("webhook test ping delivered", "POST", `/webhooks/${hook.id}/test`, 200, {}, (r) => (r.body.data.state === "ok" ? true : `${r.body.data.state} ${r.body.data.error || r.body.data.http_status}`));
  }

  /* orders */
  await expect("list orders needs a filter → 400", "GET", "/orders", 400);
  const list = await expect("list by phone (any format)", "GET", "/orders?phone=%2B91%2090000%2000001", 200, {}, (r) => (r.body.data.length >= 2 && r.body.data.every((o) => o.phone === "+919000000001") ? true : `got ${r.body.data.length}`));
  await expect("partial phone matches nothing", "GET", "/orders?phone=90000000", 200, {}, (r) => (r.body.data.length === 0 ? true : `got ${r.body.data.length}`));
  await expect("list by order number", "GET", "/orders?order_number=900103", 200, {}, (r) => (r.body.data[0]?.name === "#900103" ? true : "missing"));
  await expect("list updated since + paging", "GET", "/orders?updated_since=2020-01-01T00:00:00Z&limit=3", 200, {}, (r) => (r.body.data.length === 3 && r.body.next_cursor ? true : "no cursor"));
  await expect("get order by name", "GET", "/orders/%23900103", 200, {}, (r) => (r.body.data.lines?.length && r.body.data.status_history?.length ? true : "no lines/history"));
  const o3 = list.body.data[0];
  await expect("get order by Shopify id", "GET", `/orders/${o3.shopify_order_id}`, 200);
  await expect("unknown order → 404", "GET", "/orders/%23123", 404);
  await expect("tracking: AWB, link, events", "GET", "/orders/%23900102/tracking", 200, {}, (r) => (r.body.data.shipments[0]?.awb && r.body.data.shipments[0].tracking_url && r.body.data.tracking_status === "out_for_delivery" ? true : JSON.stringify(r.body.data.shipments[0] || {}).slice(0, 80)));
  await expect("payment: COD marked paid with COD tag stays COD", "GET", "/orders/%23900103/payment", 200, {}, (r) => (r.body.data.mode === "cod" && r.body.data.cod_status === "with_courier" ? true : `${r.body.data.mode}/${r.body.data.cod_status}`));
  await expect("payment: store credit + COD = partial, COD = rest", "GET", "/orders/%23900104/payment", 200, {}, (r) => (r.body.data.mode === "partial" && r.body.data.paid === 500 && r.body.data.cod_amount === 1999 ? true : `${r.body.data.mode} paid ${r.body.data.paid} cod ${r.body.data.cod_amount}`));
  await expect("payment: store credit + online = prepaid", "GET", "/orders/%23900105/payment", 200, {}, (r) => (r.body.data.mode === "prepaid" ? true : r.body.data.mode));
  await expect("invoice: none yet → data null", "GET", "/orders/%23900103/invoice", 200, {}, (r) => (r.body.data === null ? true : "not null"));

  /* address change */
  const fresh = await mk(PH(1), "cod_tagged", [{ sku: "TEST-CHAIR-01", price: 8999 }], 5);
  await expect("change address: wrong phone → 403", "PATCH", `/orders/${fresh.id}`, 403, { body: { phone: "9000000999", shipping_address: { city: "Delhi" } } });
  await expect("change address: bad PIN → 400", "PATCH", `/orders/${fresh.id}`, 400, { body: { phone: PH(1), shipping_address: { zip: "12" } } });
  await expect("change address before booking", "PATCH", `/orders/${fresh.id}`, 200, { body: { phone: PH(1), shipping_address: { address1: "5 New Road", city: "New Delhi", zip: "110001" } } }, (r) => (r.body.data.shipping_address.zip === "110001" && /sandbox/.test(r.body.shopify.note) ? true : "not changed"));
  await expect("change address after courier booked → 409", "PATCH", "/orders/%23900112", 409, { body: { phone: "9000000006", shipping_address: { city: "X" } } });

  /* cancel + idempotency */
  const idem = `selftest-${runId}-cancel`;
  await expect("cancel (COD, within 1 h)", "POST", `/orders/${fresh.id}/cancel`, 200, { body: { phone: PH(1), reason: "changed mind" }, headers: { "idempotency-key": idem } }, (r) => (r.body.data.order.status === "cancelled" && r.body.data.refund_needed === false ? true : "not cancelled"));
  await expect("same Idempotency-Key → same answer, replayed", "POST", `/orders/${fresh.id}/cancel`, 200, { body: { phone: PH(1), reason: "changed mind" }, headers: { "idempotency-key": idem } }, (r) => (r.headers.get("idempotent-replayed") === "true" ? true : "not replayed"));
  await expect("same Idempotency-Key, different body → 422", "POST", `/orders/${fresh.id}/cancel`, 422, { body: { phone: PH(1), reason: "other" }, headers: { "idempotency-key": idem } });
  await expect("cancel again → 409 already_cancelled", "POST", `/orders/${fresh.id}/cancel`, 409, { body: { phone: PH(1) } }, (r) => (r.body.error.code === "already_cancelled" ? true : r.body.error.code));
  const paidNew = await mk(PH(2), "prepaid_cashfree", [{ sku: "TEST-LAMP-04", price: 2499 }], 10);
  await expect("cancel prepaid → refund flagged for staff", "POST", `/orders/${paidNew.id}/cancel`, 200, { body: { phone: PH(2) } }, (r) => (r.body.data.refund_needed === true && r.body.data.refund_amount === 2499 ? true : "no refund flag"));
  const old = await mk(PH(3), "cod_tagged", [{ sku: "TEST-CHAIR-01", price: 8999 }], 61);
  await expect("cancel after 1 h → 409 window_passed", "POST", `/orders/${old.id}/cancel`, 409, { body: { phone: PH(3) } }, (r) => (r.body.error.code === "window_passed" ? true : r.body.error.code));
  const sale = await mk(PH(4), "cod_tagged", [{ sku: "TEST-SALE-05", price: 3999, discount: 800 }], 5);
  await expect("cancel sale item → 409 sale_item", "POST", `/orders/${sale.id}/cancel`, 409, { body: { phone: PH(4) } }, (r) => (r.body.error.code === "sale_item" ? true : r.body.error.code));
  await expect("cancel after courier booked → 409", "POST", "/orders/%23900112/cancel", 409, { body: { phone: "9000000006" } }, (r) => (r.body.error.code === "courier_booked" ? true : r.body.error.code));
  await expect("read-only key can't write → 403", "POST", `/orders/${sale.id}/cancel`, 403, { key: roKey, body: { phone: PH(4) } });

  /* customers, products, delivery */
  await expect("customer by phone (from orders)", "GET", "/customers?phone=9000000002", 200, {}, (r) => (r.body.data?.orders_count >= 2 && r.body.data.addresses.length ? true : "missing"));
  await expect("customer with no orders → null", "GET", "/customers?phone=9111111111", 200, {}, (r) => (r.body.data === null ? true : "not null"));
  await expect("products", "GET", "/products?limit=3", 200, {}, (r) => (r.body.data.length === 3 && r.body.next_cursor ? true : "missing"));
  await expect("product by SKU with stock", "GET", "/products?sku=TEST-CHAIR-01", 200, {}, (r) => (r.body.data[0]?.available >= 0 ? true : "missing"));
  await expect("stock for SKUs", "GET", "/stock?skus=TEST-CHAIR-01,TEST-LAMP-04,NOPE", 200, {}, (r) => (r.body.data.length === 3 && r.body.data[2].found === false ? true : "wrong"));
  await expect("delivery estimate", "GET", "/delivery-estimate?pincode=247001", 200, {}, (r) => (r.body.data.serviceable === true && r.body.data.city === "Saharanpur" ? true : JSON.stringify(r.body.data)));
  await expect("delivery estimate bad PIN → 400", "GET", "/delivery-estimate?pincode=12", 400);

  /* uploads — photos only (videos are a setting, off) */
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(2000)]);
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), crypto.randomBytes(5000)]);
  const up1 = await expect("upload photo", "POST", "/uploads", 201, { raw: jpg, headers: { "content-type": "image/jpeg" } }, (r) => (r.body.data.kind === "image" ? true : "not image"));
  const up2 = await expect("upload photo 2", "POST", "/uploads", 201, { raw: Buffer.concat([jpg, crypto.randomBytes(10)]), headers: { "content-type": "image/jpeg" } });
  const up3 = await expect("upload photo 3", "POST", "/uploads", 201, { raw: Buffer.concat([jpg, crypto.randomBytes(20)]), headers: { "content-type": "image/jpeg" } });
  await expect("upload video while videos are off → 415 video_not_allowed", "POST", "/uploads", 415, { raw: mp4, headers: { "content-type": "video/mp4" } }, (r) => (r.body.error.code === "video_not_allowed" ? true : r.body.error.code));
  await expect("video bytes sent as a photo → 415 video_not_allowed", "POST", "/uploads", 415, { raw: mp4, headers: { "content-type": "image/jpeg" } }, (r) => (r.body.error.code === "video_not_allowed" ? true : r.body.error.code));
  await expect("upload text file → 415", "POST", "/uploads", 415, { raw: Buffer.from("hello this is not a picture"), headers: { "content-type": "image/jpeg" } });
  await expect("upload too large photo → 413", "POST", "/uploads", 413, { raw: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(11 * 1024 * 1024)]), headers: { "content-type": "image/jpeg" } });
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(9 * 1024 * 1024)]);
  await expect("upload 9 MB photo in one request (streamed to disk)", "POST", "/uploads", 201, { raw: big, headers: { "content-type": "image/jpeg" } }, (r) => (r.body.data.size === big.length ? true : `size ${r.body.data.size}`));
  // Resumable: a 9 MB photo in two chunks, with a repeated chunk and a resume check.
  const vid = big;
  const ses = await expect("start resumable upload", "POST", "/uploads/sessions", 201, { body: { size: vid.length, content_type: "image/jpeg" } }, (r) => (r.body.data.chunk_size === 8388608 && r.body.data.received === 0 ? true : JSON.stringify(r.body.data)));
  const sid = ses.body.data.id;
  const CH = ses.body.data.chunk_size;
  const put = (from, to, buf = vid) => call("PUT", `/uploads/sessions/${sid}`, { raw: buf.slice(from, to + 1), headers: { "content-type": "application/octet-stream", "content-range": `bytes ${from}-${to}/${vid.length}` } });
  let pr = await put(0, CH - 1);
  check("chunk 1 accepted", pr.status === 200 && pr.body.data.received === CH, `HTTP ${pr.status}`);
  pr = await put(0, CH - 1);
  check("same chunk again → 409 wrong_offset (says where to carry on)", pr.status === 409 && pr.body.error.code === "wrong_offset", `HTTP ${pr.status} ${pr.body.error?.code}`);
  await expect("where the upload stands (resume)", "GET", `/uploads/sessions/${sid}`, 200, {}, (r) => (r.body.data.received === CH && r.body.data.state === "uploading" ? true : JSON.stringify(r.body.data)));
  pr = await put(CH, vid.length - 1);
  check("last chunk completes the upload → 201 with media", pr.status === 201 && pr.body.data.state === "complete" && pr.body.data.media?.kind === "image" && pr.body.data.media.size === vid.length, `HTTP ${pr.status} ${JSON.stringify(pr.body.data || pr.body.error)}`);
  const upR = pr.body.data.media;
  await expect("resumable upload over the photo limit → 413", "POST", "/uploads/sessions", 413, { body: { size: 11 * 1024 * 1024, content_type: "image/jpeg" } });
  await expect("resumable video upload while videos are off → 415", "POST", "/uploads/sessions", 415, { body: { size: 5000, content_type: "video/mp4" } }, (r) => (r.body.error.code === "video_not_allowed" ? true : r.body.error.code));
  const ses2 = (await call("POST", "/uploads/sessions", { body: { size: 5000, content_type: "image/jpeg" } })).body.data;
  const bad1 = await call("PUT", `/uploads/sessions/${ses2.id}`, { raw: Buffer.alloc(5000, 65), headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-4999/5000" } });
  check("resumable upload that isn't a photo → 415", bad1.status === 415, `HTTP ${bad1.status}`);

  /* returns (after a minute's pause, so the 60-writes-a-minute limit isn't reached mid-test) */
  await sleep(61000);
  await expect("returns policy", "GET", "/returns/policy", 200, {}, (r) => { const d = r.body.data; return d.window_days === 7 && d.video_required === false && d.video_allowed === false && d.photo_required === true && d.min_photos === 1 && !d.uploads.types.some((t) => t.startsWith("video/")) ? true : JSON.stringify({ v: d.video_required, va: d.video_allowed, p: d.photo_required, t: d.uploads.types }); });
  const dlv = await mk(PH(5), "cod_tagged", [{ sku: "TEST-CHAIR-01", price: 8999 }, { sku: "TEST-SALE-05", price: 3999, discount: 800 }], 3 * 24 * 60);
  for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${dlv.id}/advance`, { body: { to, days_ago: 1 } });
  const el = await expect("eligibility per line", "GET", `/orders/${dlv.id}/returns/eligibility?phone=${PH(5)}`, 200, {}, (r) => (r.body.data.eligible && r.body.data.lines[1].allowed_types.join() === "replacement" && r.body.data.photo_required === true && r.body.data.video_allowed === false ? true : JSON.stringify(r.body.data.lines.map((l) => l.allowed_types))));
  await expect("eligibility wrong phone → 403", "GET", `/orders/${dlv.id}/returns/eligibility?phone=9000000999`, 403);
  const old10 = await mk(PH(8), "store_credit_online", [{ sku: "TEST-CHAIR-01", price: 8999 }], 15 * 24 * 60);
  for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${old10.id}/advance`, { body: { to, days_ago: 10 } });
  await expect("eligibility after 7 days → not eligible", "GET", `/orders/${old10.id}/returns/eligibility?phone=${PH(8)}`, 200, {}, (r) => (r.body.data.eligible === false && /7-day/.test(r.body.data.reason) ? true : r.body.data.reason));
  const [l1, l2] = el.body.data.lines;
  await expect("return without a photo → 400 photo_required", "POST", `/orders/${dlv.id}/returns`, 400, { body: { phone: PH(5), type: "return", reason: "other", items: [{ line_id: l1.line_id, quantity: 1 }], media_ids: [] } }, (r) => (r.body.error.code === "photo_required" ? true : r.body.error.code));
  await expect("change-of-mind return on sale line → 409", "POST", `/orders/${dlv.id}/returns`, 409, { body: { phone: PH(5), type: "return", reason: "other", items: [{ line_id: l2.line_id, quantity: 1 }], media_ids: [up2.body.data.id] } });
  const rr = await expect("return request with 2 photos (no video needed)", "POST", `/orders/${dlv.id}/returns`, 201, { body: { phone: PH(5), type: "return", reason: "other", items: [{ line_id: l1.line_id, quantity: 1 }], note: "doesn't fit", media_ids: [up2.body.data.id, up1.body.data.id] }, headers: { "idempotency-key": `selftest-${runId}-rr1` } }, (r) => (r.body.data.status === "requested" && r.body.data.media.length === 2 && r.body.data.media[0].url ? true : "wrong"));
  await expect("same upload can't be attached twice → 400", "POST", `/orders/${dlv.id}/returns`, 400, { body: { phone: PH(5), type: "replacement", reason: "damaged_in_transit", items: [{ line_id: l2.line_id, quantity: 1 }], media_ids: [up2.body.data.id] } });
  const rr2 = await expect("replacement for damaged sale line", "POST", `/orders/${dlv.id}/returns`, 201, { body: { phone: PH(5), type: "replacement", reason: "damaged_in_transit", items: [{ line_id: l2.line_id, quantity: 1 }], media_ids: [upR?.id || up3.body.data.id] } });
  await expect("quantity already requested → 409", "POST", `/orders/${dlv.id}/returns`, 409, { body: { phone: PH(5), type: "return", reason: "other", items: [{ line_id: l1.line_id, quantity: 1 }], media_ids: [] } });
  await expect("list returns by phone", "GET", `/returns?phone=${PH(5)}`, 200, {}, (r) => (r.body.data.length === 2 ? true : `got ${r.body.data.length}`));
  await expect("get return", "GET", `/returns/${rr.body.data.id}`, 200);
  const media = await fetch(rr.body.data.media[1].url.replace(PUBLIC, BASE));
  check("signed media link serves the file", media.status === 200 && media.headers.get("content-type") === "image/jpeg", `HTTP ${media.status}`);
  const vr = await fetch(rr.body.data.media[0].url.replace(PUBLIC, BASE), { headers: { range: "bytes=0-99" } });
  check("file link supports partial download (Range → 206)", vr.status === 206 && vr.headers.get("content-length") === "100" && /^bytes 0-99\//.test(vr.headers.get("content-range") || ""), `HTTP ${vr.status}`);
  await vr.arrayBuffer();
  const bad = await fetch(rr.body.data.media[1].url.replace(PUBLIC, BASE).replace(/.$/, "x"));
  check("altered media link → 404", bad.status === 404, `HTTP ${bad.status}`);
  await expect("update return note", "PATCH", `/returns/${rr.body.data.id}`, 200, { body: { phone: PH(5), note: "too big for the room" } }, (r) => (r.body.data.note === "too big for the room" ? true : "not saved"));
  await expect("cancel return (customer)", "POST", `/returns/${rr2.body.data.id}/cancel`, 200, { body: { phone: PH(5) } }, (r) => (r.body.data.status === "cancelled" ? true : r.body.data.status));
  await expect("cancel return wrong phone → 403", "POST", `/returns/${rr.body.data.id}/cancel`, 403, { body: { phone: "9000000999" } });

  /* reviews */
  await expect("review before delivery → 409", "POST", "/orders/%23900102/reviews", 409, { body: { phone: "9000000001", delivery_rating: 5 } });
  const up4 = (await call("POST", "/uploads", { raw: jpg, headers: { "content-type": "image/jpeg" } })).body.data;
  const rv = await expect("review with photo", "POST", `/orders/${dlv.id}/reviews`, 201, { body: { phone: PH(5), delivery_rating: 4, product_rating: 5, text: "Lovely chair", media_ids: [up4.id] } }, (r) => (r.body.data.status === "pending" ? true : r.body.data.status));
  await expect("second review on same order → 409", "POST", `/orders/${dlv.id}/reviews`, 409, { body: { phone: PH(5), delivery_rating: 3 } });
  await expect("rating out of range → 400", "POST", "/orders/%23900107/reviews", 400, { body: { phone: "9000000004", delivery_rating: 9 } });
  await expect("order's reviews", "GET", `/orders/${dlv.id}/reviews`, 200, {}, (r) => (r.body.data.length === 1 ? true : "wrong"));
  await expect("approved reviews (public) — none until staff approve", "GET", "/reviews?sku=TEST-CHAIR-01", 200, {}, (r) => (r.body.data.every((x) => !x.phone) ? true : "phone exposed"));

  /* staff side: approve the return and the review (as the test admin) */
  const User = require("../src/models/User");
  // A temporary staff login for the staff-side checks (made-up, random password never shown; switched off at the end).
  const Membership = require("../src/models/Membership");
  let admin = await User.findOne({ email: "self-test-staff@example.invalid" });
  if (!admin) {
    admin = new User({ name: "Self-test staff", email: "self-test-staff@example.invalid", organization: org._id, verified: true });
    await require("../src/utils/password").setPassword(admin, `${crypto.randomBytes(18).toString("base64")}aA1!`);
    await admin.save();
  }
  admin.status = "active";
  await admin.save();
  await Membership.updateOne({ user: admin._id, organization: org._id }, { $set: { role: "admin", status: "active" } }, { upsert: true });
  /* Open item 8: the test copy can't touch any WhatsApp number (no Meta credentials stored; outbound calls blocked) */
  {
    const Integration = require("../src/models/Integration");
    const withMeta = (await Integration.find({}, { organization: 1, meta: 1 })).filter((i) => i.meta?.token || i.meta?.phoneNumberId || i.meta?.wabaId).length;
    check("test copy: no company has WhatsApp / Meta credentials stored", withMeta === 0, `${withMeta} with credentials`);
    // The same guard the test server installs at start (src/server.js), tried here and then taken off again.
    const realFetch = globalThis.fetch;
    sandbox.guardFetch();
    let blocked = "";
    try {
      await fetch("https://graph.facebook.com/v26.0/me");
    } catch (e) {
      blocked = e.message;
    }
    check("test copy: a call to Meta (WhatsApp) is blocked before it leaves the server", /sandbox/.test(blocked), blocked);
    let expo = "";
    try {
      await fetch("https://exp.host/--/api/v2/push/send", { method: "POST", body: "[]" });
    } catch (e) {
      expo = e.message;
    }
    check("test copy: a call to Expo (app push) is blocked too", /sandbox/.test(expo), expo);
    globalThis.fetch = realFetch;
    delete globalThis.__oxSandboxFetch;
  }

  /* M1: app events and push devices */
  {
    const at = (min) => new Date(Date.now() - min * 60000).toISOString();
    const phA = PH(40);
    const ev = (id, o = {}) => ({ id: `${id}_${runId}`, kind: "cart_abandoned", phone: phA, occurred_at: at(5), data: { value: 4999, currency: "INR", items: [{ sku: "TEST-CHAIR-01", title: "Test chair", quantity: 1, price: 4999 }] }, ...o });
    await expect("M1 POST /events: cart_abandoned accepted → 201", "POST", "/events", 201, { body: ev("cart1") }, (r) => (r.body.data.status === "accepted" && r.body.data.event_id ? true : r.body.data.status));
    await expect("M1 POST /events: the same id again → 200 duplicate", "POST", "/events", 200, { body: ev("cart1") }, (r) => (r.body.data.status === "duplicate" ? true : r.body.data.status));
    await expect("M1 POST /events: same kind + phone within 48 h → 200 suppressed", "POST", "/events", 200, { body: ev("cart2", { occurred_at: at(2) }) }, (r) => (r.body.data.status === "suppressed" ? true : r.body.data.status));
    await expect("M1 POST /events: older than 3 days → 200 too_old (not stored)", "POST", "/events", 200, { body: ev("cart3", { occurred_at: at(4 * 1440) }) }, (r) => (r.body.data.status === "too_old" && r.body.data.event_id === null ? true : r.body.data.status));
    await expect("M1 POST /events: checkout_abandoned is its own kind → 201", "POST", "/events", 201, { body: ev("chk1", { kind: "checkout_abandoned", data: { value: 4999, url: "https://woodentwist.com/checkouts/x" } }) });
    await expect("M1 POST /events: back_in_stock_request → 201", "POST", "/events", 201, { body: ev("bis1", { kind: "back_in_stock_request", data: { product: { sku: "TEST-SHELF-03", title: "Test shelf" } } }) });
    await expect("M1 POST /events: signed_up with consent answers → 201", "POST", "/events", 201, { body: ev("sign1", { kind: "signed_up", phone: PH(41), email: `signup.${runId}@example.invalid`, name: "Self Test", data: {}, consent: { whatsapp: true, email: false } }) });
    await expect("M1 POST /events: unknown kind → 400 invalid_request", "POST", "/events", 400, { body: ev("bad1", { kind: "bought_a_sofa" }) }, (r) => (r.body.error.code === "invalid_request" ? true : r.body.error.code));
    await expect("M1 POST /events: bad phone → 400 invalid_phone", "POST", "/events", 400, { body: ev("bad2", { phone: "12345" }) }, (r) => (r.body.error.code === "invalid_phone" ? true : r.body.error.code));
    await expect("M1 POST /events: consent only with signed_up → 400", "POST", "/events", 400, { body: ev("bad3", { consent: { whatsapp: true } }) });
    await expect("M1 POST /events: in the future → 400", "POST", "/events", 400, { body: ev("bad4", { occurred_at: new Date(Date.now() + 3600000).toISOString() }) });
    await expect("M1 POST /events: read-only key → 403", "POST", "/events", 403, { body: ev("ro1"), key: roKey });
    const tok = `ExponentPushToken[selftest${runId}abcdef]`;
    await expect("M1 POST /push-devices: not an Expo token → 400 invalid_push_token", "POST", "/push-devices", 400, { body: { phone: PH(42), token: "fcm-abc", platform: "android" } }, (r) => (r.body.error.code === "invalid_push_token" ? true : r.body.error.code));
    await expect("M1 POST /push-devices: register → 201 (token never sent back)", "POST", "/push-devices", 201, { body: { phone: PH(42), token: tok, platform: "android", device_id: "selftest-device", app_version: "2.4.0" } }, (r) => (r.body.data.active === true && r.body.data.token === undefined && r.body.data.phone === `+91${PH(42)}` ? true : JSON.stringify(r.body.data)));
    await expect("M1 POST /push-devices: the same token again → 200 (updated, not doubled; fields not sent are kept)", "POST", "/push-devices", 200, { body: { phone: PH(42), token: tok, platform: "android", app_version: "2.4.1" } }, (r) => (r.body.data.app_version === "2.4.1" && r.body.data.device_id === "selftest-device" ? true : JSON.stringify(r.body.data)));
    await expect("M1 GET /push-devices?phone=", "GET", `/push-devices?phone=${PH(42)}`, 200, {}, (r) => (r.body.data.length === 1 ? true : r.body.data.length));
    const tok2 = `ExponentPushToken[selftest${runId}offoff]`;
    await expect("M1 POST /push-devices: enabled false → switched off (kept)", "POST", "/push-devices", 201, { body: { phone: PH(43), token: tok2, platform: "ios", enabled: false } }, (r) => (r.body.data.active === false && r.body.data.off_reason === "app_disabled" ? true : JSON.stringify(r.body.data)));
    // Order changes land in the event store.
    const eo = await mk(PH(44), "cod", [{ sku: "TEST-CHAIR-01", price: 4999 }], 1);
    for (const to of ["ready_to_ship", "shipped", "out_for_delivery", "delivered"]) await call("POST", `/sandbox/orders/${eo.id}/advance`, { body: { to } });
    await sleep(3000);
    const MarketingEvent = require("../src/models/MarketingEvent");
    const kinds = (await MarketingEvent.find({ organization: org._id, phone: PH(44) }).lean()).map((e) => e.kind);
    check("M1 event store: the order's changes are stored once each", ["order_placed", "order_booked", "order_shipped", "out_for_delivery", "order_delivered"].every((k) => kinds.filter((x) => x === k).length === 1), kinds.join(", "));
    const ConsentLog = require("../src/models/ConsentLog");
    const sc = await ConsentLog.find({ organization: org._id, value: { $in: [PH(41), `signup.${runId}@example.invalid`] } }).lean();
    check("M1 consent: the sign-up's answers are in the history (WhatsApp yes, email no, source app)", sc.some((c) => c.channel === "whatsapp" && c.state === "granted" && c.source === "app") && sc.some((c) => c.channel === "email" && c.state === "revoked"), JSON.stringify(sc.map((c) => `${c.channel}:${c.state}:${c.source}`)));
    const push = await ConsentLog.findOne({ organization: org._id, channel: "push", value: PH(42) }).lean();
    check("M1 consent: a registered device = push consent from the app", push?.state === "granted" && push.source === "app", JSON.stringify(push));
  }

  if (admin) {
    const tok = admin.generateAuthToken(true);
    const staff = async (method, path, body) => {
      const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/app-requests${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    // the step-by-step return checks below use the quality check; "scan closes the return" is checked on its own (go-live)
    await staff("PUT", "/policy", { returns: { scanCloses: false } });
    const a1 = await staff("POST", `/returns/${rr.body.data.id}/approve`, { note: "Approved — pickup soon", refundMethod: "store_credit" });
    check("staff approve return (store credit decided)", a1.status === 200 && a1.body.status === "approved" && a1.body.decision.refundAmount === 8999, `HTTP ${a1.status} ${a1.body.message || ""}`);
    const a2 = await staff("POST", `/returns/${rr.body.data.id}/pickup_booked`, { courier: "Test Courier", awb: "RTEST1" });
    check("staff: pickup booked", a2.status === 200 && a2.body.status === "pickup_booked", `HTTP ${a2.status}`);
    const a3 = await staff("POST", `/returns/${rr.body.data.id}/picked_up`, { note: "" });
    check("staff: picked up", a3.status === 200, `HTTP ${a3.status}`);
    const a4 = await staff("POST", `/returns/${rr.body.data.id}/closed`, { note: "Received in good condition" });
    check("staff: closed", a4.status === 200 && a4.body.status === "closed", `HTTP ${a4.status}`);
    const rej = await staff("POST", `/returns/${rr.body.data.id}/reject`, { note: "x" });
    check("staff: can't reject a closed request → 409", rej.status === 409, `HTTP ${rej.status}`);
    const v1 = await staff("POST", `/reviews/${rv.body.data.id}/approve`, {});
    check("staff approve review", v1.status === 200 && v1.body.status === "approved", `HTTP ${v1.status}`);
    await expect("approved review now public, first name only", "GET", "/reviews?sku=TEST-CHAIR-01", 200, {}, (r) => (r.body.data.some((x) => x.id === rv.body.data.id && !x.phone && x.customer_name === "Run") ? true : "not listed"));
    await expect("payment shows the decided refund", "GET", `/orders/${dlv.id}/payment`, 200, {}, (r) => (r.body.data.refunds.some((x) => x.method === "store_credit" && x.amount === 8999) ? true : "no refund row"));

    /* ---- R1: one return record, stages, rules, money, Store → Returns, Opswarex import ---- */
    await expect("R1/R4: closed = received; it waits for the quality check (stage history kept)", "GET", `/returns/${rr.body.data.id}`, 200, {}, (r) => (r.body.data.stage === "received" && r.body.data.status === "closed" && r.body.data.history.some((h) => h.stage === "received") && r.body.data.source === "app" ? true : JSON.stringify({ st: r.body.data.stage, s: r.body.data.status })));
    await expect("R1: a returned item can't be requested again → 409", "POST", `/orders/${dlv.id}/returns`, 409, { body: { phone: PH(5), type: "replacement", reason: "defective", items: [{ line_id: l1.line_id, quantity: 1 }], media_ids: [] } }, (r) => (["quantity_too_high", "not_eligible"].includes(r.body.error.code) ? true : r.body.error.code));
    // The test changes the policy: put it back whatever happens (and clear what a crashed earlier run left).
    const restorePolicy = () => staff("PUT", "/policy", { returns: { reasonPolicies: [], rules: [], replacementPosting: "challan" } });
    await restorePolicy();
    try {
    const dupe = await staff("PUT", "/policy", { returns: { rules: [{ name: "Glass", match: { kind: "tag", values: ["glass"] }, action: "exclude" }, { name: "glass", match: { kind: "tag", values: ["x"] }, action: "normal" }] } });
    check("R1: two rules with the same name → 400", dupe.status === 400, `HTTP ${dupe.status}`);
    const auto = await staff("PUT", "/policy", { returns: { reasonPolicies: [{ code: "defective", autoApprove: true }] } });
    check("R1: auto-approve can't be switched on yet → 400", auto.status === 400, `HTTP ${auto.status}`);
    const setP = await staff("PUT", "/policy", { returns: { reasonPolicies: [{ code: "defective", windowDays: 30, helpText: "Tell us what doesn't work", fee: { kind: "percent", value: 10 }, storeCreditBonusPct: 5, refundShipping: false }], rules: [{ name: "Lamps excluded (test)", match: { kind: "sku", values: ["TEST-LAMP-04"] }, action: "exclude", message: "Lamps can't be returned (test rule)" }] } });
    check("R1: per-reason policy and product rule saved", setP.status === 200, `HTTP ${setP.status} ${setP.body.message || ""}`);
    await expect("R1: policy lists reason settings and product rules", "GET", "/returns/policy", 200, {}, (r) => { const d = r.body.data; const def = d.reason_policies.find((x) => x.code === "defective"); return def?.window_days === 30 && def.restocking_fee?.kind === "percent" && d.product_rules.some((x) => x.action === "exclude") ? true : JSON.stringify(def); });
    // old10 was delivered 10 days ago: past 7 days, inside the 30 days for "defective" only.
    const el5 = await expect("R1: 10 days after delivery, only 'defective' (30-day window) is open", "GET", `/orders/${old10.id}/returns/eligibility?phone=${PH(8)}`, 200, {}, (r) => { const l = r.body.data.lines[0]; return r.body.data.eligible && l.allowed_reasons.join() === "defective" && l.reasons.find((x) => x.code === "other")?.open === false ? true : JSON.stringify(l?.allowed_reasons); });
    await expect("R1: 'other' after its window → 409 window_passed", "POST", `/orders/${old10.id}/returns`, 409, { body: { phone: PH(8), type: "return", reason: "other", items: [{ line_id: el5.body.data.lines[0].line_id, quantity: 1 }], media_ids: [up3.body.data.id] } }, (r) => (r.body.error.code === "window_passed" ? true : r.body.error.code));
    const rr5 = await expect("R1: 'defective' inside its 30 days → 201 with money", "POST", `/orders/${old10.id}/returns`, 201, { body: { phone: PH(8), type: "return", reason: "defective", items: [{ line_id: el5.body.data.lines[0].line_id, quantity: 1 }], media_ids: [up3.body.data.id] } }, (r) => (r.body.data.stage === "requested" && r.body.data.money?.items_value > 0 ? true : JSON.stringify(r.body.data.money)));
    const a5 = await staff("POST", `/returns/${rr5.body.data.id}/approve`, { refundMethod: "store_credit", charges: 100 });
    const iv = rr5.body.data.money.items_value;
    const want = Math.round((Math.max(0, iv - Math.round(iv * 10) / 100 - 100) * 1.05) * 100) / 100;
    check("R1: approve → refund = value − 10% fee − ₹100 charges + 5% store-credit bonus", a5.status === 200 && Math.abs((a5.body.money?.refund || 0) - want) < 0.02 && a5.body.stage === "accepted", `HTTP ${a5.status} got ${a5.body.money?.refund} want ${want}`);
    const bad5 = await staff("POST", `/returns/${rr5.body.data.id}/closed`, {});
    check("R1/R4: closed straight from accepted → received (QC follows)", bad5.status === 200 && bad5.body.stage === "received", `HTTP ${bad5.status} ${bad5.body.stage}`);
    const lamp = await expect("R1: excluded product → not offered, with the rule's message", "GET", "/orders/%23900104/returns/eligibility?phone=9000000002", 200, {}, (r) => (r.body.data.lines[0].allowed_reasons.length === 0 && /test rule/.test(r.body.data.lines[0].note) ? true : JSON.stringify(r.body.data.lines[0])));
    // Store → Returns (whole order) on the same return list
    const so = await mk(PH(7), "cod_tagged", [{ sku: "TEST-SHELF-03", price: 1999 }], 3 * 24 * 60);
    for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${so.id}/advance`, { body: { to, days_ago: 1 } });
    const sr = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/shopify/orders/return`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: JSON.stringify({ ids: [so.id], action: "create", note: "self-test whole-order return" }) });
    check("R1: Store → Returns 'return created' works", sr.status === 200, `HTTP ${sr.status}`);
    await expect("R1: … and shows in the one return list (source order, accepted)", "GET", `/returns?order=${so.id}`, 200, {}, (r) => (r.body.data.length === 1 && r.body.data[0].source === "order" && r.body.data[0].stage === "accepted" ? true : JSON.stringify(r.body.data.map((x) => [x.source, x.stage]))));
    await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/shopify/orders/return`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: JSON.stringify({ ids: [so.id], action: "close" }) });
    await expect("R1/R4: scanning it back → received (the QC finishes it)", "GET", `/returns?order=${so.id}`, 200, {}, (r) => (r.body.data[0]?.stage === "received" ? true : r.body.data[0]?.stage));
    // Opswarex import: a return already done there blocks the item here
    const IO = require("../src/utils/returns/importOpswarex");
    const row = { order: dlv.name, sku: "TEST-SALE-05", quantity: 1, type: "replacement", state: "done", ref: `OPS-${runId}`, note: "self-test" };
    const dry = await IO.importRows(org._id, [row]);
    check("R1: Opswarex import dry run saves nothing", dry.would === 1 && dry.imported === 0, JSON.stringify(dry));
    const imp = await IO.importRows(org._id, [row], { commit: true });
    check("R1: Opswarex import", imp.imported === 1, JSON.stringify(imp));
    await expect("R1: the imported item can't be requested again", "GET", `/orders/${dlv.id}/returns/eligibility?phone=${PH(5)}`, 200, {}, (r) => (r.body.data.lines.find((l) => l.sku === "TEST-SALE-05")?.available_quantity === 0 ? true : JSON.stringify(r.body.data.lines.map((l) => [l.sku, l.available_quantity]))));
    const again = await IO.importRows(org._id, [row], { commit: true });
    check("R1: importing the same Opswarex return twice → skipped", again.imported === 0 && again.skipped.length === 1, JSON.stringify(again));
    await expect("R1: imported record: completed, nothing to refund", "GET", `/returns?order=${dlv.id}`, 200, {}, (r) => { const x = r.body.data.find((y) => y.source === "import"); return x && x.stage === "completed" && x.money?.refund_amount === 0 && x.decision?.refund_method === "none" ? true : JSON.stringify(x && [x.stage, x.money]); });
    } finally {
      const back = await restorePolicy();
      check("R1: policy put back", back.status === 200, `HTTP ${back.status}`);
    }
    /* ---- R2: staff screens — list, search, staff-made returns, edit, cancel / reopen, slip, replacement order ---- */
    await sleep(61000); // stay under the app API's 60 writes a minute
    try {
      const raw = async (path) => fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/app-requests${path}`, { headers: { authorization: `Bearer ${tok}`, "x-org": String(org._id) } });
      const b1 = await staff("GET", "/returns-board?tab=all");
      check("R2: return list with stage counts", b1.status === 200 && Array.isArray(b1.body.list) && b1.body.counts.all >= b1.body.list.length && b1.body.counts.completed >= 1, `HTTP ${b1.status} ${JSON.stringify(b1.body.counts)}`);
      const b2 = await staff("GET", `/returns-board?tab=all&q=${encodeURIComponent(dlv.name)}`);
      check("R2: search by order number", b2.status === 200 && b2.body.list.length >= 1 && b2.body.list.every((x) => x.orderName === dlv.name), `HTTP ${b2.status} ${b2.body.list?.map((x) => x.orderName)}`);
      const b3 = await staff("GET", `/returns-board?tab=all&q=${encodeURIComponent(`Run ${runId}`)}&type=replacement`);
      check("R2: search by customer name + type filter", b3.status === 200 && b3.body.list.every((x) => x.type === "replacement"), `HTTP ${b3.status}`);
      // a prepaid order, 2 chairs, delivered yesterday
      const o2 = await mk(PH(9), "prepaid_cashfree", [{ sku: "TEST-CHAIR-01", price: 5000, quantity: 2 }], 3 * 24 * 60);
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${o2.id}/advance`, { body: { to, days_ago: 1 } });
      const of2 = await staff("GET", `/order-offer?ref=${encodeURIComponent(o2.name)}`);
      check("R2: find an order to make a return on", of2.status === 200 && of2.body.eligibility.lines[0]?.available_quantity === 2 && of2.body.eligibility.lines[0].reasons.length > 0, `HTTP ${of2.status} ${of2.body.message || ""}`);
      const line2 = of2.body.eligibility.lines[0].line_id;
      const c2 = await staff("POST", "/returns", { ref: o2.name, type: "return", reason: "other", items: [{ line_id: line2, quantity: 1 }], refundMethod: "bank" });
      check("R2: staff-made return → accepted, source staff, bank refund − 5 %", c2.status === 201 && c2.body.stage === "accepted" && c2.body.source === "staff" && c2.body.money?.refund === 4750, `HTTP ${c2.status} ${c2.body.message || JSON.stringify(c2.body.money)}`);
      const e2 = await staff("PUT", `/returns/${c2.body._id}`, { items: [{ line_id: line2, quantity: 2 }], why: "customer sends both" });
      check("R2: edit → refund worked out again and logged", e2.status === 200 && e2.body.money?.refund === 9500 && e2.body.history.some((h) => /edited: .*items 1×TEST-CHAIR-01 → 2×TEST-CHAIR-01/.test(h.note)), `HTTP ${e2.status} ${e2.body.message || e2.body.money?.refund}`);
      const e3 = await staff("PUT", `/returns/${c2.body._id}`, { items: [{ line_id: line2, quantity: 3 }] });
      check("R2: edit to more than was bought → 409", e3.status === 409, `HTTP ${e3.status}`);
      const x1 = await staff("POST", `/returns/${c2.body._id}/cancel`, { note: "" });
      check("R2: cancel without a reason → 400", x1.status === 400, `HTTP ${x1.status}`);
      const x2 = await staff("POST", `/returns/${c2.body._id}/cancel`, { note: "customer kept it" });
      check("R2: cancel with a reason", x2.status === 200 && x2.body.stage === "cancelled", `HTTP ${x2.status} ${x2.body.message || x2.body.stage}`);
      const x3 = await staff("POST", `/returns/${c2.body._id}/reopen`, { note: "customer changed their mind again" });
      check("R2: reopen with a reason → requested, logged", x3.status === 200 && x3.body.stage === "requested" && x3.body.history.some((h) => /^reopened: /.test(h.note)), `HTTP ${x3.status} ${x3.body.message || x3.body.stage}`);
      const sl = await raw(`/returns/${c2.body._id}/slip`);
      const slb = Buffer.from(await sl.arrayBuffer());
      check("R2: return slip (PDF placeholder)", sl.status === 200 && slb.slice(0, 4).toString() === "%PDF", `HTTP ${sl.status}`);
      // after the window: needs an exception note
      const o3 = await mk(PH(10), "cod_tagged", [{ sku: "TEST-SHELF-03", price: 1999 }], 20 * 24 * 60);
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${o3.id}/advance`, { body: { to, days_ago: 10 } });
      const of3 = await staff("GET", `/order-offer?ref=${encodeURIComponent(o3.name)}`);
      const line3 = of3.body.eligibility.lines[0].line_id;
      const n3 = await staff("POST", "/returns", { ref: o3.name, type: "replacement", reason: "defective", items: [{ line_id: line3, quantity: 1 }] });
      check("R2: staff return after the window without an exception note → 409", n3.status === 409, `HTTP ${n3.status} ${n3.body.message || ""}`);
      const y3 = await staff("POST", "/returns", { ref: o3.name, type: "replacement", reason: "defective", items: [{ line_id: line3, quantity: 1 }], exception: "goodwill — loyal customer" });
      check("R2: … with an exception note → made, note kept", y3.status === 201 && y3.body.exception?.note === "goodwill — loyal customer" && y3.body.money?.refund === 0, `HTTP ${y3.status} ${y3.body.message || ""}`);
      // replacement order: 100 % discount, tag replacement, never COD, challan ₹0
      const ro = await staff("POST", `/returns/${y3.body._id}/replacement-order`, {});
      const rob = ro.body.order || {};
      check("R2: replacement order → total 0, prepaid (not COD), tagged, named #<order>-R1", ro.status === 201 && rob.total === 0 && rob.paymentMode === "prepaid" && rob.tags.includes("replacement") && rob.label === `${o3.name}-R1`, `HTTP ${ro.status} ${ro.body.message || JSON.stringify(rob)}`);
      check("R2: … with a zero-value delivery challan", ro.body.challan?.number?.startsWith("DC-") && ro.body.challan.total === 0 && ro.body.challan.lines[0]?.value === 0, JSON.stringify(ro.body.challan));
      const ro2 = await staff("POST", `/returns/${y3.body._id}/replacement-order`, {});
      check("R2: a second replacement order for the same return → 409", ro2.status === 409, `HTTP ${ro2.status}`);
      const ShopifyOrder = require("../src/models/ShopifyOrder");
      const repl = await ShopifyOrder.findById(rob.id);
      let refused = "";
      try {
        await require("../src/utils/shopify/invoice").invoiceOrder({ org: org._id }, repl, {});
      } catch (e) {
        refused = e.message;
      }
      check("R2: the replacement order can't be invoiced (not a sale)", /replacement/i.test(refused), refused || "invoiced!");
      await expect("R2: app API shows the replacement order on the return", "GET", `/returns/${y3.body._id}`, 200, {}, (r) => (r.body.data.replacement_order?.label === `${o3.name}-R1` ? true : JSON.stringify(r.body.data.replacement_order)));
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${rob.id}/advance`, { body: { to, days_ago: 0 } });
      await expect("R2: a delivered replacement can be reported damaged — for another replacement only", "GET", `/orders/${rob.id}/returns/eligibility?phone=${PH(10)}`, 200, {}, (r) => { const l = r.body.data.lines[0]; return r.body.data.eligible && l.allowed_types.join() === "replacement" && l.allowed_reasons.every((x) => ["damaged_in_transit", "defective", "wrong_product"].includes(x)) ? true : JSON.stringify([l?.allowed_types, l?.allowed_reasons]); });
      await expect("R2: app API marks the order as a replacement", "GET", `/orders/${rob.id}?phone=${PH(10)}`, 200, {}, (r) => (r.body.data.replacement_for?.label === `${o3.name}-R1` ? true : JSON.stringify(r.body.data.replacement_for)));
      const ed = await staff("PUT", `/returns/${y3.body._id}`, { note: "x" });
      check("R2: no edits once the replacement order is made → 409", ed.status === 409, `HTTP ${ed.status}`);
      const xc = await staff("POST", `/returns/${y3.body._id}/cancel`, { note: "self-test" });
      check("R2: a return whose replacement was delivered can't simply be cancelled", xc.status === 409 && xc.body.message && /delivered/.test(xc.body.message), `HTTP ${xc.status} ${xc.body.message || ""}`);
      const pp = await staff("PUT", "/policy", { returns: { replacementPosting: "none" } });
      check("R2: replacement booking is a setting (challan / none)", pp.status === 200 && pp.body.returns?.replacementPosting === "none", `HTTP ${pp.status} ${pp.body.returns?.replacementPosting}`);
    } finally {
      await restorePolicy();
    }
    /* ---- Sales ledgers for Store invoices: by GST rate × registered × within / outside the state ---- */
    const api2 = async (method, path, body) => {
      const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
      return { status: r.status, body: await r.json().catch(() => ({})) };
    };
    const Account = require("../src/models/Account");
    for (const name of ["Invoice Sale @ 18% UP (Un Reg.) (TEST)", "Invoice Sale @ 18% Ex UP (Un Reg.) (TEST)", "Invoice Sale @ 5% U.P. (UnReg.) (TEST)", "Invoice Sale @ 5% Ex Up (Un Reg.) (TEST)", "Invoice Sale @ 18% UP Reg. (TEST)"])
      if (!(await Account.exists({ organization: org._id, name }))) await Account.create({ organization: org._id, name, group: "Income", ledgerKind: "sales" });
    try {
      const g = await api2("GET", "/shopify/store/sales-ledgers");
      const row = (k) => g.body.rows?.find((x) => x.key === k);
      check("ledgers: found by name (18% outside the state, unregistered)", g.status === 200 && row("18|unreg|inter")?.name === "Invoice Sale @ 18% Ex UP (Un Reg.) (TEST)" && row("5|unreg|intra")?.name === "Invoice Sale @ 5% U.P. (UnReg.) (TEST)" && row("18|reg|intra")?.name === "Invoice Sale @ 18% UP Reg. (TEST)", `HTTP ${g.status} ${JSON.stringify(row("18|unreg|inter"))}`);
      const lo = await mk(PH(11), "prepaid_cashfree", [{ sku: "TEST-CHAIR-01", price: 8999 }, { sku: "TEST-SHELF-03", price: 1999 }], 60);
      const iv = await api2("POST", "/shopify/orders/invoice", { ids: [lo.id] });
      const res0 = iv.body.results?.[0] || {};
      const Invoice = require("../src/models/Invoice");
      const inv = res0.invoiceId ? await Invoice.findById(res0.invoiceId).lean() : null;
      const inter = !!inv && inv.placeOfSupply !== (await require("../src/models/Organization").findById(org._id).lean()).state;
      const want = (l) => row(`${l.taxRate}|unreg|${inter ? "inter" : "intra"}`)?.account || "";
      const lines = (inv?.lineItems || []).filter((l) => [5, 18].includes(l.taxRate));
      check("a new Store invoice posts each line to its sales ledger", !!inv && lines.length > 0 && lines.every((l) => l.account && l.account === want(l)), inv ? JSON.stringify(inv.lineItems.map((l) => [l.name, l.taxRate, l.account])) : JSON.stringify(res0));
      const sv = await api2("PUT", "/shopify/store/sales-ledgers", { choices: { "18|unreg|inter": "" } });
      const g2 = await api2("GET", "/shopify/store/sales-ledgers");
      check("a saved choice beats the name (here: Sales)", sv.status === 200 && g2.body.rows.find((x) => x.key === "18|unreg|inter")?.account === "", `HTTP ${sv.status}`);
      const bad = await api2("PUT", "/shopify/store/sales-ledgers", { choices: { "18|unreg|inter": String(org._id) } });
      check("only this company's income ledgers can be chosen", bad.status === 400, `HTTP ${bad.status}`);
    } finally {
      await api2("PUT", "/shopify/store/sales-ledgers", { choices: { "18|unreg|inter": null } });
    }
    /* ---- Close Returns: a marketplace return that isn't an order in OrdexaGo is recorded ---- */
    {
      const awb = `PF${runId.toUpperCase()}RT`;
      const post = (body) => fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/shopify/returns/scan`, { method: "POST", headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
      const n1 = await post({ codes: [awb] });
      check("return scan: unknown AWB without a marketplace → 404 asking for one", n1.status === 404 && /marketplace/i.test(n1.body.message || ""), `HTTP ${n1.status}`);
      const n2 = await post({ codes: [awb], channel: "pepperfry" });
      check("return scan: unknown AWB with Pepperfry → recorded", n2.status === 200 && n2.body.recorded && /Pepperfry/.test(n2.body.message), `HTTP ${n2.status} ${n2.body.message || ""}`);
      const n3 = await post({ codes: [awb], channel: "pepperfry" });
      check("return scan: the same AWB again → already recorded", n3.status === 200 && n3.body.already, `HTTP ${n3.status}`);
      const h = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/shopify/returns/scans?q=${awb}`, { headers: { authorization: `Bearer ${tok}`, "x-org": String(org._id) } }).then((r) => r.json());
      check("return scan history finds it with its marketplace", Array.isArray(h) && h[0]?.code === awb && h[0].channel === "pepperfry" && h[0].matched === false, JSON.stringify(h).slice(0, 200));
      // Marketplace returns through Customer App (switch on on the test copy): the products go to QC, stock follows it
      {
        const Item = require("../src/models/Item");
        let mi = await Item.findOne({ organization: org._id, sku: "TEST-MKT-01" });
        if (!mi) mi = await Item.create({ organization: org._id, name: "Marketplace return test shelf (TEST)", sku: "TEST-MKT-01", type: "goods", unit: "pcs", rate: 999, taxRate: 18, hsnSac: "940360", trackInventory: true });
        const { stockView } = require("../src/utils/stockview");
        const main = async () => (await stockView(org._id, { itemIds: [mi._id] })).rows[0]?.onHand ?? 0;
        const before = await main();
        // scan only recorded the parcel; QC: scan it again, enter the order ID and product, then good / bad
        const fq = await staff("GET", `/qc-find?code=${awb}`);
        check("QC tab: the scanned marketplace parcel is found, waiting for QC", fq.status === 200 && fq.body.ready && /^RR-/.test(fq.body.number || ""), `HTTP ${fq.status} ${fq.body.message || ""}`);
        const md = await staff("PUT", `/returns/${fq.body.id}/market-details`, { orderId: `PF-${runId}`, lines: [{ item: String(mi._id), quantity: 2 }] });
        check("QC: order ID + product entered (stock not back yet)", md.status === 200 && (await main()) === before, `HTTP ${md.status} ${md.body.message || ""}`);
        const sb = { status: md.status, body: { returnNumber: fq.body.number, message: md.body.message } };
        const { AppReturn } = require("../src/models/Integration_App");
        const mr = await AppReturn.findOne({ organization: org._id, number: sb.body.returnNumber }).lean();
        if (mr) {
          const q = await staff("GET", `/returns/${mr._id}/qc`);
          const noPhoto = await staff("PUT", `/returns/${mr._id}/qc`, { complete: true, lines: q.body.lines.map((l) => ({ lineId: l.lineId, good: 1, damaged: l.expected - 1, missing: 0, claim: true, note: "cracked" })) });
          check("QC: a claim needs a photo", noPhoto.status === 400 && /photo/i.test(noPhoto.body.message || ""), `HTTP ${noPhoto.status} ${noPhoto.body.message || ""}`);
          const done = await staff("PUT", `/returns/${mr._id}/qc`, { complete: true, lines: q.body.lines.map((l) => ({ lineId: l.lineId, good: 1, damaged: 0, missing: l.expected - 1, note: "one missing" })) });
          const after = await AppReturn.findById(mr._id).lean();
          const MSL = require("../src/models/MarketStockLine");
          const ml = await MSL.findOne({ organization: org._id, orderId: `PF-${runId}`.toUpperCase() }).lean();
          check("marketplace QC: 1 good back to stock, 1 missing claimed, no credit note, completed", done.status === 200 && after.stage === "completed" && !!after.qc?.results?.claim && !after.qc?.results?.creditNote && (await main()) === before + 1 && ml?.state === "back", `HTTP ${done.status} ${done.body.message || ""} stage ${after?.stage} stock ${before}→${await main()} line ${ml?.state}`);
        }
      }
    }
    /* ---- R2 follow-up (India 5 Dec): stock once for a replacement, credit-note guard per item, cancel after the replacement ---- */
    await sleep(61000);
    {
      const ShopifyOrder = require("../src/models/ShopifyOrder");
      const avail = async () => onHand();
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      // an item that tracks stock in OrdexaGo, with 10 in stock
      const Item = require("../src/models/Item");
      let it = await Item.findOne({ organization: org._id, sku: "TEST-REPL-07" });
      if (!it) it = await Item.create({ organization: org._id, name: "Stool for replacement tests (TEST)", sku: "TEST-REPL-07", type: "goods", unit: "pcs", rate: 1999, taxRate: 18, hsnSac: "940360", trackInventory: true });
      const { stockView } = require("../src/utils/stockview");
      const onHand = async () => (await stockView(org._id, { itemIds: [it._id] })).rows[0]?.onHand ?? null;
      const { call: callRouter } = require("../src/utils/import/commit");
      if ((await onHand()) < 5) await callRouter(require("../src/routes/inventoryAdjustments"), "POST", "/", { org: org._id, user: null }, { mode: "quantity", date: new Date().toISOString().slice(0, 10), reason: "Stocktaking results", reference: "self-test stock", account: "cogs", status: "adjusted", lines: [{ item: String(it._id), quantityAdjusted: 10, costPrice: 800 }] });
      const oG = await mk(PH(12), "prepaid_cashfree", [{ sku: "TEST-CHAIR-01", price: 5000 }, { sku: "TEST-REPL-07", price: 1999 }], 3 * 1440);
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${oG.id}/advance`, { body: { to, days_ago: 1 } });
      const ivG = await api2("POST", "/shopify/orders/invoice", { ids: [oG.id] });
      check("guard: the made-up order is invoiced", !!ivG.body.results?.[0]?.invoiceId, JSON.stringify(ivG.body.results?.[0] || ivG.body).slice(0, 200));
      const ofG = await staff("GET", `/order-offer?ref=${encodeURIComponent(oG.name)}`);
      const lineOf = (sku) => ofG.body.eligibility.lines.find((l) => l.sku === sku)?.line_id;
      const rep = await staff("POST", "/returns", { ref: oG.name, type: "replacement", reason: "defective", items: [{ line_id: lineOf("TEST-REPL-07"), quantity: 1 }] });
      const ref = await staff("POST", "/returns", { ref: oG.name, type: "return", reason: "other", items: [{ line_id: lineOf("TEST-CHAIR-01"), quantity: 1 }], refundMethod: "store_credit" });
      check("guard: one order, a replacement on one line and a refund return on the other", rep.status === 201 && ref.status === 201, `HTTP ${rep.status} ${rep.body.message || ""} / ${ref.status} ${ref.body.message || ""}`);
      const before = await avail();
      const ro = await staff("POST", `/returns/${rep.body._id}/replacement-order`, {});
      const rid = ro.body.order?.id;
      await wait(1500);
      check("stock: nothing leaves stock while the replacement isn't shipped", (await avail()) === before, `${before} → ${await avail()}`);
      await call("POST", `/sandbox/orders/${rid}/advance`, { body: { to: "shipped", days_ago: 0 } });
      await wait(2500);
      const afterShip = await avail();
      const rdoc = await ShopifyOrder.findById(rid).lean();
      check("stock: the replacement takes the item out once when it ships", afterShip === before - 1 && rdoc.replacement?.stockOut?.state === "done", `${before} → ${afterShip} · ${JSON.stringify(rdoc.replacement?.stockOut)}`);
      await call("POST", `/sandbox/orders/${rid}/advance`, { body: { to: "delivered", days_ago: 0 } });
      await ShopifyOrder.findById(rid).then((d) => { d.updatedAt = new Date(); return d.save(); });
      await wait(2500);
      check("stock: delivery and later saves don't take it out again", (await avail()) === afterShip, `${afterShip} → ${await avail()}`);
      // the parcel comes back (Store → Returns scan): the refund line gets its credit note, the replaced line doesn't
      const sc = await api2("POST", "/shopify/returns/scan", { codes: [oG.name] });
      let og = null;
      for (let i = 0; i < 10; i++) {
        await wait(1500);
        og = await ShopifyOrder.findById(oG.id).lean();
        if (og.returnSync?.state && og.returnSync.state !== "pending") break;
      }
      check("R4: the scan makes no credit note — it follows the quality check", sc.status === 200 && og?.returnSync?.state === "done" && !og.returnCreditNote && /quality check/.test(og.returnSync.message || ""), `scan ${sc.status} · ${og?.returnSync?.state} ${og?.returnSync?.message || ""}`);
      const qG = await staff("GET", `/returns/${ref.body._id}/qc`);
      const dG = await staff("PUT", `/returns/${ref.body._id}/qc`, { complete: true, lines: qG.body.lines.map((l) => ({ lineId: l.lineId, good: l.expected, damaged: 0, missing: 0 })) });
      const cn = dG.body.qc?.results?.creditNote ? await require("../src/models/CreditNote").findById(dG.body.qc.results.creditNote.id).lean() : null;
      const names = (cn?.lineItems || []).map((l) => l.name).join(" | ");
      check("guard: after QC, credit note for the refunded item only (not the replaced one, not shipping)", dG.status === 200 && !!cn && cn.lineItems.length === 1 && /TEST-CHAIR-01|Chair/i.test(names), `HTTP ${dG.status} ${dG.body.message || ""} · lines: ${names}`);
      check("stock: the replaced item isn't put back by the scan (it comes back through QC in R4)", (await avail()) === afterShip, `${afterShip} → ${await avail()}`);
      // cancelling a return after its replacement: refused once shipped; before shipping it puts the order on hold
      const oH = await mk(PH(12), "prepaid_cashfree", [{ sku: "TEST-SHELF-03", price: 1999, quantity: 2 }], 3 * 1440);
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${oH.id}/advance`, { body: { to, days_ago: 1 } });
      const ofH = await staff("GET", `/order-offer?ref=${encodeURIComponent(oH.name)}`);
      const lH = ofH.body.eligibility.lines[0].line_id;
      const a = await staff("POST", "/returns", { ref: oH.name, type: "replacement", reason: "defective", items: [{ line_id: lH, quantity: 1 }] });
      const b = await staff("POST", "/returns", { ref: oH.name, type: "replacement", reason: "defective", items: [{ line_id: lH, quantity: 1 }] });
      const ra = await staff("POST", `/returns/${a.body._id}/replacement-order`, {});
      const rb = await staff("POST", `/returns/${b.body._id}/replacement-order`, {});
      await call("POST", `/sandbox/orders/${rb.body.order.id}/advance`, { body: { to: "shipped", days_ago: 0 } });
      const xb = await staff("POST", `/returns/${b.body._id}/cancel`, { note: "self-test" });
      check("cancel: refused once the replacement has shipped", xb.status === 409 && /shipped/.test(xb.body.message || ""), `HTTP ${xb.status} ${xb.body.message || ""}`);
      const xa = await staff("POST", `/returns/${a.body._id}/cancel`, { note: "customer changed mind" });
      const pk = await api2("POST", "/shopify/orders/status", { ids: [ra.body.order.id], status: "packed" });
      check("cancel before shipping: the replacement order is on hold and can't be packed", xa.status === 200 && /On hold/.test(pk.body.results?.[0]?.error || ""), `HTTP ${xa.status} · ${JSON.stringify(pk.body.results?.[0] || pk.body).slice(0, 200)}`);
      const chs = await staff("GET", "/challans");
      check("cancel before shipping: its delivery challan is cancelled (kept)", chs.body.find((c) => String(c._id) === String(ra.body.challan?._id))?.status === "cancelled", JSON.stringify(ra.body.challan?._id));
      const sh = await api2("POST", "/shopify/orders/awb-scan", { codes: [ra.body.order.name] });
      check("cancel before shipping: handover scan refused too", sh.status === 409, `HTTP ${sh.status}`);
    }
    /* ---- R3: the courier pickup on the return record + pickup slip ---- */
    await sleep(61000);
    {
      const CourierAccount = require("../src/models/CourierAccount");
      let ca = await CourierAccount.findOne({ organization: org._id, name: "Portal courier (self-test)" });
      if (!ca) ca = await CourierAccount.create({ organization: org._id, carrier: "custom", name: "Portal courier (self-test)", active: true, trackingUrl: "https://example.com/track/{awb}" });
      const pc = await staff("GET", "/pickup-couriers");
      check("R3: couriers to choose from (API or portal)", pc.status === 200 && pc.body.some((c) => String(c.id) === String(ca._id) && c.api === false), `HTTP ${pc.status}`);
      const oP = await mk(PH(13), "prepaid_cashfree", [{ sku: "TEST-CHAIR-01", price: 4000, quantity: 2 }], 3 * 1440);
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${oP.id}/advance`, { body: { to, days_ago: 1 } });
      const ofP = await staff("GET", `/order-offer?ref=${encodeURIComponent(oP.name)}`);
      const lP = ofP.body.eligibility.lines[0].line_id;
      const rp = await staff("POST", "/returns", { ref: oP.name, type: "return", reason: "other", items: [{ line_id: lP, quantity: 1 }] });
      const pkg = { weight: 3, length: 50, breadth: 40, height: 30 };
      const noApi = await staff("POST", `/returns/${rp.body._id}/pickup`, { accountId: String(ca._id), pkg });
      check("R3: a courier without a reverse-pickup API → book on its portal, enter the AWB", noApi.status === 409, `HTTP ${noApi.status} ${noApi.body.message || ""}`);
      const awb1 = `RP${runId.toUpperCase()}1`;
      const b1 = await staff("POST", `/returns/${rp.body._id}/pickup`, { accountId: String(ca._id), pkg, manual: { awb: awb1 } });
      check("R3: pickup booked on the return (its items only) → pickup scheduled", b1.status === 201 && b1.body.return?.stage === "pickup_scheduled" && b1.body.pickup?.awb === awb1 && b1.body.pickup.reference === rp.body.number, `HTTP ${b1.status} ${b1.body.message || JSON.stringify(b1.body.pickup)}`);
      await expect("R3: the app sees pickup_booked with the AWB", "GET", `/returns/${rp.body._id}`, 200, {}, (r) => (r.body.data.status === "pickup_booked" && r.body.data.pickup?.awb === awb1 && r.body.data.pickup.booked_at ? true : JSON.stringify(r.body.data.pickup)));
      const sl = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/app-requests/returns/${rp.body._id}/pickup/slip`, { headers: { authorization: `Bearer ${tok}`, "x-org": String(org._id) } });
      const slb = Buffer.from(await sl.arrayBuffer());
      check("R3: pickup slip (4x6 PDF with the AWB barcode)", sl.status === 200 && slb.slice(0, 4).toString() === "%PDF", `HTTP ${sl.status}`);
      const cx = await staff("POST", `/returns/${rp.body._id}/pickup/cancel`, {});
      check("R3: cancel the pickup → back to accepted, the cancelled one kept", cx.status === 200 && cx.body.return?.stage === "accepted" && cx.body.return.pickups?.length === 1 && !cx.body.return.pickup, `HTTP ${cx.status} ${cx.body.message || ""}`);
      const awb2 = `RP${runId.toUpperCase()}2`;
      const b2 = await staff("POST", `/returns/${rp.body._id}/pickup`, { accountId: String(ca._id), pkg, manual: { awb: awb2 } });
      check("R3: book again → its own reference", b2.status === 201 && b2.body.pickup?.reference === `${rp.body.number}-2`, `HTTP ${b2.status} ${JSON.stringify(b2.body.pickup?.reference)}`);
      const sc = await api2("POST", "/shopify/returns/scan", { codes: [awb2] });
      const after = await staff("GET", `/returns/${rp.body._id}`);
      check("R3: scanning the pickup AWB at Close Returns → that return is received (the order stays as it is)", sc.status === 200 && sc.body.received && after.body.stage === "received", `HTTP ${sc.status} ${sc.body.message || ""} · ${after.body.stage}`);
      const odoc = await require("../src/models/ShopifyOrder").findById(oP.id).lean();
      check("R3: … the order itself isn't closed as returned (only 1 of 2 items came back)", odoc.status === "delivered", odoc.status);
      const ro2 = await staff("POST", "/returns", { ref: oP.name, type: "refund_only", reason: "other", items: [{ line_id: lP, quantity: 1 }], exception: "refund without pickup" });
      const np = await staff("POST", `/returns/${ro2.body._id}/pickup`, { accountId: String(ca._id), pkg, manual: { awb: "RPX123456" } });
      check("R3: refund only → no pickup", np.status === 409, `HTTP ${np.status}`);
    }
    /* ---- R4: inwarding sheet, quality check, damaged stock, missing claim, credit note after QC, refund instead ---- */
    await sleep(61000);
    {
      const ShopifyOrder = require("../src/models/ShopifyOrder");
      const Item = require("../src/models/Item");
      const CreditNote = require("../src/models/CreditNote");
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      // its own SKU and Shopify variant, so the made-up order's line is this item (stock-tracked)
      let it = await Item.findOne({ organization: org._id, sku: "TEST-QC-08" });
      if (!it) it = await Item.create({ organization: org._id, name: "Side table for QC tests (TEST)", sku: "TEST-QC-08", type: "goods", unit: "pcs", rate: 1999, taxRate: 18, hsnSac: "940360", trackInventory: true });
      const { stockView } = require("../src/utils/stockview");
      const sv = async () => (await stockView(org._id, { itemIds: [it._id] })).rows[0] || {};
      const { call: callR } = require("../src/utils/import/commit");
      if (((await sv()).onHand || 0) < 5) await callR(require("../src/routes/inventoryAdjustments"), "POST", "/", { org: org._id, user: null }, { mode: "quantity", date: new Date().toISOString().slice(0, 10), reason: "Stocktaking results", reference: "self-test stock", account: "cogs", status: "adjusted", lines: [{ item: String(it._id), quantityAdjusted: 10, costPrice: 800 }] });
      const oQ = await mk(PH(14), "prepaid_cashfree", [{ sku: "TEST-QC-08", price: 1999, quantity: 3, variantId: 970008 }], 3 * 1440);
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${oQ.id}/advance`, { body: { to, days_ago: 1 } });
      const ivQ = await api2("POST", "/shopify/orders/invoice", { ids: [oQ.id] });
      check("R4 guard: the made-up order is invoiced", !!ivQ.body.results?.[0]?.invoiceId, JSON.stringify(ivQ.body.results?.[0] || ivQ.body).slice(0, 200));
      const ofQ = await staff("GET", `/order-offer?ref=${encodeURIComponent(oQ.name)}`);
      const lQ = ofQ.body.eligibility.lines[0].line_id;
      const rq = await staff("POST", "/returns", { ref: oQ.name, type: "return", reason: "other", items: [{ line_id: lQ, quantity: 3 }], refundMethod: "store_credit" });
      check("R4 guard: a refund return for 3 units", rq.status === 201, `HTTP ${rq.status} ${rq.body.message || ""}`);
      if (rq.body.stage === "requested") await staff("POST", `/returns/${rq.body._id}/approve`, { refundMethod: "store_credit" });
      const sh = await staff("POST", "/inward-sheets", {});
      check("R4: inwarding sheet opened (RIM-…)", sh.status === 200 && /^RIM-\d{4}$/.test(sh.body.number) && sh.body.status === "open", `HTTP ${sh.status} ${sh.body.number}`);
      const ad = await staff("POST", `/inward-sheets/${sh.body._id}/add`, { ref: rq.body.number });
      const got = await staff("GET", `/returns/${rq.body._id}`);
      check("R4: adding a return to the sheet marks it received", ad.status === 200 && ad.body.added === rq.body.number && got.body.stage === "received" && got.body.inward?.number === sh.body.number, `HTTP ${ad.status} ${ad.body.message || ""} · ${got.body.stage}`);
      const ad2 = await staff("POST", `/inward-sheets/${sh.body._id}/add`, { ref: rq.body.number });
      check("R4: adding it again → already on this sheet", ad2.status === 200 && ad2.body.already === true, `HTTP ${ad2.status}`);
      const ad3 = await staff("POST", `/inward-sheets/${sh.body._id}/add`, { ref: `RR-99${runId.replace(/\D/g, "").slice(0, 4)}9` });
      check("R4: unknown return → 404", ad3.status === 404, `HTTP ${ad3.status}`);
      const q0 = await staff("GET", `/returns/${rq.body._id}/qc`);
      check("R4: QC lines (expected 3) with rack hints", q0.status === 200 && q0.body.lines[0]?.expected === 3 && Array.isArray(q0.body.hints?.lines), `HTTP ${q0.status} ${JSON.stringify(q0.body.lines?.[0])}`);
      const before = await sv();
      const base = { lineId: q0.body.lines[0].lineId, good: 1, damaged: 1, missing: 1 };
      const bad1 = await staff("PUT", `/returns/${rq.body._id}/qc`, { complete: true, lines: [{ ...base, good: 2 }] });
      check("R4: good + damaged + missing must add up → 400", bad1.status === 400 && /must be 3/.test(bad1.body.message || ""), `HTTP ${bad1.status} ${bad1.body.message || ""}`);
      const bad2 = await staff("PUT", `/returns/${rq.body._id}/qc`, { complete: true, lines: [base] });
      check("R4: missing / damaged need a note → 400", bad2.status === 400, `HTTP ${bad2.status} ${bad2.body.message || ""}`);
      const done = await staff("PUT", `/returns/${rq.body._id}/qc`, { complete: true, lines: [{ ...base, note: "1 leg broken; 1 stool not in the box" }] });
      const after = await sv();
      check("R4: QC complete → refund to issue", done.status === 200 && done.body.stage === "refund_pending" && done.body.qc?.state === "done", `HTTP ${done.status} ${done.body.message || ""} · ${done.body.stage}`);
      check("R4: the good unit is back for sale, the damaged one in Damaged stock (not for sale)", after.onHand === before.onHand + 1 && after.damaged === (before.damaged || 0) + 1, `onHand ${before.onHand} → ${after.onHand} · damaged ${before.damaged} → ${after.damaged}`);
      const cnQ = done.body.qc?.results?.creditNote ? await CreditNote.findById(done.body.qc.results.creditNote.id).lean() : null;
      check("R4: credit note for the received units only (good + damaged = 2)", !!cnQ && cnQ.lineItems.length === 1 && cnQ.lineItems[0].quantity === 2 && !cnQ.lineItems[0].item, JSON.stringify(cnQ?.lineItems?.map((l) => [l.name, l.quantity, !!l.item])));
      check("R4: missing unit → claim CLM-… for ₹1,999", /^CLM-\d{5}$/.test(done.body.qc?.results?.claim?.number || "") && done.body.qc.results.claim.amount === 1999, JSON.stringify(done.body.qc?.results?.claim));
      const again = await staff("PUT", `/returns/${rq.body._id}/qc`, { complete: true, lines: [{ ...base, note: "x" }] });
      check("R4: QC can't be completed twice → 409", again.status === 409, `HTTP ${again.status}`);
      const s2 = await sv();
      check("R4: … and stock didn't move again", s2.onHand === after.onHand && s2.damaged === after.damaged, `${after.onHand}/${after.damaged} → ${s2.onHand}/${s2.damaged}`);
      // order-level close later must not credit these units again
      const plan = await require("../src/utils/shopify/returns").creditPlan(await ShopifyOrder.findById(oQ.id).lean(), await require("../src/models/Invoice").findById(ivQ.body.results[0].invoiceId).lean());
      check("R4: a later whole-order credit leaves out what the QC credited", plan.plan.filter((p) => !p.shipping).reduce((a, p) => a + p.qty, 0) === 1, JSON.stringify(plan.plan.map((p) => [p.line.name, p.qty])));
      // claims
      const cl = await staff("GET", "/claims");
      const c0 = cl.body.find((c) => c.number === done.body.qc.results.claim.number);
      check("R4: claim listed with the return and AWB fields", !!c0 && c0.returnNumber === rq.body.number && c0.status === "open", JSON.stringify(c0 && [c0.returnNumber, c0.status]));
      const cs = await staff("PUT", `/claims/${c0._id}`, { status: "settled" });
      check("R4: an open claim can't jump to settled → 409", cs.status === 409, `HTTP ${cs.status}`);
      const cf = await staff("PUT", `/claims/${c0._id}`, { status: "filed", ref: "TKT-1" });
      const cs2 = await staff("PUT", `/claims/${c0._id}`, { status: "settled", settledAmount: 1500 });
      check("R4: claim filed (ref) → settled (amount)", cf.status === 200 && cs2.status === 200 && cs2.body.status === "settled" && cs2.body.settledAmount === 1500, `HTTP ${cf.status}/${cs2.status}`);
      // damaged stock
      const ds = await staff("GET", "/damaged-stock");
      check("R4: damaged stock lists the item", ds.status === 200 && ds.body.some((x) => x.item === String(it._id) && x.qty >= 1), JSON.stringify(ds.body).slice(0, 200));
      const wo = await staff("POST", `/damaged-stock/${it._id}`, { action: "write_off", qty: 1 });
      check("R4: write-off needs a reason → 400", wo.status === 400, `HTTP ${wo.status}`);
      const s3 = await sv();
      const rs = await staff("POST", `/damaged-stock/${it._id}`, { action: "restock", qty: 1, note: "repaired" });
      const s4 = await sv();
      check("R4: repaired → back for sale", rs.status === 200 && s4.onHand === s3.onHand + 1 && s4.damaged === s3.damaged - 1, `HTTP ${rs.status} ${rs.body.message || ""} · ${s3.onHand}/${s3.damaged} → ${s4.onHand}/${s4.damaged}`);
      // refund issued → refunded
      const ri = await staff("POST", `/returns/${rq.body._id}/refund-issued`, { ref: "SC-1" });
      check("R4: refund issued → refunded", ri.status === 200 && ri.body.stage === "refunded", `HTTP ${ri.status} ${ri.body.stage}`);
      const cls = await staff("POST", `/inward-sheets/${sh.body._id}/close`, {});
      check("R4: sheet closed; adding to it refused", cls.status === 200 && cls.body.status === "closed" && (await staff("POST", `/inward-sheets/${sh.body._id}/add`, { ref: rq.body.number })).status === 409, `HTTP ${cls.status}`);
      const bs = await staff("GET", `/returns-board?tab=all&q=${encodeURIComponent(rq.body.number)}`);
      check("R4: board search finds by return number (no database regex)", bs.status === 200 && bs.body.list.some((x) => x.number === rq.body.number), `HTTP ${bs.status} ${bs.body.list?.length}`);

      /* Milestone 3: admin correction of the completed QC (rq: 1 good, 1 damaged → repaired, 1 missing; refunded) */
      {
        const ln = q0.body.lines[0].lineId;
        const c0b = await sv();
        const nf = await staff("POST", `/returns/${rq.body._id}/qc-correct`, { lineId: ln, from: "good", to: "damaged", qty: 1 });
        check("M3 QC correction: a note is required → 400", nf.status === 400, `HTTP ${nf.status}`);
        const tooMany = await staff("POST", `/returns/${rq.body._id}/qc-correct`, { lineId: ln, from: "damaged", to: "good", qty: 5, note: "x" });
        check("M3 QC correction: can't move more than the line has → 400", tooMany.status === 400, `HTTP ${tooMany.status} ${tooMany.body.message || ""}`);
        const gd = await staff("POST", `/returns/${rq.body._id}/qc-correct`, { lineId: ln, from: "good", to: "damaged", qty: 1, note: "scratch found on the top later" });
        const c1 = await sv();
        check("M3 QC correction: good → damaged moves the stock to Damaged stock (nothing else)", gd.status === 200 && c1.onHand === c0b.onHand - 1 && c1.damaged === (c0b.damaged || 0) + 1 && !gd.body.done?.creditNote, `HTTP ${gd.status} ${gd.body.message || ""} · ${c0b.onHand}/${c0b.damaged} → ${c1.onHand}/${c1.damaged}`);
        const cnBefore = (await staff("GET", `/returns/${rq.body._id}`)).body.credit;
        const mf = await staff("POST", `/returns/${rq.body._id}/qc-correct`, { lineId: ln, from: "missing", to: "good", qty: 1, note: "found in the second box" });
        const c2 = await sv();
        const rAfter = (await staff("GET", `/returns/${rq.body._id}`)).body;
        const cnX = mf.body.done?.creditNote ? await CreditNote.findOne({ organization: org._id, number: mf.body.done.creditNote }).lean() : null;
        check("M3 QC correction: missing → good (found later) puts it in stock and credits that unit", mf.status === 200 && c2.onHand === c1.onHand + 1 && !!cnX && cnX.lineItems[0]?.quantity === 1 && rAfter.credit?.id === cnBefore?.id && (rAfter.credit?.extra || []).length === 1, `HTTP ${mf.status} ${mf.body.message || ""} · ${JSON.stringify(mf.body.done)}`);
        check("M3 QC correction: the counts and the timeline show it", rAfter.qc.lines[0].missing === 0 && rAfter.qc.lines[0].good === 1 && rAfter.history.some((h) => /QC corrected/.test(h.note || "")), JSON.stringify(rAfter.qc.lines[0]));
        const toMiss = await staff("POST", `/returns/${rq.body._id}/qc-correct`, { lineId: ln, from: "good", to: "missing", qty: 1, note: "test" });
        check("M3 QC correction: credited units can't be made missing (credit note not reversed) → 409", toMiss.status === 409, `HTTP ${toMiss.status}`);
      }

      /* Milestone 3: received more than 24 h ago without QC → flagged on the board */
      {
        const oL = await mk(PH(17), "prepaid_cashfree", [{ sku: "TEST-QC-08", price: 1999, variantId: 970008 }], 3 * 1440);
        for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${oL.id}/advance`, { body: { to, days_ago: 1 } });
        const ofL = await staff("GET", `/order-offer?ref=${encodeURIComponent(oL.name)}`);
        const rL = await staff("POST", "/returns", { ref: oL.name, type: "return", reason: "other", items: [{ line_id: ofL.body.eligibility.lines[0].line_id, quantity: 1 }], refundMethod: "store_credit" });
        if (rL.body.stage === "requested") await staff("POST", `/returns/${rL.body._id}/approve`, { refundMethod: "store_credit" });
        const shL = await staff("POST", "/inward-sheets", {});
        await staff("POST", `/inward-sheets/${shL.body._id}/add`, { ref: rL.body.number });
        const { AppReturn } = require("../src/models/Integration_App");
        await AppReturn.collection.updateOne({ _id: new (require("mongoose").Types.ObjectId)(rL.body._id), "history.stage": "received" }, { $set: { "history.$.at": new Date(Date.now() - 30 * 3600000) } });
        const bL = await staff("GET", "/returns-board?tab=qc_overdue");
        check("M3 alert: received 30 h ago, QC not done → counted and listed under 'QC overdue'", bL.status === 200 && bL.body.counts?.qc_overdue >= 1 && bL.body.list.some((x) => x.number === rL.body.number && x.qcOverdue), `HTTP ${bL.status} ${bL.body.counts?.qc_overdue}`);
        await staff("POST", `/inward-sheets/${shL.body._id}/close`, {});
      }

      /* Milestone 3 (R5): returns kept the same in Shopify — test copy: Shopify isn't called, the timeline says what would be sent */
      {
        const SS = require("../src/utils/returns/shopifySync");
        const oS = await mk(PH(18), "prepaid_cashfree", [{ sku: "TEST-QC-08", price: 1999, variantId: 970008 }], 3 * 1440);
        for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${oS.id}/advance`, { body: { to, days_ago: 1 } });
        const ordS = await ShopifyOrder.findById(oS.id).lean();
        const store = { organization: org._id };
        const gid = `gid://shopify/Return/${Date.now()}`;
        const look = { id: gid, name: `${ordS.name}-R1`, status: "REQUESTED", order: { id: ordS.shopifyId }, returnLineItems: { nodes: [{ quantity: 1, returnReasonNote: "too small", returnReasonDefinition: { handle: "size-too-small" }, fulfillmentLineItem: { lineItem: { id: ordS.lines[0].lineId, sku: "TEST-QC-08", title: "Side table" } } }] } };
        const w1 = await SS.onWebhook(store, "returns/request", { admin_graphql_api_id: gid, status: "requested" }, { lookup: look, wait: 0 });
        const { AppReturn } = require("../src/models/Integration_App");
        const rS = await AppReturn.findOne({ organization: org._id, "shopify.returnId": gid }).lean();
        check("R5: a return requested in Shopify appears in the list (source shopify, reason mapped)", !!w1.created && rS?.source === "shopify" && rS.reason === "size_colour_exchange" && rS.stage === "requested", JSON.stringify(w1));
        const w2 = await SS.onWebhook(store, "returns/request", { admin_graphql_api_id: `gid://shopify/Return/${Date.now() + 1}`, status: "requested" }, { lookup: { ...look, id: "x" }, wait: 0 });
        check("R5: a second Shopify return for the same order is flagged as a possible duplicate", !!w2.created && w2.duplicateOf === rS.number, JSON.stringify(w2));
        const ap = await staff("POST", `/returns/${rS._id}/approve`, { refundMethod: "store_credit" });
        await wait(1500);
        const rS2 = await AppReturn.findById(rS._id).lean();
        check("R5: approving it in OrdexaGo would approve it in Shopify (test copy: timeline note only)", ap.status === 200 && rS2.history.some((h) => /would approve/.test(h.note || "")), `HTTP ${ap.status} ${JSON.stringify(rS2.history.map((h) => h.note).slice(-2))}`);
        const w3 = await SS.onWebhook(store, "returns/cancel", { admin_graphql_api_id: gid, status: "canceled" }, { wait: 0 });
        const rS3 = await AppReturn.findById(rS._id).lean();
        check("R5: cancelled in Shopify → cancelled here", w3.moved === "cancelled" && rS3.stage === "cancelled", JSON.stringify(w3));
        const w4 = await SS.onWebhook(store, "returns/approve", { admin_graphql_api_id: `gid://shopify/Return/none${Date.now()}`, status: "open", order: { admin_graphql_api_id: "gid://shopify/Order/0" } }, { lookup: { order: { id: "gid://shopify/Order/0" }, returnLineItems: { nodes: [] } }, wait: 0 });
        check("R5: a Shopify return for an order OrdexaGo doesn't have is skipped", !!w4.skipped, JSON.stringify(w4));
        const rQd = await AppReturn.findById(rq.body._id);
        rQd.shopify = { returnId: `gid://shopify/Return/q${Date.now()}`, status: "OPEN" };
        rQd.markModified("shopify");
        await rQd.save();
        const w5 = await SS.onWebhook(store, "returns/cancel", { admin_graphql_api_id: rQd.shopify.returnId, status: "canceled" }, { wait: 0 });
        const rQ2 = await AppReturn.findById(rq.body._id).lean();
        check("R5: never moved back after QC — a Shopify cancel on a refunded return is only noted", !!w5.ignored && rQ2.stage === "refunded" && /not applied/.test(rQ2.history.at(-1).note || ""), JSON.stringify(w5));
      }

      /* RTO through QC (India, 8 Dec): the scan only receives it; the QC puts the stock back and reverses the whole invoice */
      const oT = await mk(PH(16), "cod_tagged", [{ sku: "TEST-QC-08", price: 1999, variantId: 970008 }], 3 * 1440);
      const ivT = await api2("POST", "/shopify/orders/invoice", { ids: [oT.id] });
      for (const to of ["shipped", "rto"]) await call("POST", `/sandbox/orders/${oT.id}/advance`, { body: { to, days_ago: 1 } });
      const sT0 = await sv();
      const scT = await api2("POST", "/shopify/returns/scan", { codes: [oT.name] });
      let oTd = null;
      for (let i = 0; i < 10; i++) {
        await wait(1500);
        oTd = await ShopifyOrder.findById(oT.id).lean();
        if (oTd.returnSync?.state && oTd.returnSync.state !== "pending") break;
      }
      const rT = (await staff("GET", `/returns-board?tab=all&q=${encodeURIComponent(oT.name)}`)).body.list?.[0];
      check("RTO: scan → order returned, one RTO return record received, no stock or credit note yet", scT.status === 200 && oTd.status === "returned" && !oTd.returnCreditNote && rT?.source === "rto" && rT.stage === "received" && (await sv()).onHand === sT0.onHand, `HTTP ${scT.status} · ${oTd?.status} · ${rT?.source}/${rT?.stage} · ${JSON.stringify(ivT.body.results?.[0]?.invoiceNumber)}`);
      const qT = await staff("GET", `/returns/${rT._id}/qc`);
      const dT = await staff("PUT", `/returns/${rT._id}/qc`, { complete: true, lines: qT.body.lines.map((l) => ({ lineId: l.lineId, good: l.expected, damaged: 0, missing: 0 })) });
      const invT = await require("../src/models/Invoice").findById(ivT.body.results[0].invoiceId).lean();
      const cnT = dT.body.qc?.results?.creditNote ? await CreditNote.findById(dT.body.qc.results.creditNote.id).lean() : null;
      const oTd2 = await ShopifyOrder.findById(oT.id).lean();
      check("RTO: QC → completed (no refund), stock back, the whole invoice reversed", dT.status === 200 && dT.body.stage === "completed" && (await sv()).onHand === sT0.onHand + 1 && !!cnT && Math.abs(cnT.total - invT.total) < 0.01 && String(oTd2.returnCreditNote) === String(cnT._id), `HTTP ${dT.status} ${dT.body.message || ""} · ${dT.body.stage} · CN ${cnT?.total} vs INV ${invT?.total}`);

      /* Go-live side by side: an app order is invoiced like a website order; an RTO gives the same books whether
         today's scan (new returns switched off) or the new quality check closes it. */
      {
        await sleep(61000);
        const Invoice = require("../src/models/Invoice");
        const InventoryAdjustment = require("../src/models/InventoryAdjustment");
        const { buildEntries } = require("../src/utils/ledger");
        // The normal case: a product with Shopify stock sync on, and the store's inventory sync on (put back after).
        const ShopifyStore = require("../src/models/ShopifyStore");
        const st0 = await ShopifyStore.findOne({ organization: org._id }, { inventorySync: 1 }).lean();
        // A fresh product for this run (clean stock history: 10 in at ₹800), Shopify stock sync on.
        const gsku = `TEST-GL-${runId.toUpperCase()}`;
        const gvar = 980000 + Math.floor(Math.random() * 9999);
        const git = await Item.create({ organization: org._id, name: `Go-live check product ${runId} (TEST)`, sku: gsku, type: "goods", unit: "pcs", rate: 1999, taxRate: 18, hsnSac: "940360", trackInventory: true, shopifySync: true });
        await callR(require("../src/routes/inventoryAdjustments"), "POST", "/", { org: org._id, user: null }, { mode: "quantity", date: new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10), reason: "Stocktaking results", reference: "go-live check stock", account: "cogs", status: "adjusted", lines: [{ item: String(git._id), quantityAdjusted: 10, costPrice: 800 }] });
        const gsv = async () => (await stockView(org._id, { itemIds: [git._id] })).rows[0] || {};
        await ShopifyStore.updateOne({ organization: org._id }, { $set: { inventorySync: true } });
        const sigInv = (inv) => JSON.stringify({ pos: inv.placeOfSupply, ledger: String(inv.ledger || ""), total: inv.total, lines: inv.lineItems.map((l) => [l.name, l.quantity, l.rate, l.discount || 0, l.taxRate, String(l.account || ""), String(l.item || "")]) });
        // The whole trial balance, account by account (movements of everything in the company).
        const { movements } = require("../src/utils/ledger");
        let lastStockDocs = {};
        const tb = async () => {
          const ents0 = await buildEntries(org._id);
          // each document's inventory value (to say which document moved it)
          const docs = {};
          for (const e of ents0) {
            const v = e.lines.filter((l) => l.account === "inventory").reduce((a, l) => a + l.debit - l.credit, 0);
            if (v) docs[`${e.type} ${e.number}`] = Math.round(v * 100) / 100;
          }
          tb.docs = docs;
          const m = movements(ents0);
          return Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Math.round((v.debit - v.credit) * 100) / 100]));
        };
        const docDelta = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => (a[k] || 0) !== (b[k] || 0)).map((k) => `${k}: ${a[k] || 0}→${b[k] || 0}`).join("; ");
        const delta = (a, b) => JSON.stringify([...new Set([...Object.keys(a), ...Object.keys(b)])].sort().map((k) => [k, Math.round(((b[k] || 0) - (a[k] || 0)) * 100) / 100]).filter(([, v]) => v));
        const settled = async (id) => {
          let x = null;
          for (let i = 0; i < 12; i++) {
            x = await ShopifyOrder.findById(id).lean();
            if (x.returnSync?.state && x.returnSync.state !== "pending") break;
            await wait(1500);
          }
          return x;
        };
        try {
          // 1) website order, invoiced, comes back as an RTO, today's scan (new returns off)
          const off = await staff("PUT", "/switches", { newReturns: false });
          const t0 = await tb();
          const d0 = tb.docs;
          const s0 = await gsv();
          const oW = await mk(PH(18), "prepaid_cashfree", [{ sku: gsku, price: 1999, variantId: gvar }], 3 * 1440);
          const iW = await api2("POST", "/shopify/orders/invoice", { ids: [oW.id] });
          const s1 = await gsv();
          for (const to of ["shipped", "rto"]) await call("POST", `/sandbox/orders/${oW.id}/advance`, { body: { to, days_ago: 1 } });
          await api2("POST", "/shopify/returns/scan", { codes: [oW.name] });
          const w = await settled(oW.id);
          const s2 = await gsv();
          const t1 = await tb();
          const d1 = tb.docs;
          check("switch off: the scan closes the return as today — credit note at once, no return record", off.status === 200 && off.body.values?.newReturns === false && !!w.returnCreditNote && !(await staff("GET", `/returns-board?tab=all&q=${encodeURIComponent(oW.name)}`)).body.list?.length, `HTTP ${off.status} · CN ${w.returnCreditNote || "none"} · ${w.returnSync?.message || ""}`);
          // 2) the same as an app order, new returns on: scan, then the quality check
          await staff("PUT", "/switches", { newReturns: true });
          const oA = await mk(PH(18), "prepaid_cashfree", [{ sku: gsku, price: 1999, variantId: gvar }], 3 * 1440, ["from-app", "mobile-app"]);
          const iA = await api2("POST", "/shopify/orders/invoice", { ids: [oA.id] });
          const s3 = await gsv();
          const invW = iW.body.results?.[0]?.invoiceId ? await Invoice.findById(iW.body.results[0].invoiceId).lean() : null;
          const invA = iA.body.results?.[0]?.invoiceId ? await Invoice.findById(iA.body.results[0].invoiceId).lean() : null;
          check("go-live: an app order is invoiced exactly like a website order (lines, rates, GST, ledgers, total)", !!invW && !!invA && sigInv(invW) === sigInv(invA), `${invW ? sigInv(invW) : JSON.stringify(iW.body)} | ${invA ? sigInv(invA) : JSON.stringify(iA.body)}`);
          check("go-live: …and takes stock out the same way", s0.onHand - s1.onHand === s2.onHand - s3.onHand, `website −${s0.onHand - s1.onHand} · app −${s2.onHand - s3.onHand}`);
          for (const to of ["shipped", "rto"]) await call("POST", `/sandbox/orders/${oA.id}/advance`, { body: { to, days_ago: 1 } });
          await api2("POST", "/shopify/returns/scan", { codes: [oA.name] });
          await settled(oA.id);
          const rA = (await staff("GET", `/returns-board?tab=all&q=${encodeURIComponent(oA.name)}`)).body.list?.[0];
          const q = rA ? await staff("GET", `/returns/${rA._id}/qc`) : { body: { lines: [] } };
          const dq = rA ? await staff("PUT", `/returns/${rA._id}/qc`, { complete: true, lines: q.body.lines.map((l) => ({ lineId: l.lineId, good: l.expected, damaged: 0, missing: 0 })) }) : { status: 0, body: {} };
          const s4 = await gsv();
          const t2 = await tb();
          const d2 = tb.docs;
          const dW = delta(t0, t1);
          const dA = delta(t1, t2);
          // what each document did to stock value (to explain any difference)
          const CN = require("../src/models/CreditNote");
          const ents = await buildEntries(org._id);
          const docOf = (id) => {
            const e = ents.find((x) => String(x.id) === String(id));
            return e ? `${e.type} ${e.number}: ${e.lines.filter((l) => ["inventory", "cogs"].includes(l.account)).map((l) => `${l.account} ${l.debit - l.credit}`).join(" ")}` : `${id}: no entry`;
          };
          const cnW = w.returnCreditNote ? await CN.findById(w.returnCreditNote).lean() : null;
          const a2 = await ShopifyOrder.findById(oA.id).lean();
          const why = [`stock value by document — scan: ${docDelta(d0, d1) || "none"} | QC: ${docDelta(d1, d2) || "none"}`, docOf(w.invoice), docOf(w.returnCreditNote), `CN lines ${JSON.stringify((cnW?.lineItems || []).map((l) => [l.name, l.quantity, String(l.item || "")]))}`, `CN date ${cnW?.date && new Date(cnW.date).toISOString()}`, docOf(a2.invoice), docOf(a2.returnCreditNote)].join(" · ");
          check("go-live: sale + RTO of a Shopify-synced product moves the trial balance the same via today's scan and via the quality check", dq.status === 200 && dW === dA, `scan ${dW} | QC ${dA} · QC HTTP ${dq.status} ${dq.body.message || ""} · ${why}`);
          check("go-live: …and the same stock back", s2.onHand - s1.onHand === s4.onHand - s3.onHand, `scan +${s2.onHand - s1.onHand} · QC +${s4.onHand - s3.onHand}`);
          // 3) new returns on + "scan closes the return" (owner, 22 Dec): the scan alone finishes it, books as today
          await staff("PUT", "/policy", { returns: { scanCloses: true } });
          const oC = await mk(PH(18), "prepaid_cashfree", [{ sku: gsku, price: 1999, variantId: gvar }], 3 * 1440, ["from-app", "mobile-app"]);
          await api2("POST", "/shopify/orders/invoice", { ids: [oC.id] });
          const s5 = await gsv();
          for (const to of ["shipped", "rto"]) await call("POST", `/sandbox/orders/${oC.id}/advance`, { body: { to, days_ago: 1 } });
          await api2("POST", "/shopify/returns/scan", { codes: [oC.name] });
          const c2 = await settled(oC.id);
          const rC = (await staff("GET", `/returns-board?tab=all&q=${encodeURIComponent(oC.name)}`)).body.list?.[0];
          const s6 = await gsv();
          const t3 = await tb();
          const dC = delta(t2, t3);
          check("returns: \"scan closes the return\" — the scan alone finishes it: return completed, credit note, stock back", !!rC && rC.stage === "completed" && !!c2.returnCreditNote && s6.onHand - s5.onHand === 1, `${rC?.number} ${rC?.stage} · CN ${c2.returnCreditNote || "none"} · stock +${s6.onHand - s5.onHand} · ${c2.returnSync?.message || ""}`);
          check("go-live: …and the books move exactly as today's scan", dC === dW, `scan today ${dW} | scan closes ${dC}`);
        } finally {
          await staff("PUT", "/policy", { returns: { scanCloses: true } });
          await staff("PUT", "/switches", { newReturns: true });
          await ShopifyStore.updateOne({ organization: org._id }, { $set: { inventorySync: !!st0?.inventorySync } });
          await Item.updateOne({ _id: git._id }, { $set: { active: false } });
        }
      }

      /* refund instead, case (a): replacement not shipped → hold, refund waits until it's cancelled in Shopify */
      await sleep(61000);
      const oR = await mk(PH(15), "prepaid_cashfree", [{ sku: "TEST-QC-08", price: 1999, variantId: 970008 }], 3 * 1440);
      for (const to of ["shipped", "delivered"]) await call("POST", `/sandbox/orders/${oR.id}/advance`, { body: { to, days_ago: 1 } });
      const ivR = await api2("POST", "/shopify/orders/invoice", { ids: [oR.id] });
      const ofR = await staff("GET", `/order-offer?ref=${encodeURIComponent(oR.name)}`);
      const lR = ofR.body.eligibility.lines[0].line_id;
      const rr7 = await staff("POST", "/returns", { ref: oR.name, type: "replacement", reason: "defective", items: [{ line_id: lR, quantity: 1 }] });
      const ro7 = await staff("POST", `/returns/${rr7.body._id}/replacement-order`, {});
      check("R4 guard: replacement return with its (unshipped) replacement order", !!ivR.body.results?.[0]?.invoiceId && rr7.status === 201 && !!ro7.body.order?.id, `HTTP ${rr7.status} ${ro7.status} ${ro7.body.message || ""}`);
      const n0 = await staff("POST", `/returns/${rr7.body._id}/refund-instead`, { method: "store_credit" });
      check("refund instead: a note is required → 400", n0.status === 400, `HTTP ${n0.status}`);
      const cv = await staff("POST", `/returns/${rr7.body._id}/refund-instead`, { method: "store_credit", note: "customer doesn't want another one" });
      check("refund instead: linked refund return made, waiting (replacement still out)", cv.status === 200 && cv.body.waits === true && cv.body.refund?.stage === "refund_waiting" && cv.body.refund.convertedFrom?.number === rr7.body.number, `HTTP ${cv.status} ${cv.body.message || ""} · ${cv.body.refund?.stage}`);
      const ro7doc = await ShopifyOrder.findById(ro7.body.order.id).lean();
      check("refund instead: the replacement order is put on hold", !!ro7doc.replacement?.hold, JSON.stringify(ro7doc.replacement?.hold || null));
      const pay0 = await staff("POST", `/returns/${cv.body.refund?._id}/refund-issued`, { ref: "x" });
      check("refund instead: can't be paid while the replacement isn't cancelled → 409", pay0.status === 409, `HTTP ${pay0.status}`);
      const cv2 = await staff("POST", `/returns/${rr7.body._id}/refund-instead`, { method: "store_credit", note: "again" });
      check("refund instead: never twice on one return → 409", cv2.status === 409, `HTTP ${cv2.status}`);
      const third = await staff("POST", "/returns", { ref: oR.name, type: "return", reason: "defective", items: [{ line_id: lR, quantity: 1 }], exception: "self-test" });
      check("refund instead: the item can't be requested a third time → 409", third.status === 409, `HTTP ${third.status} ${third.body.message || ""}`);
      await call("POST", `/sandbox/orders/${ro7.body.order.id}/advance`, { body: { to: "cancelled" } });
      let w7 = null;
      for (let i = 0; i < 8; i++) {
        await wait(1500);
        w7 = (await staff("GET", `/returns/${cv.body.refund._id}`)).body;
        if (w7.stage !== "refund_waiting") break;
      }
      const cn7 = w7?.credit?.id ? await CreditNote.findById(w7.credit.id).lean() : null;
      check("refund instead: replacement cancelled → refund to issue, credit note for that item", w7?.stage === "refund_pending" && !!cn7 && cn7.lineItems.length === 1 && cn7.lineItems[0].quantity === 1, `${w7?.stage} · ${JSON.stringify(w7?.credit || null)}`);
      const pay1 = await staff("POST", `/returns/${cv.body.refund._id}/refund-issued`, { ref: "SC-7" });
      check("refund instead: now it can be paid → refunded", pay1.status === 200 && pay1.body.stage === "refunded", `HTTP ${pay1.status} ${pay1.body.message || ""}`);
    }
    /* ---- M1 (staff side): contacts, consent, events, WhatsApp templates, app push ---- */
    {
      const mk1 = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/marketing${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const phA = PH(40);
      const ct = await mk1("GET", `/contacts/${phA}`);
      check("M1 staff: contact made by the app event, with its timeline", ct.status === 200 && (ct.body.contact?.sources || []).includes("app") && ct.body.events?.some((e) => e.kind === "cart_abandoned"), `HTTP ${ct.status} ${JSON.stringify(ct.body.contact?.sources || ct.body.message)}`);
      const list = await mk1("GET", `/contacts?q=${phA.slice(-6)}`);
      check("M1 staff: contact list search by phone", list.status === 200 && list.body.items?.length === 1, `HTTP ${list.status} ${list.body.total}`);
      const cs = await mk1("POST", `/contacts/${phA}/consent`, { channel: "whatsapp", state: "revoked", note: "asked on the phone (self-test)" });
      const ct2 = await mk1("GET", `/contacts/${phA}`);
      check("M1 staff: consent recorded by staff → opted out, in the history", cs.status === 200 && ct2.body.contact?.consent?.whatsapp?.state === "revoked" && ct2.body.consent?.some((c) => c.source === "staff" && c.state === "revoked"), `HTTP ${cs.status} ${JSON.stringify(ct2.body.contact?.consent || {})}`);
      const oo = await require("../src/models/OptOut").exists({ organization: org._id, channel: "whatsapp", value: phA });
      check("M1 staff: …and the opt-out list has it (every send checks it)", !!oo);
      const back = await mk1("POST", `/contacts/${phA}/consent`, { channel: "whatsapp", state: "granted", note: "said yes again" });
      const oo2 = await require("../src/models/OptOut").exists({ organization: org._id, channel: "whatsapp", value: phA });
      check("M1 staff: consent granted by staff lifts the opt-out", back.status === 200 && !oo2);
      const evs = await mk1("GET", "/events?limit=500");
      check("M1 staff: event store list with kinds", evs.status === 200 && !!evs.body.kinds?.order_placed && evs.body.items?.length > 0, `HTTP ${evs.status}`);
      const tname = `selftest_${runId}`;
      const tpl = { name: tname, language: "en", category: "UTILITY", header: { format: "TEXT", text: "Order {{1}}", sample: "#1001" }, body: "Hi {{1}}, your order {{2}} has been shipped.", samples: ["Asha", "#1001"], footer: "Wooden Twist", buttons: [{ type: "URL", text: "Track", url: "https://test.ordexago.com/t/{{1}}", sample: "abc123" }, { type: "QUICK_REPLY", text: "Talk to us" }] };
      const chk = await mk1("POST", "/templates/check", { ...tpl, body: "{{1}} your order" });
      check("M1 templates: check finds Meta's rule problems before sending", chk.status === 200 && chk.body.problems?.some((x) => /start or end/.test(x)), JSON.stringify(chk.body.problems || chk.body));
      const bad = await mk1("POST", "/templates", { ...tpl, name: "Bad Name" });
      check("M1 templates: a template breaking the rules → 400 with the reason", bad.status === 400 && /lower-case/.test(bad.body.message || ""), `HTTP ${bad.status} ${bad.body.message || ""}`);
      const made = await mk1("POST", "/templates", tpl);
      check("M1 templates: made in OrdexaGo (test copy: saved, not sent to Meta)", made.status === 201 && made.body.status === "SANDBOX" && made.body.origin === "ordexago" && made.body.bodyParams === 2, `HTTP ${made.status} ${made.body.message || made.body.status}`);
      const dup = await mk1("POST", "/templates", tpl);
      check("M1 templates: the same name + language twice → 409", dup.status === 409, `HTTP ${dup.status}`);
      const ed = await mk1("PUT", `/templates/${made.body._id}`, { ...tpl, body: "Hi {{1}}, your order {{2}} is on its way." });
      check("M1 templates: edit", ed.status === 200 && /on its way/.test(ed.body.draft?.body || ""), `HTTP ${ed.status} ${ed.body.message || ""}`);
      const ts = await mk1("POST", `/templates/${made.body._id}/test`, { to: "9000000001", body: ["Asha", "#1001"] });
      check("M1 templates: test send refused unless approved (and never from the test copy)", ts.status === 400, `HTTP ${ts.status} ${ts.body.message || ""}`);
      const ar = await mk1("PATCH", `/templates/${made.body._id}/archive`, { archived: true });
      const cur = await mk1("GET", "/templates");
      const all = await mk1("GET", "/templates?all=1");
      check("M1 templates: archived → hidden from pickers, kept (never deleted)", ar.status === 200 && !cur.body.some((t) => t.name === tname) && all.body.some((t) => t.name === tname && t.archived), `HTTP ${ar.status}`);
      const pt = await mk1("POST", "/push/test", { phone: PH(42), title: "Self-test", body: "Hello from the test copy" });
      check("M1 push: test push to the app device (test copy: recorded, not sent)", pt.status === 200 && pt.body.devices === 1 && pt.body.sandbox === true, `HTTP ${pt.status} ${JSON.stringify(pt.body)}`);
      const none = await mk1("POST", "/push/test", { phone: PH(49), title: "x", body: "y" });
      check("M1 push: a phone without app devices → 400", none.status === 400, `HTTP ${none.status}`);
    }
    /* ---- M2: journeys engine + builder (and M3 app cart reminders) ---- */
    {
      const fl = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/marketing/flows${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const meta = await fl("GET", "/meta");
      check("M2 builder: starters (launch set first) and event kinds", meta.status === 200 && ["order_confirmation", "shipped", "out_for_delivery", "delivered", "cod_confirmation", "post_purchase", "welcome"].every((k) => meta.body.starters?.some((x) => x.key === k && x.launch)) && !!meta.body.kinds?.cart_abandoned, `HTTP ${meta.status}`);
      const d1 = await fl("POST", "/", { starter: "order_confirmation", name: `Self-test confirmation ${runId}` });
      const on1 = await fl("POST", `/${d1.body._id}/activate`);
      check("M2 builder: a starter is a draft; switching on without a template is refused", d1.status === 201 && d1.body.status === "draft" && on1.status === 400 && /template/.test(on1.body.message || ""), `HTTP ${d1.status}/${on1.status} ${on1.body.message || ""}`);
      const mine = await fl("POST", "/", { name: `Self-test app cart ${runId}` });
      const ed = await fl("PUT", `/${mine.body._id}`, { trigger: { kind: "cart_abandoned", entry: "every_time" }, exits: ["order_placed"], steps: [{ type: "push", title: "Still thinking, {{first_name}}?", body: "Your cart is waiting", screen: "cart" }], quietHours: false });
      const on2 = await fl("POST", `/${mine.body._id}/activate`);
      check("M2 builder: own journey edited and switched on", ed.status === 200 && on2.status === 200 && on2.body.status === "active", `HTTP ${ed.status}/${on2.status} ${on2.body.message || ""}`);
      const busy = await fl("PUT", `/${mine.body._id}`, { steps: [] });
      check("M2 builder: steps can't change while it's on (pause first)", busy.status === 409, `HTTP ${busy.status}`);
      const ph = PH(61);
      await call("POST", "/push-devices", { body: { phone: ph, token: `ExponentPushToken[m2selftest${runId}]`, platform: "android" } });
      const evr = await call("POST", "/events", { body: { id: `m2_${runId}`, kind: "cart_abandoned", phone: ph, name: "Journey Test", occurred_at: new Date(Date.now() - 30000).toISOString(), data: { value: 999 } } });
      let st = null;
      for (let i = 0; i < 16; i++) {
        await sleep(5000);
        st = (await fl("GET", `/${mine.body._id}`)).body;
        if (st.runs?.[0]?.state === "done") break;
      }
      check("M2 engine: an app event starts the journey and the push step runs (test copy: recorded, not sent)", evr.status < 300 && st?.runs?.[0]?.state === "done" && st.perStep?.[0]?.sent === 1, `${evr.status} · ${JSON.stringify(st?.runs?.[0]?.sent || st?.runs?.[0]?.state || null)}`);
      const again = await call("POST", "/events", { body: { id: `m2_${runId}`, kind: "cart_abandoned", phone: ph, occurred_at: new Date().toISOString() } });
      await sleep(1500);
      const st2 = (await fl("GET", `/${mine.body._id}`)).body;
      check("M2 engine: the same event id again doesn't start it twice", st2.runs?.length === 1, `${again.status} · ${st2.runs?.length}`);
      const pa = await fl("POST", `/${mine.body._id}/pause`);
      const ar = await fl("POST", `/${mine.body._id}/archive`);
      const lst = await fl("GET", "/");
      const lstAll = await fl("GET", "/?archived=1");
      check("M2 builder: pause, archive (kept, hidden from the list)", pa.status === 200 && ar.body.status === "archived" && !lst.body.some((j) => j._id === mine.body._id) && lstAll.body.some((j) => j._id === mine.body._id), `HTTP ${pa.status}/${ar.status}`);
      await fl("POST", `/${d1.body._id}/archive`);
    }
    /* ---- M4: segments, lists, RFM, broadcast upgrades ---- */
    {
      const mk4 = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/marketing${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})), text: r.headers.get("content-type")?.includes("csv") ? "csv" : "" };
      };
      const sg = await mk4("GET", "/segments");
      check("M4 segments: list with the RFM groups", sg.status === 200 && !!sg.body.rfmGroups?.champions, `HTTP ${sg.status}`);
      const rs = await mk4("POST", "/segments", { name: `Self-test champions ${runId}`, kind: "rules", rules: { rfm: ["champions", "loyal"], consent: "any" } });
      check("M4 segments: a rules segment (RFM groups) saved", rs.status === 201 && rs.body.kind === "rules", `HTTP ${rs.status} ${rs.body.message || ""}`);
      const ls = await mk4("POST", "/segments", { name: `Self-test list ${runId}`, kind: "list", members: [{ phone: PH(70), name: "List A" }, { phone: `+91 ${PH(70)}`, name: "dup" }, { email: `list${runId}@example.com`, name: "List B" }, { name: "nobody" }] });
      check("M4 lists: pasted people saved once each (duplicates and blanks left out)", ls.status === 201 && ls.body.memberCount === 2, `HTTP ${ls.status} ${ls.body.memberCount}`);
      const cnt = await mk4("GET", `/segments/${ls.body._id}/count`);
      check("M4 lists: reach counted per channel (consent and opt-outs applied)", cnt.status === 200 && typeof cnt.body.whatsapp === "number" && cnt.body.matchedWhatsapp === 1 && cnt.body.matchedEmail >= 1, JSON.stringify(cnt.body));
      const pv = await mk4("POST", "/audience/preview", { channel: "whatsapp_email", audience: { segment: rs.body._id, consent: "any" } });
      check("M4 broadcast: 'WhatsApp, else email' preview splits the audience", pv.status === 200 && typeof pv.body.whatsapp === "number" && pv.body.count === pv.body.whatsapp + pv.body.email, JSON.stringify(pv.body).slice(0, 200));
      const cp = await mk4("POST", "/campaigns", { name: `Self-test fallback ${runId}`, channel: "whatsapp_email", window: true, audience: { segment: ls.body._id, consent: "any" }, whatsapp: { template: "", language: "en", params: [] }, email: { subject: "Hi", body: "Hello {{name}}" } });
      check("M4 broadcast: a 'WhatsApp, else email' campaign with the sending-hours rule", cp.status === 201 && cp.body.channel === "whatsapp_email" && cp.body.window === true, `HTTP ${cp.status} ${cp.body.message || ""}`);
      const rf = await mk4("POST", `/campaigns/${cp.body._id}/retry-failed`);
      check("M4 broadcast: retry refused on a draft", rf.status === 400, `HTTP ${rf.status}`);
      const ar = await mk4("PUT", `/segments/${ls.body._id}`, { archived: true });
      const sg2 = await mk4("GET", "/segments");
      check("M4 segments: archived → hidden, kept", ar.status === 200 && !sg2.body.list.some((x) => x._id === ls.body._id), `HTTP ${ar.status}`);
      await mk4("PUT", `/segments/${rs.body._id}`, { archived: true });
    }
    /* ---- M5: store credit rules ---- */
    {
      const mc = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/marketing/credits${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      // rules left on by an earlier, interrupted run
      {
        const CRm = require("../src/models/CreditRule");
        for (const x of (await CRm.find({ organization: org._id, status: { $ne: "archived" } }, { name: 1 }).lean()).filter((x) => String(x.name).startsWith("Self-test "))) await CRm.updateOne({ _id: x._id }, { $set: { status: "archived" } });
      }
      const bad = await mc("POST", "/", { name: `Self-test % no cap ${runId}`, trigger: "order_placed", reward: { type: "percent", value: 5, max: 0 } });
      const badOn = await mc("POST", `/${bad.body._id}/activate`);
      check("M5 store credit: a rule starts as a draft; a % without a cap can't be switched on", bad.status === 201 && bad.body.status === "draft" && badOn.status === 400, `HTTP ${bad.status}/${badOn.status} ${badOn.body.message || ""}`);
      await mc("POST", `/${bad.body._id}/archive`);
      const rule = await mc("POST", "/", { name: `Self-test ₹123 ${runId}`, trigger: "order_placed", payment: "prepaid", minValue: 1000, reward: { type: "fixed", value: 123 }, delayDays: 0, approval: "manual" });
      const on = await mc("POST", `/${rule.body._id}/activate`);
      check("M5 store credit: a fixed ₹ rule switched on", on.status === 200 && on.body.status === "active", `HTTP ${on.status} ${on.body.message || ""}`);
      const edit = await mc("PUT", `/${rule.body._id}`, { minValue: 1 });
      check("M5 store credit: can't change a rule while it's on", edit.status === 409, `HTTP ${edit.status}`);
      const CR = require("../src/utils/marketing/credits");
      const CreditAward = require("../src/models/CreditAward");
      const ShopifyOrder = require("../src/models/ShopifyOrder");
      const oc = await ShopifyOrder.create({ organization: org._id, shopifyId: `gid://shopify/Order/m5${Date.now()}`, name: `#M5${runId.slice(0, 5)}`, status: "new", channel: "shopify", paymentMode: "prepaid", total: 2500, orderDate: new Date(), customer: { name: "Credit Test", phone: `+91${PH(71)}` }, lines: [] });
      const evx = { _id: new (require("mongoose").Types.ObjectId)(), organization: org._id, kind: "order_placed", state: "accepted", order: oc._id, phone: PH(71), name: "Credit Test", at: new Date(), props: {} };
      const e1 = await CR.onEvent(evx);
      const e2 = await CR.onEvent({ ...evx, _id: new (require("mongoose").Types.ObjectId)() });
      const aw = await CreditAward.findOne({ rule: rule.body._id, order: oc._id }).lean();
      const mine = await CreditAward.countDocuments({ rule: rule.body._id, order: oc._id });
      check("M5 store credit: earned once per order (₹123), a second event adds nothing", e1.earned >= 1 && mine === 1 && e2.earned === 0 && aw?.amount === 123, `${JSON.stringify(e1)} ${JSON.stringify(e2)} ${aw?.amount}`);
      await CR.tick(Date.now() + 1000);
      const ap = await mc("POST", `/awards/${aw._id}/approve`);
      const aw2 = await CreditAward.findById(aw._id).lean();
      check("M5 store credit: due → staff approve → given (test copy: Shopify not called)", ap.status === 200 && aw2.status === "issued" && aw2.txId === "sandbox", `HTTP ${ap.status} ${ap.body.message || ""} ${aw2.status}`);
      const ap2 = await mc("POST", `/awards/${aw._id}/approve`);
      check("M5 store credit: approving again → refused (never given twice)", ap2.status === 409, `HTTP ${ap2.status}`);
      await CR.onEvent({ ...evx, _id: new (require("mongoose").Types.ObjectId)(), kind: "order_cancelled" });
      const aw3 = await CreditAward.findById(aw._id).lean();
      const tb = await mc("POST", `/awards/${aw._id}/reverse`, { note: "order cancelled" });
      const aw4 = await CreditAward.findById(aw._id).lean();
      check("M5 store credit: order cancelled after it was given → 'take back?' → taken back", aw3.status === "reverse_needed" && tb.status === 200 && aw4.status === "reversed", `${aw3.status} → HTTP ${tb.status} ${aw4.status}`);
      await mc("POST", `/${rule.body._id}/pause`);
      await mc("POST", `/${rule.body._id}/archive`);
      await ShopifyOrder.updateOne({ _id: oc._id }, { $set: { status: "cancelled" } });
    }
    /* ---- M6: designed marketing email ---- */
    {
      const me = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/marketing/email${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const st = await me("POST", "/templates", { starter: "shipped", name: `Self-test shipped ${runId}` });
      check("M6 email: a design from the 'Shipped' starter", st.status === 201 && st.body.blocks.some((b) => b.type === "tracking"), `HTTP ${st.status}`);
      const up = await me("PUT", `/templates/${st.body._id}`, { subject: "{{order_no}} shipped, {{first_name}}", blocks: [...st.body.blocks, { type: "button", label: "Shop", url: "https://example.com/shop" }, { type: "button", label: "x", url: "javascript:alert(1)" }] });
      check("M6 email: blocks saved (a bad colour / block type would be refused)", up.status === 200 && up.body.blocks.length === st.body.blocks.length + 2, `HTTP ${up.status} ${up.body.message || ""}`);
      const anyOrder = await require("../src/models/ShopifyOrder").findOne({ organization: org._id, channel: "shopify" }, { name: 1 }).lean();
      const pv = await me("POST", "/preview", { id: st.body._id, orderName: anyOrder?.name || "" });
      check("M6 email: preview filled from a real order; unsafe link left out", pv.status === 200 && pv.body.html.includes(`Order ${anyOrder?.name}`) && pv.body.subject.startsWith(anyOrder?.name || "#") && !/javascript:/.test(pv.body.html), `HTTP ${pv.status} ${pv.body.message || pv.body.subject}`);
      const missing = await me("POST", "/preview", { id: st.body._id, orderName: "#NOPE-1" });
      check("M6 email: preview with an unknown order → 404", missing.status === 404, `HTTP ${missing.status}`);
      // tracking: a recipient made by hand with this email's link hashes
      const CampaignRecipient = require("../src/models/CampaignRecipient");
      const T = require("../src/utils/marketing/emailTrack");
      const Dz = require("../src/utils/marketing/emailDesign");
      const rcp = await CampaignRecipient.create({ organization: org._id, campaign: new (require("mongoose").Types.ObjectId)(), to: `m6${runId}@example.com`, status: "sent", channel: "email", links: [T.hash("https://example.com/shop")] });
      const tk = Dz.token("c", rcp._id);
      const base = `http://127.0.0.1:${process.env.PORT || 8090}/api/public/m`;
      const ok = await fetch(`${base}/c/${tk}?u=${encodeURIComponent("https://example.com/shop")}`, { redirect: "manual" });
      const evil = await fetch(`${base}/c/${tk}?u=${encodeURIComponent("https://evil.example/")}`, { redirect: "manual" });
      const px = await fetch(`${base}/o/${tk}.gif`);
      await new Promise((r) => setTimeout(r, 400));
      const rc = await CampaignRecipient.findById(rcp._id).lean();
      check("M6 email: a click on a link from the email redirects and counts; any other address → 404", ok.status === 302 && ok.headers.get("location") === "https://example.com/shop" && evil.status === 404 && rc.clicks === 1 && !!rc.clickedAt, `${ok.status} ${evil.status} clicks ${rc.clicks}`);
      check("M6 email: the open pixel counts an open", px.status === 200 && rc.opens === 1 && !!rc.openedAt, `${px.status} opens ${rc.opens}`);
      const bad = await fetch(`${base}/c/${tk.slice(0, -2)}xx?u=${encodeURIComponent("https://example.com/shop")}`, { redirect: "manual" });
      check("M6 email: a changed token → 404", bad.status === 404, `${bad.status}`);
      const supA = await me("POST", "/suppression", { email: `nomail${runId}@example.com`, note: "self-test" });
      const supL = await me("GET", "/suppression");
      check("M6 email: never-email list (staff add)", supA.status === 200 && supL.body.list.some((x) => x.value === `nomail${runId}@example.com`), `HTTP ${supA.status}`);
      const sc = await me("GET", "/sender-check");
      check("M6 email: sender domain check answers", [200, 400].includes(sc.status), `HTTP ${sc.status} ${JSON.stringify(sc.body).slice(0, 120)}`);
      await me("POST", `/templates/${st.body._id}/archive`);
    }
    /* ---- M8: the buyer's tracking page ---- */
    {
      const mt = async (method, body) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/marketing/track-page`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const before = await mt("GET");
      const bad = await mt("PUT", { reviewUrl: "javascript:alert(1)" });
      check("M8 tracking page: settings load; an unsafe link is refused", before.status === 200 && !!before.body.stats && bad.status === 400, `HTTP ${before.status} / ${bad.status}`);
      const keep = before.body.settings || {};
      const put = await mt("PUT", { reviewUrl: "https://g.page/r/selftest/review", banner: { text: `Self-test offer ${runId}`, image: "", url: "" } });
      check("M8 tracking page: settings saved", put.status === 200 && put.body.settings.reviewUrl === "https://g.page/r/selftest/review", `HTTP ${put.status} ${put.body.message || ""}`);
      const SO = require("../src/models/ShopifyOrder");
      const TPg = require("../src/utils/marketing/trackPage");
      const od = await SO.findOne({ organization: org._id, channel: "shopify", status: "delivered" }, { trackCode: 1, trackRating: 1, trackViews: 1 }).lean();
      if (od) {
        const code = await TPg.codeOf(od);
        const base = `http://127.0.0.1:${process.env.PORT || 8090}/t/${code}`;
        const pg = await fetch(base);
        const html = await pg.text();
        check("M8 tracking page: a delivered order shows the offer, review link, and no scripts", pg.status === 200 && html.includes(`Self-test offer ${runId}`) && html.includes("g.page/r/selftest/review") && !/<script/.test(html) && /script-src 'none'/.test(pg.headers.get("content-security-policy") || ""), `HTTP ${pg.status}`);
        const hadRating = !!od.trackRating;
        const r1 = await fetch(`${base}/rate`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "stars=4&comment=self-test", redirect: "manual" });
        const r2 = await fetch(`${base}/rate`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "stars=1", redirect: "manual" });
        await new Promise((r) => setTimeout(r, 400));
        const after = await SO.findById(od._id, { trackRating: 1, trackViews: 1 }).lean();
        check("M8 tracking page: rating saved once (a second rating doesn't change it)", r1.status === 303 && r2.status === 303 && (hadRating || after.trackRating?.stars === 4), `${r1.status} ${r2.status} ${JSON.stringify(after.trackRating)}`);
        check("M8 tracking page: views counted", (after.trackViews || 0) > (od.trackViews || 0), `${od.trackViews} → ${after.trackViews}`);
      } else check("M8 tracking page: a delivered order to try", true, "no delivered order in the test copy — skipped");
      await mt("PUT", { reviewUrl: keep.reviewUrl || "", banner: { text: keep.banner?.text || "", image: keep.banner?.image || "", url: keep.banner?.url || "" } });
    }
    /* ---- M9: inbox team — auto-assign, intent, follow-ups, stats, AI summary, Meta callbacks ---- */
    {
      const ib = async (method, path, body) => {
        const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/inbox${path}`, { method, headers: { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) }, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const before = await ib("GET", "/team");
      const keep = before.body.settings || {};
      const put = await ib("PUT", "/team", { autoAssign: true, members: [String(admin._id)], hours: {} });
      const badHours = await ib("PUT", "/team", { hours: { [String(admin._id)]: { from: "25:00" } } });
      check("M9 inbox team: settings saved; a wrong time refused", before.status === 200 && put.status === 200 && put.body.settings.autoAssign === true && badHours.status === 400, `HTTP ${before.status}/${put.status}/${badHours.status}`);
      const Conversation = require("../src/models/Conversation");
      const conv = await Conversation.create({ organization: org._id, channel: "whatsapp", externalId: `9199${String(runId).replace(/\D/g, "").slice(-8).padStart(8, "0")}`, contact: { name: "Self-test M9", phone: "919900000000" }, lastMessageAt: new Date(), unread: 1 });
      const r1 = await require("../src/utils/marketing/inboxTeam").onInbound(org._id, conv.toObject(), { text: "mera order kab aayega?" });
      const c1 = await Conversation.findById(conv._id).lean();
      check("M9 inbox team: a new chat assigned in turn; intent from the words", String(c1.assignedTo) === String(admin._id) && c1.assignedBy === "auto" && c1.intent === "order_status", `${JSON.stringify(r1)} ${c1.assignedTo} ${c1.intent}`);
      const other = new (require("mongoose").Types.ObjectId)();
      await Conversation.updateOne({ _id: conv._id }, { $set: { assignedTo: other } });
      await require("../src/utils/marketing/inboxTeam").onInbound(org._id, { ...c1, assignedTo: other }, { text: "hello" });
      const c2 = await Conversation.findById(conv._id).lean();
      check("M9 inbox team: an assigned chat is never moved", String(c2.assignedTo) === String(other), `${c2.assignedTo}`);
      await ib("PUT", `/conversations/${conv._id}`, { assignedTo: String(admin._id) });
      const fu = await ib("PUT", `/conversations/${conv._id}`, { followUp: { at: new Date(Date.now() - 60000).toISOString(), note: "self-test" } });
      const sm = await ib("GET", "/summary");
      const fl = await ib("GET", "/conversations?filter=followups");
      check("M9 inbox: follow-up due shows in the count and the Follow-ups list", fu.status === 200 && sm.body.counts.followupsDue >= 1 && fl.body.items.some((x) => x._id === String(conv._id)), `HTTP ${fu.status} due ${sm.body.counts?.followupsDue}`);
      const dn = await ib("PUT", `/conversations/${conv._id}`, { followUpDone: true, intent: "buying", status: "closed" });
      check("M9 inbox: follow-up done; staff can change the intent", dn.status === 200 && dn.body.followUp?.done === true && dn.body.intent === "buying", `HTTP ${dn.status}`);
      const as = await ib("POST", `/conversations/${conv._id}/ai-summary`);
      check("M9 inbox: AI summary answers (no key on the test copy → a clear message)", [200, 400].includes(as.status), `HTTP ${as.status} ${as.body.message || ""}`);
      const tm = await ib("GET", "/team?days=30");
      check("M9 inbox team: statistics answer", tm.status === 200 && typeof tm.body.stats.chats === "number" && Array.isArray(tm.body.stats.people), `HTTP ${tm.status}`);
      const P = `http://127.0.0.1:${process.env.PORT || 8090}`;
      const del = await fetch(`${P}/api/public/meta/data-deletion`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "signed_request=abc.def" });
      const sp = await fetch(`${P}/meta/deletion/0000000000000000`);
      check("M9 Meta: data-deletion with a bad signature → 400; unknown status code → 404", del.status === 400 && sp.status === 404, `${del.status} ${sp.status}`);
      await ib("PUT", "/team", { autoAssign: !!keep.autoAssign, members: keep.members || [], hours: keep.hours || {} });
    }
    /* ---- R6: website return portal ---- */
    {
      const P = `http://127.0.0.1:${process.env.PORT || 8090}`;
      const H = { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) };
      const pol = async (body) => {
        const r = await fetch(`${P}/api/app-requests/policy`, { method: body ? "PUT" : "GET", headers: H, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const keep = (await pol()).body.portal || {};
      const on = await pol({ portal: { enabled: true, waTemplate: "", emailCodes: true, title: "Self-test returns" } });
      const slug = on.body.portal?.slug;
      check("R6 portal: turned on, link made", on.status === 200 && /^[a-z0-9]{6,32}$/.test(slug || ""), `HTTP ${on.status} ${slug}`);
      const { AppReturn: AR, ReturnPortalSession: RPS } = require("../src/models/Integration_App");
      const SO = require("../src/models/ShopifyOrder");
      const RP = require("../src/utils/returns/portal");
      const home = await fetch(`${P}/r/${slug}`);
      const homeHtml = await home.text();
      const nf = await fetch(`${P}/r/zzzzzzzzzzzz`);
      check("R6 portal: page opens with no scripts; unknown link 404", home.status === 200 && homeHtml.includes("Send Code") && !/<script/.test(homeHtml) && /script-src 'none'/.test(home.headers.get("content-security-policy") || "") && nf.status === 404, `${home.status} ${nf.status}`);
      const o = await SO.findOne({ organization: org._id, channel: "shopify", status: "delivered", phoneNorm: { $exists: true, $ne: "" }, "lines.0": { $exists: true } }).lean();
      if (!o) check("R6 portal: a delivered order to try", true, "none in the test copy — skipped");
      else {
        const oldDelivered = o.deliveredAt;
        await SO.updateOne({ _id: o._id }, { $set: { deliveredAt: new Date() } });
        const startWith = async (contact) => {
          const r = await fetch(`${P}/r/${slug}/start`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ order: o.name, contact }) });
          const html = await r.text();
          return { status: r.status, html, sid: (/name="sid" value="([a-f0-9]{24})"/.exec(html) || [])[1] };
        };
        const wrong = await startWith("9000000001");
        const right = await startWith(o.phoneNorm);
        const strip = (h) => h.replace(/[a-f0-9]{24}/g, "");
        check("R6 portal: same answer whether or not the phone matches", wrong.status === 200 && right.status === 200 && strip(wrong.html) === strip(right.html) && !!right.sid, `${wrong.status} ${right.status}`);
        const ws = await RPS.findById(wrong.sid).lean();
        check("R6 portal: a wrong phone gets no code and no order", !ws.order && !ws.codeHash, JSON.stringify({ order: ws.order, via: ws.via }));
        await RPS.updateOne({ _id: right.sid }, { $set: { codeHash: RP.sha(`${o._id}:123456`) } });
        const ver = (sid, code) => fetch(`${P}/r/${slug}/verify`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ sid, code }), redirect: "manual" });
        const bad = await ver(right.sid, "654321");
        const good = await ver(right.sid, "123456");
        const cookie = (good.headers.get("set-cookie") || "").split(";")[0];
        const again = await ver(right.sid, "123456");
        const dummy = await ver(wrong.sid, "123456");
        check("R6 portal: wrong code refused; right code signs in once; a no-match sign-in never works", bad.status === 400 && good.status === 303 && /^ox_rp=/.test(cookie) && again.status === 400 && dummy.status === 400, `${bad.status} ${good.status} ${again.status} ${dummy.status}`);
        const pg = await fetch(`${P}/r/${slug}/order`, { headers: { cookie } });
        const pgHtml = await pg.text();
        const noCookie = await fetch(`${P}/r/${slug}/order`, { redirect: "manual" });
        check("R6 portal: order page only when signed in", pg.status === 200 && pgHtml.includes(o.name) && noCookie.status === 303, `${pg.status} ${noCookie.status}`);
        const R = require("../src/utils/integration/rules");
        const el = await R.eligibility(await SO.findById(o._id).lean(), await R.policyOf(org._id));
        const line = el.lines.find((l) => l.available_quantity > 0 && l.reasons.some((x) => x.open && x.types.length));
        if (!line) check("R6 portal: an item that can be returned", true, `skipped — ${el.reason}`);
        else {
          const rr = line.reasons.find((x) => x.open && x.types.length);
          const fd = new FormData();
          fd.append(`qty_${line.line_id}`, "1");
          fd.append("type", rr.types[0]);
          fd.append("reason", rr.code);
          fd.append("note", `self-test ${runId}`);
          if (rr.types[0] === "exchange") fd.append("exchange_for", "size L");
          const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 1), Buffer.from([0xff, 0xd9])]);
          fd.append("media", new Blob([jpg], { type: "image/jpeg" }), "photo.jpg");
          const sub = await fetch(`${P}/r/${slug}/request`, { method: "POST", headers: { cookie }, body: fd, redirect: "manual" });
          const made = await AR.findOne({ organization: org._id, order: o._id, source: "portal", note: `self-test ${runId}` }).lean();
          check("R6 portal: request with a photo lands as a website return", sub.status === 303 && !!made && made.media?.length === 1 && made.stage === "requested", `HTTP ${sub.status} ${made?.number || (await sub.text().catch(() => "")).match(/class="err"[^>]*>([^<]*)/)?.[1] || ""}`);
          if (made) {
            const cn = await fetch(`${P}/r/${slug}/cancel/${made._id}`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: "", redirect: "manual" });
            const after = await AR.findById(made._id).lean();
            check("R6 portal: the customer can cancel a waiting request", cn.status === 303 && after.stage === "cancelled", `${cn.status} ${after.stage}`);
          }
        }
        await SO.updateOne({ _id: o._id }, oldDelivered ? { $set: { deliveredAt: oldDelivered } } : { $unset: { deliveredAt: 1 } });
      }
      {
        const r = await fetch(`${P}/api/app-requests/portal/wa-template`, { method: "POST", headers: H });
        const b = await r.json().catch(() => ({}));
        check("R6 portal: WhatsApp code template — made (or a clear 'connect WhatsApp first' on the test copy)", (r.status === 200 && b.name === "ordexago_return_code") || (r.status === 409 && /Connect WhatsApp/.test(b.message || "")), `HTTP ${r.status} ${b.message || b.status || ""}`);
      }
      await pol({ portal: { enabled: !!keep.enabled, waTemplate: keep.waTemplate || "", emailCodes: keep.emailCodes !== false, title: keep.title || "" } });
    }
    /* ---- R7: returns analytics ---- */
    {
      const r = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/app-requests/analytics`, { headers: { authorization: `Bearer ${tok}`, "x-org": String(org._id) } });
      const b = await r.json().catch(() => ({}));
      const sum = (b.months || []).reduce((a, m) => a + m.returns, 0);
      check("R7 returns analytics: answers; months add up to the total", r.status === 200 && typeof b.total === "number" && sum === b.total && Array.isArray(b.topSkus) && b.topSkus.length <= 10, `HTTP ${r.status} total ${b.total} months ${sum} delivered ${b.delivered} rate ${b.returnRate}`);
      const bad = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/app-requests/analytics?from=notadate`, { headers: { authorization: `Bearer ${tok}`, "x-org": String(org._id) } });
      check("R7 returns analytics: a wrong date is refused", bad.status === 400, `HTTP ${bad.status}`);
    }
    /* ---- M7: website push ---- */
    {
      const P = `http://127.0.0.1:${process.env.PORT || 8090}`;
      const H = { authorization: `Bearer ${tok}`, "content-type": "application/json", "x-org": String(org._id) };
      const wp = async (method, path, body) => {
        const r = await fetch(`${P}/api/marketing/web-push${path}`, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
        return { status: r.status, body: await r.json().catch(() => ({})) };
      };
      const un = await fetch(`${P}/api/public/shopify-proxy/push.js?shop=x.myshopify.com&timestamp=1&signature=00`);
      const g0 = await wp("GET", "");
      check("M7 web push: unsigned proxy call refused; settings with a public key", un.status === 401 && g0.status === 200 && /^[A-Za-z0-9_-]{80,}$/.test(g0.body.settings?.publicKey || ""), `${un.status} ${g0.status}`);
      const keep = g0.body.settings;
      const bad = await wp("PUT", "", { icon: "http://insecure/logo.png" });
      const on = await wp("PUT", "", { enabled: true, prompt: { title: "Self-test", text: "", allow: "Allow", later: "Later", delaySec: 5, color: "#123456" } });
      check("M7 web push: http icon refused; turned on", bad.status === 400 && on.status === 200, `${bad.status} ${on.status}`);
      const WP = require("../src/utils/marketing/webPush");
      const { WebPushSub } = require("../src/models/WebPush");
      const fakeStore = { organization: org._id };
      const endpoint = `https://fcm.googleapis.com/fcm/send/selftest-${runId}`;
      const keys = { p256dh: "B" + "x".repeat(86), auth: "y".repeat(22) };
      const evil = await WP.subscribe(fakeStore, {}, { subscription: { endpoint: "https://evil.example.com/x", keys } });
      const ok = await WP.subscribe(fakeStore, {}, { subscription: { endpoint, keys }, cart_token: "abc123" });
      const sub = await WebPushSub.findOne({ organization: org._id, endpointHash: WP.hashOf(endpoint) });
      check("M7 web push: only real push services accepted; sign-up stored encrypted", evil.status === 400 && ok.status === 200 && !!sub && sub.active && JSON.parse(sub.sub).endpoint === endpoint && !String((await WebPushSub.collection.findOne({ _id: sub._id })).sub).includes("fcm.googleapis"), `${evil.status} ${ok.status}`);
      const t = await wp("POST", `/test/${sub._id}`, { title: "Self-test push", body: "hi", url: "https://example.com/x" });
      const PM = require("../src/models/PushMessage");
      const m = await PM.findOne({ organization: org._id, web: sub._id }).sort({ createdAt: -1 }).lean();
      check("M7 web push: a test is recorded, not sent, on the test copy", t.status === 200 && t.body.sandbox === true && m?.status === "sandbox", `${t.status} ${m?.status}`);
      const bc = await wp("POST", "/broadcast", { title: "x", confirm: 999999 });
      check("M7 web push: a broadcast with the wrong count is refused", bc.status === 409, `${bc.status}`);
      const g1 = await wp("GET", "");
      check("M7 web push: history and sign-ups listed", g1.body.history.some((h) => h.title === "Self-test push") && g1.body.subscribers.some((x) => x.id === String(sub._id)), "");
      await WebPushSub.updateOne({ _id: sub._id }, { $set: { active: false, offReason: "self-test", offAt: new Date() } });
      await wp("PUT", "", { enabled: !!keep.enabled, prompt: keep.prompt && keep.prompt.title ? { title: keep.prompt.title, text: keep.prompt.text || "", allow: keep.prompt.allow, later: keep.prompt.later, delaySec: keep.prompt.delaySec, color: keep.prompt.color } : undefined });
    }
    /* ---- Connect with Amazon (OAuth): addresses, and a callback with a wrong state is refused ---- */
    {
      const u = await api2("GET", "/amazon-orders/oauth/uris");
      check("amazon oauth: login and redirect addresses", u.status === 200 && /\/api\/public\/amazon\/login$/.test(u.body.loginUri) && /\/api\/public\/amazon\/callback$/.test(u.body.redirectUri), JSON.stringify(u.body));
      const cb = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/public/amazon/callback?state=${"a".repeat(48)}&spapi_oauth_code=X&selling_partner_id=A1`, { redirect: "manual" });
      check("amazon oauth: a callback with an unknown state goes back with an error, nothing saved", cb.status === 302 && /amazon=error/.test(cb.headers.get("location") || ""), `HTTP ${cb.status} ${cb.headers.get("location")}`);
      const lg = await fetch(`http://127.0.0.1:${process.env.PORT || 8090}/api/public/amazon/login?amazon_callback_uri=${encodeURIComponent("https://evil.example.com/x")}&amazon_state=1`, { redirect: "manual" });
      check("amazon oauth: the login step only goes back to Amazon", lg.status === 302 && !/evil\.example/.test(lg.headers.get("location") || ""), lg.headers.get("location") || "");
    }
  } else check("staff side (approve / reject)", false, "no test admin yet — add the TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD secrets");

  /* order webhooks end to end */
  if (hook) {
    const w = await mk(PH(6), "cod_tagged", [{ sku: "TEST-SHELF-03", price: 1999 }], 1);
    for (const to of ["ready_to_ship", "shipped", "out_for_delivery", "delivered", "cod_paid"]) await call("POST", `/sandbox/orders/${w.id}/advance`, { body: { to } });
    await expect("COD paid on delivery (COD tag) still COD", "GET", `/orders/${w.id}/payment`, 200, {}, (r) => (r.body.data.mode === "cod" ? true : r.body.data.mode));
    let echo = [];
    for (let i = 0; i < 12; i++) {
      await sleep(5000);
      echo = (await call("GET", "/sandbox/webhook-echo")).body.data || [];
      const evs = echo.filter((e) => e.body.includes(w.id)).map((e) => e.headers.event);
      if (["order.created", "order.shipped", "order.out_for_delivery", "order.delivered"].every((x) => evs.includes(x))) break;
    }
    const mine = echo.filter((e) => e.body.includes(w.id));
    const got = mine.map((e) => e.headers.event);
    for (const ev of ["order.created", "order.shipped", "order.out_for_delivery", "order.delivered"]) check(`webhook ${ev} received`, got.includes(ev), got.join(", "));
    const one = mine[0];
    if (one) {
      const [t, v1] = one.headers.signature.split(",").map((x) => x.split("=")[1]);
      const want = crypto.createHmac("sha256", hook.secret).update(`${t}.${one.body}`).digest("hex");
      check("webhook signature verifies (HMAC-SHA256 over t.body)", want === v1 && Math.abs(Date.now() / 1000 - Number(t)) < 300);
      const d = JSON.parse(one.body).data;
      check("webhook carries Shopify id + name + phone + status + time", d.shopify_order_id && d.shopify_order_name && d.phone === `+91${PH(6)}` && d.status && d.status_at, JSON.stringify({ id: d.shopify_order_id, name: d.shopify_order_name, phone: d.phone, status: d.status }));
    }
    const ret = echo.filter((e) => e.body.includes(rr.body.data.id)).map((e) => e.headers.event);
    for (const ev of ["return.requested", "return.approved", "return.pickup_booked", "return.picked_up", "return.closed"]) check(`webhook ${ev} received`, ret.includes(ev), ret.join(", "));
    const rvEv = echo.filter((e) => e.body.includes(rv.body.data.id)).map((e) => e.headers.event);
    check("webhook review.approved received", rvEv.includes("review.approved"), rvEv.join(", "));
    const dl = await expect("webhook deliveries log", "GET", `/webhooks/${hook.id}/deliveries`, 200, {}, (r) => (r.body.data.length > 3 && r.body.data.every((x) => x.state === "ok") ? true : "not all delivered"));
    const states = {};
    for (const x of dl.body.data || []) states[`${x.state}${x.error ? `:${x.error}` : ""}`] = (states[`${x.state}${x.error ? `:${x.error}` : ""}`] || 0) + 1;
    console.log(`      deliveries: ${JSON.stringify(states)} · echo received ${echo.length}: ${[...new Set(echo.map((e) => e.headers.event))].join(", ")}`);
    await expect("switch webhook off (never deleted)", "DELETE", `/webhooks/${hook.id}`, 200, {}, (r) => (r.body.data.active === false ? true : "still on"));
  } else check("webhooks end to end", false, "skipped: test.ordexago.com must resolve with HTTPS first (DNS A record)");

  /* limits and logs */
  await sleep(61000);
  let limited = false;
  for (let i = 0; i < 70 && !limited; i++) {
    const r = await call("POST", "/orders/%23123/cancel", { body: { phone: "9000000001" } });
    if (r.status === 429) limited = r.headers.get("retry-after") !== null;
  }
  check("write rate limit (60 / min) → 429 with Retry-After", limited);
  const AuditLog = require("../src/models/AuditLog");
  const n = await AuditLog.countDocuments({ action: "app_api_write", organization: org._id, at: { $gte: new Date(Date.now() - 15 * 60000) } });
  check("every write is in the audit log", n > 20, `${n} rows in the last 15 min`);
  const leaked = await AuditLog.countDocuments({ action: "app_api_write", "meta.phone": { $exists: true } });
  check("audit log keeps no phone numbers", leaked === 0);

  if (process.env.EXAMPLES === "1") {
    // Base64 in short lines: the deploy log reader stops at very long lines.
    const echo = (await call("GET", "/sandbox/webhook-echo")).body.data || [];
    const b = Buffer.from(JSON.stringify({ examples: [...EXAMPLES.values()], events: echo.slice(0, 40).map((e) => ({ event: e.headers.event, body: e.body })) })).toString("base64");
    const parts = Math.ceil(b.length / 3000);
    for (let i = 0; i < parts; i++) console.log(`=== EX ${i + 1}/${parts} ${b.slice(i * 3000, (i + 1) * 3000)}`);
  }
  await User.updateOne({ email: "self-test-staff@example.invalid" }, { $set: { status: "inactive" } });
  await Membership.updateMany({ user: admin._id }, { $set: { status: "inactive" } });
  await AppKey.updateMany({ name: /^Self-test/, organization: org._id, active: true }, { $set: { active: false, revokedAt: new Date(), revokedByName: "self-test" } });
  await expect("switched-off key → 401 immediately", "GET", "/me", 401);
  const fails = results.filter((r) => !r.ok);
  console.log(`== ${results.length - fails.length} passed, ${fails.length} failed`);
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error(`apiSelfTest crashed: ${e.stack || e.message}`);
  try {
    const { AppKey } = require("../src/models/Integration_App");
    await AppKey.updateMany({ name: /^Self-test/, active: true }, { $set: { active: false, revokedAt: new Date(), revokedByName: "self-test" } });
  } catch {}
  process.exit(1);
});
