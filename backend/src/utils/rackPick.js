/**
 * Racks in the daily work: which rack to pick each order's items from (pick list), the rack actually picked from
 * (a move off the rack, so rack counts stay true when the sale takes the stock out), and which rack a returned item
 * goes back on (a put-away move). Racks only say where stock sits; the books never change here.
 */
const Rack = require("../models/Rack");
const RackMove = require("../models/RackMove");
const Item = require("../models/Item");
const ShopifyOrder = require("../models/ShopifyOrder");
const { stockView } = require("./stockview");

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const NO_RACK = "";

// Order lines that come off this company's shelves: stock-tracked products, not a marketplace seller's.
async function stockLines(org, orders) {
  const ids = [...new Set(orders.flatMap((o) => (o.lines || []).filter((l) => l.item && l.quantity > 0).map((l) => String(l.item._id || l.item))))];
  const items = new Map((await Item.find({ organization: org, _id: { $in: ids } }, { name: 1, sku: 1, image: 1, trackInventory: 1, seller: 1 }).lean()).filter((i) => i.trackInventory && !i.seller).map((i) => [String(i._id), i]));
  return { items, ids: [...items.keys()] };
}

/**
 * Pick list for orders: each line given racks greedily (racks in code order, then stock not on a rack), grouped
 * by rack. Orders already picked are left out (listed in `skipped`).
 */
async function pickList(org, orders) {
  const todo = orders.filter((o) => !o.picked?.at);
  const { items, ids } = await stockLines(org, todo);
  const { rows } = ids.length ? await stockView(org, { itemIds: ids }) : { rows: [] };
  const left = new Map(rows.map((r) => [String(r._id), { racks: r.racks.map((x) => ({ ...x })), free: r2(r.unassigned.reduce((a, u) => a + u.qty, 0)) }]));
  const groups = new Map(); // rack code → { rack, code, lines: Map(item → line) }
  const perOrder = [];
  const add = (code, it, qty, o) => {
    if (!groups.has(code)) groups.set(code, { code, lines: new Map() });
    const g = groups.get(code);
    const k = String(it._id);
    if (!g.lines.has(k)) g.lines.set(k, { item: k, name: it.name, sku: it.sku || "", image: it.image || "", qty: 0, orders: [], racks: [] });
    const line = g.lines.get(k);
    line.qty = r2(line.qty + qty);
    line.orders.push({ id: String(o._id), name: o.name, qty });
  };
  for (const o of todo) {
    const picks = [];
    for (const l of o.lines || []) {
      const it = l.item && items.get(String(l.item._id || l.item));
      if (!it || !(l.quantity > 0)) continue;
      const st = left.get(String(it._id)) || { racks: [], free: 0 };
      let need = l.quantity;
      for (const x of st.racks) {
        if (need <= 0) break;
        const take = Math.min(x.qty, need);
        if (take <= 0) continue;
        x.qty = r2(x.qty - take);
        need = r2(need - take);
        add(x.code, it, take, o);
        picks.push({ item: String(it._id), rack: x.code, qty: take });
      }
      if (need > 0) {
        const take = need;
        st.free = r2(st.free - take);
        add(NO_RACK, it, take, o);
        picks.push({ item: String(it._id), rack: NO_RACK, qty: take, short: st.free < 0 });
      }
    }
    if (picks.length) perOrder.push({ id: String(o._id), name: o.name, picks });
  }
  // Every rack holding each item (for changing the rack on a line).
  const holds = new Map(rows.map((r) => [String(r._id), r.racks.map((x) => ({ code: x.code, qty: x.qty }))]));
  const list = [...groups.values()]
    .sort((a, b) => (a.code === NO_RACK) - (b.code === NO_RACK) || a.code.localeCompare(b.code, undefined, { numeric: true }))
    .map((g) => ({ rack: g.code, lines: [...g.lines.values()].map((x) => ({ ...x, racks: holds.get(x.item) || [] })).sort((a, b) => a.sku.localeCompare(b.sku)) }));
  return { racks: list, orders: perOrder, skipped: orders.filter((o) => o.picked?.at).map((o) => ({ id: String(o._id), name: o.name, at: o.picked.at })) };
}

const byCode = async (org) => new Map((await Rack.find({ organization: org }).lean()).map((r) => [r.code.toUpperCase(), r]));

/**
 * Record what was picked: per order, the rack each item came from. A move off the rack (to "not on a rack") per
 * rack line; the sale then takes the stock out. Once per order.
 */
async function confirmPicks(org, picks, user) {
  const racks = await byCode(org);
  const orders = new Map((await ShopifyOrder.find({ organization: org, _id: { $in: [...new Set(picks.map((p) => p.order))] } }, { name: 1, picked: 1, status: 1 }).lean()).map((o) => [String(o._id), o]));
  const errors = [];
  // Enough on each rack for everything taken from it in this batch.
  const need = new Map();
  for (const p of picks) {
    const o = orders.get(String(p.order));
    if (!o) errors.push(`Order ${p.order} not found`);
    else if (o.picked?.at) continue;
    const code = String(p.rack || "").trim().toUpperCase();
    if (!code) continue;
    if (!racks.has(code)) errors.push(`No rack ${code}`);
    else need.set(`${p.item}|${code}`, r2((need.get(`${p.item}|${code}`) || 0) + Number(p.qty)));
  }
  if (need.size) {
    const { rows } = await stockView(org, { itemIds: [...new Set([...need.keys()].map((k) => k.split("|")[0]))] });
    const by = new Map(rows.map((r) => [String(r._id), r]));
    for (const [k, q] of need) {
      const [item, code] = k.split("|");
      const r = by.get(item);
      const on = r?.racks.find((x) => x.code === code)?.qty || 0;
      if (q > on) errors.push(`${r?.sku || r?.name || "Item"}: only ${on} on rack ${code} (picking ${q})`);
    }
  }
  if (errors.length) throw new Error(errors.join(" · "));
  const done = [];
  for (const [id, o] of orders) {
    if (o.picked?.at) continue;
    const mine = picks.filter((p) => String(p.order) === id && Number(p.qty) > 0);
    if (!mine.length) continue;
    // Claim the order first, so a second click can't pick it twice.
    const c = await ShopifyOrder.updateOne({ _id: id, organization: org, "picked.at": { $exists: false } }, { $set: { picked: { at: new Date(), by: user?.name || "", lines: mine.map((p) => ({ item: p.item, rack: String(p.rack || "").toUpperCase(), qty: Number(p.qty) })) } } });
    if (!c.modifiedCount) continue;
    for (const p of mine) {
      const rack = racks.get(String(p.rack || "").trim().toUpperCase());
      if (!rack) continue;
      await RackMove.create({ organization: org, item: p.item, warehouse: rack.warehouse || null, from: rack._id, to: null, qty: Number(p.qty), note: `Picked for ${o.name}`, user: user?.name || "", sourceType: "order_pick", sourceId: o._id });
    }
    done.push(o.name);
  }
  return { picked: done };
}

/**
 * Where returned items go back: the rack the order was picked from, else the rack holding most of the item, else
 * the rack it was last put on. `lines` = [{ item, qty, order? }].
 */
async function putAwayPlan(org, lines, { order } = {}) {
  const ids = [...new Set(lines.map((l) => String(l.item)))];
  const items = new Map((await Item.find({ organization: org, _id: { $in: ids } }, { name: 1, sku: 1, image: 1, trackInventory: 1, seller: 1 }).lean()).filter((i) => i.trackInventory && !i.seller).map((i) => [String(i._id), i]));
  if (!items.size) return [];
  const allRacks = await Rack.find({ organization: org, active: { $ne: false } }).sort({ code: 1 }).lean();
  if (!allRacks.length) return [];
  const { rows } = await stockView(org, { itemIds: [...items.keys()] });
  const by = new Map(rows.map((r) => [String(r._id), r]));
  const rackCode = new Map(allRacks.map((r) => [String(r._id), r.code]));
  const out = [];
  for (const l of lines) {
    const it = items.get(String(l.item));
    if (!it) continue;
    const r = by.get(String(l.item));
    const picked = (order?.picked?.lines || []).find((p) => String(p.item) === String(l.item) && p.rack)?.rack || "";
    const most = [...(r?.racks || [])].sort((a, b) => b.qty - a.qty)[0]?.code || "";
    let last = "";
    if (!picked && !most) {
      const m = await RackMove.findOne({ organization: org, item: l.item, to: { $ne: null } }).sort({ createdAt: -1 }).lean();
      last = m ? rackCode.get(String(m.to)) || "" : "";
    }
    out.push({ item: String(it._id), name: it.name, sku: it.sku || "", image: it.image || "", qty: Number(l.qty) || 1, suggest: picked || most || last, why: picked ? "picked from" : most ? "where it's kept" : last ? "last put on" : "", racks: (r?.racks || []).map((x) => ({ code: x.code, qty: x.qty })) });
  }
  return out;
}

/** Put returned items on racks (from "not on a rack"). Not checked against stock: the credit note may still be on its way. */
async function putAway(org, lines, { note = "", user } = {}) {
  const racks = await byCode(org);
  const bad = lines.filter((l) => !racks.has(String(l.rack || "").trim().toUpperCase())).map((l) => l.rack);
  if (bad.length) throw new Error(`No rack ${bad.join(", ")}`);
  const items = new Map((await Item.find({ organization: org, _id: { $in: lines.map((l) => l.item) } }, { name: 1, trackInventory: 1 }).lean()).map((i) => [String(i._id), i]));
  const done = [];
  for (const l of lines) {
    const it = items.get(String(l.item));
    if (!it?.trackInventory) throw new Error("That product doesn't track stock");
    const rack = racks.get(String(l.rack).trim().toUpperCase());
    await RackMove.create({ organization: org, item: l.item, warehouse: rack.warehouse || null, from: null, to: rack._id, qty: Number(l.qty), note: note.slice(0, 200), user: user?.name || "", sourceType: "return_putaway" });
    done.push(`${l.qty} × ${it.name} → ${rack.code}`);
  }
  return { done };
}

module.exports = { pickList, confirmPicks, putAwayPlan, putAway, NO_RACK };
