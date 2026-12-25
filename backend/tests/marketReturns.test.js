// Marketplace returns through Customer App: the scan makes a return request (stock held for QC), the QC puts stock
// back (good / damaged / missing claim), returns already back are only corrected, nothing is put back twice.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const { AppReturn, AppClaim } = require("../src/models/Integration_App");
const Line = require("../src/models/MarketStockLine");
const Item = require("../src/models/Item");
const returns = install(AppReturn);
const lines = install(Line);
const items = install(Item);
const claims = install(AppClaim);
install(require("../src/models/InventoryAdjustment"));
const MR = require("../src/utils/returns/market");

const store = new mongoose.Types.ObjectId();
const org = store;
const A = new mongoose.Types.ObjectId();
const B = new mongoose.Types.ObjectId();
items.push({ _id: A, organization: org, name: "Hexagon shelves", sku: "AFR100", trackInventory: true }, { _id: B, organization: org, name: "Stool", sku: "AFR200", trackInventory: true });

function deps() {
  const made = [];
  return {
    made,
    by: "Tester",
    adj: async (o, list, reason, warehouse) => (list.length ? (made.push({ reason, warehouse: warehouse ? String(warehouse) : "", lines: list }), { _id: new mongoose.Types.ObjectId(), number: `IA-${made.length}` }) : null),
    damagedWarehouse: async () => ({ _id: "DMG" }),
    setResults: async () => {},
    nextNum: async () => `CLM-0000${claims.length + 1}`,
    AppClaim,
  };
}

test("unknown marketplace return: staff enter the product → request waits for QC, stock held (not back yet)", async () => {
  const k = await MR.fromEntry(store, org, { source: "Urban Ladder", orderId: "ul-555", code: "AWB1", lines: [{ item: String(A), quantity: 2 }], by: "Tester" });
  assert.ok(k.record.number.startsWith("RR-"));
  assert.equal(k.record.source, "marketplace");
  assert.equal(k.record.stage, "received");
  assert.equal(k.record.market.label, "Urban Ladder");
  assert.equal(k.record.items[0].sku, "AFR100");
  const l = lines.find((x) => x.orderId === "UL-555");
  assert.equal(l.state, "qc");
  // the same order again: the open request, not a second one
  const again = await MR.fromEntry(store, org, { source: "Urban Ladder", orderId: "UL-555", lines: [{ item: String(A), quantity: 2 }], by: "Tester" });
  assert.ok(again.already);
  assert.equal(returns.filter((r) => r.market?.orderId === "UL-555").length, 1);
});

test("QC: good back to stock, damaged to damaged stock, missing → claim against the marketplace; no credit note", async () => {
  const r = returns.find((x) => x.market?.orderId === "UL-555");
  const qcl = [{ lineId: r.items[0].lineId, sku: "AFR100", title: "Hexagon shelves", good: 1, damaged: 0, missing: 1, note: "box empty" }];
  // two units: one good, one missing
  const d = deps();
  const res = {};
  const warnings = [];
  await MR.completeQc(r, qcl, res, warnings, d);
  assert.deepEqual(d.made.map((x) => [x.reason, x.lines[0].quantityAdjusted]), [["Return received (QC good)", 1]]);
  assert.equal(claims.length, 1);
  assert.equal(claims[0].courier, "Urban Ladder");
  assert.ok(warnings.some((w) => /No credit note/.test(w)));
  assert.equal(lines.find((x) => x.orderId === "UL-555").state, "back");
});

test("Amazon line from the daily upload: scan holds it for QC instead of putting it back", async () => {
  lines.push({ _id: new mongoose.Types.ObjectId(), organization: org, source: "amazon", key: "SI-1", orderId: "405-2076555-4933937", sku: "AMZ-X", item: B, name: "Stool", quantity: 1, state: "awaiting_scan" });
  const k = await MR.fromKnownLines(store, [org], ["405-2076555-4933937"], { code: "630898184096", by: "Tester" });
  assert.equal(k.record.market.label, "Amazon");
  assert.equal(k.record.items[0].sku, "AFR200");
  assert.equal(lines.find((x) => x.key === "SI-1").state, "qc");
  const again = await MR.fromKnownLines(store, [org], ["405-2076555-4933937"], { by: "Tester" });
  assert.ok(again.already);
});

test("stock already back before QC: damaged moves to damaged stock, missing comes off, good needs nothing", async () => {
  lines.push({ _id: new mongoose.Types.ObjectId(), organization: org, source: "amazon", key: "SI-2", orderId: "171-0000000-0000001", sku: "AMZ-Y", item: A, name: "Hexagon shelves", quantity: 3, state: "back", back: { how: "scan", at: new Date(), code: "X1" } });
  const b = await MR.backfill(store, [org], { days: 2, by: "Tester" });
  assert.equal(b.made.length, 1);
  const r = returns.find((x) => x.market?.orderId === "171-0000000-0000001");
  assert.ok(r.market.lines[0].stockBack);
  const d = deps();
  const res = {};
  await MR.completeQc(r, [{ lineId: r.items[0].lineId, sku: "AFR100", title: "x", good: 1, damaged: 1, missing: 1, note: "" }], res, [], d);
  assert.deepEqual(d.made.map((x) => [x.reason, x.warehouse, x.lines[0].quantityAdjusted]), [
    ["Return QC — not good (stock was already back)", "", -2],
    ["Return received (QC damaged)", "DMG", 1],
  ]);
  // backfill again: nothing new
  assert.equal((await MR.backfill(store, [org], { days: 2, by: "Tester" })).made.length, 0);
});

test("scan only records the parcel; at QC the order ID + product are entered; Bad → Claim makes a claim with photos", async () => {
  const k = await MR.recordParcel(store, org, { source: "flipkart", code: "fk-awb-9", by: "Tester" });
  assert.ok(k.record.market.needsDetails);
  assert.equal(k.record.items.length, 0);
  assert.ok((await MR.recordParcel(store, org, { source: "flipkart", code: "FK-AWB-9", by: "Tester" })).already);
  // setDetails works on a document: use a tiny stand-in with save()
  const r = { ...returns.find((x) => x.market?.code === "FK-AWB-9") };
  r.history = r.history || [];
  r.markModified = () => {};
  r.save = async () => Object.assign(returns.find((x) => String(x._id) === String(r._id)), r);
  await MR.setDetails(r, org, { orderId: "od-777", lines: [{ item: String(B), quantity: 1 }], by: "Tester" });
  assert.equal(r.items.length, 1);
  assert.equal(r.market.orderId, "OD-777");
  assert.ok(!r.market.needsDetails);
  assert.equal(lines.find((x) => x.orderId === "OD-777").state, "qc");
  const d = deps();
  const res = {};
  await MR.completeQc(r, [{ lineId: r.items[0].lineId, sku: "AFR200", title: "Stool", good: 0, damaged: 1, missing: 0, claim: true, note: "leg broken", photos: ["0123456789abcdef01234567"] }], res, [], d);
  assert.deepEqual(d.made.map((x) => [x.reason, x.warehouse]), [["Return received (QC damaged)", "DMG"]]);
  const c = claims.find((x) => x.orderName === "Flipkart OD-777");
  assert.ok(c);
  assert.equal(c.lines[0].kind, "damaged");
  assert.deepEqual(c.photos, ["0123456789abcdef01234567"]);
});
