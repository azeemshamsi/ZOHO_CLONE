/**
 * Stock import from another inventory app's export (SKU, Product Name, Warehouse, Rack, Actual Inventory…):
 *  - rows on a real rack → that item's stock on that rack (put-away). Stock the books don't have yet goes on a
 *    DRAFT inventory adjustment for the admin to check and post (nothing reaches the accounts until then);
 *  - rows on rack "VIRTUAL" or "Unassigned" → the item's virtual stock (made-to-order quantity shown on Shopify,
 *    never in the books). The item's virtual stock is set to the file's total (replaced, not added).
 * SKUs not in OrdexaGo are listed and skipped. preview() changes nothing; apply() does the same work for real.
 */
const crypto = require("crypto");
const XLSX = require("xlsx");
const Item = require("../models/Item");
const Rack = require("../models/Rack");
const RackMove = require("../models/RackMove");
const Warehouse = require("../models/Warehouse");
const InventoryAdjustment = require("../models/InventoryAdjustment");
const ShopifyStore = require("../models/ShopifyStore");
const { stockView } = require("./stockview");

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const up = (s) => String(s ?? "").trim().toUpperCase();
const VIRTUAL = new Set(["VIRTUAL", "UNASSIGNED", "", "NONE", "NO RACK", "-"]);

function readRows(buffer) {
  const wb = XLSX.read(buffer, { type: "buffer" });
  const ws = wb.Sheets[wb.SheetNames.find((n) => /invent|stock/i.test(n)) || wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: "" });
  const hi = rows.findIndex((r) => r.some((c) => /^sku$/i.test(String(c).trim())));
  if (hi === -1) throw new Error("No SKU column found");
  const h = rows[hi].map((c) => String(c).trim().toLowerCase());
  const col = (...res) => {
    for (const re of res) {
      const i = h.findIndex((c) => re.test(c));
      if (i !== -1) return i;
    }
    return -1;
  };
  const c = {
    sku: h.findIndex((x) => x === "sku"),
    name: col(/product\s*name|^name$|title/),
    wh: col(/warehouse|location/),
    rack: col(/^rack|bin|shelf/),
    qty: col(/actual\s*inventory|^qty$|quantity\s*on\s*rack|^stock$/, /quantity|inventory/),
  };
  if (c.rack === -1 || c.qty === -1) throw new Error("The file needs Rack and Actual Inventory (quantity) columns");
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const sku = String(r[c.sku] ?? "").trim();
    if (!sku) continue;
    const q = Number(String(r[c.qty]).replace(/,/g, ""));
    out.push({ sku, name: c.name >= 0 ? String(r[c.name] || "") : "", warehouse: c.wh >= 0 ? String(r[c.wh] || "").trim() : "", rack: up(r[c.rack]), qty: Number.isFinite(q) ? q : 0 });
  }
  return out;
}

// Work out everything the import would do (no writes).
async function plan(org, buffer) {
  const rows = readRows(buffer);
  const hash = crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 16);
  const items = await Item.find({ organization: org }, { name: 1, sku: 1, trackInventory: 1, virtualStock: 1, purchaseRate: 1, shopifySync: 1, "shopifyLinks.sku": 1 }).lean();
  const bySku = new Map();
  for (const it of items) if (it.sku) bySku.set(up(it.sku), it);
  for (const it of items) for (const l of it.shopifyLinks || []) if (l.sku && !bySku.has(up(l.sku))) bySku.set(up(l.sku), it);
  const warehouses = await Warehouse.find({ organization: org }).lean();
  const primary = warehouses.find((w) => w.primary);
  const whOf = (name) => warehouses.find((w) => up(w.name) === up(name)) || null; // null = primary
  const whKey = (w) => (w ? String(w._id) : primary ? String(primary._id) : "primary");
  const racks = await Rack.find({ organization: org }).lean();
  const rackWh = (r) => whKey(r.warehouse ? { _id: r.warehouse } : null);
  const rackFor = (wh, code) => racks.find((r) => r.code === code && rackWh(r) === whKey(wh));

  const missing = new Map(); // sku → { sku, name, qty, racks }
  const skipped = [];
  const virtual = new Map(); // item id → { item, qty }
  const onRack = new Map(); // `${item}|${whKey}|${code}` → { item, wh, code, qty }
  const whMap = new Map();
  for (const r of rows) {
    const it = bySku.get(up(r.sku));
    if (!it) {
      const m = missing.get(up(r.sku)) || { sku: r.sku, name: r.name, qty: 0, racks: [] };
      m.qty = r2(m.qty + Math.max(0, r.qty));
      if (r.qty > 0) m.racks.push(`${r.rack || "UNASSIGNED"}: ${r.qty}`);
      missing.set(up(r.sku), m);
      continue;
    }
    if (r.qty < 0) {
      skipped.push({ sku: r.sku, name: it.name, rack: r.rack, qty: r.qty, reason: "Negative quantity — not imported" });
      continue;
    }
    if (VIRTUAL.has(r.rack)) {
      const v = virtual.get(String(it._id)) || { item: it, qty: 0 };
      v.qty = r2(v.qty + r.qty);
      virtual.set(String(it._id), v);
      continue;
    }
    if (!it.trackInventory) {
      if (r.qty > 0) skipped.push({ sku: r.sku, name: it.name, rack: r.rack, qty: r.qty, reason: "Inventory tracking is off for this item — turn it on, then import again" });
      continue;
    }
    const wh = whOf(r.warehouse);
    whMap.set(r.warehouse || "(none)", wh ? wh.name : primary?.name || "Primary");
    const k = `${it._id}|${whKey(wh)}|${r.rack}`;
    const x = onRack.get(k) || { item: it, wh, code: r.rack, qty: 0 };
    x.qty = r2(x.qty + r.qty);
    onRack.set(k, x);
  }
  // Only items with a VIRTUAL / Unassigned row get their virtual stock replaced.
  const virtualChanges = [...virtual.values()].map((v) => ({ item: String(v.item._id), sku: v.item.sku, name: v.item.name, from: v.item.virtualStock || 0, to: v.qty })).filter((v) => v.from !== v.to);

  // Racks: what's on each rack now (from the put-away record), what is free (in stock, not on a rack).
  const ids = [...new Set([...onRack.values()].map((x) => String(x.item._id)))];
  const moves = ids.length ? await RackMove.find({ organization: org, item: { $in: ids } }, { item: 1, from: 1, to: 1, qty: 1 }).lean() : [];
  const net = {};
  for (const m of moves) {
    if (m.to) net[`${m.item}|${m.to}`] = (net[`${m.item}|${m.to}`] || 0) + m.qty;
    if (m.from) net[`${m.item}|${m.from}`] = (net[`${m.item}|${m.from}`] || 0) - m.qty;
  }
  const view = ids.length ? (await stockView(org, { itemIds: ids })).rows : [];
  const free = new Map(); // `${item}|${whKey}` → unassigned qty still free
  for (const v of view) for (const u of v.unassigned || []) free.set(`${v._id}|${u.warehouse}`, Math.max(0, u.qty));
  const rackMoves = [];
  const newRacks = new Map();
  const adjust = new Map(); // whKey → { wh, lines: [] }
  for (const x of onRack.values()) {
    const rk = rackFor(x.wh, x.code);
    if (!rk) newRacks.set(`${whKey(x.wh)}|${x.code}`, { code: x.code, wh: x.wh, warehouseName: x.wh?.name || primary?.name || "Primary" });
    const now = rk ? r2(net[`${x.item._id}|${rk._id}`] || 0) : 0;
    const need = r2(x.qty - now);
    if (!need) continue;
    let fromFree = 0;
    let added = 0;
    if (need > 0) {
      const fk = `${x.item._id}|${whKey(x.wh)}`;
      fromFree = Math.min(free.get(fk) || 0, need);
      free.set(fk, r2((free.get(fk) || 0) - fromFree));
      added = r2(need - fromFree);
      if (added > 0) {
        const a = adjust.get(whKey(x.wh)) || { wh: x.wh, warehouseName: x.wh?.name || primary?.name || "Primary", lines: [] };
        a.lines.push({ item: String(x.item._id), sku: x.item.sku, name: x.item.name, qty: added, cost: x.item.purchaseRate || 0 });
        adjust.set(whKey(x.wh), a);
      }
    }
    rackMoves.push({ item: String(x.item._id), sku: x.item.sku, name: x.item.name, rack: x.code, warehouse: x.wh, warehouseName: x.wh?.name || primary?.name || "Primary", now, target: x.qty, move: need, fromFree, added });
  }
  const store = await ShopifyStore.findOne({ organization: org }, { inventorySync: 1 }).lean();
  const adjustments = [...adjust.values()].map((a) => ({ ...a, qty: r2(a.lines.reduce((s, l) => s + l.qty, 0)), value: r2(a.lines.reduce((s, l) => s + l.qty * l.cost, 0)) }));
  return {
    hash,
    rows: rows.length,
    skus: new Set(rows.map((r) => up(r.sku))).size,
    matched: new Set(rows.filter((r) => bySku.has(up(r.sku))).map((r) => up(r.sku))).size,
    missing: [...missing.values()].sort((a, b) => b.qty - a.qty),
    missingQty: r2([...missing.values()].reduce((s, m) => s + m.qty, 0)),
    skipped,
    virtual: { items: virtual.size, total: r2([...virtual.values()].reduce((s, v) => s + v.qty, 0)), changes: virtualChanges },
    racks: { create: [...newRacks.values()].map((r) => ({ code: r.code, warehouseName: r.warehouseName })), moves: rackMoves, total: r2([...onRack.values()].reduce((s, x) => s + x.qty, 0)) },
    adjustments: adjustments.map((a) => ({ warehouseName: a.warehouseName, lines: a.lines, qty: a.qty, value: a.value })),
    warehouses: [...whMap.entries()].map(([from, to]) => ({ from, to })),
    shopifySync: !!store?.inventorySync,
    alreadyImported: !!(await InventoryAdjustment.exists({ organization: org, importRef: `stock-import:${hash}` })),
    _internal: { virtual, newRacks, rackMoves, adjust: adjustments, rackWh, whKey },
  };
}

const strip = ({ _internal, ...p }) => p;
async function preview(org, buffer) {
  return strip(await plan(org, buffer));
}

async function apply(org, user, buffer) {
  const { nextNumber } = require("../models/Counter");
  const p = await plan(org, buffer);
  const { virtual, newRacks, rackMoves, adjust, rackWh, whKey } = p._internal;
  // 1. Virtual stock (replaced with the file's total).
  for (const v of p.virtual.changes) await Item.updateOne({ _id: v.item, organization: org }, { virtualStock: v.to });
  // 2. Racks that don't exist yet.
  const made = new Map();
  for (const [k, r] of newRacks) made.set(k, await Rack.create({ organization: org, warehouse: r.wh?._id || null, code: r.code, name: "" }));
  const racks = await Rack.find({ organization: org }).lean();
  const rackId = (wh, code) => racks.find((r) => r.code === code && rackWh(r) === whKey(wh))?._id;
  // 3. Stock the books don't have: a DRAFT adjustment per warehouse (posted by the admin after checking).
  const drafts = [];
  for (const a of adjust) {
    const number = await nextNumber(org, "inventoryAdjustment", "IA-");
    const doc = await InventoryAdjustment.create({
      organization: org,
      number,
      warehouse: a.wh?._id || undefined,
      mode: "quantity",
      date: new Date(),
      reference: "Stock import",
      reason: "Stocktaking results",
      account: "cogs",
      description: "Rack stock imported from the old inventory app. Check the quantities and cost, then save as Adjusted.",
      status: "draft",
      importRef: `stock-import:${p.hash}`,
      lines: a.lines.map((l) => ({ item: l.item, name: l.name, quantityAdjusted: l.qty, costPrice: l.cost })),
    });
    drafts.push({ _id: doc._id, number, warehouseName: a.warehouseName, qty: a.qty, value: a.value });
  }
  // 4. Put away on (or take off) the racks.
  let moved = 0;
  for (const m of rackMoves) {
    const id = rackId(m.warehouse, m.rack);
    if (!id) continue;
    await RackMove.create({ organization: org, item: m.item, warehouse: m.warehouse?._id || null, from: m.move < 0 ? id : null, to: m.move > 0 ? id : null, qty: Math.abs(m.move), note: "Stock import", user: user?.name || "" });
    moved++;
  }
  return { ...strip(p), done: { virtualSet: p.virtual.changes.length, virtualItems: virtual.size, racksCreated: made.size, rackMoves: moved, drafts } };
}

module.exports = { preview, apply, _readRows: readRows };
