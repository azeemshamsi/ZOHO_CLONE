/**
 * Invoice a Flipkart order when it leaves (Flipkart marks it shipped, or our own courier picks it up), in the company
 * that owns the Flipkart account and in that company's own INV series (as the monthly Flipkart import numbers them).
 * Flipkart amounts are GST inclusive: rates come out of the price, shipping is a line at the order's highest rate, and
 * paise left over go to Adjustment so the total equals Flipkart's. Party: "Flipkart SRE" when the company has it, else
 * "Flipkart B2C" (same as the import). Lines whose stock the daily stock upload already took out are money-only.
 * The month-end import skips these orders (and their return credit notes), so nothing is booked twice.
 */
const Customer = require("../../models/Customer");
const Organization = require("../../models/Organization");
const Invoice = require("../../models/Invoice");
const Item = require("../../models/Item");
const ShopifyStore = require("../../models/ShopifyStore");
const { itemFor } = require("../shopify/catalog");
const { computeTotals } = require("../gst");

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const r4 = (n) => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
const isoIst = (d) => new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
const PARTY = /^flipkart[\s_-]*sre$/i;

async function partyOf(org) {
  const p = (await Customer.find({ organization: org }, { displayName: 1 }).lean()).find((c) => PARTY.test(String(c.displayName || "").trim()));
  if (p) return Customer.findById(p._id);
  let c = await Customer.findOne({ organization: org, displayName: "Flipkart B2C" });
  if (!c) c = await Customer.create({ organization: org, displayName: "Flipkart B2C", companyName: "Flipkart B2C customers", customerType: "individual", gstTreatment: "consumer", notes: "Flipkart sales to consumers" });
  return c;
}

// The company's next own-series number for the Flipkart party (INV…, shared with the monthly import and Pepperfry).
async function nextOwnNumber(org, partyId) {
  const s = await require("../import/amazonImport").seriesFor(org, partyId);
  const used = new Set((await Invoice.find({ organization: org }, { invoiceNumber: 1 }).lean()).map((x) => x.invoiceNumber));
  let n = s.next;
  let no;
  do no = `${s.prefix}${String(n++).padStart(s.width, "0")}`;
  while (used.has(no));
  return no;
}

// Should this order be invoiced now? Invoicing on, left (shipped / delivered), from the start date, not yet invoiced.
function due(acc, order) {
  if (!acc?.invoiceOrders || acc.inventoryOnly || order.invoice || order.channel !== "flipkart") return false;
  if (!["shipped", "delivered"].includes(order.status)) return false;
  const from = acc.invoiceFrom ? new Date(acc.invoiceFrom) : null;
  const when = order.orderDate || order.createdAt;
  return !from || (when && new Date(when) >= from);
}

async function invoiceFlipkartOrder(order, acc, { user } = {}) {
  if (order.invoice) return { skipped: true, invoiceNumber: order.invoiceNumber };
  if (order.status === "cancelled") throw new Error("Order is cancelled");
  const orgId = acc.organization;
  const org = await Organization.findById(orgId);
  const lines = order.lines.filter((l) => l.quantity > 0);
  if (!lines.length) throw new Error("No items left on the order");
  const store = (await ShopifyStore.findOne({ organization: order.organization })) || { fallbackTaxRate: 18, invoice: { trackInventory: true } };
  const sameOrg = String(order.organization) === String(orgId);
  const match = require("../import/amazonImport").skuMatcher(await Item.find({ organization: orgId }, { sku: 1, amazonSkus: 1, flipkartSkus: 1, name: 1 }).lean());
  const map = acc.skuMap || {};
  // Stock the daily upload already took out for this order: those lines are money-only here.
  const MS = require("../marketStock");
  const orderIds = [...new Set([order.name, ...(order.flipkart?.items || []).map((i) => i.orderId)].filter(Boolean))];
  const daily = await MS.handledLines(orgId, orderIds, "flipkart");
  const orderIdOf = (l) => (order.flipkart?.items || []).find((i) => String(i.orderItemId) === String(l.lineId))?.orderId || order.name;
  const cache = new Map();
  const created = [];
  const lineItems = [];
  for (const l of lines) {
    const hit = l.sku ? match(l.sku) || match(map[l.sku]) : null;
    let item = hit ? await Item.findById(hit._id) : null;
    if (!item) {
      const r = await itemFor(orgId, { ...l, sku: map[l.sku] || l.sku }, store, cache);
      item = r.item;
      if (r.created) created.push(item.name);
    }
    if (sameOrg) l.item = item._id;
    const viaDaily = daily.has?.(MS.lineKey(orderIdOf(l), l.sku));
    const tr = item.taxRate;
    const net = Math.max(0, r2(l.unitPrice * l.quantity - (l.discount || 0)));
    lineItems.push({
      item: viaDaily ? null : String(item._id),
      name: item.name,
      description: [l.sku ? `SKU ${l.sku}` : "", `Flipkart order ${orderIdOf(l)}`, viaDaily ? "stock via daily upload" : ""].filter(Boolean).join(" · "),
      hsnSac: item.hsnSac || l.hsn || "",
      unit: item.unit || "pcs",
      quantity: l.quantity,
      rate: r4(net / l.quantity / (1 + tr / 100)),
      discount: 0,
      taxRate: tr,
    });
  }
  const ship = r2(order.shippingTotal || 0);
  if (ship > 0) {
    const tr = Math.max(...lineItems.map((l) => l.taxRate));
    lineItems.push({ item: null, name: "Shipping charges", hsnSac: "996812", unit: "", quantity: 1, rate: r4(ship / (1 + tr / 100)), discount: 0, taxRate: tr });
  }
  const sa = order.shippingAddress || {};
  const pos = sa.state || org.state;
  const customer = await partyOf(orgId);
  // Sales ledgers, as the Flipkart / Amazon imports post (owner, 26 Dec 2026):
  //   a ledger chosen in Flipkart → Books: every line to it;
  //   else the company's "Online Sale" ledgers by type and rate ("Outstate B2C @ 5%"…, Tally's names first);
  //   else the Store's sales ledgers by rate, else "Flipkart Sales".
  const AI = require("../import/amazonImport");
  const local = !pos || !org.state || pos === org.state;
  let noLedger = [];
  let lineLedger = "";
  const master = acc.ledger ? null : await AI.onlineMaster(orgId);
  if (acc.ledger) for (const l of lineItems) l.account = acc.ledger;
  else if (master) {
    const book = await AI.ledgerBook(orgId, master);
    for (const l of lineItems) l.account = await AI.resolveLedger(orgId, master, book, local, false, l.taxRate, AI.SRC.flipkart);
    lineLedger = lineItems[0]?.account || "";
  } else {
    const SL = require("../storeLedgers");
    const { map: ledgers } = await SL.ledgerMap(orgId);
    noLedger = ledgers.size ? SL.applyLedgers(ledgers, lineItems, { registered: false, inter: !local }) : [];
  }
  const t = computeTotals({ lineItems, orgState: org.state, placeOfSupply: pos });
  const adjustment = r2((order.total || t.total) - t.total);
  const iso = isoIst(new Date());
  const big = (order.total || t.total) >= 50000; // Rule 46: buyer's name and address from ₹50,000
  const ctx = { org: orgId, user: user || null };
  const body = {
    customer: String(customer._id),
    invoiceNumber: await nextOwnNumber(orgId, customer._id),
    shipTo: big
      ? { name: sa.name || order.customer?.name || "", phone: "", street: [sa.address1, sa.address2].filter(Boolean).join(", "), city: sa.city || "", state: sa.state || "", pincode: sa.zip || "", country: "India" }
      : { name: "", phone: "", street: "", city: sa.city || "", state: sa.state || "", pincode: sa.zip || "", country: "India" },
    date: iso,
    dueDate: iso,
    placeOfSupply: pos,
    lineItems,
    adjustment,
    ledger: acc.ledger || lineLedger || (await AI.salesLedger(orgId, "", { ledger: "Flipkart Sales", label: "Flipkart", report: "Flipkart orders" })),
    orderNumber: order.name,
    customerNotes: `Flipkart order${orderIds.length > 1 ? "s" : ""} ${orderIds.join(", ")}${order.paymentMode === "cod" ? " · Cash on delivery" : ""}`,
    terms: org.defaultTerms || "",
    status: "sent",
  };
  const { createInvoice } = require("../../routes/invoices");
  const inv = await createInvoice(ctx, body);
  order.invoice = inv._id;
  order.invoiceNumber = inv.invoiceNumber;
  order.invoiceOrg = orgId;
  order.invoiceError = "";
  order.markModified("lines");
  await order.save();
  return { invoiceNumber: inv.invoiceNumber, invoiceId: inv._id, total: inv.total, adjustment, itemsCreated: created, ...(noLedger.length ? { ledgerWarning: `No sales ledger for ${noLedger.join(", ")} — posted to Flipkart Sales` } : {}) };
}

// After a sync / tracking update: invoice the order if it's due; problems are kept on the order, never thrown.
async function invoiceIfDue(order, acc = null) {
  if (order.channel !== "flipkart" || order.invoice) return null;
  const FlipkartAccount = require("../../models/FlipkartAccount");
  acc = acc || (order.flipkart?.account ? await FlipkartAccount.findById(order.flipkart.account) : null);
  if (!due(acc, order)) return null;
  try {
    return await invoiceFlipkartOrder(order, acc);
  } catch (e) {
    console.error(`[flipkart] invoice ${order.name}: ${e.message}`);
    await require("../../models/ShopifyOrder").updateOne({ _id: order._id }, { $set: { invoiceError: e.message.slice(0, 300) } });
    return { error: e.message };
  }
}

module.exports = { invoiceFlipkartOrder, invoiceIfDue, due, partyOf };
