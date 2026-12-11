/**
 * Stock Room: a photo view of stock on hand, read-only. The numbers are the inventory's (bills and other ins add,
 * invoices and other outs take away), so it always matches Items → Inventory. Mounted at /api/stock-room.
 */
const router = require("express").Router();
const Item = require("../models/Item");
const Organization = require("../models/Organization");
const { ah, HttpError } = require("../utils/http");
const { loadStock } = require("../utils/inventory");

// Stock is worked out from every document: kept for a minute per company so scrolling stays quick.
const cache = new Map();
async function stockOf(org) {
  const k = String(org);
  const hit = cache.get(k);
  if (hit && hit.at > Date.now() - 60000) return hit.stock;
  const stock = await loadStock(org);
  cache.set(k, { at: Date.now(), stock });
  if (cache.size > 50) cache.delete(cache.keys().next().value);
  return stock;
}

router.use(
  ah(async (req, res, next) => {
    const o = await Organization.findById(req.org, { stockRoom: 1 }).lean();
    if (o && o.stockRoom === false) throw new HttpError(403, "The Stock Room is turned off (Settings → Preferences)");
    next();
  }),
);

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const imageOf = (it) => it.image || (it.shopifyLinks || []).find((l) => l.image)?.image || "";

// Stock with racks (stock view): kept for a minute per company; cleared after a move or a virtual stock change.
const viewCache = new Map();
async function viewOf(org) {
  const k = String(org);
  const hit = viewCache.get(k);
  if (hit && hit.at > Date.now() - 60000) return hit.view;
  const { stockView } = require("../utils/stockview");
  const view = await stockView(org);
  viewCache.set(k, { at: Date.now(), view });
  if (viewCache.size > 50) viewCache.delete(viewCache.keys().next().value);
  return view;
}
const fresh = (org) => {
  viewCache.delete(String(org));
  cache.delete(String(org));
};
const LOW = 5; // low stock: more than 0 and less than 5

// ?q= (name or SKU), ?rack= (rack code, or "none" = not on a rack), ?stock= in | out | low | virtual,
// ?offset=, ?limit= — the next batch as the page scrolls. Qty = stock in the books (on racks + not on a rack);
// virtual stock is shown on its own.
router.get(
  "/",
  ah(async (req, res) => {
    const q = String(req.query.q || "").trim().toLowerCase();
    const rack = String(req.query.rack || "").trim().toUpperCase();
    const want = String(req.query.stock || "");
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 40));
    const { rows: view, racks } = await viewOf(req.org);
    let list = view.filter((it) => it.active !== false && !it.seller);
    const items = new Map((await Item.find({ organization: req.org, type: { $ne: "service" } }, { image: 1, "shopifyLinks.image": 1, "shopifyLinks.sku": 1, unit: 1 }).lean()).map((i) => [String(i._id), i]));
    list = list.filter((it) => items.has(String(it._id)));
    if (q)
      list = list.filter(
        (it) =>
          String(it.name || "").toLowerCase().includes(q) ||
          String(it.sku || "").toLowerCase().includes(q) ||
          (items.get(String(it._id))?.shopifyLinks || []).some((l) => String(l.sku || "").toLowerCase().includes(q)),
      );
    let rows = list.map((it) => {
      const free = r2((it.unassigned || []).reduce((s, u) => s + u.qty, 0));
      const onRack = rack && rack !== "NONE" ? r2((it.racks || []).filter((x) => x.code === rack).reduce((s, x) => s + x.qty, 0)) : null;
      const src = items.get(String(it._id)) || {};
      return {
        _id: it._id,
        name: it.name,
        sku: it.sku || "",
        unit: src.unit || "",
        category: it.category || "",
        image: imageOf({ image: it.image, shopifyLinks: src.shopifyLinks }),
        qty: r2(it.onHand),
        virtual: r2(it.virtual),
        tracked: it.trackInventory,
        racks: (it.racks || []).map((x) => ({ rack: x.rack, code: x.code, warehouse: x.warehouseName, qty: x.qty })),
        notOnRack: free,
        onRack, // qty on the chosen rack
      };
    });
    if (rack === "NONE") rows = rows.filter((r) => r.notOnRack > 0);
    else if (rack) rows = rows.filter((r) => r.onRack > 0);
    const base = (r) => (r.onRack !== null && r.onRack !== undefined ? r.onRack : r.qty);
    if (want === "in") rows = rows.filter((r) => base(r) > 0);
    else if (want === "out") rows = rows.filter((r) => base(r) <= 0);
    else if (want === "low") rows = rows.filter((r) => base(r) > 0 && base(r) < LOW);
    else if (want === "virtual") rows = rows.filter((r) => r.virtual > 0);
    rows.sort((a, b) => (a.sku || a.name).localeCompare(b.sku || b.name, undefined, { numeric: true }));
    const totals = { items: rows.length, qty: r2(rows.reduce((s, r) => s + Math.max(0, base(r)), 0)), virtual: r2(rows.reduce((s, r) => s + r.virtual, 0)) };
    res.send({ rows: rows.slice(offset, offset + limit), total: rows.length, offset, limit, totals, racks: [...new Set((racks || []).map((r) => r.code))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), rackList: (racks || []).map((r) => ({ _id: r._id, code: r.code, warehouse: r.warehouse ? String(r.warehouse) : "" })) });
  }),
);

// Virtual stock (made-to-order quantity shown on Shopify, not in the books): the only stock the Stock Room adds.
router.post(
  "/:id/virtual",
  ah(async (req, res) => {
    const Joi = require("joi");
    const { validate } = require("../utils/http");
    const d = validate(Joi.object({ add: Joi.number().min(-100000).max(100000).required().label("Quantity"), note: Joi.string().allow("").max(200) }), req.body);
    const it = await Item.findOne({ _id: req.params.id, organization: req.org });
    if (!it) throw new HttpError(404, "Item not found");
    const before = it.virtualStock || 0;
    const after = Math.max(0, r2(before + d.add));
    it.virtualStock = after;
    // On the Shopify store: sync on, so the virtual stock reaches Shopify.
    if (!it.seller && (it.shopifyVariantId || (it.shopifyLinks || []).some((l) => l.variantId))) it.shopifySync = true;
    await it.save();
    require("../utils/shopify/inventory").schedulePush(String(req.org), 2000);
    await require("../utils/audit").log(req, "virtual_stock", { target: it.sku || it.name, meta: { from: before, to: after, note: d.note || "" } });
    fresh(req.org);
    res.send({ virtual: after });
  }),
);

/* ---------- Shopify: what this item shows there, and "Send to Shopify now" ---------- */
async function shopifyState(org, itemId) {
  const ShopifyStore = require("../models/ShopifyStore");
  const inv = require("../utils/shopify/inventory");
  const store = await ShopifyStore.findOne({ organization: org });
  const it = await Item.findOne({ _id: itemId, organization: org });
  if (!it) throw new HttpError(404, "Item not found");
  const targets = [...(it.shopifyVariantId ? [{ variantId: it.shopifyVariantId, inventoryItemId: it.shopifyInventoryItemId, title: "" }] : []), ...(it.shopifyLinks || []).map((l) => ({ variantId: l.variantId, inventoryItemId: l.inventoryItemId, title: l.title || "" }))].filter((t) => t.variantId);
  const out = { storeConnected: !!store?.connected, storeSync: !!store?.inventorySync, location: store?.locationName || "", linked: targets.length > 0, sync: it.shopifySync === true, seller: !!it.seller, willShow: null, variants: [], lastErrors: store?.pushStatus?.errors || [] };
  if (!store) {
    const shared = await ShopifyStore.findOne({ sharedWith: org, connected: true }).populate("organization", "name").lean();
    if (shared) out.sharedFrom = shared.organization?.name || "the store's company";
    return out;
  }
  const v = (await require("../utils/stockview").stockView(org, { itemIds: [it._id] })).rows[0];
  out.willShow = v ? v.shopifyIfOn ?? v.shopify : null;
  const live = store.connected && store.locationId && targets.some((t) => t.inventoryItemId) ? await inv.shopifyAvailable(store, targets.map((t) => t.inventoryItemId)).catch(() => null) : null;
  out.variants = targets.map((t) => ({ variantId: t.variantId, title: t.title, lastSent: (it.shopifyPushed || {})[t.variantId] ?? null, shopifyNow: live && t.inventoryItemId ? live.get(t.inventoryItemId) ?? null : null }));
  return out;
}

router.get(
  "/:id/shopify",
  ah(async (req, res) => res.send(await shopifyState(req.org, req.params.id)))
);

// Link by exact SKU if not linked yet, switch its sync on, and send its stock now (checked against Shopify).
router.post(
  "/:id/shopify-push",
  ah(async (req, res) => {
    const ShopifyStore = require("../models/ShopifyStore");
    const inv = require("../utils/shopify/inventory");
    const store = await ShopifyStore.findOne({ organization: req.org });
    if (!store?.connected) throw new HttpError(400, "This company's Shopify store isn't connected");
    if (!store.inventorySync || !store.locationId) throw new HttpError(400, "Stock sync to Shopify is off — turn it on in Settings → Shopify");
    const it = await Item.findOne({ _id: req.params.id, organization: req.org });
    if (!it) throw new HttpError(404, "Item not found");
    if (it.seller) throw new HttpError(400, "This is a seller's item; sellers manage their own Shopify stock");
    let linkedNow = "";
    if (!it.shopifyVariantId && !(it.shopifyLinks || []).some((l) => l.variantId)) {
      const sku = String(it.sku || "").trim();
      if (!sku) throw new HttpError(400, "This item isn't linked to a Shopify product and has no SKU to find it by — link it from the item's page");
      const hits = (await inv.searchVariants(store, sku)).filter((x) => x.sku.toLowerCase() === sku.toLowerCase());
      if (hits.length !== 1) throw new HttpError(400, hits.length ? `${hits.length} Shopify products have the SKU ${sku} — link the right one from the item's page` : `No Shopify product has the SKU ${sku} — link it from the item's page`);
      it.shopifyLinks = [...(it.shopifyLinks || []), { variantId: hits[0].variantId, inventoryItemId: hits[0].inventoryItemId, sku: hits[0].sku, title: hits[0].title, image: hits[0].image }];
      linkedNow = hits[0].title;
    }
    it.shopifySync = true;
    it.shopifySyncByUser = false;
    await it.save();
    const r = await inv.pushOrg(String(req.org), { itemIds: [it._id], verify: true });
    await require("../utils/audit").log(req, "shopify_stock_push", { target: it.sku || it.name, meta: { linkedNow, pushed: r.pushed, errors: (r.errors || []).slice(0, 3) } });
    res.send({ linkedNow, result: r, state: await shopifyState(req.org, it._id) });
  })
);

// Move stock between racks (or onto / off a rack), only what's there: 5 from GATE (50) to MASJID leaves 45.
router.post(
  "/:id/move",
  ah(async (req, res) => {
    const Joi = require("joi");
    const { validate } = require("../utils/http");
    const Rack = require("../models/Rack");
    const RackMove = require("../models/RackMove");
    const d = validate(Joi.object({ from: Joi.string().allow(null, ""), to: Joi.string().allow(null, ""), qty: Joi.number().greater(0).required().label("Quantity") }), req.body);
    if (!d.from && !d.to) throw new HttpError(400, "Choose the racks");
    if (d.from && d.from === d.to) throw new HttpError(400, "Choose a different rack");
    const [from, to] = await Promise.all([d.from ? Rack.findOne({ _id: d.from, organization: req.org }) : null, d.to ? Rack.findOne({ _id: d.to, organization: req.org }) : null]);
    if ((d.from && !from) || (d.to && !to)) throw new HttpError(400, "Rack not found");
    if (from && to && String(from.warehouse || "") !== String(to.warehouse || "")) throw new HttpError(400, "Those racks are in different warehouses");
    const { stockView } = require("../utils/stockview");
    const r = (await stockView(req.org, { itemIds: [req.params.id] })).rows[0];
    if (!r) throw new HttpError(404, "Item not found");
    if (!r.trackInventory) throw new HttpError(400, "This item doesn't track stock");
    const wh = from || to;
    if (from) {
      const on = r.racks.find((x) => x.rack === String(from._id))?.qty || 0;
      if (d.qty > on) throw new HttpError(400, `Only ${on} on rack ${from.code}`);
    } else {
      const free = r.unassigned.filter((u) => !wh.warehouse || u.warehouse === String(wh.warehouse)).reduce((s, u) => s + u.qty, 0);
      if (d.qty > free) throw new HttpError(400, `Only ${Math.max(0, free)} not on a rack`);
    }
    await RackMove.create({ organization: req.org, item: r._id, warehouse: wh.warehouse || null, from: from?._id || null, to: to?._id || null, qty: d.qty, note: "Stock Room", user: req.user?.name || "" });
    fresh(req.org);
    const after = (await stockView(req.org, { itemIds: [req.params.id] })).rows[0];
    res.send({ racks: after.racks.map((x) => ({ rack: x.rack, code: x.code, qty: x.qty })), notOnRack: r2(after.unassigned.reduce((s, u) => s + u.qty, 0)) });
  }),
);

// One item's recent ins and outs, newest first, with the balance after each.
router.get(
  "/:id/history",
  ah(async (req, res) => {
    const it = await Item.findOne({ _id: req.params.id, organization: req.org }, { name: 1, sku: 1, unit: 1, image: 1, "shopifyLinks.image": 1 }).lean();
    if (!it) throw new HttpError(404, "Item not found");
    const st = (await stockOf(req.org)).items[String(it._id)];
    const moves = (st?.moves || [])
      .filter((m) => m.qtyIn || m.qtyOut || m.transfer)
      .map((m) => ({
        date: m.date,
        type: m.type || "",
        number: m.number || "",
        party: m.party || "",
        in: r2(m.qtyIn),
        out: r2(m.qtyOut),
        transfer: m.transfer ? r2(m.transfer) : 0,
        balance: r2(m.qty),
      }))
      .reverse();
    const limit = Math.min(500, parseInt(req.query.limit, 10) || 100);
    const RackMove = require("../models/RackMove");
    const rackMoves = (await RackMove.find({ organization: req.org, item: it._id }).sort({ createdAt: -1 }).limit(100).populate("from to", "code").lean()).map((m) => ({ at: m.createdAt, from: m.from?.code || "", to: m.to?.code || "", qty: m.qty, note: m.note || "", user: m.user || "" }));
    const v = (await viewOf(req.org)).rows.find((x) => String(x._id) === String(it._id));
    res.send({ item: { _id: it._id, name: it.name, sku: it.sku || "", unit: it.unit || "", image: imageOf(it) }, qty: r2(st?.qty), virtual: r2(v?.virtual), racks: (v?.racks || []).map((x) => ({ rack: x.rack, code: x.code, warehouse: x.warehouseName, warehouseId: x.warehouse, qty: x.qty })), notOnRack: r2((v?.unassigned || []).reduce((s, u) => s + u.qty, 0)), tracked: !!v?.trackInventory, moves: moves.slice(0, limit), more: moves.length > limit, rackMoves });
  }),
);

module.exports = router;
