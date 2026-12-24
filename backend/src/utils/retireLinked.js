/**
 * Items made from a Shopify listing that was later linked to another item (Items → item → Link listings) are retired:
 * inactive, "Linked to <item>", so search and pickers show only the item they were linked to (owner, 24 Dec 2026:
 * linked codes used to disappear; some came back). An item is retired only if it has no stock of its own and no
 * listings linked to it; its open (uninvoiced) store orders move to the linked item. Nothing is deleted.
 */
const Item = require("../models/Item");
const ShopifyOrder = require("../models/ShopifyOrder");

const up = (s) => String(s || "").trim().toUpperCase();

async function retireLinked(org, { dryRun = false } = {}) {
  const items = await Item.find({ organization: org, active: { $ne: false } });
  const byVariant = new Map();
  const bySku = new Map();
  for (const it of items)
    for (const l of it.shopifyLinks || []) {
      if (l.variantId) byVariant.set(String(l.variantId), it);
      if (l.sku) bySku.set(up(l.sku), it);
    }
  if (!byVariant.size && !bySku.size) return { retired: [], kept: [] };
  const { loadStock } = require("./inventory");
  const stock = await loadStock(org);
  const retired = [];
  const kept = [];
  for (const it of items) {
    if ((it.shopifyLinks || []).length) continue;
    const target = (it.shopifyVariantId && byVariant.get(String(it.shopifyVariantId))) || (it.sku && bySku.get(up(it.sku))) || null;
    if (!target || String(target._id) === String(it._id)) continue;
    const qty = Math.round((stock.items[String(it._id)]?.qty || 0) * 100) / 100;
    if (qty !== 0) {
      kept.push({ name: it.name, sku: it.sku, into: target.name, qty, why: "has stock of its own — merge it instead" });
      continue;
    }
    if (dryRun) {
      retired.push({ name: it.name, sku: it.sku, into: target.name });
      continue;
    }
    const orders = await ShopifyOrder.find({ organization: org, "lines.item": it._id, $or: [{ invoice: null }, { invoice: { $exists: false } }] });
    for (const o of orders) {
      o.lines.forEach((l) => String(l.item) === String(it._id) && (l.item = target._id));
      o.markModified("lines");
      await o.save();
    }
    it.active = false;
    it.shopifyVariantId = "";
    it.shopifyInventoryItemId = "";
    it.reviewNote = `Linked to ${target.name}`;
    it.needsReview = false;
    await it.save();
    retired.push({ name: it.name, sku: it.sku, into: target.name, orders: orders.length });
  }
  return { retired, kept };
}

module.exports = { retireLinked };
