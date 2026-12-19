// Order cancelled before dispatch with an invoice: credit note for the whole invoice (stock back), COD invoice closed.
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
commit.call = async (r, m, url, ctx, body) => {
  calls.push({ m, url, ctx, body });
  if (url === "/") return { _id: new mongoose.Types.ObjectId(), number: `CN-${calls.length}`, total: 3397, lineItems: body.lineItems };
  return {};
};
const CC = require("../src/utils/shopify/cancelCredit");
const org = new mongoose.Types.ObjectId();
const table = { _id: new mongoose.Types.ObjectId(), name: "Coffee table", trackInventory: true };
items.push(table);
const mk = (name, extra = {}) => {
  const inv = { _id: new mongoose.Types.ObjectId(), organization: org, invoiceNumber: `SH/${name}`, customer: new mongoose.Types.ObjectId(), status: "sent", balance: 3397, lineItems: [{ item: table._id, name: "Coffee table", quantity: 1, rate: 2999, taxRate: 18 }] };
  invs.push(inv);
  const o = { _id: new mongoose.Types.ObjectId(), organization: org, name, status: "cancelled", invoice: inv._id, invoiceNumber: inv.invoiceNumber, cancelledAt: new Date("2026-12-19T09:00:00Z"), shipment: { awb: "123", trackStatus: "pickup_scheduled" }, ...extra };
  orders.push(o);
  return { o, inv };
};

test("sweep: credit note with the stock line, applied to the COD invoice; never twice", async () => {
  const { o, inv } = mk("#202515");
  assert.equal(await CC.sweep(org), 1);
  const made = calls.find((c) => c.url === "/");
  assert.equal(made.body.reason, "Order cancelled");
  assert.equal(String(made.body.lineItems[0].item), String(table._id), "stock back");
  const ap = calls.find((c) => c.url.endsWith("/apply"));
  assert.deepEqual(ap.body.allocations, [{ invoice: String(inv._id), amount: 3397 }]);
  assert.ok(orders.find((x) => x.name === "#202515").cancelCreditNote.number);
  const n = calls.length;
  assert.equal(await CC.sweep(org), 0);
  assert.equal(calls.length, n);
});

test("skipped: older cancellations (button only), parcel already with the courier, invoice already credited by hand", async () => {
  mk("#1", { cancelledAt: new Date("2026-12-01T09:00:00Z") });
  mk("#2", { shipment: { awb: "9", trackStatus: "in_transit" } });
  const { inv } = mk("#3");
  cns.push({ _id: new mongoose.Types.ObjectId(), organization: org, invoice: inv._id, number: "CN-HAND", status: "open" });
  const n = calls.length;
  await CC.sweep(org);
  assert.equal(calls.length, n, "nothing made");
  assert.equal(orders.find((x) => x.name === "#3").cancelCreditNote.number, "CN-HAND", "hand-made one linked");
  const old = orders.find((x) => x.name === "#1");
  const r = await CC.creditForCancelled(old, { force: true });
  assert.ok(r.creditNote, "button makes it for an older one");
  await assert.rejects(CC.creditForCancelled(orders.find((x) => x.name === "#2"), { force: true }), /with the courier/);
});
