/**
 * Merge a duplicate item into the one to keep (e.g. a Tally stock item named "AFR1449" into the Shopify item with
 * SKU AFR1449). Every document line, stock adjustment, transfer, store order line and rack move that pointed at
 * the duplicate now points at the kept item; opening stock and virtual stock are added to it. The duplicate is
 * kept (inactive, marked "merged") so nothing loses its history. Account totals don't change — only which item
 * the stock and its cost belong to.
 */
const Item = require("../models/Item");

const DOC_MODELS = ["Invoice", "Bill", "CreditNote", "VendorCredit", "SalesOrder", "PurchaseOrder", "Quote"];
// Load the models by file (mongoose.model(name) only finds ones already required).
const model = (name) => require(`../models/${name}`);
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const up = (s) => String(s || "").trim().toUpperCase();

// Duplicates to suggest: an item with no SKU whose name is another item's SKU ("AFR1449" → SKU AFR1449: exact), or
// starts with it ("AFR1449 A": similar — check it's really the same product before merging).
async function suggestions(org) {
  const items = await Item.find({ organization: org, active: { $ne: false } }, { name: 1, sku: 1, source: 1, shopifyVariantId: 1, "shopifyLinks.sku": 1, openingStock: 1, trackInventory: 1 }).lean();
  const bySku = new Map();
  for (const it of items) if (it.sku) bySku.set(up(it.sku), it);
  for (const it of items) for (const l of it.shopifyLinks || []) if (l.sku && !bySku.has(up(l.sku))) bySku.set(up(l.sku), it);
  const { loadStock } = require("./inventory");
  const stock = await loadStock(org);
  const qty = (it) => r2(stock.items[String(it._id)]?.qty);
  const out = [];
  for (const it of items) {
    if (it.sku) continue;
    const n = up(it.name);
    let into = bySku.get(n);
    let kind = "exact";
    if (!into) {
      const m = n.match(/^([A-Z0-9_-]{3,})[\s_-]+\S{1,4}$/);
      if (m && bySku.get(m[1])) {
        into = bySku.get(m[1]);
        kind = "similar";
      }
    }
    if (!into || String(into._id) === String(it._id)) continue;
    out.push({ kind, from: { _id: it._id, name: it.name, sku: it.sku || "", source: it.source || "", qty: qty(it) }, into: { _id: into._id, name: into.name, sku: into.sku || "", source: into.source || "", qty: qty(into) } });
  }
  return out.sort((a, b) => (a.kind === b.kind ? up(a.into.sku).localeCompare(up(b.into.sku), undefined, { numeric: true }) : a.kind === "exact" ? -1 : 1));
}

async function merge(org, fromId, intoId) {
  if (String(fromId) === String(intoId)) throw new Error("Choose two different items");
  const [from, into] = await Promise.all([Item.findOne({ _id: fromId, organization: org }).select("+zakatCost"), Item.findOne({ _id: intoId, organization: org }).select("+zakatCost")]);
  if (!from || !into) throw new Error("Item not found");
  if (from.mergedInto) throw new Error(`${from.name} is already merged`);
  // Opening stock: both in one warehouse, added at the combined average cost.
  if (from.openingStock && into.openingStock && String(from.openingWarehouse || "") !== String(into.openingWarehouse || ""))
    throw new Error(`${from.name} and ${into.name} have opening stock in different warehouses — move one first`);
  const counts = {};
  const swap = (list, key = "item") => {
    let n = 0;
    for (const l of list || []) if (l && l[key] && String(l[key]) === String(from._id)) ((l[key] = into._id), n++);
    return n;
  };
  for (const name of DOC_MODELS) {
    const M = model(name);
    const docs = await M.find({ organization: org, "lineItems.item": from._id }, { lineItems: 1 }).lean();
    for (const d of docs) {
      swap(d.lineItems);
      await M.collection.updateOne({ _id: d._id }, { $set: { lineItems: d.lineItems } });
    }
    if (docs.length) counts[name] = docs.length;
  }
  for (const [name, field] of [["InventoryAdjustment", "lines"], ["TransferOrder", "lines"], ["ShopifyOrder", "lines"]]) {
    const M = model(name);
    const docs = await M.find({ organization: org, [`${field}.item`]: from._id }, { [field]: 1 }).lean();
    for (const d of docs) {
      swap(d[field]);
      await M.collection.updateOne({ _id: d._id }, { $set: { [field]: d[field] } });
    }
    if (docs.length) counts[name] = docs.length;
  }
  const rm = await model("RackMove").updateMany({ organization: org, item: from._id }, { $set: { item: into._id } });
  if (rm.modifiedCount) counts.RackMove = rm.modifiedCount;
  // Recurring invoices / bills keep their next documents on the kept item.
  const RP = model("RecurringProfile");
  for (const p of await RP.find({ organization: org }, { template: 1 }).lean()) {
    const lines = p.template?.lineItems || [];
    let n = 0;
    for (const l of lines) if (l?.item && String(l.item) === String(from._id)) ((l.item = String(into._id)), n++);
    if (n) {
      await RP.collection.updateOne({ _id: p._id }, { $set: { "template.lineItems": lines } });
      counts.RecurringProfile = (counts.RecurringProfile || 0) + 1;
    }
  }
  // Opening, virtual stock and zakat cost go to the kept item.
  if (from.openingStock) {
    const q = r2((into.openingStock || 0) + from.openingStock);
    const v = (into.openingStock || 0) * (into.openingStockRate || 0) + from.openingStock * (from.openingStockRate || 0);
    into.openingStockRate = q ? Math.round((v / q) * 10000) / 10000 : 0;
    into.openingStock = q;
    if (!into.openingWarehouse) into.openingWarehouse = from.openingWarehouse;
    if (!into.openingStockDate || (from.openingStockDate && from.openingStockDate < into.openingStockDate)) into.openingStockDate = from.openingStockDate;
  }
  if (from.virtualStock) into.virtualStock = r2((into.virtualStock || 0) + from.virtualStock);
  if (!into.zakatCost && from.zakatCost) into.zakatCost = from.zakatCost;
  if (from.trackInventory && !into.trackInventory) into.trackInventory = true;
  if (!into.hsnSac && from.hsnSac) into.hsnSac = from.hsnSac;
  await into.save();
  from.openingStock = 0;
  from.virtualStock = 0;
  from.active = false;
  from.mergedInto = into._id;
  from.name = `${from.name} (merged into ${into.sku || into.name})`.slice(0, 200);
  await from.save();
  return { from: from._id, into: into._id, counts };
}

module.exports = { suggestions, merge };
