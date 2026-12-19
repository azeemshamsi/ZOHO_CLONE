// Go-live: existing returns get a return record (finished → completed history, in progress → accepted); dry run
// saves nothing; a second run makes no doubles; nothing touches credit notes or stock.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const { AppReturn, AppPolicy } = require("../src/models/Integration_App");
const ShopifyOrder = require("../src/models/ShopifyOrder");
const CreditNote = require("../src/models/CreditNote");

const returns = install(AppReturn);
const orders = install(ShopifyOrder);
install(AppPolicy);
AppReturn.collection.updateOne = async (q, u) => AppReturn.updateOne(q, u);
CreditNote.create = async () => assert.fail("no credit note may be made");
const { moveExisting } = require("../src/utils/returns/moveExisting");
const org = new mongoose.Types.ObjectId();
const line = (sku, q) => ({ lineId: `L-${sku}`, sku, title: sku, quantity: q, price: 1000, discount: 0 });
orders.push(
  { _id: new mongoose.Types.ObjectId(), organization: org, name: "#5001", status: "returned", lines: [line("A1", 1)], returnCreditNote: new mongoose.Types.ObjectId(), returnSync: { creditNoteNumber: "CN-77", was: "delivered" }, returnedAt: new Date() },
  { _id: new mongoose.Types.ObjectId(), organization: org, name: "#5002", status: "returned", lines: [line("B1", 2)], returnSync: { was: "rto" }, returnedAt: new Date() },
  { _id: new mongoose.Types.ObjectId(), organization: org, name: "#5003", status: "return_created", lines: [line("C1", 1)], reverse: { awb: "RV1", courierName: "Delhivery" } },
  { _id: new mongoose.Types.ObjectId(), organization: org, name: "#5004", status: "delivered", lines: [line("D1", 1)] }
);

test("dry run: counts and a sample, nothing saved", async () => {
  const r = await moveExisting(org, { commit: false });
  assert.deepEqual([r.finished, r.inProgress, r.made, returns.length], [2, 1, 0, 0]);
  assert.equal(r.sample.find((x) => x.order === "#5002").as, "RTO, completed");
  assert.equal(r.sample.find((x) => x.order === "#5003").pickup, "Delhivery RV1");
});

test("move: completed history (credit note recorded as done), in progress accepted; a second run adds nothing", async () => {
  const r = await moveExisting(org, { commit: true });
  assert.equal(r.made, 3);
  const by = (n) => returns.find((x) => x.orderName === n);
  assert.equal(by("#5001").stage, "completed");
  assert.equal(by("#5001").credit.number, "CN-77");
  assert.equal(by("#5001").imported.from, "ordexago_before_qc");
  assert.equal(by("#5002").source, "rto");
  assert.equal(by("#5003").stage, "accepted");
  assert.equal(by("#5003").pickup, undefined, "the reverse pickup stays on the order, so the scan works as now");
  assert.equal(by("#5004"), undefined);
  const again = await moveExisting(org, { commit: true });
  assert.deepEqual([again.made, again.skipped, returns.length], [0, 3, 3]);
});
