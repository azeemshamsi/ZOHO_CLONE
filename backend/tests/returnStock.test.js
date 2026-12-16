// Returns whose credit note didn't put stock back: found, put back once with an adjustment; new returns restock
// every stock-tracked product.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const orders = install(require("../src/models/ShopifyOrder"));
const cns = install(require("../src/models/CreditNote"));
const invs = install(require("../src/models/Invoice"));
const items = install(require("../src/models/Item"));
const commit = require("../src/utils/import/commit");
const calls = [];
commit.call = async (r, m, url, ctx, body) => (calls.push({ ctx, body }), { _id: new mongoose.Types.ObjectId(), referenceNumber: `ADJ-${calls.length}` });
const RS = require("../src/utils/shopify/returnStock");
const org = new mongoose.Types.ObjectId();
const tracked = { _id: new mongoose.Types.ObjectId(), name: "Coffee table", sku: "AFR7411", trackInventory: true };
const service = { _id: new mongoose.Types.ObjectId(), name: "Fitting", trackInventory: false };
const sellerItem = { _id: new mongoose.Types.ObjectId(), name: "Seller sofa", trackInventory: true, seller: new mongoose.Types.ObjectId() };
items.push(tracked, service, sellerItem);
const inv = { _id: new mongoose.Types.ObjectId(), lineItems: [{ item: tracked._id, quantity: 1 }, { item: service._id, quantity: 1 }, { item: sellerItem._id, quantity: 1 }] };
invs.push(inv);
const cn = { _id: new mongoose.Types.ObjectId(), organization: org, number: "CN-5", status: "open", lineItems: [{ item: null, quantity: 1 }, { item: null, quantity: 1 }, { item: null, quantity: 1 }] };
cns.push(cn);
const o = { _id: new mongoose.Types.ObjectId(), organization: org, name: "#201443", status: "returned", invoice: inv._id, returnCreditNote: cn._id, returnedAt: new Date("2026-12-10T10:00:00Z") };
orders.push(o);
const restocked = { _id: new mongoose.Types.ObjectId(), organization: org, name: "#2", status: "returned", invoice: inv._id, returnCreditNote: new mongoose.Types.ObjectId() };
cns.push({ _id: restocked.returnCreditNote, organization: org, number: "CN-6", status: "open", lineItems: [{ item: tracked._id, quantity: 1 }, { item: null, quantity: 1 }, { item: null, quantity: 1 }] });
orders.push(restocked);

test("found: only stock-tracked, non-seller products the credit note left out", async () => {
  const m = await RS.missing(org);
  assert.equal(m.length, 1);
  assert.equal(m[0].order, "#201443");
  assert.equal(m[0].date, "2026-12-10");
  assert.deepEqual(m[0].lines.map((l) => [l.sku, l.quantity]), [["AFR7411", 1]]);
});

test("put back once: one adjustment dated the return day; a second click does nothing", async () => {
  const d = await RS.fix(org, [String(o._id)], { name: "Owner" });
  assert.equal(d[0].lines, 1);
  assert.equal(calls[0].body.date, "2026-12-10");
  assert.equal(calls[0].body.reason, "Sales return");
  assert.deepEqual(calls[0].body.lines, [{ item: String(tracked._id), quantityAdjusted: 1 }]);
  assert.ok(orders[0].returnRestock.adjustment);
  assert.deepEqual(await RS.fix(org, [String(o._id)], {}), []);
  assert.equal(calls.length, 1);
  assert.equal((await RS.missing(org)).length, 0);
});

test("invoiced after it came back: listed without a credit note, and fixing makes the return credit note", async () => {
  const returns = require("../src/utils/shopify/returns");
  const made = [];
  returns.creditNoteFor = async (ctx, order) => (made.push(order.name), { _id: new mongoose.Types.ObjectId(), number: "CN-77" });
  install(require("../src/models/ShopifyStore"));
  const inv2 = { _id: new mongoose.Types.ObjectId(), status: "sent", invoiceNumber: "SH-9", lineItems: [{ item: tracked._id, name: "Coffee table", quantity: 1 }] };
  invs.push(inv2);
  const late = { _id: new mongoose.Types.ObjectId(), organization: org, name: "#201443B", status: "returned", invoice: inv2._id, returnedAt: new Date("2026-12-12T10:00:00Z") };
  orders.push(late);
  const m = (await RS.missing(org)).find((x) => x.order === "#201443B");
  assert.equal(m.kind, "no_credit_note");
  const d = await RS.fix(org, [String(late._id)], {});
  assert.deepEqual(d, [{ order: "#201443B", creditNote: "CN-77" }]);
  assert.deepEqual(made, ["#201443B"]);
});
