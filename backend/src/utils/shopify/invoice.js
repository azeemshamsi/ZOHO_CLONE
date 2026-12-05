/**
 * One-click invoice for a Shopify order. Shopify amounts are GST inclusive: rates are taken out of
 * the price (charged after any discount: discounts aren't shown or booked), shipping becomes a line at the order's highest GST rate,
 * and any paise left over from rounding goes into Adjustment so the total matches Shopify exactly.
 */
const Customer = require("../../models/Customer");
const Organization = require("../../models/Organization");
const Invoice = require("../../models/Invoice");
const { itemFor } = require("./catalog");
const { computeTotals } = require("../gst");

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const r4 = (n) => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
const digits = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// GSTIN check digit (GSTN's mod-36 checksum).
function gstinOk(g) {
  const s = String(g || "").toUpperCase();
  if (!/^[0-9]{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$/.test(s)) return false;
  const cs = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = cs.indexOf(s[i]) * (i % 2 ? 2 : 1);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return cs[(36 - (sum % 36)) % 36] === s[14];
}

// The registered (B2B) customer for an order with a GSTIN: found by GSTIN, else created.
async function b2bCustomer(orgId, order) {
  const gstin = order.b2b.gstin.toUpperCase();
  const ship = order.shippingAddress || {};
  const bill = order.billingAddress?.address1 ? order.billingAddress : ship;
  const addrOf = (a) => ({ street: [a.address1, a.address2].filter(Boolean).join(", "), city: a.city || "", state: a.state || "", pincode: a.zip || "", country: a.country || "India" });
  const found = (await Customer.find({ organization: orgId, gstin }).lean())[0];
  if (found) return Customer.findById(found._id);
  let name = (order.b2b.name || bill.company || ship.company || order.customer?.name || gstin).trim();
  if (await Customer.exists({ organization: orgId, displayName: name })) name = `${name} (${gstin})`;
  return Customer.create({
    organization: orgId,
    customerType: "business",
    displayName: name,
    companyName: order.b2b.name || name,
    email: (order.customer?.email || "").toLowerCase(),
    phone: digits(order.customer?.phone || ship.phone) || "",
    gstTreatment: "registered",
    gstin,
    placeOfSupply: gstin.slice(0, 2),
    billingAddress: addrOf(bill),
    shippingAddress: addrOf(ship),
    paymentTerms: 0,
    notes: "Created from Shopify (B2B)",
  });
}

async function customerFor(orgId, order, org) {
  if (order.b2b?.gstin) return b2bCustomer(orgId, order);
  const ship = order.shippingAddress || {};
  const bill = order.billingAddress?.address1 ? order.billingAddress : ship;
  const phone = digits(order.customer?.phone || ship.phone);
  const email = (order.customer?.email || "").toLowerCase();
  let c = null;
  if (email) c = await Customer.findOne({ organization: orgId, email: new RegExp(`^${esc(email)}$`, "i") });
  if (!c && phone.length === 10) c = await Customer.findOne({ organization: orgId, phone: new RegExp(`${phone}$`) });
  const pos = ship.state || bill.state || org.state;
  const addrOf = (a) => ({ street: [a.address1, a.address2].filter(Boolean).join(", "), city: a.city || "", state: a.state || "", pincode: a.zip || "", country: a.country || "India" });
  if (c) {
    // Keep the latest addresses so the invoice shows where this order went.
    c.shippingAddress = addrOf(ship);
    if (bill.address1) c.billingAddress = addrOf(bill);
    await c.save();
    return c;
  }
  let name = (order.customer?.name || ship.name || bill.name || "Shopify customer").trim();
  if (await Customer.exists({ organization: orgId, displayName: name })) name = `${name} (${phone || email || order.name})`;
  return Customer.create({
    organization: orgId,
    customerType: ship.company ? "business" : "individual",
    displayName: name,
    companyName: ship.company || "",
    email,
    phone: phone || order.customer?.phone || "",
    gstTreatment: "consumer",
    placeOfSupply: pos,
    billingAddress: addrOf(bill),
    shippingAddress: addrOf(ship),
    paymentTerms: 0,
    notes: "Created from Shopify",
  });
}

// A replacement made by OrdexaGo: marked on the order, or carrying both tags OrdexaGo sets ("replacement" and
// "replacement-of-…"), so an order synced before it was marked is caught too.
const isReplacement = (o) => !!o?.replacement || ((o?.tags || []).some((t) => /^replacement$/i.test(t)) && (o?.tags || []).some((t) => /^replacement-of-/i.test(t)));

// GST rate of the shipping line: the store's setting (18 % by default, whatever the items' rate); -1 = the highest
// item rate.
function shippingRate(store, lineItems) {
  const set = store?.invoice?.shippingTaxRate;
  return set == null ? 18 : set < 0 ? Math.max(0, ...lineItems.map((l) => l.taxRate || 0)) : set;
}

async function invoiceOrder(ctx, order, store, { po } = {}) {
  if (order.invoice) return { skipped: true, invoiceNumber: order.invoiceNumber };
  if (order.status === "cancelled") throw new Error("Order is cancelled");
  // R2: a free replacement isn't a sale — it goes out on a zero-value delivery challan, never an invoice.
  if (isReplacement(order)) throw new Error("This is a free replacement order — it goes out on a delivery challan, not an invoice");
  const org = await Organization.findById(ctx.org);
  const lines = order.lines.filter((l) => l.quantity > 0);
  if (!lines.length) throw new Error("No items left on the order");
  const cache = new Map();
  const lineItems = [];
  // Invoicing in another company than the store's: store-specific settings (accounts, branch) don't apply there.
  const sameOrg = String(store.organization) === String(ctx.org);
  const created = [];
  for (const l of lines) {
    const { item, created: isNew } = await itemFor(ctx.org, l, store, cache);
    if (isNew) created.push(item.name);
    if (sameOrg) l.item = item._id;
    const tr = item.taxRate;
    const gross = r2(l.unitPrice * l.quantity);
    // Discounts aren't shown or accounted: the rate is the price actually charged (after discount), net of GST.
    const net = Math.max(0, r2(gross - (l.discount || 0)));
    lineItems.push({ item: String(item._id), name: item.name, description: l.variantTitle ? "" : "", hsnSac: item.hsnSac, unit: item.unit || "pcs", quantity: l.quantity, rate: r4(net / l.quantity / (1 + tr / 100)), discount: 0, taxRate: tr });
  }
  const ship = r2(order.shippingTotal || 0);
  if (ship > 0) {
    // Shipping is charged at 18 % GST whatever the items' rate (store setting; -1 = the highest item rate).
    const tr = shippingRate(store, lineItems);
    lineItems.push({ item: null, name: "Shipping charges", hsnSac: store.invoice?.shippingSac || "996812", unit: "", quantity: 1, rate: r4(ship / (1 + tr / 100)), discount: 0, taxRate: tr });
  }
  const pos = order.shippingAddress?.state || order.billingAddress?.state || org.state;
  const customer = await customerFor(ctx.org, order, org);
  // Sales ledger per line, as in Tally: by GST rate, registered or not, within the state or outside it.
  const SL = require("../storeLedgers");
  const { map: ledgers } = await SL.ledgerMap(ctx.org);
  const noLedger = ledgers.size ? SL.applyLedgers(ledgers, lineItems, { registered: !!String(customer.gstin || "").trim(), inter: !!pos && !!org.state && pos !== org.state }) : [];
  // Make OrdexaGo's total equal Shopify's: rounding paise (and anything Shopify adds that isn't itemised) go to Adjustment.
  const t = computeTotals({ lineItems, orgState: org.state, placeOfSupply: pos });
  const target = order.total || t.total;
  const adjustment = r2(target - t.total);
  const date = store.invoice?.dateFrom === "today" ? new Date() : order.orderDate;
  const iso = new Date(date.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
  const sa = order.shippingAddress || {};
  const billA = order.billingAddress?.address1 ? order.billingAddress : sa;
  const body = {
    customer: String(customer._id),
    billingAddress: { street: [billA.address1, billA.address2].filter(Boolean).join(", "), city: billA.city || "", state: billA.state || "", pincode: billA.zip || "", country: billA.country || "India" },
    shipTo: { name: sa.name || order.customer?.name || "", phone: sa.phone || order.customer?.phone || "", street: [sa.address1, sa.address2].filter(Boolean).join(", "), city: sa.city || "", state: sa.state || "", pincode: sa.zip || "", country: sa.country || "India" },
    date: iso,
    dueDate: iso,
    placeOfSupply: pos,
    lineItems,
    adjustment,
    orderNumber: order.name, // the Reference# field — the only place the order number appears
    ...(po?.number ? { poNumber: String(po.number).slice(0, 100) } : {}),
    ...(po?.date ? { poDate: po.date } : {}),
    customerNotes: org.defaultNotes || "",
    terms: org.defaultTerms || "",
    status: store.invoice?.status || "sent",
    ...(sameOrg && store.invoice?.branch ? { branch: String(store.invoice.branch) } : {}),
    ...(sameOrg && store.invoice?.warehouse ? { warehouse: String(store.invoice.warehouse) } : {}),
  };
  const { createInvoice } = require("../../routes/invoices");
  const inv = await createInvoice({ org: ctx.org, user: ctx.user }, body);
  // Money already received online (full prepaid, or the prepaid part of a partly paid order).
  let paid = 0;
  const online = Math.min(inv.total, order.paymentMode === "cod" ? 0 : order.prepaidAmount || (order.financialStatus === "PAID" ? inv.total : 0));
  if (sameOrg && store.invoice?.recordPayment && store.invoice.paymentAccount && online > 0 && inv.status !== "draft") {
    const { call } = require("../import/commit");
    await call(require("../../routes/payments"), "POST", "/", ctx, { customer: String(customer._id), date: iso, amount: online, mode: "bank_transfer", reference: `Shopify ${order.name}`, bankAccount: store.invoice.paymentAccount, allocations: [{ invoice: String(inv._id), amount: online }] });
    paid = online;
  }
  order.invoice = inv._id;
  order.invoiceNumber = inv.invoiceNumber;
  order.invoiceOrg = ctx.org;
  order.invoiceError = "";
  order.markModified("lines");
  await order.save();
  return { invoiceNumber: inv.invoiceNumber, invoiceId: inv._id, total: inv.total, adjustment, paid, itemsCreated: created, ...(noLedger.length ? { ledgerWarning: `No sales ledger for ${noLedger.join(", ")} — posted to Sales` } : {}) };
}

// Make sure every line has an OrdexaGo item (used when orders are synced, so items appear straight away).
async function ensureItems(orgId, order, store, cache) {
  let n = 0;
  for (const l of order.lines) {
    if (l.item) continue;
    const { item, created } = await itemFor(orgId, l, store, cache);
    l.item = item._id;
    if (created) n++;
  }
  order.markModified("lines");
  return n;
}

module.exports = { shippingRate, isReplacement, invoiceOrder, customerFor, ensureItems, gstinOk };
void Invoice;
