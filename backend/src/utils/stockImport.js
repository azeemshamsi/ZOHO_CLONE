/**
 * Stock import from another inventory app's export (SKU, Product Name, Warehouse, Rack, Actual Inventory…):
 *  - rows on a real rack → that item's stock on that rack (put-away). Stock the books don't have yet is added as
 *    the item's OPENING STOCK (Dr Inventory, Cr Opening Balance Equity), valued at a % (default 30%) of the selling
 *    price in the file (the Shopify price), else the item's selling price. The file's cost price is the Zakat cost:
 *    saved as the item's Zakat cost (profit + Shopify's cost per item), never used in the accounts;
 *  - rows on rack "VIRTUAL" or "Unassigned" → the item's virtual stock (made-to-order quantity shown on Shopify,
 *    never in the books). The item's virtual stock is set to the file's total (replaced, not added).
 * Blocked / reserved units (for orders not yet shipped) aren't imported: the file's available quantity is taken
 * (total − blocked), the blocked units coming off the SKU's VIRTUAL / Unassigned rows first, then its racks.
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

const ymd = (d) => new Date(new Date(d).getTime() + 19800000).toISOString().slice(0, 10);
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
    price: col(/selling\s*price|^mrp$|^price$|sale\s*price/),
    zakat: col(/zakat/, /^cost\s*price$|^cost$|unit\s*cost/),
    blocked: col(/blocked|reserved/),
  };
  if (c.rack === -1 || c.qty === -1) throw new Error("The file needs Rack and Actual Inventory (quantity) columns");
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const sku = String(r[c.sku] ?? "").trim();
    if (!sku) continue;
    const q = Number(String(r[c.qty]).replace(/,/g, ""));
    const b = c.blocked >= 0 ? Number(String(r[c.blocked] ?? "").replace(/,/g, "")) : 0;
    out.push({ sku, name: c.name >= 0 ? String(r[c.name] || "") : "", warehouse: c.wh >= 0 ? String(r[c.wh] || "").trim() : "", rack: up(r[c.rack]), qty: Number.isFinite(q) ? q : 0, price: c.price >= 0 ? Number(String(r[c.price]).replace(/[₹,\s]/g, "")) || 0 : 0, zakat: c.zakat >= 0 ? Number(String(r[c.zakat]).replace(/[₹,\s]/g, "")) || 0 : 0, blocked: Number.isFinite(b) && b > 0 ? b : 0, fileQty: Number.isFinite(q) ? q : 0, blockedOff: 0 });
  }
  // Blocked / reserved (given once per SKU): taken off the SKU's quantity — VIRTUAL / Unassigned rows first, then
  // its racks (biggest first) — so only the available quantity is imported.
  const bySku = new Map();
  for (const x of out) (bySku.get(up(x.sku)) || bySku.set(up(x.sku), []).get(up(x.sku))).push(x);
  out.blocked = { items: 0, units: 0, rows: [] };
  for (const list of bySku.values()) {
    let left = Math.max(...list.map((x) => x.blocked));
    if (!(left > 0)) continue;
    const want = left;
    const order = [...list.filter((x) => x.qty > 0 && VIRTUAL.has(x.rack)), ...list.filter((x) => x.qty > 0 && !VIRTUAL.has(x.rack)).sort((a, b) => b.qty - a.qty)];
    for (const x of order) {
      if (!(left > 0)) break;
      const take = Math.min(left, x.qty);
      x.qty = r2(x.qty - take);
      x.blockedOff = r2(x.blockedOff + take);
      left = r2(left - take);
    }
    const off = r2(want - left);
    if (off > 0) {
      out.blocked.items++;
      out.blocked.units = r2(out.blocked.units + off);
      out.blocked.rows.push({ sku: list[0].sku, name: list[0].name, blocked: want, off, from: list.filter((x) => x.blockedOff).map((x) => `${x.rack || "UNASSIGNED"}: ${x.blockedOff}`) });
    }
  }
  return out;
}

// SKUs not in OrdexaGo: look them up on Shopify (the company's store, or the one it shares). → Map SKU → line.
async function shopifyStoreOf(org) {
  const { storeOrgFor } = require("./marketing/match");
  const st = await ShopifyStore.findOne({ organization: await storeOrgFor(org) });
  return st?.connected ? st : null;
}
// "SHOPIFY-42959535407260": the old app's SKU for a Shopify variant with no SKU of its own (the variant id).
const variantOfSku = (sku) => {
  const m = /^SHOPIFY-(\d{6,})$/i.exec(String(sku || "").trim());
  return m ? `gid://shopify/ProductVariant/${m[1]}` : "";
};
const lineOf = (v) => ({
  variantId: v.id,
  inventoryItemId: v.inventoryItem?.id || "",
  sku: (v.sku || "").trim(),
  title: v.product?.title || v.title,
  variantTitle: v.title && v.title !== "Default Title" ? v.title : "",
  productType: v.product?.productType || "",
  image: v.image?.url || v.product?.featuredImage?.url || "",
  hsn: (v.inventoryItem?.harmonizedSystemCode || "").replace(/\D/g, ""),
  unitPrice: Number(v.price) || 0,
  shopifyTaxRate: null,
});
const VFIELDS = "id sku title price image { url } inventoryItem { id harmonizedSystemCode } product { title productType featuredImage { url } }";
async function findOnShopify(store, skus) {
  const { gql } = require("./shopify/client");
  const found = new Map();
  // By variant id for "SHOPIFY-<id>" SKUs.
  const byId = [...new Set(skus.filter(variantOfSku))];
  for (let i = 0; i < byId.length; i += 100) {
    const part = byId.slice(i, i + 100);
    const d = await gql(store, `query($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { ${VFIELDS} } } }`, { ids: part.map(variantOfSku) });
    for (const v of d.nodes || []) {
      if (!v?.id) continue;
      const sku = part.find((x) => variantOfSku(x) === v.id);
      if (sku) found.set(up(sku), lineOf(v));
    }
  }
  const list = [...new Set(skus.filter((x) => !variantOfSku(x)).map((x) => String(x).trim()).filter(Boolean))];
  for (let i = 0; i < list.length; i += 40) {
    const part = list.slice(i, i + 40);
    const query = part.map((x) => `sku:"${x.replace(/["\\]/g, "")}"`).join(" OR ");
    const d = await gql(store, `query($q: String) { productVariants(first: 250, query: $q) { nodes { ${VFIELDS} } } }`, { q: query });
    for (const v of d.productVariants?.nodes || []) {
      const k = up(v.sku);
      if (!k || found.has(k) || !part.some((x) => up(x) === k)) continue;
      found.set(k, lineOf(v));
    }
  }
  return found;
}

// Work out everything the import would do (no writes).
async function plan(org, buffer, { percent = 30, date } = {}) {
  const pct = Number.isFinite(Number(percent)) && Number(percent) > 0 ? Number(percent) : 30;
  const openDate = /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date : new Date(Date.now() + 19800000).toISOString().slice(0, 10);
  const rows = readRows(buffer);
  const hash = crypto.createHash("sha1").update(buffer).digest("hex").slice(0, 16);
  const items = await Item.find({ organization: org }, { name: 1, sku: 1, rate: 1, zakatCost: 1, trackInventory: 1, virtualStock: 1, purchaseRate: 1, shopifySync: 1, openingStock: 1, openingStockRate: 1, openingStockDate: 1, openingWarehouse: 1, shopifyVariantId: 1, seller: 1, "shopifyLinks.sku": 1, "shopifyLinks.variantId": 1 }).lean();
  {
    const refs = new Map((await Item.find({ organization: org, openingStock: { $gt: 0 } }, { _id: 1 }).select("+stockImportRef").lean()).map((i) => [String(i._id), i.stockImportRef || ""]));
    for (const it of items) it.stockImportRef = refs.get(String(it._id)) || "";
  }
  const bySku = new Map();
  for (const it of items) if (it.sku) bySku.set(up(it.sku), it);
  for (const it of items) for (const l of it.shopifyLinks || []) if (l.sku && !bySku.has(up(l.sku))) bySku.set(up(l.sku), it);
  // "SHOPIFY-<variant id>" SKUs: the item linked to that Shopify variant.
  const byVariant = new Map();
  for (const it of items) {
    if (it.shopifyVariantId) byVariant.set(it.shopifyVariantId, it);
    for (const l of it.shopifyLinks || []) if (l.variantId && !byVariant.has(l.variantId)) byVariant.set(l.variantId, it);
  }
  for (const r of rows) {
    const v = variantOfSku(r.sku);
    if (v && !bySku.has(up(r.sku)) && byVariant.has(v)) bySku.set(up(r.sku), byVariant.get(v));
  }
  const warehouses = await Warehouse.find({ organization: org }).lean();
  const primary = warehouses.find((w) => w.primary);
  const whOf = (name) => warehouses.find((w) => up(w.name) === up(name)) || null; // null = primary
  const whKey = (w) => (w ? String(w._id) : primary ? String(primary._id) : "primary");
  const racks = await Rack.find({ organization: org }).lean();
  const rackWh = (r) => whKey(r.warehouse ? { _id: r.warehouse } : null);
  const rackFor = (wh, code) => racks.find((r) => r.code === code && rackWh(r) === whKey(wh));

  // Not in OrdexaGo but on Shopify: the import creates them from Shopify (the preview treats them as new items with
  // no stock yet). Neither: warned and skipped.
  let onShopify = new Map();
  let shopifyError = "";
  const unknown = [...new Set(rows.map((r) => r.sku).filter((x) => !bySku.has(up(x))))];
  const shop = unknown.length ? await shopifyStoreOf(org) : null;
  if (shop) onShopify = await findOnShopify(shop, unknown).catch((e) => ((shopifyError = e.message), new Map()));
  else if (unknown.length) shopifyError = "Shopify isn't connected — SKUs couldn't be checked there";
  const isNew = (id) => String(id).startsWith("new:");
  for (const [k, line] of onShopify)
    bySku.set(k, { _id: `new:${k}`, name: [line.title, line.variantTitle].filter(Boolean).join(" - "), sku: line.sku, rate: line.unitPrice, trackInventory: shop.invoice?.trackInventory !== false, virtualStock: 0, zakatCost: 0, openingStock: 0, isNew: true, line });
  const missing = new Map(); // sku → { sku, name, qty, racks }
  const skipped = [];
  const negatives = [];
  const trackOn = new Map(); // items whose inventory tracking the import turns on (they have stock on racks)
  const virtual = new Map(); // item id → { item, qty }
  const onRack = new Map(); // `${item}|${whKey}|${code}` → { item, wh, code, qty }
  const whMap = new Map();
  const zakat = new Map(); // item id → { item, cost } — the file's cost price is the Zakat cost
  for (const r of rows) {
    const it = bySku.get(up(r.sku));
    if (it && r.zakat > 0) zakat.set(String(it._id), { item: it, cost: r.zakat });
    if (!it) {
      const m = missing.get(up(r.sku)) || { sku: r.sku, name: r.name, qty: 0, racks: [] };
      m.qty = r2(m.qty + Math.max(0, r.qty));
      if (r.qty > 0) m.racks.push(`${r.rack || "UNASSIGNED"}: ${r.qty}`);
      missing.set(up(r.sku), m);
      continue;
    }
    if (r.qty < 0) {
      // Negative in the old app: 10 units of virtual stock instead.
      const v = virtual.get(String(it._id)) || { item: it, qty: 0 };
      v.qty = r2(v.qty + 10);
      virtual.set(String(it._id), v);
      negatives.push({ sku: r.sku, name: it.name, rack: r.rack, qty: r.qty });
      continue;
    }
    if (VIRTUAL.has(r.rack)) {
      const v = virtual.get(String(it._id)) || { item: it, qty: 0 };
      v.qty = r2(v.qty + r.qty);
      virtual.set(String(it._id), v);
      continue;
    }
    if (it.seller) {
      if (r.qty > 0) skipped.push({ sku: r.sku, name: it.name, rack: r.rack, qty: r.qty, reason: "A marketplace seller's product — not our stock" });
      continue;
    }
    if (!it.trackInventory) {
      if (!(r.qty > 0) && !r.blockedOff) continue;
      // Stock on a rack needs inventory tracking: the import turns it on for this item.
      trackOn.set(String(it._id), { item: String(it._id), sku: it.sku || r.sku, name: it.name });
    }
    const wh = whOf(r.warehouse);
    whMap.set(r.warehouse || "(none)", wh ? wh.name : primary?.name || "Primary");
    const k = `${it._id}|${whKey(wh)}|${r.rack}`;
    const x = onRack.get(k) || { item: it, wh, code: r.rack, qty: 0, price: 0, blockedOff: 0 };
    x.qty = r2(x.qty + r.qty);
    x.blockedOff = r2(x.blockedOff + (r.blockedOff || 0));
    if (r.price > 0) x.price = r.price;
    onRack.set(k, x);
  }
  // Only items with a VIRTUAL / Unassigned row get their virtual stock replaced.
  const virtualChanges = [...virtual.values()].map((v) => ({ item: String(v.item._id), sku: v.item.sku, name: v.item.name, from: v.item.virtualStock || 0, to: v.qty })).filter((v) => v.from !== v.to);

  // Racks: what's on each rack now (from the put-away record), what is free (in stock, not on a rack).
  const ids = [...new Set([...onRack.values()].map((x) => String(x.item._id)))].filter((id) => !isNew(id));
  const moves = ids.length ? await RackMove.find({ organization: org, item: { $in: ids } }, { item: 1, from: 1, to: 1, qty: 1 }).lean() : [];
  const net = {};
  for (const m of moves) {
    if (m.to) net[`${m.item}|${m.to}`] = (net[`${m.item}|${m.to}`] || 0) + m.qty;
    if (m.from) net[`${m.item}|${m.from}`] = (net[`${m.item}|${m.from}`] || 0) - m.qty;
  }
  const view = ids.length ? (await stockView(org, { itemIds: ids })).rows : [];
  const free = new Map(); // `${item}|${whKey}` → stock in the books not on a rack (negative: sold more than held)
  for (const v of view) for (const u of v.unassigned || []) free.set(`${v._id}|${u.warehouse}`, u.qty);
  // Drafts left by an earlier run of this import (before opening stock): their quantities become opening stock,
  // and the drafts are deleted.
  const drafts = (await InventoryAdjustment.find({ organization: org, status: "draft" }, { number: 1, importRef: 1, warehouse: 1, lines: 1 }).lean()).filter((a) => /^stock-import:/.test(a.importRef || ""));
  const pending = new Map();
  for (const a of drafts) for (const l of a.lines || []) pending.set(`${l.item}|${whKey(a.warehouse ? { _id: a.warehouse } : null)}`, r2((pending.get(`${l.item}|${whKey(a.warehouse ? { _id: a.warehouse } : null)}`) || 0) + (l.quantityAdjusted || 0)));
  const rackMoves = [];
  const newRacks = new Map();
  const opening = new Map(); // item → { item, wh, qty, price, cost, … }
  const cuts = new Map(); // item → opening stock taken off (blocked units an earlier import counted)
  const covered = new Set();
  for (const x of onRack.values()) {
    const rk = rackFor(x.wh, x.code);
    if (!rk) newRacks.set(`${whKey(x.wh)}|${x.code}`, { code: x.code, wh: x.wh, warehouseName: x.wh?.name || primary?.name || "Primary" });
    const now = rk ? r2(net[`${x.item._id}|${rk._id}`] || 0) : 0;
    const need = r2(x.qty - now);
    const fk = `${x.item._id}|${whKey(x.wh)}`;
    const carried = pending.get(fk) || 0; // put away by the earlier run, still waiting for stock
    pending.delete(fk);
    if (!need && !carried) continue;
    let fromFree = 0;
    let added = carried;
    let sold = 0;
    if (need > 0) {
      const f = free.get(fk) || 0;
      fromFree = Math.min(Math.max(0, f), need);
      free.set(fk, r2(f - fromFree));
      added = r2(added + need - fromFree);
      // The books sold more than they held: the count is after those sales, so the opening covers them too.
      if (f < 0 && !covered.has(fk)) {
        sold = r2(-f);
        covered.add(fk);
        free.set(fk, 0);
      }
    }
    if (added + sold > 0) {
      const id = String(x.item._id);
      const price = x.price || x.item.rate || 0;
      const o = opening.get(id) || { item: id, sku: x.item.sku, name: x.item.name, wh: x.wh, whKey: whKey(x.wh), warehouseName: x.wh?.name || primary?.name || "Primary", qty: 0, sold: 0, price, priceFrom: x.price ? "file" : "item", cost: r2((price * pct) / 100), existing: x.item.openingStock || 0, existingRate: x.item.openingStockRate || 0, existingWh: x.item.openingStock ? whKey(x.item.openingWarehouse ? { _id: x.item.openingWarehouse } : null) : "", existingDate: x.item.openingStockDate || null };
      if (o.whKey !== whKey(x.wh)) {
        skipped.push({ sku: x.item.sku, name: x.item.name, rack: x.code, qty: x.qty, reason: "Stock in two warehouses: opening stock is for one warehouse — add the rest with an inventory adjustment" });
      } else {
        o.qty = r2(o.qty + added);
        o.sold = r2(o.sold + sold);
        opening.set(id, o);
      }
    }
    // Stock this import (or an earlier run of it) put on the rack that is in fact blocked for orders: taken off the
    // rack and off the item's opening stock (only opening stock that came from a stock import).
    if (need < 0 && x.blockedOff > 0 && x.item.stockImportRef && (x.item.openingStock || 0) > 0) {
      const id = String(x.item._id);
      const c = cuts.get(id) || { item: id, sku: x.item.sku, name: x.item.name, from: x.item.openingStock || 0, rate: x.item.openingStockRate || 0, qty: 0 };
      c.qty = r2(Math.min(c.from, c.qty + Math.min(-need, x.blockedOff)));
      cuts.set(id, c);
    }
    if (need) rackMoves.push({ item: String(x.item._id), sku: x.item.sku, name: x.item.name, rack: x.code, warehouse: x.wh, warehouseName: x.wh?.name || primary?.name || "Primary", now, target: x.qty, move: need, fromFree, added: r2(added + sold) });
  }
  const openingRows = [];
  for (const o of opening.values()) {
    if (o.existing && o.existingWh !== o.whKey) {
      skipped.push({ sku: o.sku, name: o.name, rack: "", qty: o.qty + o.sold, reason: "The item already has opening stock in another warehouse — add this with an inventory adjustment" });
      continue;
    }
    const qty = r2(o.qty + o.sold);
    const value = r2(qty * o.cost);
    const total = r2(o.existing + qty);
    const oldValue = r2(o.existing * o.existingRate);
    openingRows.push({ ...o, wh: undefined, addQty: qty, value, newOpening: total, newRate: total ? Math.round(((oldValue + value) / total) * 10000) / 10000 : 0, date: o.existingDate ? ymd(o.existingDate) : openDate, warn: o.price ? "" : "No selling price — valued at 0" });
  }
  const store = await ShopifyStore.findOne({ organization: org }, { inventorySync: 1 }).lean();
  const toCreate = [...onShopify.entries()].map(([k, line]) => {
    const mine = rows.filter((x) => up(x.sku) === k);
    return { sku: line.sku, name: mine[0]?.name || "", shopifyTitle: [line.title, line.variantTitle].filter(Boolean).join(" - "), qty: r2(mine.reduce((s, x) => s + Math.max(0, x.qty), 0)), racks: mine.filter((x) => x.qty > 0).map((x) => `${x.rack || "UNASSIGNED"}: ${x.qty}`), line };
  });
  const openingCuts = [...cuts.values()].filter((c) => c.qty > 0 && !opening.has(c.item)).map((c) => ({ ...c, to: r2(c.from - c.qty), value: r2(c.qty * c.rate) }));
  const openingValue = r2(openingRows.reduce((s, o) => s + o.value, 0));
  const cutValue = r2(openingCuts.reduce((s, c) => s + c.value, 0));
  return {
    hash,
    percent: pct,
    date: openDate,
    rows: rows.length,
    skus: new Set(rows.map((r) => up(r.sku))).size,
    missing: [...missing.values()].sort((a, b) => b.qty - a.qty),
    missingQty: r2([...missing.values()].reduce((s, m) => s + m.qty, 0)),
    fromShopify: toCreate.map(({ line, ...m }) => m).sort((a, b) => b.qty - a.qty),
    matched: new Set(rows.filter((r) => bySku.has(up(r.sku)) && !bySku.get(up(r.sku)).isNew).map((r) => up(r.sku))).size,
    shopifyError,
    skipped,
    negatives,
    trackOn: [...trackOn.values()],
    virtual: { items: virtual.size, total: r2([...virtual.values()].reduce((s, v) => s + v.qty, 0)), changes: virtualChanges },
    racks: { create: [...newRacks.values()].map((r) => ({ code: r.code, warehouseName: r.warehouseName })), moves: rackMoves, total: r2([...onRack.values()].reduce((s, x) => s + x.qty, 0)) },
    zakat: { changes: [...zakat.values()].filter((z) => (Number(z.item.zakatCost) || 0) !== z.cost).map((z) => ({ item: String(z.item._id), sku: z.item.sku, name: z.item.name, from: Number(z.item.zakatCost) || 0, to: z.cost })), inFile: zakat.size },
    opening: { rows: openingRows, qty: r2(openingRows.reduce((s, o) => s + o.addQty, 0)), value: openingValue, noPrice: openingRows.filter((o) => !o.price).length },
    // What the books gain: Inventory (asset) and Opening Balance Equity, both by the opening stock's value.
    accounts: { inventory: r2(openingValue - cutValue), openingEquity: r2(openingValue - cutValue) },
    blocked: rows.blocked || { items: 0, units: 0, rows: [] },
    openingCuts: { rows: openingCuts, qty: r2(openingCuts.reduce((s, c) => s + c.qty, 0)), value: cutValue },
    oldDrafts: drafts.map((a) => a.number),
    warehouses: [...whMap.entries()].map(([from, to]) => ({ from, to })),
    shopifySync: !!store?.inventorySync,
    _internal: { trackOn, toCreate, shop, virtual, newRacks, rackMoves, openingRows, drafts, opening, rackWh, whKey, openingCuts },
  };
}

const strip = ({ _internal, ...p }) => p;
async function preview(org, buffer, opts = {}) {
  return strip(await plan(org, buffer, opts));
}

async function apply(org, user, buffer, opts = {}) {
  const step = opts.onStep || (() => {});
  // First create the items that are on Shopify but not in OrdexaGo, then work everything out again with them.
  step("Checking the file");
  const first = await plan(org, buffer, opts);
  let created = 0;
  if (first._internal.toCreate.length) {
    const { itemFor } = require("./shopify/catalog");
    let i = 0;
    for (const m of first._internal.toCreate) {
      step(`Creating items from Shopify (${++i} of ${first._internal.toCreate.length})`);
      const { item, created: made } = await itemFor(org, m.line, first._internal.shop);
      if (m.line.inventoryItemId && item.shopifyVariantId === m.line.variantId && !item.shopifyInventoryItemId) await Item.updateOne({ _id: item._id }, { shopifyInventoryItemId: m.line.inventoryItemId });
      if (made) created++;
    }
  }
  // Inventory tracking on for items with stock on racks (needed to hold stock).
  const turnOn = [...first._internal.trackOn.keys()].filter((id) => !id.startsWith("new:"));
  if (turnOn.length) await Item.updateMany({ _id: { $in: turnOn }, organization: org }, { $set: { trackInventory: true } });
  if (first._internal.toCreate.length || turnOn.length) step("Checking the file again with the new items");
  const p = first._internal.toCreate.length || turnOn.length ? await plan(org, buffer, opts) : first;
  // Anything still not created (shouldn't happen) is left alone.
  const real = (id) => !String(id).startsWith("new:");
  p.virtual.changes = p.virtual.changes.filter((v) => real(v.item));
  p.zakat.changes = p.zakat.changes.filter((z) => real(z.item));
  p._internal.openingRows = p._internal.openingRows.filter((o) => real(o.item));
  p._internal.rackMoves = p._internal.rackMoves.filter((m) => real(m.item));
  const { virtual, newRacks, rackMoves, openingRows, drafts, opening, rackWh, whKey } = p._internal;
  // 1. Virtual stock (replaced with the file's total) — in batches, so thousands of items take seconds.
  const bulk = async (ops, label) => {
    for (let i = 0; i < ops.length; i += 500) {
      step(`${label} (${Math.min(i + 500, ops.length)} of ${ops.length})`);
      await Item.bulkWrite(ops.slice(i, i + 500), { ordered: false });
    }
  };
  // Items on the Shopify store get stock sync turned on, so the virtual stock reaches Shopify.
  const onStore = (it) => it && !it.seller && (it.shopifyVariantId || (it.shopifyLinks || []).some((l) => l.variantId));
  await bulk(
    p.virtual.changes.map((v) => ({ updateOne: { filter: { _id: v.item, organization: org }, update: { $set: { virtualStock: v.to, ...(onStore(virtual.get(String(v.item))?.item) ? { shopifySync: true } : {}) } } } })),
    "Virtual stock",
  );
  // 1b. Zakat cost from the file's cost price (for profit and Shopify's cost per item; not the accounts).
  await bulk(p.zakat.changes.map((z) => ({ updateOne: { filter: { _id: z.item, organization: org }, update: { $set: { zakatCost: z.to } } } })), "ZC");
  step("Racks and opening stock");
  // 2. Racks that don't exist yet.
  const made = new Map();
  for (const [k, r] of newRacks) made.set(k, await Rack.create({ organization: org, warehouse: r.wh?._id || null, code: r.code, name: "" }));
  const racks = await Rack.find({ organization: org }).lean();
  const rackId = (wh, code) => racks.find((r) => r.code === code && rackWh(r) === whKey(wh))?._id;
  // 3. Opening stock (added to any the item already has, at the combined average cost).
  // An item that already got this file's opening stock (a run cut off half-way) isn't given it twice.
  let openingSet = 0;
  const done = new Set((await Item.find({ _id: { $in: openingRows.map((o) => o.item) }, organization: org }).select("+stockImportRef").lean()).filter((i) => i.stockImportRef === p.hash).map((i) => String(i._id)));
  for (const o of openingRows) {
    if (done.has(String(o.item))) continue;
    const wh = opening.get(o.item)?.wh;
    await Item.updateOne(
      { _id: o.item, organization: org },
      { openingStock: o.newOpening, openingStockRate: o.newRate, openingStockDate: new Date(`${o.date}T00:00:00+05:30`), openingWarehouse: wh?._id || null, stockImportRef: p.hash },
    );
    openingSet++;
  }
  // 3b. Blocked units an earlier import counted as opening stock come off it (same rate, so the value drops by
  // qty × rate).
  for (const c of p._internal.openingCuts || []) {
    await Item.updateOne({ _id: c.item, organization: org, openingStock: c.from }, { $set: { openingStock: c.to } });
    console.log(`[stock-import] opening stock ${c.sku}: ${c.from} → ${c.to} (blocked for orders)`);
  }
  // 4. Drafts from an earlier run are replaced by the opening stock.
  for (const a of drafts) await InventoryAdjustment.deleteOne({ _id: a._id, organization: org, status: "draft" });
  // 5. Put away on (or take off) the racks.
  let moved = 0;
  for (const m of rackMoves) {
    const id = rackId(m.warehouse, m.rack);
    if (!id) continue;
    await RackMove.create({ organization: org, item: m.item, warehouse: m.warehouse?._id || null, from: m.move < 0 ? id : null, to: m.move > 0 ? id : null, qty: Math.abs(m.move), note: "Stock import", user: user?.name || "" });
    moved++;
  }
  // Send the new stock to Shopify now (in the background).
  setImmediate(() => require("./shopify/inventory").pushOrg(String(org)).then((r) => console.log(`[stock-import] Shopify push: ${JSON.stringify(r).slice(0, 300)}`)).catch((e) => console.error(`[stock-import] Shopify push failed: ${e.message}`)));
  return { ...strip(p), done: { trackingOn: turnOn.length, itemsCreated: created, zakatSet: p.zakat.changes.length, virtualSet: p.virtual.changes.length, virtualItems: virtual.size, racksCreated: made.size, rackMoves: moved, openingSet, openingValue: p.opening.value, openingCut: p.openingCuts.qty, openingCutValue: p.openingCuts.value, draftsRemoved: drafts.map((a) => a.number) } };
}

module.exports = { preview, apply, findOnShopify, shopifyStoreOf, _readRows: readRows };
