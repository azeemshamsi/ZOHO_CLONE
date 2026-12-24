/**
 * Orders taken in OrdexaGo (phone, WhatsApp, Instagram…) created in Shopify, so the store's order numbers,
 * stock, customer accounts and notifications stay in one place; the new order then comes back into Store → Orders.
 *
 * Shopify: draftOrderCreate → then
 *   cod  : draftOrderComplete(paymentPending) — order created, payment pending (shows as COD here)
 *   paid : draftOrderComplete — order created and marked paid (money already received: UPI, bank transfer)
 *   advance: completed as pending, the advance noted on the order (setAdvance) — the rest is COD
 *   link : the draft stays open; its checkout link goes to the customer, and the order is created when they pay.
 * Needs the read_draft_orders / write_draft_orders scopes.
 */
const { gql } = require("./client");
const { ORDERS_QUERY, normalise, upsert } = require("./sync");
const { stateCode } = require("../import/common");

// GST state code → Shopify's province code for India (as Shopify lists them).
const PROVINCE = {
  35: "AN",
  37: "AP",
  12: "AR",
  18: "AS",
  10: "BR",
  "04": "CH",
  22: "CG",
  26: "DN",
  "07": "DL",
  30: "GA",
  24: "GJ",
  "06": "HR",
  "02": "HP",
  "01": "JK",
  20: "JH",
  29: "KA",
  32: "KL",
  38: "LA",
  31: "LD",
  23: "MP",
  27: "MH",
  14: "MN",
  17: "ML",
  15: "MZ",
  13: "NL",
  21: "OR",
  34: "PY",
  "03": "PB",
  "08": "RJ",
  11: "SK",
  33: "TN",
  36: "TS",
  16: "TR",
  "09": "UP",
  "05": "UK",
  19: "WB",
};
const provinceOf = (state) =>
  PROVINCE[stateCode(state)] || PROVINCE[Number(stateCode(state))] || "";
const phoneOf = (p) => {
  const d = String(p || "").replace(/\D/g, "");
  if (d.length === 10) return `+91${d}`;
  if (d.length === 12 && d.startsWith("91")) return `+${d}`;
  if (d.length === 11 && d.startsWith("0")) return `+91${d.slice(1)}`;
  return d ? `+${d}` : "";
};
const money = (n) => ({
  amount: String(Math.round(Number(n) * 100) / 100),
  currencyCode: "INR",
});

const MEDIA = "preview { image { url(transform: { maxWidth: 120 }) } }";

async function searchProducts(store, q) {
  const s = String(q || "")
    .replace(/["\\]/g, "")
    .trim();
  const query = s
    ? `product_status:active AND (sku:${s}* OR title:*${s}* OR ${s})`
    : "product_status:active";
  const d = await gql(
    store,
    `query($q: String) { productVariants(first: 25, query: $q) { nodes { id title displayName sku price inventoryQuantity
      media(first: 1) { nodes { ${MEDIA} } } product { title featuredMedia { ${MEDIA} } } } } }`,
    { q: query },
  );
  return (d.productVariants?.nodes || []).map((v) => ({
    variantId: v.id,
    title: v.product?.title || v.displayName,
    variant: v.title && v.title !== "Default Title" ? v.title : "",
    sku: v.sku || "",
    price: Number(v.price) || 0,
    stock: v.inventoryQuantity,
    image:
      v.media?.nodes?.[0]?.preview?.image?.url ||
      v.product?.featuredMedia?.preview?.image?.url ||
      "",
  }));
}

async function searchCustomers(store, q) {
  const s = String(q || "")
    .replace(/["\\]/g, "")
    .trim();
  if (s.length < 2) return [];
  const digits = s.replace(/\D/g, "");
  const query =
    digits.length >= 6 && digits.length === s.replace(/[\s+-]/g, "").length
      ? `phone:*${digits.slice(-10)}`
      : s;
  const d = await gql(
    store,
    `query($q: String) { customers(first: 10, query: $q) { nodes { id displayName numberOfOrders defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber }
      defaultAddress { firstName lastName company address1 address2 city province provinceCode zip phone } } } }`,
    { q: query },
  );
  return (d.customers?.nodes || []).map((c) => {
    const a = c.defaultAddress || {};
    return {
      id: c.id,
      name: c.displayName || "",
      email: c.defaultEmailAddress?.emailAddress || "",
      phone: c.defaultPhoneNumber?.phoneNumber || a.phone || "",
      orders: Number(c.numberOfOrders) || 0,
      address: {
        name: [a.firstName, a.lastName].filter(Boolean).join(" "),
        company: a.company || "",
        address1: a.address1 || "",
        address2: a.address2 || "",
        city: a.city || "",
        state: stateCode(a.provinceCode || a.province) || "",
        zip: a.zip || "",
        phone: a.phone || "",
      },
    };
  });
}

const userErr = (errs) =>
  (errs || [])
    .map((e) =>
      [(e.field || []).join("."), e.message].filter(Boolean).join(": "),
    )
    .join("; ");

// body: { customerId?, customer: {name, email, phone}, address: {name, company, address1, address2, city, state, zip, phone},
//         lines: [{variantId, quantity, price?}], shipping: {title, amount}, discount: {type: "percent"|"amount", value, reason},
//         payment: "cod"|"paid"|"advance"|"link", advance, note, tags: [] }
async function createOrder(store, body, { user } = {}) {
  const a = body.address || {};
  const c = body.customer || {};
  const [first, ...rest] = String(a.name || c.name || "")
    .trim()
    .split(/\s+/);
  const province = provinceOf(a.state);
  if (!province) throw new Error("Choose the state of the delivery address");
  const addr = {
    firstName: first || "",
    lastName: rest.join(" ") || ".",
    company: a.company || null,
    address1: a.address1,
    address2: a.address2 || null,
    city: a.city,
    provinceCode: province,
    zip: String(a.zip || "").replace(/\s/g, ""),
    countryCode: "IN",
    phone: phoneOf(a.phone || c.phone) || null,
  };
  // Bill-to different from the delivery address
  let billAddr = addr;
  if (body.billing?.address1) {
    const b = body.billing;
    const [bf, ...br] = String(b.name || "").trim().split(/\s+/);
    const bp = provinceOf(b.state);
    if (!bp) throw new Error("Choose the state of the billing address");
    billAddr = { firstName: bf || "", lastName: br.join(" ") || ".", company: b.company || null, address1: b.address1, address2: b.address2 || null, city: b.city, provinceCode: bp, zip: String(b.zip || "").replace(/\s/g, ""), countryCode: "IN", phone: phoneOf(b.phone || c.phone) || null };
  }
  const lines = (body.lines || []).filter(
    (l) => l.variantId && Number(l.quantity) > 0,
  );
  if (!lines.length) throw new Error("Add at least one product");
  const tags = [
    "OrdexaGo",
    ...(body.payment === "cod" ? ["COD"] : []),
    ...(body.payment === "advance" ? ["Advance paid"] : []),
    ...(body.tags || []),
  ]
    .map((t) => String(t).trim())
    .filter(Boolean);
  const input = {
    email: c.email || null,
    phone: phoneOf(c.phone) || null,
    shippingAddress: addr,
    billingAddress: billAddr,
    note: [
      body.note,
      user?.name
        ? `Created in OrdexaGo by ${user.name}`
        : "Created in OrdexaGo",
      body.checkoutId ? `From abandoned checkout #${body.checkoutId}` : "",
    ]
      .filter(Boolean)
      .join("\n"),
    tags: [...new Set(tags)],
    lineItems: lines.map((l) => {
      const li = {
        variantId: l.variantId,
        quantity: Math.round(Number(l.quantity)),
      };
      if (
        l.price != null &&
        l.price !== "" &&
        Number(l.basePrice) !== Number(l.price)
      )
        li.priceOverride = money(l.price);
      return li;
    }),
  };
  if (body.customerId) input.purchasingEntity = { customerId: body.customerId };
  if (
    body.shipping &&
    (Number(body.shipping.amount) > 0 || body.shipping.title)
  )
    input.shippingLine = {
      title: body.shipping.title || "Shipping",
      priceWithCurrency: money(body.shipping.amount || 0),
    };
  const dv = Number(body.discount?.value) || 0;
  if (dv > 0)
    input.appliedDiscount = {
      title: body.discount.reason || "Discount",
      description: body.discount.reason || "",
      value: dv,
      valueType:
        body.discount.type === "percent" ? "PERCENTAGE" : "FIXED_AMOUNT",
    };

  const created = await gql(
    store,
    `mutation($input: DraftOrderInput!) { draftOrderCreate(input: $input) { draftOrder { id name invoiceUrl totalPriceSet { shopMoney { amount } } } userErrors { field message } } }`,
    { input },
  );
  const err = userErr(created.draftOrderCreate?.userErrors);
  if (err) throw new Error(`Shopify: ${err}`);
  const draft = created.draftOrderCreate.draftOrder;
  const total = Number(draft.totalPriceSet?.shopMoney?.amount) || 0;

  if (body.payment === "link") {
    return {
      draft: { id: draft.id, name: draft.name, url: draft.invoiceUrl, total },
    };
  }
  const done = await gql(
    store,
    `mutation($id: ID!, $pending: Boolean) { draftOrderComplete(id: $id, paymentPending: $pending) { draftOrder { id order { id name } } userErrors { field message } } }`,
    { id: draft.id, pending: body.payment !== "paid" },
  );
  const err2 = userErr(done.draftOrderComplete?.userErrors);
  if (err2)
    throw new Error(
      `Shopify made draft ${draft.name} but couldn't complete it: ${err2}. Complete it in Shopify → Drafts.`,
    );
  const order = done.draftOrderComplete.draftOrder?.order;
  // Advance received (UPI / bank): noted on the order ("Advance received" in its additional details + a note
  // line), which OrdexaGo reads as paid; the rest is COD. (Shopify records part-payments only on Plus.)
  let warning = "";
  if (order && body.payment === "advance") {
    try {
      await setAdvance(store, order.id, { amount: Math.min(Number(body.advance) || 0, total), reference: body.proofReference || "", by: user?.name || "" });
    } catch (e) {
      warning = `Order ${order.name} was created, but the advance couldn't be noted on it in Shopify (${/access|scope|denied/i.test(e.message) ? "the app needs the write_orders scope" : e.message}). Open the order and enter the advance there.`;
    }
  }
  const saved = order ? await pull(store, order.id, user) : null;
  return {
    order: { shopifyId: order?.id, name: order?.name, total, id: saved?._id },
    warning,
  };
}

// Note an advance on a Shopify order: "Advance received" / "Advance reference" in its additional details
// (read by sync as paid, so the COD to collect is the rest) and a line in the order note.
async function setAdvance(store, orderId, { amount, reference = "", by = "" }) {
  const { ADVANCE_KEY, payment } = require("./sync");
  const cur = (
    await gql(
      store,
      `query($id: ID!) { order(id: $id) { note tags displayFinancialStatus paymentGatewayNames customAttributes { key value } currentTotalPriceSet { shopMoney { amount } }
        transactions(first: 50) { kind status gateway amountSet { shopMoney { amount } } } } }`,
      { id: orderId },
    )
  ).order;
  if (!cur) throw new Error("Order not found in Shopify");
  const total = Number(cur.currentTotalPriceSet?.shopMoney?.amount) || 0;
  const keep = (cur.customAttributes || []).filter((a) => a.key !== ADVANCE_KEY && a.key !== "Advance reference");
  // Already paid online at checkout (e.g. Cashfree partial COD): the advance only covers the rest, and the amount to
  // collect is total − paid online − advance (was total − advance, which ignored the online part).
  const r2 = (n) => Math.round(n * 100) / 100;
  const online = r2(Math.min(total, payment({ ...cur, customAttributes: keep }, total).prepaidAmount || 0));
  const amt = r2(Math.min(Number(amount) || 0, Math.max(0, total - online)));
  const attrs = [...keep, ...(amt > 0 ? [{ key: ADVANCE_KEY, value: String(amt) }] : []), ...(amt > 0 && reference ? [{ key: "Advance reference", value: String(reference).slice(0, 100) }] : [])];
  const when = new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short" });
  let collect = r2(Math.max(0, total - online - amt));
  if (collect <= 0.5) collect = 0; // same rounding allowance as the sync
  const paidNote = online > 0 ? ` (₹${online} already paid online)` : "";
  const line = amt > 0 ? `Advance ₹${amt} received${reference ? ` (ref ${reference})` : ""}${by ? ` — ${by}` : ""}, ${when}.${paidNote} ${collect > 0 ? `Collect ₹${collect} on delivery.` : "Nothing to collect on delivery."}` : `Advance removed${by ? ` — ${by}` : ""}, ${when}.`;
  const r = await gql(store, `mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id } userErrors { field message } } }`, { input: { id: orderId, customAttributes: attrs, note: [cur.note, line].filter(Boolean).join("\n") } });
  const e = userErr(r.orderUpdate?.userErrors);
  if (e) throw new Error(e);
  return { amount: amt, collect };
}

// Bring one Shopify order into Store → Orders straight away (items made, list refreshed).
async function pull(store, shopifyId, user = null) {
  const ShopifyOrder = require("../../models/ShopifyOrder");
  // Read the order by id (Shopify's order search lags a few seconds behind a new order).
  const fields = ORDERS_QUERY.slice(ORDERS_QUERY.indexOf("nodes {") + 7, ORDERS_QUERY.lastIndexOf("\n    }"));
  let o = null;
  for (let i = 0; i < 4 && !o; i++) {
    if (i) await new Promise((r) => setTimeout(r, 1500));
    o = (await gql(store, `query($id: ID!) { order(id: $id) { ${fields} } }`, { id: shopifyId })).order;
  }
  if (!o) return null;
  await upsert(store.organization, normalise(o));
  const doc = await ShopifyOrder.findOne({
    organization: store.organization,
    shopifyId: o.id,
  });
  if (doc && user && !doc.createdBy) {
    doc.createdBy = user._id;
    doc.createdByName = user.name || "";
  }
  if (doc && !(doc.lines || []).some((l) => l.item)) {
    await require("./invoice").ensureItems(
      store.organization,
      doc,
      store,
      new Map(),
    );
  }
  if (doc) await doc.save();
  require("./orderIndex").forget(String(store.organization));
  return doc;
}

module.exports = {
  setAdvance,
  createOrder,
  searchProducts,
  searchCustomers,
  provinceOf,
  phoneOf,
  pull,
};
