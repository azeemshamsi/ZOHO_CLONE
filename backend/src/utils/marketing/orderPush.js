/**
 * Customer-app push for order updates (owner, 25 Dec 2026): when an app user's order is placed, shipped, out for
 * delivery or delivered, a push goes to every app device registered for the order's phone (utils/marketing/push.js,
 * Expo). Tapping it opens the order in the app: data { screen: "order", order_id, order_name, kind }.
 *   - Only while Customer App → Switches → "App push for order updates" is on (off on live until the owner turns it on).
 *   - Once per order and event (PushMessage.source "order:<id>:<event>").
 *   - Not for Amazon / Flipkart orders (the app can't open those), nor orders older than 30 days (eventsFor).
 *   - A Journey builder journey that replaces this update and has its own push step sends instead (never both).
 *   - Phones with no app device get nothing (no WhatsApp/SMS fallback here: WhatsApp updates are separate).
 * More updates (app team, 27 Dec 2026), each with its own switch (Customer App → Switches):
 *   pushDeliveryFailed — a delivery attempt failed · pushCancelled — order cancelled
 *   pushReturns — return accepted / picked up / refunded (opens the return) · pushStoreCredit — store credit added /
 *   expiring in 3 days (utils/marketing/credits.js). "Payment not completed" and "review request" are journeys
 *   (Journey builder starters), so they can wait, fall back to WhatsApp and stop on an order.
 */
const PushMessage = require("../../models/PushMessage");
const PushDevice = require("../../models/PushDevice");
const { last10 } = require("./phone");

const EVENTS = ["order_placed", "shipped", "out_for_delivery", "delivered", "delivery_attempted", "cancelled"];
const SWITCH = { order_placed: "orderPush", shipped: "orderPush", out_for_delivery: "orderPush", delivered: "orderPush", delivery_attempted: "pushDeliveryFailed", cancelled: "pushCancelled" };
const SKIP_CHANNELS = ["amazon", "flipkart"];

function textOf(event, o) {
  const no = o.name || String(o.orderNumber || "");
  const courier = o.shipment?.courierName || "";
  const cod = (o.paymentMode === "cod" || o.paymentMode === "partial") && Number(o.codAmount) > 0;
  const inr = `₹${(Number(o.codAmount) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
  switch (event) {
    case "order_placed":
      return { title: `Order ${no} placed`, body: "Thank you! We've got your order and will pack it soon." };
    case "shipped":
      return { title: `Your order ${no} is on its way`, body: `${courier ? `Shipped with ${courier}. ` : ""}Tap to track it.` };
    case "out_for_delivery":
      return { title: "Out for delivery today", body: `${no} arrives today. Keep your phone close${cod ? ` and ${inr} ready (cash on delivery)` : ""}.` };
    case "delivered":
      return { title: `Order ${no} delivered`, body: "We hope you love it! Tap to see your order." };
    case "delivery_attempted":
      return { title: `We couldn't deliver ${no}`, body: `${courier ? `${courier} tried today. ` : ""}They'll try again — keep your phone close${cod ? ` and ${inr} ready` : ""}. Tap to see your order.` };
    case "cancelled":
      return { title: `Order ${no} cancelled`, body: o.paymentMode === "prepaid" ? "Your order is cancelled. If you paid online, the money goes back to you. Tap to see it." : "Your order is cancelled. Tap to see it." };
    default:
      return null;
  }
}

// A journey switched on for this update that sends its own push.
async function journeyPushes(org, event) {
  const list = await require("./flows").activeOf(org).catch(() => []);
  return list.some((j) => j.replaces === event && (j.steps || []).some((s) => s.type === "push"));
}

async function send(o, event) {
  if (!EVENTS.includes(event) || !o || SKIP_CHANNELS.includes(o.channel)) return { skipped: "not an app update" };
  if (!(await require("../integration/switches").isOn(o.organization, SWITCH[event]))) return { skipped: "switch off" };
  const phone = last10(o.customer?.phone) || last10(o.shippingAddress?.phone);
  if (!phone) return { skipped: "no phone" };
  // A failed delivery can happen up to 3 times: one push for each attempt
  const source = event === "delivery_attempted" ? `order:${o._id}:${event}:${Math.min(3, Math.max(1, require("../../models/ShopifyOrder").ndrCount(o)))}` : `order:${o._id}:${event}`;
  if (await PushMessage.findOne({ source })) return { skipped: "already sent" };
  // Devices are registered under the app key's company: the store's company, else one it's shared with.
  const ShopifyStore = require("../../models/ShopifyStore");
  const store = await ShopifyStore.findOne({ organization: o.organization }, { sharedWith: 1 }).lean();
  for (const org of [o.organization, ...(store?.sharedWith || [])]) {
    if (!(await PushDevice.countDocuments({ organization: org, phone, active: true }))) continue;
    if (await journeyPushes(org, event)) return { skipped: "journey sends it" };
    const t = textOf(event, o);
    const r = await require("./push").sendToPhone(org, phone, { ...t, data: { screen: "order", order_id: String(o._id), order_number: o.name || "", order_name: o.name || "", kind: event }, source });
    return { org, ...r };
  }
  return { skipped: "no app device" };
}

// To the first company (the record's, then those the store is shared with) where the phone has the app.
async function pushTo(org0, phone, t, data, source) {
  if (!phone) return { skipped: "no phone" };
  if (await PushMessage.findOne({ source })) return { skipped: "already sent" };
  const ShopifyStore = require("../../models/ShopifyStore");
  const store = await ShopifyStore.findOne({ organization: org0 }, { sharedWith: 1 }).lean();
  for (const org of [org0, ...(store?.sharedWith || [])]) {
    if (!(await PushDevice.countDocuments({ organization: org, phone, active: true }))) continue;
    return { org, ...(await require("./push").sendToPhone(org, phone, { ...t, data, source })) };
  }
  return { skipped: "no app device" };
}

const inr = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

// Return updates (switch pushReturns): accepted, picked up, refunded. Called with every return event.
function returnText(r, event) {
  const no = r.number || r.orderName || "";
  if (event === "return.approved") return { kind: "return_accepted", title: `Return ${no} accepted`, body: r.type === "exchange" ? "We'll pick it up and send your replacement." : "We'll pick it up soon. Tap to see the details." };
  if (event === "return.picked_up") return { kind: "return_picked_up", title: `Return ${no} picked up`, body: "It's on its way back to us. We'll check it and update you." };
  if (event === "return.closed" && r.decision?.refundIssued) return { kind: "return_refunded", title: `Refund for ${no} done`, body: `${r.decision.refundAmount ? `${inr(r.decision.refundAmount)} ` : "Your refund "}${r.decision.refundMethod === "store_credit" ? "is added as store credit" : "is on its way to you"}.` };
  return null;
}
async function returnPush(r, event) {
  const t = returnText(r, event);
  if (!t || !r?.organization) return { skipped: "not an app update" };
  if (!(await require("../integration/switches").isOn(r.organization, "pushReturns"))) return { skipped: "switch off" };
  return pushTo(r.organization, last10(r.phoneNorm), { title: t.title, body: t.body }, { screen: "return", return_id: String(r._id), return_number: r.number || "", order_number: r.orderName || "", kind: t.kind }, `return:${r._id}:${t.kind}`);
}

// Store credit (switch pushStoreCredit): added (when given) and expiring (3 days before).
async function creditPush(a, kind) {
  if (!(await require("../integration/switches").isOn(a.organization, "pushStoreCredit"))) return { skipped: "switch off" };
  const exp = a.expiresAt ? new Date(a.expiresAt).toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" }) : "";
  const t = kind === "expiring" ? { title: `Your ${inr(a.amount)} store credit expires ${exp}`, body: "Use it on your next order before it's gone." } : { title: `${inr(a.amount)} store credit added`, body: `It's applied at checkout${exp ? ` — use it by ${exp}` : ""}.` };
  return pushTo(a.organization, last10(a.phone), t, { screen: "home", kind: `store_credit_${kind}`, order_number: a.orderName || "" }, `credit:${a._id}:${kind}`);
}

module.exports = { EVENTS, SWITCH, textOf, send, returnText, returnPush, creditPush };
