/**
 * An order for another channel (Pepperfry, Urban Ladder, Flipkart or Amazon not connected here, a custom one…) taken in
 * OrdexaGo with that channel's own order number. It lives in OrdexaGo only — not created in Shopify, never synced
 * to it — and then works like any order here: invoice, courier booking, label, AWB scan, returns. The products are
 * picked from the store's catalogue (as for a Shopify order), so they invoice to the same items.
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const { gql } = require("./client");
const { stateCode } = require("../import/common");

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const KNOWN = { pepperfry: "Pepperfry", "urban ladder": "Urban Ladder", urbanladder: "Urban Ladder", flipkart: "Flipkart", amazon: "Amazon", meesho: "Meesho", custom: "Custom", whatsapp: "WhatsApp", instagram: "Instagram" };
const channelName = (s) => {
  const t = String(s || "").trim().replace(/\s+/g, " ");
  return KNOWN[t.toLowerCase()] || t.slice(0, 40);
};
const idOf = (marketplace, number) => `manual:${marketplace.toLowerCase().replace(/[^a-z0-9]+/g, "-")}:${number}`;

// Variant details from the store's catalogue: title, SKU, product, HSN, image.
async function variants(store, ids) {
  const d = await gql(
    store,
    `query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { id sku title price image { url } inventoryItem { harmonizedSystemCode } product { id title vendor productType tags featuredImage { url } } } } }`,
    { ids }
  );
  return new Map((d.nodes || []).filter(Boolean).map((v) => [v.id, v]));
}

async function createManual(store, body, { user } = {}) {
  const marketplace = channelName(body.marketplace);
  if (!marketplace) throw Object.assign(new Error("Choose the channel (Pepperfry, Urban Ladder…)"), { status: 400 });
  const number = String(body.orderNumber || "").trim().slice(0, 60);
  if (!number) throw Object.assign(new Error(`Enter the ${marketplace} order number`), { status: 400 });
  const org = store.organization;
  const shopifyId = idOf(marketplace, number);
  const dup = await ShopifyOrder.findOne({ organization: org, shopifyId }, { name: 1 }).lean();
  if (dup) throw Object.assign(new Error(`${marketplace} order ${number} is already in OrdexaGo`), { status: 409 });
  const want = (body.lines || []).filter((l) => l.variantId && Number(l.quantity) > 0);
  if (!want.length) throw Object.assign(new Error("Add at least one product"), { status: 400 });
  // Products from the Shopify catalogue, or — for a company without a Shopify store — its own items ("item:<id>").
  const shopIds = [...new Set(want.map((l) => l.variantId).filter((id) => !String(id).startsWith("item:")))];
  const vs = shopIds.length ? await variants(store, shopIds) : new Map();
  const itemIds = want.map((l) => String(l.variantId)).filter((id) => id.startsWith("item:")).map((id) => id.slice(5));
  if (itemIds.length) {
    const Item = require("../../models/Item");
    for (const it of await Item.find({ _id: { $in: itemIds }, organization: org }).lean())
      vs.set(`item:${it._id}`, { id: `item:${it._id}`, itemId: it._id, title: it.name, sku: it.sku || "", price: r2((it.rate || 0) * (1 + (Number(it.taxRate) || 0) / 100)), image: { url: it.image || "" }, inventoryItem: { harmonizedSystemCode: it.hsnSac || "" }, product: { title: it.name, productType: it.category || "" } });
  }
  const raw = want.map((l, i) => {
    const v = vs.get(l.variantId);
    if (!v) throw Object.assign(new Error("A product isn't in the store any more — pick it again"), { status: 400 });
    const qty = Math.round(Number(l.quantity));
    const unit = r2(l.price != null && l.price !== "" ? Number(l.price) : Number(v.price) || 0);
    return { i, v, qty, unit, gross: r2(unit * qty) };
  });
  // the order's discount spread over the lines by value (as Shopify does)
  const gross = r2(raw.reduce((a, x) => a + x.gross, 0));
  const dv = Number(body.discount?.value) || 0;
  const disc = r2(Math.min(gross, body.discount?.type === "percent" ? (gross * dv) / 100 : dv));
  let left = disc;
  const lines = raw.map((x, k) => {
    const d = k === raw.length - 1 ? left : gross ? r2((disc * x.gross) / gross) : 0;
    left = r2(left - d);
    const v = x.v;
    return {
      lineId: `${shopifyId}:${k + 1}`,
      productId: v.product?.id || "",
      variantId: v.itemId ? "" : v.id,
      ...(v.itemId ? { item: v.itemId } : {}),
      title: v.product?.title || v.title || "",
      variantTitle: v.title && v.title !== "Default Title" ? v.title : "",
      sku: String(v.sku || "").trim(),
      vendor: v.product?.vendor || "",
      productType: v.product?.productType || "",
      tags: v.product?.tags || [],
      image: v.image?.url || v.product?.featuredImage?.url || "",
      hsn: String(v.inventoryItem?.harmonizedSystemCode || "").replace(/\D/g, ""),
      quantity: x.qty,
      unfulfilled: x.qty,
      unitPrice: x.unit,
      discount: d,
      total: r2(x.gross - d),
    };
  });
  const ship = r2(Math.max(0, Number(body.shipping?.amount) || 0));
  const subtotal = r2(gross - disc);
  const total = r2(subtotal + ship);
  const a = body.address || {};
  const c = body.customer || {};
  const st = stateCode(a.state) || "";
  if (!st) throw Object.assign(new Error("Choose the state of the delivery address"), { status: 400 });
  const addr = { name: a.name || c.name || "", company: a.company || "", address1: a.address1 || "", address2: a.address2 || "", city: a.city || "", province: a.stateName || (require("../states").STATES.find(([c]) => c === st) || [])[1] || a.state || "", state: st, zip: String(a.zip || "").replace(/\s/g, ""), country: "India", phone: a.phone || c.phone || "" };
  // Bill-to different from the delivery address
  let billAddr = addr;
  if (body.billing?.address1) {
    const b = body.billing;
    const bs = stateCode(b.state) || "";
    if (!bs) throw Object.assign(new Error("Choose the state of the billing address"), { status: 400 });
    billAddr = { name: b.name || "", company: b.company || "", address1: b.address1 || "", address2: b.address2 || "", city: b.city || "", province: (require("../states").STATES.find(([x]) => x === bs) || [])[1] || b.state || "", state: bs, zip: String(b.zip || "").replace(/\s/g, ""), country: "India", phone: b.phone || c.phone || "" };
  }
  const advance = body.payment === "advance" ? Math.min(total, Number(body.advance) || 0) : 0;
  const pay =
    body.payment === "cod"
      ? { paymentMode: "cod", prepaidAmount: 0, codAmount: total, financialStatus: "PENDING", outstanding: total }
      : body.payment === "advance" && advance < total
        ? { paymentMode: "partial", prepaidAmount: advance, codAmount: r2(total - advance), financialStatus: "PARTIALLY_PAID", outstanding: r2(total - advance) }
        : { paymentMode: "prepaid", prepaidAmount: total, codAmount: 0, financialStatus: "PAID", outstanding: 0 };
  const now = new Date();
  const orderDate = body.orderDate && !isNaN(new Date(body.orderDate)) ? new Date(body.orderDate) : now;
  const doc = await ShopifyOrder.create({
    organization: org,
    shopifyId,
    channel: "other",
    marketplace,
    name: number,
    orderDate,
    shopifyUpdatedAt: now,
    customer: { name: c.name || addr.name, email: c.email || "", phone: c.phone || addr.phone },
    shippingAddress: addr,
    billingAddress: billAddr,
    ...pay,
    fulfillmentStatus: "UNFULFILLED",
    gateways: [],
    tags: [...new Set([marketplace, "OrdexaGo", ...(body.payment === "cod" ? ["COD"] : []), ...(body.tags || [])].map((t) => String(t).trim()).filter(Boolean))],
    note: [body.note, `${marketplace} order ${number} — entered in OrdexaGo${user?.name ? ` by ${user.name}` : ""}`].filter(Boolean).join("\n"),
    currency: "INR",
    subtotal,
    discount: disc,
    shippingTotal: ship,
    tax: 0,
    total,
    lines,
    status: "new",
    statusChangedAt: now,
  });
  require("./marketCustomers").onOrder(doc).catch(() => {});
  return { order: { id: doc._id, name: doc.name, total, marketplace } };
}

module.exports = { createManual, channelName, idOf };
