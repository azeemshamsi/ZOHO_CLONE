// Flipkart orders invoiced when they leave (no database: model calls are stubbed).
const test = require("node:test");
const assert = require("node:assert");
const { Types } = require("mongoose");

const B = "../src/";
const ShopifyOrder = require(B + "models/ShopifyOrder");
const ShopifyStore = require(B + "models/ShopifyStore");
const Item = require(B + "models/Item");
const Customer = require(B + "models/Customer");
const Organization = require(B + "models/Organization");
const Account = require(B + "models/Account");
const Invoice = require(B + "models/Invoice");

const oid = () => new Types.ObjectId();
const lean = (v) => ({ lean: async () => v, then: (r, j) => Promise.resolve(v).then(r, j) });
const ORG = oid();
const I1 = oid();
const ITEMS = [{ _id: I1, sku: "AFR3930", name: "TV Unit", hsnSac: "9403", taxRate: 18, unit: "pcs", flipkartSkus: [] }];
Item.find = () => lean(ITEMS);
Item.findById = async (id) => ITEMS.find((i) => String(i._id) === String(id)) || null;
const SRE = { _id: oid(), displayName: "Flipkart SRE" };
Customer.find = () => lean([SRE, { _id: oid(), displayName: "Someone" }]);
Customer.findById = async (id) => (String(id) === String(SRE._id) ? SRE : null);
Organization.findById = async () => ({ _id: ORG, state: "09", gstin: "09ADVFS0745G1ZL" });
Account.findOne = async () => ({ _id: "fk-sales" });
ShopifyStore.findOne = () => lean(null);
ShopifyOrder.updateOne = async () => ({});
// the company's invoices so far: the Flipkart party uses INV0007 (own series) — next is INV0008
Invoice.find = () => lean([{ invoiceNumber: "INV0007", customer: SRE._id }, { invoiceNumber: "INV-26-27/500", customer: oid() }]);
const AI = require(B + "utils/import/amazonImport");
let master = null; // the company's "Online Sale" master (none by default)
AI.onlineMaster = async () => master;
AI.ledgerBook = async () => new Map();
AI.onlineLedgers = async (org, lines, { local }) => {
  if (!master) return null;
  for (const l of lines) l.account = `online:${local ? "local" : "outstate"}:${l.taxRate}`;
  return lines[0]?.account || "";
};
const SL = require(B + "utils/storeLedgers");
SL.ledgerMap = async () => ({ map: new Map(), ambiguous: [], accounts: [] });
const MS = require(B + "utils/marketStock");
let handled = new Set();
MS.handledLines = async () => ({ has: (k) => handled.has(k), size: handled.size });
const made = [];
require(B + "routes/invoices").createInvoice = async (ctx, body) => {
  const { computeTotals } = require(B + "utils/gst");
  const t = computeTotals({ lineItems: body.lineItems, orgState: "09", placeOfSupply: body.placeOfSupply, adjustment: body.adjustment });
  const inv = { _id: oid(), invoiceNumber: body.invoiceNumber, total: t.total, body, ctx };
  made.push(inv);
  return inv;
};

const FI = require(B + "utils/flipkart/invoice");
const acc = { _id: oid(), organization: ORG, invoiceOrders: true, invoiceFrom: new Date("2026-12-22T00:00:00+05:30"), skuMap: { AFR3930A: "AFR3930" } };
const orderOf = (over = {}) => {
  const o = new ShopifyOrder({
    organization: ORG, channel: "flipkart", shopifyId: "flipkart:S1", name: "OD1", status: "shipped", orderDate: new Date("2026-12-22T10:00:00+05:30"),
    lines: [{ lineId: "OI1", title: "TV Unit", sku: "AFR3930A", quantity: 1, unitPrice: 5900, total: 5900 }],
    shippingTotal: 0, total: 5900, shippingAddress: { city: "Pune", state: "27", zip: "411001" },
    flipkart: { account: acc._id, shipmentId: "S1", items: [{ orderItemId: "OI1", orderId: "OD1", sku: "AFR3930A" }] },
    ...over,
  });
  o.save = async function () { return this; };
  return o;
};

test("due: only when on, shipped / delivered, placed from the start date, not yet invoiced", () => {
  assert.equal(FI.due(acc, orderOf()), true);
  assert.equal(FI.due(acc, orderOf({ status: "ready_to_ship" })), false);
  assert.equal(FI.due(acc, orderOf({ orderDate: new Date("2026-12-20") })), false);
  assert.equal(FI.due({ ...acc, invoiceOrders: false }, orderOf()), false);
  assert.equal(FI.due(acc, orderOf({ invoice: oid() })), false);
});

test("invoice: own INV series on the Flipkart SRE party, linked SKU's product (stock out), total = Flipkart's", async () => {
  const o = orderOf();
  const r = await FI.invoiceFlipkartOrder(o, acc);
  const inv = made.at(-1);
  assert.equal(r.invoiceNumber, "INV0008");
  assert.equal(inv.body.customer, String(SRE._id));
  assert.equal(inv.body.lineItems[0].item, String(I1));
  assert.equal(inv.body.lineItems[0].taxRate, 18);
  assert.equal(inv.total, 5900);
  assert.equal(inv.body.placeOfSupply, "27");
  assert.equal(String(o.invoice), String(inv._id));
  assert.equal(String(o.invoiceOrg), String(ORG));
});

test("a line the daily stock upload already took out is money-only", async () => {
  handled = new Set([MS.lineKey("OD1", "AFR3930A")]);
  await FI.invoiceFlipkartOrder(orderOf(), acc);
  const inv = made.at(-1);
  assert.equal(inv.body.lineItems[0].item, null);
  assert.match(inv.body.lineItems[0].description, /stock via daily upload/);
  handled = new Set();
});

test("Online Sale master: each line to its Online Sale ledger by place and rate (as the Flipkart import posts)", async () => {
  master = { name: "Online Sale", members: [] };
  made.length = 0;
  handled = new Set();
  await FI.invoiceFlipkartOrder(orderOf({ shopifyId: "flipkart:S9", name: "OD9" }), acc);
  const inv = made.at(-1);
  assert.deepEqual(inv.body.lineItems.map((l) => l.account), ["online:outstate:18"]);
  assert.equal(inv.body.ledger, "online:outstate:18");
  master = null;
});
