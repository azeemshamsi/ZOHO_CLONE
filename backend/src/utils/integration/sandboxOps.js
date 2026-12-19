/**
 * Test copy only: move a made-up order along as a courier would (used by POST /sandbox/orders/:ref/advance and
 * the test data script). Saving the order fires the same webhooks as real courier tracking.
 */
const crypto = require("crypto");
const { fakeOrder } = require("./fakeShopify");

async function advance(o, to, { daysAgo = 0 } = {}) {
  const at = new Date(Date.now() - daysAgo * 86400000);
  const sh = o.shipment ? (o.shipment.toObject ? o.shipment.toObject() : { ...o.shipment }) : {};
  const ev = (status, location = "Test Hub") => (sh.events = [...(sh.events || []), { at, status, location }]);
  if (["ready_to_ship", "shipped", "out_for_delivery", "delivered", "rto"].includes(to) && !sh.awb) {
    sh.awb = `TEST${crypto.randomInt(10000000, 99999999)}`;
    sh.courierName = "Test Courier";
    sh.carrier = "custom";
    sh.trackingUrl = `https://example.com/track/${sh.awb}`;
    sh.bookedAt = at;
  }
  if (to === "cod_paid") {
    // What Shopify sends after "mark as paid" on a COD order: a manual SALE transaction, financial status PAID.
    const { normalise } = require("../shopify/sync");
    const credit = (o.gateways || []).includes("shopify_store_credit");
    const raw = fakeOrder({ number: o.orderNumber, phone: o.customer?.phone, name: o.customer?.name, lines: o.lines.map((l) => ({ sku: l.sku, title: l.title, quantity: l.quantity, price: l.unitPrice, discount: l.discount, tags: l.tags })), pay: credit ? "store_credit_cod" : (o.tags || []).includes("COD") ? "cod_tagged" : "cod", codPaid: true, gid: o.shopifyId, createdAt: o.orderDate });
    raw.tags = o.tags;
    const n = normalise(raw);
    Object.assign(o, { paymentMode: n.paymentMode, prepaidAmount: n.prepaidAmount, codAmount: n.codAmount, financialStatus: n.financialStatus, gateways: n.gateways, outstanding: n.outstanding });
    await o.save();
    return o;
  }
  if (to === "packed") o.status = "packed";
  if (to === "cancelled") o.status = "cancelled"; // as the sync records an order cancelled in Shopify
  if (to === "ready_to_ship") o.status = "ready_to_ship";
  if (to === "shipped") (o.status = "shipped"), (sh.trackStatus = "in_transit"), ev("Picked up");
  if (to === "out_for_delivery") (o.status = "shipped"), (sh.trackStatus = "out_for_delivery"), ev("Out for delivery");
  if (to === "delivered") (o.status = "delivered"), (sh.trackStatus = "delivered"), ev("Delivered"), (o.deliveredAt = at), (o.deliveredChecked = true);
  if (to === "rto") (o.status = "rto"), (sh.trackStatus = "rto"), ev("RTO initiated");
  o.shipment = sh;
  o.markModified("shipment");
  o.statusChangedAt = at;
  await o.save();
  return o;
}

module.exports = { advance };
