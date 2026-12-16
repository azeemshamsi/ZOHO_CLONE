// Daily Amazon stock: our own premises (MFN, Seller Flex KNSF) out once per line; Amazon FCs and other GSTINs skipped;
// refund within 24 h back at once, later refund waits for the scan; scan / re-upload never puts stock back twice;
// the month-end import knows which lines are handled.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const Line = require("../src/models/MarketStockLine");
const Item = require("../src/models/Item");
const Organization = require("../src/models/Organization");

const lines = install(Line);
const items = install(Item);
const orgs = install(Organization);
const realCreate = Line.create;
Line.create = async (d) => {
  if (lines.some((l) => String(l.organization) === String(d.organization) && l.key === d.key)) throw Object.assign(new Error("dup"), { code: 11000 });
  return realCreate(d);
};
const adjustments = [];
require("../src/utils/import/commit").call = async (router, method, url, ctx, body) => {
  const a = { _id: new mongoose.Types.ObjectId(), number: `IA-${adjustments.length + 1}`, ...body, org: String(ctx.org) };
  adjustments.push(a);
  return a;
};
const MS = require("../src/utils/marketStock");

const org = new mongoose.Types.ObjectId();
orgs.push({ _id: org, gstin: "09ADVFS0745G1ZL" });
const A = new mongoose.Types.ObjectId();
const B = new mongoose.Types.ObjectId();
items.push({ _id: A, organization: org, sku: "AFR1449A", name: "Table A", trackInventory: true }, { _id: B, organization: org, sku: "AFR9591", name: "Stool", trackInventory: true });

const H = ["Seller Gstin", "Invoice Number", "Invoice Date", "Transaction Type", "Order Id", "Shipment Id", "Shipment Date", "Order Date", "Shipment Item Id", "Quantity", "Item Description", "Sku", "Warehouse Id", "Fulfillment Channel", "Credit Note No", "Credit Note Date"];
const csv = (rows) => [H.join(","), ...rows.map((r) => H.map((h) => `"${r[h] ?? ""}"`).join(","))].join("\n");
const G = "09ADVFS0745G1ZL";
const file = (rows) => [{ name: "GST_MTR_B2C_CUSTOM.csv", data: Buffer.from(csv(rows)) }];
const day1 = [
  { "Seller Gstin": G, "Invoice Number": "KNSF-1", "Transaction Type": "Shipment", "Order Id": "406-1111111-0000001", "Shipment Date": "16/12/26 13:09", "Shipment Item Id": "S1", Quantity: 1, Sku: "AFR1449  A", "Warehouse Id": "KNSF", "Fulfillment Channel": "AFN" },
  { "Seller Gstin": G, "Invoice Number": "KNSF-2", "Transaction Type": "Shipment", "Order Id": "406-1111111-0000002", "Shipment Date": "16/12/26 13:09", "Shipment Item Id": "S2", Quantity: 2, Sku: "AFR1449A", "Warehouse Id": "KNSF", "Fulfillment Channel": "AFN" },
  { "Seller Gstin": G, "Invoice Number": "IN-1305", "Transaction Type": "FreeReplacement", "Order Id": "402-0117970-1077950", "Shipment Date": "16/12/26 13:07", "Shipment Item Id": "S3", Quantity: 1, Sku: "AFR9591", "Fulfillment Channel": "MFN" },
  { "Seller Gstin": "06ADVFS0745G1ZR", "Invoice Number": "DEL4-22", "Transaction Type": "Shipment", "Order Id": "171-2624529-7442745", "Shipment Date": "16/12/26 02:02", "Shipment Item Id": "S4", Quantity: 1, Sku: "AFR1449A", "Warehouse Id": "DEL4", "Fulfillment Channel": "AFN" },
  { "Seller Gstin": G, "Invoice Number": "X-1", "Transaction Type": "Shipment", "Order Id": "406-1111111-0000005", "Shipment Date": "16/12/26 10:00", "Shipment Item Id": "S5", Quantity: 1, Sku: "AFR1449A", "Warehouse Id": "DED3", "Fulfillment Channel": "AFN" },
  { "Seller Gstin": G, "Invoice Number": "KNSF-6", "Transaction Type": "Shipment", "Order Id": "406-1111111-0000006", "Shipment Date": "16/12/26 11:00", "Shipment Item Id": "S6", Quantity: 1, Sku: "NEWSKU", "Warehouse Id": "KNSF", "Fulfillment Channel": "AFN" },
  { "Seller Gstin": G, "Transaction Type": "Cancel", "Order Id": "171-9083500-8214736", "Shipment Item Id": "S9", Quantity: 1, Sku: "AFR6034" },
];
const ctx = { org, user: { name: "Azeem" } };

test("dates: Amazon's daily dd/mm/yy (India time) and ISO", () => {
  assert.equal(MS.dateOf("16/12/26 13:07").toISOString(), "2026-12-16T07:37:00.000Z");
  assert.equal(MS.dateOf("2026-12-16 13:07:00").toISOString(), "2026-12-16T07:37:00.000Z");
  assert.deepEqual(MS.orderIdsIn(["ATS123", "40814245727127528"]), ["408-1424572-7127528"]);
});

test("day 1: own premises out once (spaces in SKU ignored), Amazon FC / other GSTIN skipped, unknown SKU waits", async () => {
  const p = await MS.preview(org, file(day1));
  assert.deepEqual(p.stockOut, { lines: 3, quantity: 4 });
  assert.equal(p.noProduct, 1);
  assert.equal(p.skipped.otherGstin["06ADVFS0745G1ZR"], 1);
  assert.equal(p.skipped.amazonWarehouse.DED3, 1);
  assert.equal(p.skipped.cancelNotCounted, 1);
  const r = await MS.apply(ctx, p.planId);
  assert.equal(r.out, 3);
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].reason, "Amazon orders");
  assert.equal(adjustments[0].date, "2026-12-16");
  assert.deepEqual(adjustments[0].lines.sort((a, b) => a.quantityAdjusted - b.quantityAdjusted), [{ item: String(A), quantityAdjusted: -3 }, { item: String(B), quantityAdjusted: -1 }]);
  // same file again: nothing more
  const again = await MS.preview(org, file(day1));
  assert.equal(again.stockOut.lines, 0);
  assert.equal(again.skipped.already, 4);
  await MS.apply(ctx, again.planId);
  assert.equal(adjustments.length, 1);
});

test("refunds: within 24 h back at once; later waits for the scan; scan puts back once", async () => {
  const day2 = [
    { "Seller Gstin": G, "Transaction Type": "Refund", "Order Id": "406-1111111-0000001", "Shipment Item Id": "S1", Quantity: 1, Sku: "AFR1449  A", "Credit Note No": "KNSF-C-1", "Credit Note Date": "16/12/26 20:00" },
    { "Seller Gstin": G, "Transaction Type": "Refund", "Order Id": "406-1111111-0000002", "Shipment Item Id": "S2", Quantity: 2, Sku: "AFR1449A", "Credit Note No": "KNSF-C-2", "Credit Note Date": "19/12/26 10:00" },
  ];
  const p = await MS.preview(org, file(day2));
  assert.equal(p.backNow.lines, 1);
  assert.equal(p.waitForScan.lines, 1);
  await MS.apply(ctx, p.planId);
  const quick = adjustments.at(-1);
  assert.equal(quick.reason, "Sales return");
  assert.deepEqual(quick.lines, [{ item: String(A), quantityAdjusted: 1 }]);
  assert.equal(lines.find((l) => l.key === "S2").state, "awaiting_scan");
  // the same refund file again: nothing
  const n = adjustments.length;
  await MS.apply(ctx, (await MS.preview(org, file(day2))).planId);
  assert.equal(adjustments.length, n);
  // the parcel scanned (order ID typed): back once; scanned again: already
  const s = await MS.backOnScan([org], ["ATS9", "406-1111111-0000002"], ctx.user);
  assert.deepEqual(s.done.map((x) => x.quantity), [2]);
  assert.deepEqual(adjustments.at(-1).lines, [{ item: String(A), quantityAdjusted: 2 }]);
  const s2 = await MS.backOnScan([org], ["406-1111111-0000002"], ctx.user);
  assert.equal(s2.done.length, 0);
  assert.equal(s2.already, true);
  assert.equal(adjustments.length, n + 1);
  // a quick-refunded order scanned later: nothing more
  assert.equal((await MS.backOnScan([org], ["406-1111111-0000001"], ctx.user)).done.length, 0);
});

test("SKU linked later: the next upload takes it out; month-end import sees handled lines", async () => {
  items.push({ _id: new mongoose.Types.ObjectId(), organization: org, sku: "NEWSKU", name: "New", trackInventory: true });
  const p = await MS.preview(org, file(day1));
  assert.equal(p.stockOut.lines, 1);
  await MS.apply(ctx, p.planId);
  const h = await MS.handledLines(org, ["406-1111111-0000001", "406-1111111-0000006", "402-0117970-1077950", "171-2624529-7442745"]);
  assert.ok(h.has(MS.lineKey("406-1111111-0000001", "AFR1449 A")));
  assert.ok(h.has(MS.lineKey("406-1111111-0000006", "NEWSKU")));
  assert.ok(!h.has(MS.lineKey("171-2624529-7442745", "AFR1449A")));
});

test("Received by hand: once", async () => {
  const fresh = [{ "Seller Gstin": G, "Transaction Type": "Shipment", "Order Id": "406-1111111-0000009", "Shipment Date": "01/12/26 10:00", "Shipment Item Id": "S10", Quantity: 1, Sku: "AFR9591", "Fulfillment Channel": "MFN" }, { "Seller Gstin": G, "Transaction Type": "Refund", "Order Id": "406-1111111-0000009", "Shipment Item Id": "S10", Quantity: 1, Sku: "AFR9591", "Credit Note Date": "10/12/26 10:00" }];
  await MS.apply(ctx, (await MS.preview(org, file(fresh))).planId);
  const l = lines.find((x) => x.key === "S10");
  assert.equal(l.state, "awaiting_scan");
  await MS.receive(org, l._id, ctx.user);
  await assert.rejects(MS.receive(org, l._id, ctx.user));
});
