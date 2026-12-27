/**
 * M1 — the event store (MarketingEvent): one row per thing that happened, for journeys (M2), segments and the
 * contact timeline. Sources:
 *   orders   — the ShopifyOrder change bus: placed, cancelled, booked, shipped, out for delivery, delivery attempted,
 *              delivered, RTO (every way an order changes: Shopify sync, courier tracking, staff, the app API)
 *   carts    — Cashfree One Click Checkout abandoned carts (utils/marketing/abandoned.js)
 *   returns  — return requests and their stages (utils/integration/events.js returnEvent)
 *   app      — the customer app's POST /api/integration/v1/events (cart / checkout abandoned, back in stock,
 *              signed up), with the agreed rules: unique id, nothing older than 3 days, one per kind per phone per 48 h
 * A row is written once per `uniqueId` (the database's unique index makes a repeat a no-op), never edited or deleted.
 */
const MarketingEvent = require("../../models/MarketingEvent");
const { last10, cleanEmail } = require("./phone");

const HOUR = 3600000;
const APP_KINDS = {
  signed_up: "Signed up in the app",
  cart_abandoned: "Left items in the app cart",
  checkout_abandoned: "Started checkout in the app but didn't pay",
  back_in_stock_request: "Asked to be told when a product is back in stock",
  payment_failed: "Started an online payment in the app that didn't complete",
  cart_cleared: "Emptied the app cart or ordered (waiting cart reminders stop)",
  push_opened: "Tapped an app notification",
};
// Kinds that can come many times a day: never "suppressed" by the one-per-48-hours rule.
const APP_ANY_TIME = new Set(["cart_cleared", "push_opened"]);
const ORDER_KINDS = {
  order_placed: "Order placed",
  order_cancelled: "Order cancelled",
  order_booked: "Courier booked",
  order_shipped: "Shipped",
  out_for_delivery: "Out for delivery",
  delivery_attempted: "Delivery attempted (failed)",
  order_delivered: "Delivered",
  order_rto: "Returned to origin (RTO)",
};
const OTHER_KINDS = { checkout_abandoned_web: "Abandoned checkout (website)", return_event: "Return update", back_in_stock: "Product back in stock (a shopper had asked)" };
const APP_MAX_AGE = 3 * 24 * HOUR;
const APP_ONE_PER = 48 * HOUR;

// Keep props flat and small: the Oracle database refuses arrays inside arrays in Mixed fields.
function flat(v, depth = 0) {
  if (v == null || typeof v !== "object") return typeof v === "string" ? v.slice(0, 1000) : v;
  if (Array.isArray(v)) return depth > 1 ? undefined : v.slice(0, 50).map((x) => (Array.isArray(x) ? undefined : flat(x, depth + 1))).filter((x) => x !== undefined && !(typeof x === "object" && x && !Object.keys(x).length));
  if (depth > 2) return undefined;
  const out = {};
  for (const [k, x] of Object.entries(v).slice(0, 40)) {
    const f = flat(x, depth + 1);
    if (f !== undefined) out[String(k).replace(/[.$]/g, "_").slice(0, 60)] = f;
  }
  return out;
}

/**
 * Write one event. Returns { status: "accepted" | "duplicate", event }.
 * A duplicate (same uniqueId) returns the stored event unchanged.
 */
async function record(org, { kind, source = "", uniqueId, phone, deviceId, email, name, order, orderName, value, props, at = new Date(), state = "accepted", reason = "" }) {
  if (!kind || !uniqueId) throw new Error("An event needs a kind and a unique id");
  const doc = {
    organization: org,
    kind,
    source,
    uniqueId: String(uniqueId).slice(0, 200),
    phone: last10(phone),
    deviceId: String(deviceId || "").trim().slice(0, 200),
    email: cleanEmail(email),
    name: String(name || "").slice(0, 120),
    ...(order ? { order } : {}),
    orderName: String(orderName || ""),
    ...(value != null && !isNaN(Number(value)) ? { value: Number(value) } : {}),
    props: flat(props || {}),
    at,
    state,
    reason,
  };
  const prior = await MarketingEvent.findOne({ organization: org, uniqueId: doc.uniqueId }).lean();
  if (prior) return { status: "duplicate", event: prior };
  let ev;
  try {
    ev = (await MarketingEvent.create(doc)).toObject();
  } catch (e) {
    const again = await MarketingEvent.findOne({ organization: org, uniqueId: doc.uniqueId }).lean();
    if (again) return { status: "duplicate", event: again };
    throw e;
  }
  if (doc.phone && state === "accepted")
    await require("./contacts")
      .upsertContact(org, { phone: doc.phone, email: doc.email, name: doc.name, source: source === "app" ? "app" : source === "cashfree" ? "checkout" : "order", eventAt: at, ...(kind === "signed_up" ? { appSignedUpAt: at } : {}) })
      .catch((e) => console.error(`[events] contact: ${e.message}`));
  // E: app use and where the last cart was left
  if (doc.phone && (source === "app" || kind === "checkout_abandoned_web")) {
    const set = { ...(source === "app" ? { "app.installed": true, "app.lastOpenAt": at } : {}), ...(["cart_abandoned", "checkout_abandoned", "payment_failed"].includes(kind) && source === "app" ? { cartSource: "app" } : {}), ...(kind === "checkout_abandoned_web" ? { cartSource: "website" } : {}) };
    await require("../../models/MarketingContact").updateOne({ organization: org, phone: doc.phone }, { $set: set }).catch(() => {});
  }
  // M5: store credit rules earn / cancel on accepted order events (never blocks recording).
  if (state === "accepted")
    await require("./credits")
      .onEvent(ev)
      .catch((e) => console.error(`[store credit] ${kind}: ${e.message}`));
  // H: a back-in-stock request is watched until the stock returns
  if (state === "accepted" && kind === "back_in_stock_request")
    await require("./backInStock")
      .fromRequest(ev)
      .catch((e) => console.error(`[back in stock] request: ${e.message}`));
  // M2: builder journeys start / end on accepted events (never blocks recording).
  if (state === "accepted")
    await require("./flows")
      .onEvent(ev)
      .catch((e) => console.error(`[journeys] ${kind}: ${e.message}`));
  return { status: "accepted", event: ev };
}

/* ---------- the customer app (POST /events) ---------- */

/**
 * The agreed rules for app events, in order:
 *   1. the same id again → "duplicate" (the first answer stands)
 *   2. happened more than 3 days ago → "too_old" (not stored)
 *   3. another accepted event of the same kind for the same phone in the last 48 h → "suppressed" (stored, so its
 *      id is recognised if sent again, but it never starts a journey)
 *   4. otherwise "accepted"
 */
async function fromApp(org, e, now = Date.now()) {
  const uniqueId = `app:${e.id}`;
  const prior = await MarketingEvent.findOne({ organization: org, uniqueId }).lean();
  if (prior) return { status: "duplicate", event: prior };
  const at = new Date(e.occurred_at);
  if (now - at.getTime() > APP_MAX_AGE) return { status: "too_old", event: null };
  const phone = last10(e.phone);
  const deviceId = String(e.device_id || "").trim();
  // A: the same device with a phone now → its earlier events and waiting journeys get the phone
  if (phone && deviceId) await require("./push").attachPhone(org, deviceId, phone).catch(() => {});
  // One per kind per person: by phone, else by the app install
  const who = phone ? { phone } : { deviceId };
  const recent = await MarketingEvent.findOne({ organization: org, kind: e.kind, ...who, state: "accepted", at: { $gt: new Date(at.getTime() - APP_ONE_PER) } }).lean();
  const suppressed = !APP_ANY_TIME.has(e.kind) && recent && Math.abs(new Date(recent.at).getTime() - at.getTime()) < APP_ONE_PER;
  const props = { ...(e.data || {}) };
  const r = await record(org, { kind: e.kind, source: "app", uniqueId, phone, deviceId, email: e.email, name: e.name, value: e.data?.value, props, at, state: suppressed ? "suppressed" : "accepted", reason: suppressed ? "one_per_48h" : "" });
  if (r.status === "duplicate") return r;
  if (suppressed) return { status: "suppressed", event: r.event };
  // A tapped notification: marked opened on the message (results per step / campaign)
  if (e.kind === "push_opened" && /^[a-f0-9]{24}$/i.test(String(e.data?.push_id || ""))) {
    const PM = require("../../models/PushMessage");
    const u = await PM.updateOne({ _id: e.data.push_id, organization: org, openedAt: null }, { $set: { openedAt: at } }).catch(() => null);
    if (u?.modifiedCount) {
      const m = await PM.findById(e.data.push_id).lean().catch(() => null);
      if (m) require("./push").hook(org, "push.opened", m, { opened_at: at.toISOString() });
      // I: a broadcast's recipient shows opened
      if (m && String(m.source || "").startsWith("campaign:")) {
        await require("../../models/CampaignRecipient").updateOne({ pushIds: m._id, openedAt: null }, { $set: { openedAt: at }, $inc: { opens: 1 } }).catch(() => {});
        await require("./campaigns").bumpTotals(String(m.source).slice(9)).catch(() => {});
      }
    }
  }
  // Sign-up: the app's consent answers go into the consent history.
  if (e.kind === "signed_up" && e.consent) {
    const C = require("./contacts");
    for (const ch of ["whatsapp", "email", "sms"]) {
      if (typeof e.consent[ch] !== "boolean") continue;
      const value = ch === "email" ? e.email : phone;
      await C.setConsent(org, { channel: ch, value, state: e.consent[ch] ? "granted" : "revoked", source: "app", at }).catch((x) => console.error(`[events] consent: ${x.message}`));
    }
  }
  return { status: "accepted", event: r.event };
}

/* ---------- orders (change bus) ---------- */

const phoneOf = (o) => [o.customer?.phone, o.shippingAddress?.phone, o.billingAddress?.phone].map(last10).find(Boolean) || "";

// The events an order change makes: [[kind, uniqueSuffix]].
function orderKinds(ch, o) {
  if (ch.isNew) return o.status === "cancelled" ? [["order_placed", ""], ["order_cancelled", ""]] : [["order_placed", ""]];
  const out = [];
  if (ch.prevStatus !== ch.status) {
    const k = { cancelled: "order_cancelled", ready_to_ship: o.shipment?.awb ? "order_booked" : "", shipped: "order_shipped", delivered: "order_delivered", rto: "order_rto" }[ch.status];
    if (k) out.push([k, k === "order_booked" ? `:${o.shipment.awb}` : ""]);
  }
  if (ch.prevTrack !== ch.track && ch.track === "out_for_delivery" && !["delivered", "rto", "cancelled"].includes(ch.status)) out.push(["out_for_delivery", ""]);
  if ((ch.ndr || 0) > (ch.prevNdr || 0)) out.push(["delivery_attempted", `:${ch.ndr}`]);
  return out;
}

async function onOrder(o, ch) {
  for (const [kind, suffix] of orderKinds(ch, o)) {
    const at = kind === "order_placed" ? new Date(o.orderDate || o.createdAt || Date.now()) : new Date();
    // out_for_delivery can happen once per day of attempts: one row per order per day.
    const uid = kind === "out_for_delivery" ? `order:${o._id}:${kind}:${new Date().toISOString().slice(0, 10)}` : `order:${o._id}:${kind}${suffix}`;
    await record(o.organization, {
      kind,
      source: o.channel && o.channel !== "shopify" ? o.channel : "shopify",
      uniqueId: uid,
      phone: phoneOf(o),
      email: o.customer?.email,
      name: o.customer?.name || o.shippingAddress?.name,
      order: o._id,
      orderName: o.name,
      value: o.total,
      props: { payment: o.paymentMode || "", channel: o.channel || "shopify", status: o.status, awb: o.shipment?.awb || "", courier: o.shipment?.courierName || "", city: o.shippingAddress?.city || "", state: o.shippingAddress?.state || "" },
      at,
    });
  }
}

/* ---------- abandoned carts (Cashfree) and returns ---------- */

async function fromCart(org, cart) {
  if (!cart?.cartId) return null;
  return record(org, {
    kind: "checkout_abandoned_web",
    source: "cashfree",
    uniqueId: `cart:${cart.cartId}`,
    phone: cart.phone,
    email: cart.email,
    name: cart.name,
    value: cart.total,
    props: { items: (cart.items || []).map((i) => ({ name: i.name, sku: i.sku, quantity: i.quantity, price: i.price })), coupon: cart.coupon || "", url: cart.url || "" },
    at: new Date(cart.at || Date.now()),
  });
}

async function fromReturn(r, event) {
  const last = (r.history || [])[(r.history || []).length - 1];
  return record(r.organization, {
    kind: "return_event",
    source: "returns",
    uniqueId: `return:${r._id}:${event}:${r.status}`,
    phone: r.phoneNorm,
    order: r.order,
    orderName: r.orderName,
    props: { event, number: r.number || "", status: r.status || "", type: r.type || "" },
    at: last?.at ? new Date(last.at) : new Date(),
  });
}

let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  require("./orderEvents").bus.on("change", (doc, ch) => onOrder(doc, ch).catch((e) => console.error(`[events] order ${doc?.name}: ${e.message}`)));
}

const ALL_KINDS = { ...ORDER_KINDS, ...APP_KINDS, ...OTHER_KINDS };
// Events older than KEEP_YEARS move to the archive (copied first, then taken off the live list), a batch at a time.
const KEEP_YEARS = 3;
async function archiveOld(now = Date.now(), { batch = 500, max = 20000 } = {}) {
  const { Archive } = require("../../models/MarketingEvent");
  const cut = new Date(now - KEEP_YEARS * 365.25 * 86400000);
  let moved = 0;
  while (moved < max) {
    const list = await MarketingEvent.find({ at: { $lt: cut } }).limit(batch).lean();
    if (!list.length) break;
    for (const e of list) await Archive.updateOne({ _id: e._id }, { $set: { ...e, archivedAt: new Date(now) } }, { upsert: true, strict: false });
    // Only rows now safely in the archive leave the live list.
    const safe = (await Archive.find({ _id: { $in: list.map((e) => e._id) } }, { _id: 1 }).lean()).map((e) => e._id);
    await MarketingEvent.deleteMany({ _id: { $in: safe } });
    moved += safe.length;
    if (safe.length < list.length) break;
  }
  return moved;
}

module.exports = { KEEP_YEARS, archiveOld, APP_KINDS, ORDER_KINDS, ALL_KINDS, APP_MAX_AGE, APP_ONE_PER, flat, record, fromApp, orderKinds, onOrder, fromCart, fromReturn, listen };
