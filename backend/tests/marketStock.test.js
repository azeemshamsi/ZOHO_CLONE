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
const ShopifyOrder = require("../src/models/ShopifyOrder");
install(ShopifyOrder);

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
// The Amazon import (sales invoices / credit notes from the same file), faked: it "makes" the invoice of every line
// being counted now and the credit note of every line just refunded, once each.
const AI = require("../src/utils/import/amazonImport");
const imp = { runs: [], made: new Set() };
AI.preview = async () => ({ planId: "imp", toCreate: 1, alreadyImported: 0, fromOrders: 0, conflicts: [], b2cInvoices: { count: 1 }, b2bInvoices: { count: 0 }, creditNotes: { count: 0 }, newBuyers: [], month: "2026-12" });
AI.runNow = async (ctx, planId, daily) => {
  imp.runs.push(daily);
  const made = [];
  for (const l of lines) {
    if ((l.state === "pending" || (["back", "awaiting_scan"].includes(l.state) && !l.out?.number)) && l.invoiceNumber && !imp.made.has(l.invoiceNumber)) made.push({ kind: "invoice", number: l.invoiceNumber });
    if (["back", "awaiting_scan"].includes(l.state) && l.refund?.creditNote && !imp.made.has(l.refund.creditNote)) made.push({ kind: "creditNote", number: l.refund.creditNote });
  }
  for (const m of made) imp.made.add(m.number);
  return { made, errors: [], warnings: [], created: { invoices: made.filter((m) => m.kind === "invoice").length, creditNotes: made.filter((m) => m.kind === "creditNote").length } };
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
  assert.equal(p.skipped.marketWarehouse.DED3, 1);
  assert.equal(p.skipped.cancelNotCounted, 1);
  const r = await MS.apply(ctx, p.planId);
  assert.equal(r.out, 3);
  // KNSF-1 / KNSF-2 go out on their Amazon invoices (the product is on the invoice); the free replacement (no
  // invoice) on an adjustment
  assert.equal(r.outByInvoice, 2);
  assert.deepEqual([...imp.runs.at(-1).invoiceCarry].sort(), [MS.lineKey("406-1111111-0000001", "AFR1449A"), MS.lineKey("406-1111111-0000002", "AFR1449A")]);
  assert.equal(lines.find((l) => l.key === "S1").out.number, "KNSF-1");
  assert.equal(lines.find((l) => l.key === "S1").state, "out");
  assert.equal(adjustments.length, 1);
  assert.equal(adjustments[0].reason, "Amazon free replacements");
  assert.match(adjustments[0].reference, /IN-1305/);
  assert.equal(adjustments[0].date, "2026-12-16");
  assert.deepEqual(adjustments[0].lines, [{ item: String(B), quantityAdjusted: -1 }]);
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
  const before = adjustments.length;
  const r = await MS.apply(ctx, p.planId);
  // refund within 24 h: back on its credit note (the product is on it); later refund: credit note money-only
  assert.equal(r.backByCreditNote, 1);
  assert.equal(adjustments.length, before);
  assert.deepEqual([...imp.runs.at(-1).cnCarry], [MS.lineKey("406-1111111-0000001", "AFR1449A")]);
  assert.equal(lines.find((l) => l.key === "S1").back.number, "KNSF-C-1");
  assert.equal(lines.find((l) => l.key === "S2").state, "awaiting_scan");
  // the same refund file again: nothing
  const n = adjustments.length;
  await MS.apply(ctx, (await MS.preview(org, file(day2))).planId);
  assert.equal(adjustments.length, n);
  // the parcel scanned (order ID typed): back once; scanned again: already
  const s = await MS.backOnScan([org], ["ATS9", "406-1111111-0000002"], ctx.user);
  assert.deepEqual(s.done.map((x) => x.quantity), [2]);
  assert.deepEqual(adjustments.at(-1).lines, [{ item: String(A), quantityAdjusted: 2 }]);
  assert.match(adjustments.at(-1).reference, /parcel scanned · credit note KNSF-C-2/);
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

test("Flipkart Orders report: dispatched non-FBF out once; FBF and not-yet-dispatched skipped; return after 24 h waits for the OD scan", async () => {
  const XLSX = require("xlsx");
  const H = ["order_item_id", "order_id", "fulfilment_source", "fulfilment_type", "order_date", "order_item_status", "sku", "product_title", "quantity", "order_cancellation_date", "order_return_approval_date", "return_id", "order_ready_for_dispatch_on_date", "dispatched_date"];
  const book = (rows) => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["help"]]), "Help");
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([H, ...rows.map((r) => H.map((h) => r[h] ?? ""))]), "Orders");
    return [{ name: "orders.xlsx", data: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) }];
  };
  const d1 = [
    { order_item_id: "111", order_id: "OD100000000000000001", fulfilment_type: "Non FBF", order_item_status: "SHIPPED", sku: "AFR9591", quantity: 1, dispatched_date: "2026-12-16 11:00:00" },
    { order_item_id: "112", order_id: "OD100000000000000002", fulfilment_type: "FBF", order_item_status: "SHIPPED", sku: "AFR9591", quantity: 1, dispatched_date: "2026-12-16 11:00:00" },
    { order_item_id: "113", order_id: "OD100000000000000003", fulfilment_type: "Non FBF", order_item_status: "APPROVED", sku: "AFR9591", quantity: 1 },
    { order_item_id: "114", order_id: "OD100000000000000004", fulfilment_type: "Self Ship", order_item_status: "DELIVERED", sku: "AFR1449A", quantity: 2, order_ready_for_dispatch_on_date: "2026-12-15 10:00:00" },
  ];
  const n = adjustments.length;
  const p = await MS.preview(org, book(d1), { source: "flipkart" });
  assert.deepEqual(p.stockOut, { lines: 2, quantity: 3 });
  assert.equal(p.skipped.marketWarehouse["Flipkart (FBF)"], 1);
  await MS.apply(ctx, p.planId);
  assert.equal(adjustments.length, n + 2, "one adjustment per dispatch day");
  assert.equal(adjustments.at(-1).reason, "Flipkart orders");
  assert.equal(lines.find((l) => l.key === "FK:111").source, "flipkart");
  // next day's report: same rows again + 114 returned 3 days later
  const d2 = d1.map((r) => (r.order_item_id === "114" ? { ...r, order_item_status: "RETURN_REQUESTED", return_id: "R1", order_return_approval_date: "2026-12-18 09:00:00" } : r));
  const p2 = await MS.preview(org, book(d2), { source: "flipkart" });
  assert.equal(p2.stockOut.lines, 0);
  assert.equal(p2.waitForScan.lines, 1);
  await MS.apply(ctx, p2.planId);
  const m = adjustments.length;
  const s = await MS.backOnScan([org], ["od100000000000000004"], ctx.user);
  assert.equal(s.label, "Flipkart");
  assert.deepEqual(adjustments.at(-1).lines, [{ item: String(A), quantityAdjusted: 2 }]);
  assert.equal(adjustments.length, m + 1);
  // month-end Flipkart import sees handled lines for Flipkart only
  assert.ok((await MS.handledLines(org, ["OD100000000000000001"], "flipkart")).has(MS.lineKey("OD100000000000000001", "AFR9591")));
  assert.equal((await MS.handledLines(org, ["OD100000000000000001"], "amazon")).size, 0);
});

test("linking a marketplace SKU: saved on the product, taken off any other, tracking turned on when asked", async () => {
  const X = new mongoose.Types.ObjectId();
  const Y = new mongoose.Types.ObjectId();
  items.push({ _id: X, organization: org, sku: "X1", name: "Chair", trackInventory: false, save: async function () {} }, { _id: Y, organization: org, sku: "Y1", name: "Other", trackInventory: true, amazonSkus: ["R4267"] });
  Item.findOne = async (f) => items.find((i) => String(i._id) === String(f._id) && String(i.organization) === String(f.organization)) || null;
  const r = await MS.link(org, "amazon", "R4267", String(X), { track: true });
  assert.equal(r.item.tracked, true);
  assert.deepEqual(items.find((i) => i._id === X).amazonSkus, ["R4267"]);
  assert.deepEqual(items.find((i) => i._id === Y).amazonSkus, []);
  const u = MS.matcher(items)("r 4267");
  assert.equal(String(u._id), String(X));
  await MS.link(org, "flipkart", "FK-CHAIR", String(X));
  assert.deepEqual(items.find((i) => i._id === X).flipkartSkus, ["FK-CHAIR"]);
});

test("daily stock upload: files sent as data URLs are decoded (the page's FileReader format)", () => {
  const { decode } = require("../src/routes/dailyStock");
  const raw = Buffer.from("PK\x03\x04 hello");
  const [f] = decode([{ name: "a.xlsx", data: `data:application/vnd.openxmlformats-officedocument.spreadsheetml.sheet;base64,${raw.toString("base64")}` }]);
  assert.deepEqual(f.data, raw);
  assert.deepEqual(decode([{ name: "b.csv", data: raw.toString("base64") }])[0].data, raw);
});

test("return of an order shipped before the daily uploads: waits for the scan, credit note money-only", async () => {
  const rows = [{ "Seller Gstin": G, "Transaction Type": "Refund", "Order Id": "408-1424572-7127528", "Shipment Item Id": "S77", Quantity: 1, Sku: "AFR9591", "Credit Note No": "KNSF-C-566", "Credit Note Date": "16/12/26 09:00" }];
  const p = await MS.preview(org, file(rows));
  assert.equal(p.waitForScan.lines, 1);
  await MS.apply(ctx, p.planId);
  const l = lines.find((x) => x.orderId === "408-1424572-7127528");
  assert.equal(l.state, "awaiting_scan");
  assert.ok(!imp.runs.at(-1).cnCarry.size, "credit note carries no product");
  assert.ok((await MS.handledLines(org, ["408-1424572-7127528"])).has(MS.lineKey("408-1424572-7127528", "AFR9591")));
  // uploaded again: nothing new
  assert.equal((await MS.preview(org, file(rows))).waitForScan.lines, 0);
  const n = adjustments.length;
  assert.equal((await MS.backOnScan([org], ["408-1424572-7127528"], ctx.user)).done.length, 1);
  assert.equal(adjustments.length, n + 1);
});

test("return scanned before its refund came in: the refund's upload puts the stock back at once", async () => {
  const RS = install(require("../src/models/ReturnScan"));
  install(require("../src/models/ShopifyStore"));
  RS.push({ organization: org, code: "405-5555555-0000001", at: new Date(), channel: "amazon" });
  const rows = [{ "Seller Gstin": G, "Transaction Type": "Refund", "Order Id": "405-5555555-0000001", "Shipment Item Id": "S88", Quantity: 1, Sku: "AFR9591", "Credit Note No": "KNSF-C-900", "Credit Note Date": "17/12/26 09:00" }];
  const n = adjustments.length;
  const r = await MS.apply(ctx, (await MS.preview(org, file(rows))).planId);
  assert.equal(r.back, 1);
  assert.equal(lines.find((x) => x.orderId === "405-5555555-0000001").state, "back");
  assert.equal(adjustments.length, n + 1);
  // the refund uploaded again: nothing more
  await MS.apply(ctx, (await MS.preview(org, file(rows))).planId);
  assert.equal(adjustments.length, n + 1);
});

test("marketplace return OrdexaGo knows nothing about: staff enter the product, stock back once; the later refund adds nothing", async () => {
  const n = adjustments.length;
  const r = await MS.manualBack(org, { source: "amazon", orderId: "171-0000000-0000009", code: "ATS99", lines: [{ item: String(A), quantity: 2 }], user: ctx.user });
  assert.equal(r.via, "entered");
  assert.deepEqual(adjustments.at(-1).lines, [{ item: String(A), quantityAdjusted: 2 }]);
  assert.equal(adjustments.at(-1).reason, "Sales return");
  // A second time: reported as already back (nothing added), not an error.
  const again = await MS.manualBack(org, { source: "amazon", orderId: "171-0000000-0000009", lines: [{ item: String(A), quantity: 2 }], user: ctx.user });
  assert.equal(again.via, "already");
  assert.equal(again.done.length, 0);
  assert.ok(again.already.length >= 1);
  const rows = [{ "Seller Gstin": G, "Transaction Type": "Refund", "Order Id": "171-0000000-0000009", "Shipment Item Id": "S99", Quantity: 2, Sku: "AFR1449A", "Credit Note No": "KNSF-C-901", "Credit Note Date": "18/12/26 09:00" }];
  const p = await MS.preview(org, file(rows));
  assert.equal(p.waitForScan.lines, 0);
  await MS.apply(ctx, p.planId);
  assert.equal(adjustments.length, n + 1);
  assert.ok(!imp.runs.at(-1).cnCarry.size, "its credit note carries no product");
  assert.ok((await MS.handledLines(org, ["171-0000000-0000009"])).has(MS.lineKey("171-0000000-0000009", "SOME-AMAZON-SKU")), "month-end import: money-only");
});

test("Flipkart Sales Report (daily): invoices made, Non-FBF sale out on its invoice, cancellation back at once on its credit note", async () => {
  const XLSX = require("xlsx");
  const base = { "Seller GSTIN": G, "Product Title/Description": '"""Stool"""', SKU: '"""SKU:AFR9591"""', "Item Quantity": "1.0", "Fulfilment Type": "NON_FBF" };
  const rows = [
    { ...base, "Order ID": "OD200000000000000001", "Order Item ID": "OI:501", "Event Type": "Sale", "Event Sub Type": "Sale", "Taxable Value (Final Invoice Amount -Taxes)": "100.0", "Buyer Invoice ID": "FAB001", "Buyer Invoice Date": "2026-12-18 00:00:00.0" },
    { ...base, "Order ID": "OD200000000000000002", "Order Item ID": "502", "Event Type": "Sale", "Event Sub Type": "Sale", "Taxable Value (Final Invoice Amount -Taxes)": "100.0", "Buyer Invoice ID": "FAB002", "Buyer Invoice Date": "2026-12-15 00:00:00.0" },
    { ...base, "Order ID": "OD200000000000000002", "Order Item ID": "502", "Event Type": "Cancellation", "Event Sub Type": "Cancellation", "Taxable Value (Final Invoice Amount -Taxes)": "-100.0", "Buyer Invoice ID": "FCN002", "Buyer Invoice Date": "2026-12-18 00:00:00.0" },
    { ...base, "Order ID": "OD200000000000000003", "Order Item ID": "503", "Fulfilment Type": "FBF", "Event Type": "Sale", "Event Sub Type": "Sale", "Taxable Value (Final Invoice Amount -Taxes)": "100.0", "Buyer Invoice ID": "FAB003", "Buyer Invoice Date": "2026-12-18 00:00:00.0" },
  ];
  const H = Object.keys(Object.assign({}, ...rows));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([H, ...rows.map((r) => H.map((h) => r[h] ?? ""))]), "Sales Report");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Order ID"]]), "Cash Back Report");
  const files = [{ name: "Sales Report.xlsx", data: XLSX.write(wb, { type: "buffer", bookType: "xlsx" }) }];
  const p = await MS.preview(org, files, { source: "flipkart" });
  assert.ok(p.invoices, "invoices made from the Sales Report");
  assert.deepEqual(p.stockOut, { lines: 2, quantity: 2 });
  assert.equal(p.skipped.marketWarehouse["Flipkart (FBF)"], 1);
  assert.equal(p.backNow.lines, 1, "cancellation (3 days later) still back at once");
  const n = adjustments.length;
  const r = await MS.apply(ctx, p.planId, "flipkart");
  assert.equal(r.outByInvoice, 2);
  assert.equal(r.backByCreditNote, 1);
  assert.equal(adjustments.length, n, "no adjustments");
  assert.equal(lines.find((l) => l.key === "FK:501").out.number, "FAB001");
  assert.equal(lines.find((l) => l.key === "FK:502").state, "back");
});
