/**
 * Stock for a free replacement (R2 follow-up, India 5 Dec 2026). A replacement is never invoiced, so the invoice
 * doesn't take its items out of OrdexaGo's stock. When the replacement order ships (shipped, in transit, out for
 * delivery or delivered — whichever is seen first), its items leave stock once, by an inventory adjustment
 * "Replacement sent" (to Cost of Goods Sold — a free replacement is a cost, not a sale). The order is marked
 * (`replacement.stockOut`) in one atomic step, so a second save, sync or tracking update never takes it twice.
 * The item that comes back is put back once, when it passes QC (R4) — not here.
 */
const ShopifyOrder = require("../../models/ShopifyOrder");

const SHIPPED = ["shipped", "delivered", "rto", "return_created", "returned"];
const shippedNow = (o) => SHIPPED.includes(o.status) || ["in_transit", "out_for_delivery", "delivered"].includes(o.shipment?.trackStatus);

async function stockOut(doc) {
  if (!doc?.replacement || doc.replacement.stockOut || doc.status === "cancelled" || !shippedNow(doc)) return null;
  // claim it (only one caller gets past this)
  const claim = await ShopifyOrder.collection.updateOne({ _id: doc._id, "replacement.stockOut": { $exists: false } }, { $set: { "replacement.stockOut": { state: "pending", at: new Date() } } });
  if (!claim.modifiedCount) return null;
  const set = async (v) => {
    await ShopifyOrder.collection.updateOne({ _id: doc._id }, { $set: { "replacement.stockOut": v } });
    doc.replacement.stockOut = v;
    return v;
  };
  try {
    const orig = doc.replacement.of ? await ShopifyOrder.findById(doc.replacement.of, { invoiceOrg: 1, organization: 1 }).lean() : null;
    const org = orig?.invoiceOrg || doc.organization; // the company that sold (and holds the stock of) the item
    const Item = require("../../models/Item");
    const lines = (doc.lines || []).filter((l) => l.quantity > 0 && l.sku);
    const items = await Item.find({ organization: org, sku: { $in: lines.map((l) => l.sku) } }, { sku: 1, name: 1, trackInventory: 1 }).lean();
    const bySku = new Map(items.map((i) => [String(i.sku).toUpperCase(), i]));
    const missing = lines.filter((l) => !bySku.has(String(l.sku).toUpperCase())).map((l) => l.sku);
    // items that don't track stock in OrdexaGo have nothing to take out
    const tracked = lines.filter((l) => bySku.get(String(l.sku).toUpperCase())?.trackInventory);
    const adj = tracked.map((l) => ({ item: String(bySku.get(String(l.sku).toUpperCase())._id), quantityAdjusted: -l.quantity }));
    if (!adj.length)
      return set(missing.length ? { state: "error", at: new Date(), message: `No OrdexaGo item for ${missing.join(", ")} — take the stock out by hand` } : { state: "skipped", at: new Date(), message: "these items don't track stock in OrdexaGo" });
    const { call } = require("../import/commit");
    const iso = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
    const a = await call(require("../../routes/inventoryAdjustments"), "POST", "/", { org, user: null }, {
      mode: "quantity",
      date: iso,
      reason: "Replacement sent",
      reference: `${doc.replacement.label || doc.name} (${doc.replacement.returnNumber || ""})`,
      description: `Free replacement ${doc.replacement.label || ""} for ${doc.replacement.ofName || ""} — return ${doc.replacement.returnNumber || ""}; Shopify order ${doc.name}`,
      account: "cogs",
      status: "adjusted",
      lines: adj,
    });
    return set({ state: "done", at: new Date(), adjustment: a?._id || null, number: a?.referenceNumber || a?.number || "", org, ...(missing.length ? { message: `not in OrdexaGo items: ${missing.join(", ")}` } : {}) });
  } catch (e) {
    return set({ state: "error", at: new Date(), message: e.message });
  }
}

module.exports = { stockOut, shippedNow };
