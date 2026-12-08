/**
 * Amazon Seller Flex (your own warehouse run as an Amazon fulfilment centre, e.g. "KNSF"), through Amazon's
 * External Fulfillment APIs. Needs the Direct-to-Consumer Shipping (Restricted) role on the app.
 *
 *  Orders: Flex shipments of the location come into Store → Orders (channel amazon, amazon.flex) every 15 minutes.
 *    Staff pack them here: confirm → package (box size / weight) → Amazon's invoice when Amazon requires one →
 *    shipping option → Amazon's label (PDF + tracking) → ready to ship; the AWB scan at handover marks the package
 *    shipped on Amazon. OrdexaGo invoices them like other Amazon orders (account setting "who invoices").
 *  Stock: the same figure OrdexaGo sends to Shopify (one physical stock for every channel), plus the units of
 *    Flex orders not yet shipped (Amazon holds those as reserved itself), sent to the Flex location for every
 *    SKU that has an item — only when it changed. SKUs Amazon doesn't know at the location are noted and skipped.
 */
const AmazonAccount = require("../../models/AmazonAccount");
const ShopifyOrder = require("../../models/ShopifyOrder");
const { call } = require("./client");
const { stateCode } = require("../import/common");

const EF = "/externalFulfillment/2024-09-11";
const INV = "/externalFulfillment/inventory/2024-09-11/inventories";
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const amt = (a) => Number(a?.value) || 0;
const plain = (x) => (x?.toObject ? x.toObject() : { ...(x || {}) });

// Amazon's shipment status → OrdexaGo's order status (only ever moves forward).
const STATUS = { CREATED: "new", ACCEPTED: "new", CONFIRMED: "packed", PACKAGE_CREATED: "packed", PICKUP_SLOT_RETRIEVED: "packed", INVOICE_GENERATED: "packed", SHIPLABEL_GENERATED: "ready_to_ship", SHIPPED: "shipped", DELIVERED: "delivered", CANCELLED: "cancelled" };
const ORDER = ["new", "packed", "ready_to_ship", "shipped", "delivered"];
const flexOn = (acc) => !!(acc.flex?.on && acc.flex?.locationId);

// A Flex shipment → the order fields (as normalise() does for other Amazon orders).
function normalise(s, acc) {
  const charge = (list, type) => (list || []).find((c) => c.chargeType === type);
  const lines = (s.lineItems || []).map((li) => {
    const qty = Number(li.numberOfUnits) || 0;
    const p = charge(li.charges, "product");
    // what the buyer paid, GST included
    const total = p ? amt(p.totalCharge?.netAmount) || amt(p.baseCharge?.netAmount) + amt(p.totalTax?.charge?.netAmount) : 0;
    const disc = p ? amt(p.totalCharge?.discountAmount) : 0;
    return { lineId: li.shipmentLineItemId, productId: "", title: String(li.merchantSku || "Amazon item"), variantTitle: "", sku: String(li.merchantSku || "").trim(), vendor: "", tags: [], hsn: String(li.hsnCode || "").replace(/\D/g, ""), quantity: qty, unitPrice: qty ? r2((total + disc) / qty) : 0, discount: r2(disc), total: r2(total) };
  });
  const ship = r2((s.lineItems || []).reduce((t, li) => { const c = charge(li.charges, "shipping"); return t + (c ? amt(c.totalCharge?.netAmount) : 0); }, 0) + (() => { const c = charge(s.charges, "shipping"); return c ? amt(c.totalCharge?.netAmount) : 0; })());
  const total = r2(lines.reduce((t, l) => t + l.total, 0) + ship);
  const cod = s.shipmentInfo?.paymentMethod === "CASH_ON_DELIVERY";
  const a = s.shippingInfo?.shipToAddress || {};
  const addr = { name: a.name || "", company: "", address1: a.addressLine1 || "", address2: [a.addressLine2, a.addressLine3].filter(Boolean).join(", "), city: a.city || a.municipality || a.district || "", province: a.state || "", state: stateCode(a.state || "") || "", zip: a.postalCode || "", country: "India", phone: a.phoneNumber || "" };
  const pk = (s.packages || []).filter((p) => p.status !== "CANCELLED");
  return {
    channel: "amazon",
    name: s.shipmentInfo?.buyerOrderId || s.id,
    orderDate: new Date(s.shipmentInfo?.orderPlacedTimestamp ? Number(s.shipmentInfo.orderPlacedTimestamp) * (String(s.shipmentInfo.orderPlacedTimestamp).length <= 10 ? 1000 : 1) : s.creationDateTime),
    shopifyUpdatedAt: new Date(s.lastUpdatedDateTime || s.creationDateTime),
    customer: { name: addr.name || "Amazon customer", email: "", phone: addr.phone },
    shippingAddress: addr,
    billingAddress: addr,
    financialStatus: cod ? "PENDING" : "PAID",
    fulfillmentStatus: s.status,
    paymentMode: cod ? "cod" : "prepaid",
    prepaidAmount: cod ? 0 : total,
    codAmount: cod ? total : 0,
    gateways: [],
    tags: ["Amazon", "Seller Flex", ...(s.shipmentInfo?.priority === "HIGH" ? ["FastTrack"] : [])],
    currency: "INR",
    subtotal: r2(lines.reduce((t, l) => t + l.unitPrice * l.quantity, 0)),
    discount: r2(lines.reduce((t, l) => t + l.discount, 0)),
    shippingTotal: ship,
    total,
    outstanding: cod ? total : 0,
    lines,
    amazon: {
      account: acc._id,
      orderId: s.shipmentInfo?.buyerOrderId || s.id,
      marketplaceId: s.marketplaceAttributes?.marketplaceId || acc.marketplaceId,
      easyShip: false,
      flex: {
        shipmentId: s.id,
        locationId: s.locationId,
        status: s.status,
        subStatus: s.subStatus || "",
        shipmentType: s.shipmentInfo?.shipmentType || "NEW",
        invoiceRequired: s.shipmentRequirements?.invoice?.requirement === "REQUIRED",
        invoiceId: s.invoiceInfo?.invoiceId || "",
        shipBy: s.shippingInfo?.expectedShippingDateTimeInUTC || s.shippingInfo?.expectedShippingDateTime || null,
        packages: pk.map((p) => ({ id: p.id, status: p.status, carrier: p.trackingDetails?.carrier || "", tracking: p.trackingDetails?.trackingId || "" })),
      },
      shipBy: s.shippingInfo?.expectedShippingDateTimeInUTC ? new Date(s.shippingInfo.expectedShippingDateTimeInUTC) : null,
      items: (s.lineItems || []).map((li) => ({ orderItemId: li.shipmentLineItemId, sku: String(li.merchantSku || "").trim(), quantity: Number(li.numberOfUnits) || 0 })),
    },
  };
}

// Save one Flex shipment as an order (new or updated).
async function upsert(acc, storeOrg, s) {
  const n = normalise(s, acc);
  const shopifyId = `amazonflex:${s.id}`;
  const next = STATUS[s.status] || "new";
  let doc = await ShopifyOrder.findOne({ organization: storeOrg, shopifyId });
  const tracked = n.amazon.flex.packages.find((p) => p.tracking);
  if (!doc) {
    doc = new ShopifyOrder({ ...n, organization: storeOrg, shopifyId, status: next, statusChangedAt: new Date() });
    if (tracked) doc.shipment = { carrier: "amazon_flex", courierName: tracked.carrier || "Amazon", awb: tracked.tracking, bookedAt: new Date(), trackStatus: next === "delivered" ? "delivered" : "pending", events: [] };
    await doc.save();
    return { doc, created: true };
  }
  doc.amazon = { ...plain(doc.amazon), ...n.amazon, flex: { ...(plain(doc.amazon).flex || {}), ...n.amazon.flex } };
  doc.markModified("amazon");
  for (const k of ["shopifyUpdatedAt", "fulfillmentStatus"]) doc[k] = n[k];
  if (!doc.shippingAddress?.address1 && n.shippingAddress.address1) {
    doc.shippingAddress = n.shippingAddress;
    doc.billingAddress = n.billingAddress;
    doc.customer = n.customer;
  }
  if (!doc.invoice) for (const k of ["lines", "subtotal", "discount", "shippingTotal", "total", "prepaidAmount", "codAmount", "outstanding", "paymentMode"]) doc[k] = n[k];
  if (tracked && !doc.shipment?.awb) doc.shipment = { carrier: "amazon_flex", courierName: tracked.carrier || "Amazon", awb: tracked.tracking, bookedAt: new Date(), trackStatus: "pending", events: [] };
  if (next === "cancelled" && !["shipped", "delivered", "rto", "returned", "return_created", "cancelled"].includes(doc.status)) {
    doc.status = "cancelled";
    doc.statusChangedAt = new Date();
  } else if (ORDER.indexOf(next) > ORDER.indexOf(doc.status) && ORDER.includes(doc.status)) {
    doc.status = next;
    doc.statusChangedAt = new Date();
    if (next === "delivered") doc.deliveredAt = doc.deliveredAt || new Date();
  }
  await doc.save();
  return { doc, created: false };
}

// Every Flex shipment of the location changed since the last run (first run: the last 3 days).
async function syncOrders(acc) {
  if (!flexOn(acc) || acc.flex.orders === false) return { skipped: true };
  const { storeOrgFor, autoInvoice } = require("./orders");
  const storeOrg = await storeOrgFor(acc.organization);
  const since = new Date(Math.min(Date.now() - 3600000, (acc.flex.ordersAt ? new Date(acc.flex.ordersAt).getTime() : Date.now() - 3 * 86400000) - 3600000)).toISOString();
  const started = new Date();
  const out = { fetched: 0, created: 0, updated: 0, invoiced: 0 };
  for (const status of ["ACCEPTED", "CONFIRMED", "PACKAGE_CREATED", "PICKUP_SLOT_RETRIEVED", "INVOICE_GENERATED", "SHIPLABEL_GENERATED", "SHIPPED", "DELIVERED", "CANCELLED"]) {
    let token = "";
    for (let page = 0; page < 50; page++) {
      const r = await call(acc, "GET", `${EF}/shipments`, { query: { locationId: acc.flex.locationId, marketplaceId: acc.marketplaceId, status, lastUpdatedAfter: since, maxResults: 100, ...(token ? { paginationToken: token } : {}) } });
      for (const s of r.shipments || []) {
        out.fetched++;
        const u = await upsert(acc, storeOrg, s);
        u.created ? out.created++ : out.updated++;
        if (await autoInvoice(acc, u.doc)) out.invoiced++;
      }
      token = r.pagination?.nextToken || "";
      if (!token) break;
    }
  }
  acc.flex = { ...plain(acc.flex), ordersAt: started, ordersRun: { ...out, at: new Date(), error: "" } };
  acc.markModified("flex");
  await acc.save();
  return out;
}

const getShipment = (acc, id) => call(acc, "GET", `${EF}/shipments/${encodeURIComponent(id)}`);

/**
 * Pack a Flex order and get Amazon's label: confirm → package (box) → Amazon's invoice if required → shipping
 * option → label. Each step is skipped when Amazon shows it's done, so a retry carries on where it stopped.
 */
async function pack(order, { length, breadth, height, weight }) {
  const f = order.amazon?.flex;
  if (!f?.shipmentId) throw new Error("Not a Seller Flex order");
  if (order.status === "cancelled") throw new Error("Order is cancelled");
  const acc = await AmazonAccount.findById(order.amazon.account);
  if (!acc) throw new Error("This order's Amazon account isn't connected any more");
  let s = await getShipment(acc, f.shipmentId);
  if (s.status === "CANCELLED") throw new Error("Amazon cancelled this shipment");
  if (["ACCEPTED", "CREATED"].includes(s.status)) {
    await call(acc, "POST", `${EF}/shipments/${encodeURIComponent(s.id)}`, { query: { operation: "CONFIRM" } });
    s = await getShipment(acc, s.id);
  }
  let pkg = (s.packages || []).find((p) => p.status !== "CANCELLED");
  if (!pkg) {
    if (!(length > 0 && breadth > 0 && height > 0 && weight > 0)) throw new Error("Enter the box size (cm) and weight (kg)");
    await call(acc, "POST", `${EF}/shipments/${encodeURIComponent(s.id)}/packages`, {
      body: {
        packages: [
          {
            id: "1",
            dimensions: { length: { value: String(length), dimensionUnit: "CM" }, width: { value: String(breadth), dimensionUnit: "CM" }, height: { value: String(height), dimensionUnit: "CM" } },
            weight: { value: String(weight), weightUnit: "KG" },
            packageHandlingRequirements: "FRAGILE",
            packageLineItems: (s.lineItems || []).map((li) => ({ packageLineItemId: li.shipmentLineItemId, quantity: Number(li.numberOfUnits) || 0 })),
          },
        ],
      },
    });
    s = await getShipment(acc, s.id);
    pkg = (s.packages || []).find((p) => p.status !== "CANCELLED");
    if (!pkg) throw new Error("Amazon didn't keep the package — try again");
  }
  // Amazon's own invoice, when the shipment needs one in the box
  if (s.shipmentRequirements?.invoice?.requirement === "REQUIRED" && s.shipmentRequirements.invoice.status !== "AVAILABLE" && !s.invoiceInfo?.invoiceId)
    await call(acc, "POST", `${EF}/shipments/${encodeURIComponent(s.id)}/invoice`);
  let label = null;
  if (!["SHIPLABEL_GENERATED", "SHIPPED", "DELIVERED"].includes(s.status) || !order.shipment?.labelPdf) {
    const opts = await call(acc, "GET", `${EF}/shipments/${encodeURIComponent(s.id)}/shippingOptions`, { query: { packageId: pkg.id } });
    const opt = opts.recommendedShippingOption || (opts.shippingOptions || [])[0];
    const r = await call(acc, "PUT", `${EF}/shipments/${encodeURIComponent(s.id)}/shipLabels`, { query: { operation: "GENERATE", ...(opt?.shippingOptionId ? { shippingOptionId: opt.shippingOptionId } : {}) }, body: { packageIds: [pkg.id] } });
    label = (r.packageShipLabelList || []).find((x) => x.packageId === pkg.id) || (r.packageShipLabelList || [])[0];
    if (label?.errorDetails?.message) throw new Error(`Amazon's label: ${label.errorDetails.message}`);
  }
  s = await getShipment(acc, s.id);
  // the label file: inline (base64) or a short-lived download link
  let pdf = null;
  if (label?.fileData?.content) pdf = Buffer.from(label.fileData.content, "base64");
  else if (label?.fileData?.url) {
    const r = await fetch(label.fileData.url);
    if (r.ok) pdf = Buffer.from(await r.arrayBuffer());
  }
  const sh = plain(order.shipment);
  const md = label?.shipLabelMetadata || {};
  order.shipment = {
    ...sh,
    carrier: "amazon_flex",
    courierName: md.carrierName || sh.courierName || "Amazon",
    awb: md.trackingId || sh.awb || "",
    length,
    breadth,
    height,
    weight,
    bookedAt: sh.bookedAt || new Date(),
    trackStatus: "pending",
    events: sh.events || [],
    ...(pdf ? { labelPdf: pdf } : {}),
    refs: { ...(sh.refs || {}), flexPackageId: pkg.id, pickupWindow: md.pickupWindow || null },
  };
  order.markModified("shipment");
  const n = normalise(s, acc);
  order.amazon = { ...plain(order.amazon), flex: { ...plain(order.amazon).flex, ...n.amazon.flex } };
  order.markModified("amazon");
  if (["new", "packed"].includes(order.status)) {
    order.status = "ready_to_ship";
    order.statusChangedAt = new Date();
  }
  await order.save();
  const warnings = [];
  const { shouldInvoice } = require("./orders");
  if (shouldInvoice(acc, order)) await require("./invoice").invoiceAmazonOrder(order, acc).catch((e) => warnings.push(`Couldn't invoice it: ${e.message}`));
  return { awb: order.shipment.awb, courier: order.shipment.courierName, warning: warnings.join(" ") };
}

// Amazon's invoice for the box (when Amazon makes one): base64 PDF → Buffer.
async function amazonInvoice(order) {
  const acc = await AmazonAccount.findById(order.amazon.account);
  const r = await call(acc, "GET", `${EF}/shipments/${encodeURIComponent(order.amazon.flex.shipmentId)}/invoice`);
  if (!r.document?.content) throw new Error("Amazon has no invoice for this shipment yet");
  return Buffer.from(r.document.content, "base64");
}

// Handover (AWB scanned / marked shipped): tell Amazon the package left.
async function markShipped(order) {
  const f = order.amazon?.flex;
  const pid = order.shipment?.refs?.flexPackageId || f?.packages?.[0]?.id;
  if (!f?.shipmentId || !pid) return { skipped: true };
  const acc = await AmazonAccount.findById(order.amazon.account);
  await call(acc, "PATCH", `${EF}/shipments/${encodeURIComponent(f.shipmentId)}/packages/${encodeURIComponent(pid)}`, { query: { status: "SHIPPED" } });
  order.amazon = { ...plain(order.amazon), flex: { ...f, status: "SHIPPED", shippedAt: new Date() } };
  order.markModified("amazon");
  await order.save();
  return { ok: true };
}

/* ---------------- stock ---------------- */
// SKU → units of Flex orders not shipped yet (Amazon holds them as reserved at the location).
async function flexReserved(storeOrg) {
  const list = await ShopifyOrder.find({ organization: storeOrg, channel: "amazon", "amazon.flex.shipmentId": { $exists: true }, status: { $in: ["new", "packed", "ready_to_ship"] } }, { lines: 1 }).lean();
  const m = new Map();
  for (const o of list) for (const l of o.lines || []) if (l.sku) m.set(l.sku.toUpperCase(), (m.get(l.sku.toUpperCase()) || 0) + (l.quantity || 0));
  return m;
}

// What would go to the Flex location: [{ sku, item, send, from }].
async function stockPlan(acc) {
  const { stockView } = require("../stockview");
  const { storeOrgFor } = require("./orders");
  const { rows } = await stockView(acc.organization);
  const reserved = await flexReserved(await storeOrgFor(acc.organization));
  const keep = Math.max(0, Number(acc.flex?.buffer) || 0);
  const out = [];
  const add = (sku, r) => {
    const base = r.shopifySync ? r.shopify ?? 0 : r.available;
    out.push({ sku, item: r.name, from: r.shopifySync ? "shopify" : "stock", send: Math.max(0, Math.floor(base - keep)) + (reserved.get(sku.toUpperCase()) || 0) });
  };
  for (const r of rows) {
    if (!r.active || (!r.trackInventory && !r.shopifySync)) continue;
    const skus = [r.sku, ...(r.amazonSkus || [])].map((x) => String(x || "").trim()).filter(Boolean);
    for (const sku of new Set(skus)) add(sku, r);
  }
  return out;
}

async function syncStock(acc, { all = false } = {}) {
  if (!flexOn(acc) || !acc.flex.stock) return { skipped: true };
  const st = plain(acc.flex);
  const pushed = { ...(st.pushed || {}) };
  const unknown = new Set(st.unknown || []);
  const plan = (await stockPlan(acc)).filter((r) => !unknown.has(r.sku) && (all || pushed[r.sku] !== r.send));
  const res = { updated: 0, failed: 0, unknown: 0, errors: [] };
  for (let i = 0; i < plan.length; i += 10) {
    const batch = plan.slice(i, i + 10);
    const seq = Date.now();
    let r;
    try {
      r = await call(acc, "POST", INV, {
        body: { requests: batch.map((x, k) => ({ method: "POST", uri: `/inventory/update?locationId=${encodeURIComponent(acc.flex.locationId)}&skuId=${encodeURIComponent(x.sku)}`, body: { quantity: x.send, clientSequenceNumber: seq * 100 + k, marketplaceAttributes: { marketplaceId: acc.marketplaceId, channelName: "FBA" } } })) },
      });
    } catch (e) {
      res.failed += batch.length;
      if (res.errors.length < 20) res.errors.push(e.message);
      if (e.status === 403) break; // role not granted yet: stop, say so once
      continue;
    }
    (r.responses || []).forEach((x, k) => {
      const sku = batch[k]?.sku;
      const code = x.status?.statusCode || 0;
      if (code >= 200 && code < 300) {
        pushed[sku] = batch[k].send;
        res.updated++;
      } else if (code === 404 || /not.?found|invalid sku|unknown/i.test(JSON.stringify(x.body?.actionableErrors || x.body || ""))) {
        unknown.add(sku);
        res.unknown++;
      } else {
        res.failed++;
        if (res.errors.length < 20) res.errors.push(`${sku}: ${x.status?.reasonPhrase || code} ${JSON.stringify(x.body?.actionableErrors || "").slice(0, 160)}`);
      }
    });
  }
  acc.flex = { ...plain(acc.flex), pushed, unknown: [...unknown], stockRun: { ...res, at: new Date() } };
  acc.markModified("flex");
  await acc.save();
  return res;
}

async function syncAll() {
  for (const acc of await AmazonAccount.find({ connected: true, "flex.on": true })) {
    await syncOrders(acc).catch(async (e) => {
      acc.flex = { ...plain(acc.flex), ordersRun: { ...(plain(acc.flex).ordersRun || {}), at: new Date(), error: e.message } };
      acc.markModified("flex");
      await acc.save().catch(() => {});
    });
    await syncStock(acc).catch((e) => console.error("Seller Flex stock failed:", e.message));
  }
}

module.exports = { normalise, upsert, syncOrders, pack, amazonInvoice, markShipped, stockPlan, syncStock, syncAll, flexReserved, STATUS };
