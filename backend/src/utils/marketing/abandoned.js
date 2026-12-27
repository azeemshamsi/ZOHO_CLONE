/**
 * Abandoned-cart WhatsApp reminders (Marketing → Abandoned carts).
 *
 * Cashfree One Click Checkout sends an ABANDONED_CHECKOUT webhook 30 minutes after a buyer leaves the checkout
 * (POST /api/webhooks/cashfree/<key>, signed with the secret made in Cashfree's dashboard). Each cart gets up to
 * three reminders, each an approved WhatsApp template sent N minutes after the cart was abandoned, only when:
 *   the buyer gave a phone number · hasn't ordered since (any store order with the same phone) · hasn't sent STOP ·
 *   it's 09:00–21:00 India time (if "quiet hours" is on) · the cart is under 3 days old · it is the buyer's latest
 *   cart (a newer cart from the same phone stops the older one).
 * A reminder that fails isn't retried. Carts that later turn into an order are marked recovered (shown with the
 * order number), also within 7 days after the last reminder.
 */
const crypto = require("crypto");
const AbandonedCart = require("../../models/AbandonedCart");
const MarketingConfig = require("../../models/MarketingConfig");
const Integration = require("../../models/Integration");
const { integrationOf, canWhatsApp } = require("./integration");
const { last10, toWa } = require("./phone");

const MIN = 60000;
const DAY = 86400000;
const MAX_AGE = 3 * DAY;
const RECOVER_WINDOW = 7 * DAY;

const VARS = {
  customer_name: "Customer first name",
  product_name: "Product name (first item, “and N more”)",
  item_count: "Number of items",
  cart_total: "Cart total (₹)",
  checkout_link: "Resume-checkout link (full)",
  checkout_code: "Resume-checkout code (end of the link, for a button URL)",
  coupon: "Coupon used",
  store_name: "Store name",
};

const inr = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const fullUrl = (u) => {
  const s = String(u || "").trim();
  if (!s) return "";
  return /^https?:\/\//i.test(s) ? s : `https://${s.replace(/^\/+/, "")}`;
};

/* ---------- webhook ---------- */

// Cashfree signs base64(HMAC-SHA256(timestamp + raw body)) with the webhook's secret. Older senders sign the body
// alone; both are accepted.
function verify(secret, raw, headers) {
  const sig = String(headers["x-webhook-signature"] || "");
  if (!secret || !sig) return false;
  const ts = String(headers["x-webhook-timestamp"] || "");
  const body = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "");
  const want = [ts + body, body].map((m) => crypto.createHmac("sha256", secret).update(m).digest("base64"));
  const a = Buffer.from(sig);
  return want.some((w) => {
    const b = Buffer.from(w);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  });
}

// Cashfree's payload → cart fields.
function parse(payload) {
  const d = payload?.data || {};
  const c = d.customer || {};
  const sa = c.shipping_address || {};
  const name = [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || sa.customer_name || "";
  const items = (d.line_items || []).map((l) => ({
    name: String(l.name || l.sku_name || "").slice(0, 200),
    sku: String(l.sku_name || l.reference || ""),
    variantId: String(l.variant_id || ""),
    quantity: num(l.quantity) || 1,
    price: num(l.discounted_unit_price ?? l.original_unit_price),
    image: /^https:\/\//.test(String(l.image_url || "")) ? String(l.image_url) : "",
    url: /^https:\/\//.test(String(l.details_url || "")) ? String(l.details_url) : "",
  }));
  // Prices come in rupees (or paise for some senders: a total 100× the items' sum is read as paise).
  let total = num(d.total_price);
  const itemsSum = items.reduce((t, i) => t + i.price * i.quantity, 0);
  if (itemsSum && total > itemsSum * 50) total = total / 100;
  return {
    cartId: String(d.cart_id || d.cart_token || "").slice(0, 200),
    cartToken: String(d.cart_token || "").slice(0, 300),
    at: new Date(payload?.event_time || Date.now()),
    phone: last10(d.phone || sa.phone || ""),
    name: name.slice(0, 120),
    email: String(c.email || sa.email || "").slice(0, 200),
    city: String(sa.city || "").slice(0, 80),
    items,
    total,
    discount: num(d.total_discount),
    coupon: String((d.promotions || [])[0]?.code || ""),
    url: fullUrl(d.abandoned_checkout_url),
    utm: d.utm_parameters || undefined,
  };
}

async function ingest(org, payload) {
  const type = String(payload?.type || payload?.event || "").toUpperCase();
  if (type && type !== "ABANDONED_CHECKOUT") return { ignored: type };
  const f = parse(payload);
  if (!f.cartId) return { ignored: "no cart id" };
  if (isNaN(f.at)) f.at = new Date();
  let cart = await AbandonedCart.findOne({ organization: org, cartId: f.cartId });
  if (!cart) cart = new AbandonedCart({ organization: org, ...f });
  else {
    // A later event for the same cart: fill in what's new, keep what was sent.
    for (const k of ["cartToken", "phone", "name", "email", "city", "url", "coupon"]) if (f[k]) cart[k] = f[k];
    if (f.items.length) cart.items = f.items;
    if (f.total) cart.total = f.total;
    cart.discount = f.discount;
    if (cart.state === "stopped" && cart.reason === "No phone number" && f.phone) {
      cart.state = "waiting";
      cart.reason = "";
    }
  }
  if (!cart.phone && cart.state === "waiting") {
    cart.state = "stopped";
    cart.reason = "No phone number";
  }
  cart.markModified("items");
  await cart.save();
  await require("./eventStore").fromCart(org, cart).catch((e) => console.error(`[events] cart: ${e.message}`));
  // A newer cart from the same buyer replaces the older ones' reminders.
  if (cart.phone) {
    const older = await AbandonedCart.find({ organization: org, phone: cart.phone, state: "waiting", _id: { $ne: cart._id } });
    for (const o of older)
      if (new Date(o.at) <= new Date(cart.at)) {
        o.state = "stopped";
        o.reason = "Newer cart from the same buyer";
        await o.save();
      }
  }
  return { cart: cart._id };
}

// POST /api/webhooks/cashfree/:key
async function handleWebhook(key, raw, headers) {
  if (!/^[a-f0-9]{32}$/.test(String(key || ""))) return 404;
  const i = await Integration.findOne({ "cashfree.key": key });
  if (!i) return 404;
  const note = async (err) => {
    i.cashfree.lastAt = new Date();
    i.cashfree.lastError = err;
    await i.save().catch(() => {});
  };
  let payload;
  try {
    payload = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw || "{}"));
  } catch {
    await note("Cashfree sent something that isn't JSON");
    return 400;
  }
  if (!i.cashfree.secret) {
    // Cashfree's test while the endpoint is being added: accepted, nothing stored until the secret is saved.
    await note("A webhook arrived, but the secret key isn't saved in OrdexaGo yet — nothing was stored");
    return 200;
  }
  if (!verify(i.cashfree.secret, raw, headers)) {
    await note("Signature didn't match — check the secret key pasted in OrdexaGo is the one Cashfree shows for this endpoint");
    return 401;
  }
  await ingest(i.organization, payload);
  await note("");
  return 200;
}

/* ---------- reminders ---------- */

const istHour = (now) => new Date(now + 330 * MIN).getUTCHours();
const quietOk = (cfg, now) => cfg?.quiet === false || (istHour(now) >= 9 && istHour(now) < 21);

function stepsOf(cfg) {
  return (cfg?.steps || []).map((s, i) => ({ ...s, idx: i })).filter((s) => s.enabled && s.template && Number(s.afterMin) > 0).sort((a, b) => a.afterMin - b.afterMin);
}

function varsOf(cart, storeName = "") {
  const items = cart.items || [];
  const first = String(cart.name || "").trim().split(/\s+/)[0] || "there";
  const more = items.length > 1 ? ` and ${items.length - 1} more` : "";
  const url = fullUrl(cart.url);
  return {
    customer_name: first,
    product_name: items.length ? `${items[0].name}${more}` : "your items",
    item_count: String(items.reduce((t, i) => t + (Number(i.quantity) || 1), 0) || 1),
    cart_total: inr(cart.total),
    checkout_link: url,
    checkout_code: url ? url.replace(/[?#].*$/, "").split("/").filter(Boolean).pop() || "" : "",
    coupon: cart.coupon || "-",
    store_name: storeName,
  };
}

// A mapped value: a variable's name, or "text:<words>" for fixed text (a discount, a coupon code).
const valueOf = (k, v) => (String(k || "").startsWith("text:") ? String(k).slice(5) : v[k] ?? "");

function templateOf(step, v) {
  const media = require("./whatsapp").mediaHeader(step.headerFormat, step.headerMediaUrl);
  return {
    name: step.template,
    language: step.language || "en",
    body: (step.params || []).map((k) => valueOf(k, v)),
    header: media || (step.headerParam ? v[step.headerParam] || "" : undefined),
    ...(step.urlButtonParam && v[step.urlButtonParam] ? { urlButton: v[step.urlButtonParam], urlButtonIndex: step.urlButtonIndex ?? 0 } : {}),
  };
}

async function storeNameOf(org) {
  const ShopifyStore = require("../../models/ShopifyStore");
  const { storeOrgFor } = require("./match");
  const s = await ShopifyStore.findOne({ organization: await storeOrgFor(org) }, { shopName: 1 }).lean();
  return s?.shopName || "";
}

// An order placed by the cart's buyer after the cart was left.
async function orderAfter(org, cart) {
  if (!cart.phone) return null;
  const ShopifyOrder = require("../../models/ShopifyOrder");
  const { storeOrgFor } = require("./match");
  const from = new Date(new Date(cart.at).getTime() - 60 * MIN);
  const list = await ShopifyOrder.find({ organization: await storeOrgFor(org), orderDate: { $gte: from } }, { name: 1, total: 1, orderDate: 1, "customer.phone": 1, "shippingAddress.phone": 1, "billingAddress.phone": 1 }).lean();
  return list.find((o) => [o.customer?.phone, o.shippingAddress?.phone, o.billingAddress?.phone].some((p) => last10(p) === cart.phone)) || null;
}

// The URL button's position in the template (for its {{1}}).
async function urlButtonIndex(org, name, language) {
  const WaTemplate = require("../../models/WaTemplate");
  const t = await WaTemplate.findOne({ organization: org, name, language }).lean();
  const i = (t?.buttons || []).findIndex((b) => b.type === "URL");
  return i >= 0 ? i : 0;
}

async function sendStep(org, i, cart, step, to, storeName) {
  const wa = require("./whatsapp");
  const v = varsOf(cart, storeName);
  const meta = await wa.templateMeta(org, step.template, step.language || "en");
  if (["IMAGE", "VIDEO", "DOCUMENT"].includes(meta.headerFormat) && !/^https:\/\//.test(step.headerMediaUrl || "")) throw new Error(`This template has a ${meta.headerFormat.toLowerCase()} at the top — paste its https link in “Header ${meta.headerFormat.toLowerCase()} link”`);
  const tpl = templateOf({ ...step, urlButtonIndex: meta.urlIdx, headerFormat: meta.headerFormat }, v);
  const id = await wa.sendTemplate(i, to, tpl);
  await require("./inbox")
    .recordOutgoing(org, to, { name: cart.name || "", text: `Abandoned cart reminder ${step.idx + 1} — ${tpl.name} (${tpl.body.join(" · ")})`, template: { name: tpl.name, language: tpl.language }, externalId: id, auto: "abandoned" })
    .catch(() => {});
  return { id, preview: tpl.body };
}

async function processCart(org, cfg, i, cart, now, storeName, findOrder = (c) => orderAfter(org, c)) {
  const age = now - new Date(cart.at).getTime();
  const steps = stepsOf(cfg);
  const done = new Set((cart.sent || []).map((s) => s.step));
  const save = async (fields) => {
    Object.assign(cart, fields);
    cart.markModified("sent");
    await cart.save();
  };
  const o = await findOrder(cart);
  if (o) return save({ state: "recovered", reason: "", recoveredOrder: o.name || "", recoveredAt: o.orderDate, recoveredTotal: o.total });
  if (cart.state !== "waiting") return;
  const next = steps.find((s) => !done.has(s.idx));
  if (!next) return save({ state: "done" });
  if (age > MAX_AGE) return save({ state: "stopped", reason: "Older than 3 days" });
  if (age < next.afterMin * MIN || !quietOk(cfg, now)) return;
  const { isOptedOut } = require("./optout");
  const to = toWa(cart.phone);
  if (!to) return save({ state: "stopped", reason: "No phone number" });
  if (await isOptedOut(org, "whatsapp", to)) return save({ state: "stopped", reason: "Opted out (STOP)" });
  // J: one reminder across the website and the app — a cart / checkout reminder journey in the app for this number
  // in the last 48 hours means the website reminders don't start.
  if (!done.size && (await remindedInApp(org, cart.phone, now))) return save({ state: "stopped", reason: "Already reminded in the app" });
  // Started checkout again? A reminder this number already got for an earlier cart (last 3 days) isn't sent again:
  // the new cart carries on from where the earlier one stopped.
  const earlier = await AbandonedCart.find({ organization: org, phone: cart.phone, cartId: { $ne: cart.cartId }, at: { $gte: new Date(now - MAX_AGE) } }, { sent: 1 }).lean().catch(() => []);
  if (earlier.some((c) => (c.sent || []).some((x) => x.step === next.idx && x.status === "sent"))) {
    cart.sent = [...(cart.sent || []), { step: next.idx, at: new Date(), template: next.template, status: "skipped", error: "Already sent for an earlier cart from this number" }];
    const rest = steps.filter((s) => !done.has(s.idx) && s.idx !== next.idx);
    return save(rest.length ? {} : { state: "done" });
  }
  const entry = { step: next.idx, at: new Date(), template: next.template };
  try {
    entry.externalId = (await sendStep(org, i, cart, next, to, storeName)).id;
    entry.status = "sent";
  } catch (e) {
    entry.status = "failed";
    entry.error = String(e.message || e).slice(0, 300);
  }
  cart.sent = [...(cart.sent || []), entry];
  const left = steps.filter((s) => !done.has(s.idx) && s.idx !== next.idx);
  return save(left.length ? {} : { state: "done" });
}

async function remindedInApp(org, phone, now) {
  const JourneyRun = require("../../models/JourneyRun");
  const ShopifyStore = require("../../models/ShopifyStore");
  const store = await ShopifyStore.findOne({ organization: org }, { sharedWith: 1 }).lean().catch(() => null);
  const runs = await JourneyRun.find({ organization: { $in: [org, ...(store?.sharedWith || [])] }, phone, flow: { $exists: true }, createdAt: { $gt: new Date(now - 2 * DAY) } }, { flow: 1 }).lean().catch(() => []);
  if (!runs.length) return false;
  const Journey = require("../../models/Journey");
  const { APP_SHOP } = require("./flows");
  return (await Journey.find({ _id: { $in: runs.map((r) => r.flow) } }, { "trigger.kind": 1 }).lean()).some((j) => APP_SHOP.includes(j.trigger?.kind));
}

let running = false;
async function tick(now = Date.now()) {
  if (running) return;
  running = true;
  try {
    for (const c of await MarketingConfig.find({ "abandoned.enabled": true }).lean()) {
      const org = c.organization;
      const i = await integrationOf(org);
      if (!canWhatsApp(i)) continue;
      const storeName = await storeNameOf(org);
      const carts = (await AbandonedCart.find({ organization: org, state: { $in: ["waiting", "done"] }, at: { $gte: new Date(now - MAX_AGE - RECOVER_WINDOW) } }).sort({ at: 1 }).limit(500)).filter((x) => x.state === "waiting" || (x.sent || []).length);
      if (!carts.length) continue;
      // Orders since the oldest cart, read once: phone → orders.
      const ShopifyOrder = require("../../models/ShopifyOrder");
      const { storeOrgFor } = require("./match");
      const from = new Date(new Date(carts[0].at).getTime() - 60 * MIN);
      const orders = await ShopifyOrder.find({ organization: await storeOrgFor(org), orderDate: { $gte: from } }, { name: 1, total: 1, orderDate: 1, "customer.phone": 1, "shippingAddress.phone": 1, "billingAddress.phone": 1 }).lean();
      const byPhone = new Map();
      for (const o of orders) for (const p of new Set([o.customer?.phone, o.shippingAddress?.phone, o.billingAddress?.phone].map(last10).filter(Boolean))) byPhone.set(p, [...(byPhone.get(p) || []), o]);
      const findOrder = async (cart) => (byPhone.get(cart.phone) || []).find((o) => new Date(o.orderDate) >= new Date(new Date(cart.at).getTime() - 60 * MIN)) || null;
      for (const cart of carts) await processCart(org, c.abandoned, i, cart, now, storeName, findOrder).catch((e) => console.error(`[abandoned] ${cart.cartId}: ${e.message}`));
    }
  } finally {
    running = false;
  }
}

// The webhook link for a company (made on first use).
async function keyOf(org) {
  const i = await integrationOf(org, { create: true });
  if (!i.cashfree?.key) {
    i.cashfree = { ...(i.cashfree?.toObject ? i.cashfree.toObject() : i.cashfree || {}), key: crypto.randomBytes(16).toString("hex") };
    await i.save();
  }
  return i.cashfree.key;
}

module.exports = { storeNameOf, VARS, verify, parse, ingest, handleWebhook, tick, processCart, varsOf, templateOf, stepsOf, sendStep, keyOf, orderAfter, quietOk };
