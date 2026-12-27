/**
 * Order changes → webhook events for the customer app (from the ShopifyOrder model's change bus, so every way
 * an order changes — Shopify sync, courier tracking, staff, this API — is covered). Every event carries the
 * Shopify order id and name, the phone number, the new status and its time.
 */
const { enqueue } = require("./webhooks");
const { orderOut, numId } = require("./serialize");

function orderData(o, { previous = null, status, at } = {}) {
  return {
    order_id: String(o._id),
    shopify_order_id: numId(o.shopifyId),
    shopify_order_name: o.name,
    phone: o.phoneNorm || "",
    status: status || o.status,
    status_at: (at || new Date()).toISOString(),
    previous_status: previous,
    order: orderOut(o, { full: false }),
  };
}

function eventsFor(ch) {
  if (ch.isNew) return [["order.created", null]];
  const out = [];
  if (ch.prevStatus !== ch.status) {
    out.push(["order.updated", ch.prevStatus]);
    const specific = { shipped: "order.shipped", delivered: "order.delivered", cancelled: "order.cancelled", rto: "order.rto" }[ch.status];
    if (specific) out.push([specific, ch.prevStatus]);
  }
  if (ch.prevTrack !== ch.track && ch.track === "out_for_delivery" && !["delivered", "rto", "cancelled"].includes(ch.status)) out.push(["order.out_for_delivery", ch.prevTrack || null]);
  return out;
}

async function onChange(doc, ch) {
  if (doc.channel && doc.channel !== "shopify") return; // the app only knows Shopify orders
  for (const [event, previous] of eventsFor(ch)) {
    const status = event === "order.out_for_delivery" ? "out_for_delivery" : doc.status;
    await enqueue(doc.organization, event, orderData(doc, { previous, status, at: event === "order.out_for_delivery" ? new Date() : doc.statusChangedAt || new Date() }));
  }
}

let listening = false;
function listen() {
  if (listening) return;
  listening = true;
  require("../marketing/orderEvents").bus.on("change", onChange);
  require("../marketing/eventStore").listen(); // M1 event store (also started by the marketing scheduler; once only)
}

// Returns and reviews
async function returnEvent(r, event) {
  const { numId: n } = require("./serialize");
  await require("../marketing/eventStore").fromReturn(r, event).catch((e) => console.error(`[events] return: ${e.message}`));
  await require("../marketing/orderPush").returnPush(r, event).catch((e) => console.error(`[return push] ${e.message}`));
  const last = (r.history || [])[r.history.length - 1];
  await enqueue(r.organization, event, {
    return_id: String(r._id),
    return_number: r.number,
    order_id: String(r.order),
    shopify_order_id: n(r.shopifyId),
    shopify_order_name: r.orderName,
    phone: r.phoneNorm,
    status: r.status,
    stage: require("../returns/engine").stageOf(r),
    status_at: (last?.at || new Date()).toISOString(),
    type: r.type,
    note: last?.note || "",
    refund: r.decision?.refundMethod ? { method: r.decision.refundMethod, amount: r.decision.refundAmount ?? null, deduction_pct: r.decision.deductionPct ?? null, issued: !!r.decision.refundIssued } : null,
  });
}
async function reviewEvent(v, event) {
  const { numId: n } = require("./serialize");
  await enqueue(v.organization, event, {
    review_id: String(v._id),
    order_id: String(v.order),
    shopify_order_id: n(v.shopifyId),
    shopify_order_name: v.orderName,
    phone: v.phoneNorm,
    status: v.status,
    status_at: (v.decision?.at || v.createdAt || new Date()).toISOString(),
    note: v.decision?.note || "",
  });
}

module.exports = { listen, onChange, eventsFor, orderData, returnEvent, reviewEvent };
