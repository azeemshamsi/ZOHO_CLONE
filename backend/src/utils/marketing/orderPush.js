/**
 * Customer-app push for order updates (owner, 25 Dec 2026): when an app user's order is placed, shipped, out for
 * delivery or delivered, a push goes to every app device registered for the order's phone (utils/marketing/push.js,
 * Expo). Tapping it opens the order in the app: data { screen: "order", order_id, order_name, kind }.
 *   - Only while Customer App → Switches → "App push for order updates" is on (off on live until the owner turns it on).
 *   - Once per order and event (PushMessage.source "order:<id>:<event>").
 *   - Not for Amazon / Flipkart orders (the app can't open those), nor orders older than 30 days (eventsFor).
 *   - A Journey builder journey that replaces this update and has its own push step sends instead (never both).
 *   - Phones with no app device get nothing (no WhatsApp/SMS fallback here: WhatsApp updates are separate).
 */
const PushMessage = require("../../models/PushMessage");
const PushDevice = require("../../models/PushDevice");
const { last10 } = require("./phone");

const EVENTS = ["order_placed", "shipped", "out_for_delivery", "delivered"];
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
  if (!(await require("../integration/switches").isOn(o.organization, "orderPush"))) return { skipped: "switch off" };
  const phone = last10(o.customer?.phone) || last10(o.shippingAddress?.phone);
  if (!phone) return { skipped: "no phone" };
  const source = `order:${o._id}:${event}`;
  if (await PushMessage.findOne({ source })) return { skipped: "already sent" };
  // Devices are registered under the app key's company: the store's company, else one it's shared with.
  const ShopifyStore = require("../../models/ShopifyStore");
  const store = await ShopifyStore.findOne({ organization: o.organization }, { sharedWith: 1 }).lean();
  for (const org of [o.organization, ...(store?.sharedWith || [])]) {
    if (!(await PushDevice.countDocuments({ organization: org, phone, active: true }))) continue;
    if (await journeyPushes(org, event)) return { skipped: "journey sends it" };
    const t = textOf(event, o);
    const r = await require("./push").sendToPhone(org, phone, { ...t, data: { screen: "order", order_id: String(o._id), order_name: o.name || "", kind: event }, source });
    return { org, ...r };
  }
  return { skipped: "no app device" };
}

module.exports = { EVENTS, textOf, send };
