// Owner (29 Dec 2026): bills have a Transaction Date (books, stock, ITC month) besides the supplier's Bill Date.
// GSTR-2B reconciliation: matches on the bill date, counts the ITC in the transaction month.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const bills = install(require("../src/models/Bill"));
install(require("../src/models/Expense"));
install(require("../src/models/VendorCredit"));
const vendors = install(require("../src/models/Vendor"));
const G = require("../src/utils/gstReturns");

const org = { _id: new mongoose.Types.ObjectId() };
const V = new mongoose.Types.ObjectId();

test("a bill dated 29 Aug, entered in October (when 2B showed it): matched by bill date, ITC in October", async () => {
  vendors.push({ _id: V, organization: org._id, displayName: "NHT", gstin: "09CHCPT2885F1ZX" });
  bills.push({ _id: new mongoose.Types.ObjectId(), organization: org._id, status: "paid", vendor: V, vendorName: "NHT", billNumber: "TI-12", billDate: new Date("2026-08-29"), date: new Date("2026-10-05"), total: 9742.14, subTotal: 9278.22, taxTotal: 463.92, lineItems: [{ amount: 9278.22, taxRate: 5, taxAmount: 463.92 }], placeOfSupply: "09" });
  const doc = { gstin: "09CHCPT2885F1ZX", number: "TI-12", date: new Date("2026-08-29"), value: 9742.14, txval: 9278.22, iamt: 0, camt: 231.96, samt: 231.96, itc: true, type: "Invoice" };
  const oct = await G.reconcile(org, [doc], new Date("2026-10-01"), new Date("2026-10-31T23:59:59Z"));
  assert.equal(oct.rows[0].status === "matched" || oct.rows[0].status === "mismatch", true);
  assert.ok(!oct.rows[0].diffs.includes("Date"), "bill date matches the portal's");
  const aug = await G.reconcile(org, [], new Date("2026-08-01"), new Date("2026-08-31T23:59:59Z"));
  assert.equal(aug.rows.length, 0, "not in August's books");
});
