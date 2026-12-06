/**
 * What the customer app sees of an order, a return, a review. Never staff notes, costs, sellers, internal ids
 * of other systems or other customers' data.
 */
const STATUS_LABEL = {
  new: "Order placed",
  packed: "Packed",
  ready_to_ship: "Ready to ship",
  shipped: "Shipped",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  rto: "Returning to us (not delivered)",
  return_created: "Return in progress",
  returned: "Returned",
  cancelled: "Cancelled",
};
const numId = (gid) => String(gid || "").split("/").pop() || null;
const iso = (d) => (d ? new Date(d).toISOString() : null);
const addr = (a) =>
  a
    ? { name: a.name || "", company: a.company || "", address1: a.address1 || "", address2: a.address2 || "", city: a.city || "", province: a.province || "", zip: a.zip || "", country: a.country || "", phone: a.phone || "" }
    : null;

function shipmentsOf(o) {
  const list = [o.shipment, ...(o.extraShipments || [])].filter((x) => x && x.awb);
  return list.map((x, i) => ({
    box: x.box || i + 1,
    boxes: x.of || list.length,
    courier: x.courierName || "",
    awb: x.awb,
    tracking_url: x.trackingUrl || null,
    tracking_status: x.trackStatus || null,
    booked_at: iso(x.bookedAt),
    events: [...(x.events || [])]
      .filter((e) => e.at)
      .sort((a, b) => new Date(b.at) - new Date(a.at))
      .slice(0, 30)
      .map((e) => ({ at: iso(e.at), status: e.status || "", location: e.location || "" })),
  }));
}

// COD money: to collect, with the courier (delivered, not yet paid to us), received.
function codStatus(o) {
  if (!["cod", "partial"].includes(o.paymentMode)) return "not_cod";
  if (o.status === "cancelled") return "cancelled";
  if (["rto", "returned"].includes(o.status)) return "not_collected";
  if (o.codRemit?.at || o.codRemit?.received) return "received";
  if (o.status === "delivered" || o.status === "return_created") return "with_courier";
  return "to_collect";
}

function orderOut(o, { full = true } = {}) {
  const track = o.shipment?.trackStatus || null;
  const out = {
    id: String(o._id),
    shopify_order_id: numId(o.shopifyId),
    shopify_order_gid: o.shopifyId || null,
    name: o.name,
    number: o.orderNumber || null,
    // R2 addition: a free replacement for another order's return (null otherwise)
    replacement_for: o.replacement ? { order_name: o.replacement.ofName || "", return_number: o.replacement.returnNumber || "", label: o.replacement.label || "" } : null,
    created_at: iso(o.orderDate),
    updated_at: iso(o.updatedAt),
    phone: o.phoneNorm || "",
    status: o.status,
    status_label: STATUS_LABEL[o.status] || o.status,
    tracking_status: track,
    tracking_label: track ? STATUS_LABEL[track] || track : null,
    delivered_at: iso(o.deliveredAt),
    cancelled_at: iso(o.cancelledAt),
    payment: {
      mode: o.paymentMode,
      financial_status: o.financialStatus || "",
      total: o.total || 0,
      paid: o.paymentMode === "prepaid" ? o.total || 0 : o.prepaidAmount || 0,
      cod_amount: ["cod", "partial"].includes(o.paymentMode) ? o.codAmount || 0 : 0,
      cod_status: codStatus(o),
      currency: o.currency || "INR",
    },
    tags: o.tags || [],
  };
  if (!full) return out;
  return {
    ...out,
    customer: { name: o.customer?.name || "", email: o.customer?.email || "", phone: o.customer?.phone || "" },
    shipping_address: addr(o.shippingAddress),
    billing_address: addr(o.billingAddress),
    totals: { subtotal: o.subtotal || 0, discount: o.discount || 0, shipping: o.shippingTotal || 0, tax: o.tax || 0, total: o.total || 0 },
    lines: (o.lines || [])
      .filter((l) => l.quantity > 0)
      .map((l) => ({
        line_id: l.lineId,
        shopify_variant_id: numId(l.variantId),
        sku: l.sku,
        title: l.title,
        variant: l.variantTitle || "",
        quantity: l.quantity,
        unit_price: l.unitPrice,
        discount: l.discount || 0,
        total: l.total,
        image: l.image || null,
      })),
    shipments: shipmentsOf(o),
    status_history: (o.statusHistory || []).map((h) => ({ status: h.status, label: STATUS_LABEL[h.status] || h.status, at: iso(h.at) })),
    invoice: o.invoiceNumber ? { number: o.invoiceNumber } : null,
  };
}

const mediaOut = (m, signLink) => ({ id: m.id, kind: m.kind, type: m.type, size: m.size, ...signLink("media", m.id, 60) });

function returnOut(r, signLink) {
  return {
    id: String(r._id),
    number: r.number,
    order_id: String(r.order),
    shopify_order_id: numId(r.shopifyId),
    shopify_order_name: r.orderName,
    phone: r.phoneNorm,
    type: r.type,
    reason: r.reason,
    items: (r.items || []).map((i) => ({ line_id: i.lineId, sku: i.sku, title: i.title, quantity: i.quantity })),
    note: r.note || "",
    exchange_for: r.exchangeFor || "",
    media: (r.media || []).map((m) => mediaOut(m, signLink)),
    status: r.status,
    // R1 additions
    stage: require("../returns/engine").stageOf(r),
    stage_label: require("../returns/engine").STAGES[require("../returns/engine").stageOf(r)]?.label || "",
    source: r.source || "app",
    replacement_order: r.replacementOrder?.name ? { name: r.replacementOrder.name, label: r.replacementOrder.label || "" } : null, // R2
    money: r.money?.itemsValue != null ? { items_value: r.money.itemsValue, shipping: r.money.shipping || 0, restocking_fee: r.money.fee || 0, charges: r.money.charges || 0, store_credit_bonus: r.money.bonus || 0, bank_deduction: r.money.bankDeduction || 0, refund_amount: r.money.refund || 0, method: r.money.method || null } : null,
    decision: r.decision?.at
      ? { at: iso(r.decision.at), note: r.decision.note || "", refund_method: r.decision.refundMethod || null, refund_amount: r.decision.refundAmount ?? null, deduction_pct: r.decision.deductionPct ?? null, refund_issued: !!r.decision.refundIssued }
      : null,
    pickup: r.pickup?.awb ? { courier: r.pickup.courier || "", awb: r.pickup.awb, tracking_url: r.pickup.trackingUrl || null, booked_at: iso(r.pickup.bookedAt) || null, tracking_status: r.pickup.trackStatus || null } : null, // booked_at, tracking_status: R3
    history: (r.history || []).map((h) => ({ status: h.status, ...(h.stage ? { stage: h.stage } : {}), at: iso(h.at), note: h.note || "" })),
    created_at: iso(r.createdAt),
    updated_at: iso(r.updatedAt),
  };
}

function reviewOut(v, signLink, { publicView = false } = {}) {
  return {
    id: String(v._id),
    ...(publicView ? {} : { order_id: String(v.order), shopify_order_id: numId(v.shopifyId), shopify_order_name: v.orderName, phone: v.phoneNorm, status: v.status }),
    customer_name: publicView ? String(v.customerName || "Customer").split(/\s+/)[0] : v.customerName || "",
    skus: v.skus || [],
    delivery_rating: v.deliveryRating ?? null,
    product_rating: v.productRating ?? null,
    text: v.text || "",
    media: (v.media || []).map((m) => mediaOut(m, signLink)),
    created_at: iso(v.createdAt),
  };
}

module.exports = { orderOut, returnOut, reviewOut, shipmentsOf, codStatus, STATUS_LABEL, numId, iso };
