/**
 * Inventory-only Flipkart channel ("Flipkart 2"): another company's Flipkart account processed in this company.
 * No invoices. When an order leaves (shipped), its units go out of this company's stock on ONE "Damaged goods"
 * adjustment for that day (IST) — the day's adjustment is edited as more orders leave. When a parcel comes back
 * (return / RTO scan), its units are taken off the same adjustment again (the day it went out), so no new entries.
 * Each order keeps what it put on the adjustment in order.flipkart.stockOut = { adjustment, number, day, lines:[{item, qty}], reversedAt }.
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const InventoryAdjustment = require("../../models/InventoryAdjustment");
const Item = require("../../models/Item");

const IST = 5.5 * 3600000;
const istDay = (d = new Date()) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 10);
const keyOf = (acc, day) => `flipkart2:${acc._id}:${day}`;
const orgOf = (acc) => acc.processOrg || acc.organization;

// One change at a time per day's adjustment (sync and tracking can run together).
const locks = new Map();
function locked(key, fn) {
  const prev = locks.get(key) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(key, next.finally(() => locks.get(key) === next && locks.delete(key)));
  return next;
}

// The order's units by OrdexaGo product (stock-tracked only); lines without a product are listed.
async function unitsOf(order, acc) {
  const org = orgOf(acc);
  const map = acc.skuMap || {};
  const match = require("../import/amazonImport").skuMatcher(await Item.find({ organization: org, active: { $ne: false } }, { sku: 1, name: 1, flipkartSkus: 1, trackInventory: 1 }).lean());
  const byItem = new Map();
  const missing = [];
  for (const l of order.lines || []) {
    if (!(l.quantity > 0)) continue;
    let it = l.item ? await Item.findOne({ _id: l.item, organization: org }, { name: 1, trackInventory: 1 }).lean() : null;
    if (!it && l.sku) it = match(l.sku) || (map[l.sku] && match(map[l.sku])) || null;
    if (!it) {
      missing.push(l.sku || l.title);
      continue;
    }
    if (it.trackInventory === false) continue;
    const k = String(it._id);
    byItem.set(k, (byItem.get(k) || 0) + l.quantity);
  }
  return { lines: [...byItem].map(([item, qty]) => ({ item, qty })), missing };
}

// Write the day's adjustment from its orders' units (the orders are the record; the adjustment follows them).
async function rewrite(acc, day) {
  const org = orgOf(acc);
  const key = keyOf(acc, day);
  const orders = await ShopifyOrder.find({ "flipkart.stockOut.key": key }, { name: 1, flipkart: 1 }).lean();
  const total = new Map();
  const all = new Map();
  for (const o of orders) {
    const so = o.flipkart?.stockOut || {};
    for (const l of so.lines || []) {
      all.set(String(l.item), (all.get(String(l.item)) || 0) + l.qty);
      if (!so.reversedAt) total.set(String(l.item), (total.get(String(l.item)) || 0) + l.qty);
    }
  }
  const live = [...total].filter(([, q]) => q > 0);
  const shipped = orders.filter((o) => !o.flipkart?.stockOut?.reversedAt).map((o) => o.name);
  const back = orders.filter((o) => o.flipkart?.stockOut?.reversedAt).map((o) => o.name);
  const label = acc.label || "Flipkart 2";
  const body = {
    mode: "quantity",
    date: day,
    reason: "Damaged goods",
    account: "cogs",
    reference: `${label} ${day}`.slice(0, 100),
    description: [`${label} orders that left on ${day}: ${shipped.join(", ") || "none"}`, back.length ? `Came back (taken off): ${back.join(", ")}` : ""].filter(Boolean).join(" · ").slice(0, 2000),
    status: live.length ? "adjusted" : "draft",
    // all back: the same lines kept on a draft (a draft moves no stock)
    lines: (live.length ? live : [...all]).filter(([, q]) => q > 0).map(([item, q]) => ({ item, quantityAdjusted: -q })),
  };
  const { call } = require("../import/commit");
  const ctx = { org, user: null };
  const R = require("../../routes/inventoryAdjustments");
  let adj = await InventoryAdjustment.findOne({ organization: org, autoKey: key });
  if (!body.lines.length) return adj;
  if (!adj) {
    if (!live.length) return null;
    adj = await call(R, "POST", "/", ctx, body);
    await InventoryAdjustment.updateOne({ _id: adj._id }, { $set: { autoKey: key } });
  } else {
    // everything that left that day came back: the adjustment stays as a draft (no stock effect), never deleted
    adj = await call(R, "PUT", `/${adj._id}`, ctx, body);
  }
  return adj;
}

// Order left → its units onto today's adjustment (once).
async function stockOutIfDue(order, acc) {
  if (!acc?.inventoryOnly || order.channel !== "flipkart" || order.flipkart?.stockOut?.key) return null;
  if (!["shipped", "delivered"].includes(order.status)) return null;
  if (acc.inventoryFrom && !(new Date(order.orderDate || order.createdAt) >= new Date(acc.inventoryFrom))) return null;
  const { lines, missing } = await unitsOf(order, acc);
  if (missing.length) {
    await ShopifyOrder.updateOne({ _id: order._id }, { $set: { invoiceError: `Stock not taken out: no product for ${missing.join(", ")} — link the SKU (Store → Flipkart → SKU links)` } });
    return { error: "missing", missing };
  }
  if (!lines.length) return null;
  const day = istDay();
  const key = keyOf(acc, day);
  return locked(key, async () => {
    const claim = await ShopifyOrder.updateOne({ _id: order._id, "flipkart.stockOut.key": { $exists: false } }, { $set: { "flipkart.stockOut": { key, day, lines, at: new Date() }, invoiceError: "" } });
    if (!claim.modifiedCount) return null;
    try {
      const adj = await rewrite(acc, day);
      if (adj) await ShopifyOrder.updateOne({ _id: order._id }, { $set: { "flipkart.stockOut.adjustment": adj._id, "flipkart.stockOut.number": adj.number } });
      return { adjustment: adj?.number };
    } catch (e) {
      // undo the claim so the next sync tries again
      await ShopifyOrder.updateOne({ _id: order._id }, { $unset: { "flipkart.stockOut": 1 }, $set: { invoiceError: `Stock not taken out: ${e.message}`.slice(0, 300) } });
      throw e;
    }
  });
}

// Parcel scanned back → its units off the day's adjustment it went out on (once). Returns the adjustment number.
async function reverseStockOut(order) {
  const so = order.flipkart?.stockOut;
  if (!so?.key || so.reversedAt) return null;
  const FlipkartAccount = require("../../models/FlipkartAccount");
  const acc = await FlipkartAccount.findById(order.flipkart.account);
  if (!acc) throw new Error("Its Flipkart account isn't connected any more");
  return locked(so.key, async () => {
    const claim = await ShopifyOrder.updateOne({ _id: order._id, "flipkart.stockOut.reversedAt": { $exists: false } }, { $set: { "flipkart.stockOut.reversedAt": new Date() } });
    if (!claim.modifiedCount) return null;
    try {
      const adj = await rewrite(acc, so.day);
      return adj?.number || so.number || "";
    } catch (e) {
      await ShopifyOrder.updateOne({ _id: order._id }, { $unset: { "flipkart.stockOut.reversedAt": 1 } });
      throw e;
    }
  });
}

const isInventoryOnly = (order) => order?.channel === "flipkart" && !!order.flipkart?.inventoryOnly;

module.exports = { stockOutIfDue, reverseStockOut, isInventoryOnly, istDay, keyOf };
