/**
 * Daily marketplace stock (Amazon). The owner uploads Amazon's daily MTR "CUSTOM" report (B2C / B2B, zipped or
 * not) every day; OrdexaGo takes the stock out for each order line once and puts it back once:
 *   • Shipment / FreeReplacement rows of this company's GSTIN that left our own premises — self-ship (MFN), or
 *     Amazon-fulfilled from one of our own warehouses (Seller Flex, e.g. KNSF) — take stock out (one inventory
 *     adjustment per shipment day, reason "Amazon orders", at cost to COGS — the same books an invoice makes).
 *     Amazon's own fulfilment centres (DEL4, DED3 … another state's GSTIN) are not in our books: skipped.
 *   • Refund within 24 hours of shipping, or Cancel of a counted line: the parcel never left → stock back at once.
 *   • Refund later than that: the line waits for its parcel — the return scan (Amazon order ID scanned / typed)
 *     or "Received" puts the stock back. A scan before the refund also puts it back. Never twice (claimed per line).
 * The month-end MTR import then makes money-only invoices / credit notes for these orders (no stock).
 * Shopify stock follows automatically (every adjustment schedules a push).
 */
const crypto = require("crypto");
const Line = require("../models/MarketStockLine");
const Item = require("../models/Item");
const Organization = require("../models/Organization");
const A = require("./import/amazon");

const QUICK_HOURS = 24;
const plans = new Map();
const sweep = () => {
  const old = Date.now() - 2 * 3600000;
  for (const [k, v] of plans) if (v.at < old) plans.delete(k);
};

// Amazon dates: "16/12/26 13:07" (daily custom report), "16/12/2026 13:07:00", "2026-12-16 13:07:00" or ISO with
// an offset. Without an offset the time is India time.
function dateOf(s) {
  const t = String(s || "").trim();
  if (!t) return null;
  let m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return new Date(Date.UTC(y, m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 5.5 * 3600000);
  }
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(t)) {
    const d = new Date(t);
    return isNaN(d) ? null : d;
  }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 5.5 * 3600000);
  return null;
}
const istDay = (d) => new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
const squash = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");

// SKU → stock product: the item's SKU or a linked Amazon SKU; spaces ignored ("AFR1449  A" = "AFR1449A"), "-FBA" too.
function matcher(items) {
  const by = new Map();
  for (const i of items) if (i.sku) by.set(squash(i.sku), i);
  for (const i of items) for (const a of i.amazonSkus || []) if (a) by.set(squash(a), i);
  return (sku) => {
    const s = squash(sku);
    if (!s) return null;
    return by.get(s) || by.get(s.replace(/[-_]?fba$/, "")) || by.get(s.replace(/^fba[-_]?/, "")) || null;
  };
}

// An Amazon order ID in what was scanned / typed (also 17 digits without dashes).
function orderIdsIn(codes) {
  const out = new Set();
  for (const c of [].concat(codes || [])) {
    const t = String(c || "").trim();
    for (const m of t.matchAll(/\d{3}-\d{7}-\d{7}/g)) out.add(m[0]);
    const bare = t.replace(/\D/g, "");
    if (/^\d{17}$/.test(bare) && !out.size) out.add(`${bare.slice(0, 3)}-${bare.slice(3, 10)}-${bare.slice(10)}`);
  }
  return [...out];
}

const ownList = (s) =>
  String(s || "KNSF")
    .split(/[\s,]+/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

/* ---------------- preview ---------------- */
async function preview(org, files, { ownWarehouses } = {}) {
  sweep();
  const o = await Organization.findById(org, { gstin: 1 }).lean();
  if (!o?.gstin) throw new Error("Add this company's GSTIN in Settings first: Amazon rows are matched by seller GSTIN");
  const gstin = o.gstin.toUpperCase();
  const own = ownList(ownWarehouses);
  const u = A.unpack(files);
  if (!u.mtr.length) throw new Error(`No Amazon MTR (B2C / B2B) CSV found${u.unknown.length ? ` — not recognised: ${u.unknown.join(", ")}` : ""}. Download the daily MTR report (Reports → Tax Document Library).`);
  const match = matcher(await Item.find({ organization: org }, { sku: 1, amazonSkus: 1, name: 1, trackInventory: 1, seller: 1 }).lean());
  const rows = u.mtr;
  const orderIds = [...new Set(rows.map((r) => String(r["Order Id"] || "").trim()).filter(Boolean))];
  const existing = await Line.find({ organization: org, source: "amazon", orderId: { $in: orderIds } }).lean();
  const byKey = new Map(existing.map((l) => [l.key, { ...l, id: String(l._id) }]));
  const skipped = { otherGstin: {}, amazonWarehouse: {}, already: 0, cancelNotCounted: 0, refundNotCounted: 0, refundAlready: 0, other: 0 };
  const unmatched = new Map();
  const outs = [];
  const retries = [];
  const backs = [];
  const awaits = [];
  const keyOf = (r) => String(r["Shipment Item Id"] || "").trim() || `${String(r["Order Id"] || "").trim()}|${squash(r.Sku)}|${r["Transaction Type"]}`;
  const order = { Shipment: 0, FreeReplacement: 0, Cancel: 1, Refund: 2 };
  rows.sort((a, b) => (order[a["Transaction Type"]] ?? 3) - (order[b["Transaction Type"]] ?? 3));
  for (const r of rows) {
    const type = String(r["Transaction Type"] || "").trim();
    const orderId = String(r["Order Id"] || "").trim();
    const g = String(r["Seller Gstin"] || "").trim().toUpperCase();
    if (g && g !== gstin) {
      skipped.otherGstin[g] = (skipped.otherGstin[g] || 0) + 1;
      continue;
    }
    if (!orderId) {
      skipped.other++;
      continue;
    }
    if (type === "Shipment" || type === "FreeReplacement") {
      const channel = String(r["Fulfillment Channel"] || "").trim().toUpperCase();
      const wh = String(r["Warehouse Id"] || "").trim().toUpperCase();
      if (channel === "AFN" && !own.includes(wh)) {
        skipped.amazonWarehouse[wh || "?"] = (skipped.amazonWarehouse[wh || "?"] || 0) + 1;
        continue;
      }
      const key = keyOf(r);
      const it = match(r.Sku);
      const stockItem = it && it.trackInventory && !it.seller ? it : null;
      const ex = byKey.get(key);
      if (ex) {
        if (["no_item", "failed"].includes(ex.state) && stockItem && !ex.refund?.at) retries.push({ id: ex.id, item: String(stockItem._id), name: stockItem.name, quantity: ex.quantity, shippedAt: ex.shippedAt, orderId });
        else skipped.already++;
        continue;
      }
      if (!stockItem) unmatched.set(String(r.Sku || "(no SKU)").trim(), (unmatched.get(String(r.Sku || "(no SKU)").trim()) || 0) + 1);
      const line = {
        key,
        orderId,
        type,
        sku: String(r.Sku || "").trim(),
        item: stockItem ? String(stockItem._id) : "",
        name: stockItem?.name || String(r["Item Description"] || "").replace(/\s+/g, " ").trim().slice(0, 200),
        quantity: Math.abs(Number(r.Quantity)) || 1,
        channel,
        warehouse: wh,
        invoiceNumber: String(r["Invoice Number"] || "").trim(),
        shippedAt: dateOf(r["Shipment Date"]) || dateOf(r["Invoice Date"]) || dateOf(r["Order Date"]) || new Date(),
        state: stockItem ? "out" : "no_item",
      };
      outs.push(line);
      byKey.set(key, { ...line, id: "", planned: true });
      continue;
    }
    if (type === "Cancel" || type === "Refund") {
      // the counted line(s) of this order: same shipment item, else same SKU
      const sid = String(r["Shipment Item Id"] || "").trim();
      const cands = [...byKey.values()].filter((l) => l.orderId === orderId && l.type === "Shipment");
      let ls = cands.filter((l) => sid && l.key === sid);
      if (!ls.length) ls = cands.filter((l) => squash(l.sku) === squash(r.Sku));
      if (type === "Refund" && !ls.length) ls = cands;
      if (!ls.length) {
        if (type === "Cancel") skipped.cancelNotCounted++;
        else skipped.refundNotCounted++;
        continue;
      }
      const at = type === "Cancel" ? new Date() : dateOf(r["Credit Note Date"]) || dateOf(r["Invoice Date"]) || new Date();
      for (const l of ls) {
        if (l.state === "back" || l.state === "awaiting_scan" || l.refund?.at) {
          skipped.refundAlready++;
          continue;
        }
        const quick = type === "Cancel" || (l.shippedAt && at - new Date(l.shippedAt) <= QUICK_HOURS * 3600000);
        const op = { key: l.key, id: l.id, orderId, sku: l.sku, name: l.name, item: l.item ? String(l.item) : "", quantity: l.quantity, at, creditNote: String(r["Credit Note No"] || "").trim(), how: type === "Cancel" ? "cancel" : "quick", counted: l.state === "out" };
        if (quick) backs.push(op);
        else awaits.push(op);
        l.state = quick ? "back" : "awaiting_scan";
        l.refund = { at };
      }
      continue;
    }
    skipped.other++;
  }
  const id = crypto.randomUUID();
  plans.set(id, { org: String(org), at: Date.now(), outs, retries, backs, awaits, files: u.names });
  const qty = (xs) => xs.reduce((t, x) => t + (x.item ? x.quantity : 0), 0);
  return {
    planId: id,
    gstin,
    ownWarehouses: own,
    files: u.names,
    unknownFiles: u.unknown,
    stockOut: { lines: outs.filter((x) => x.item).length + retries.length, quantity: qty(outs) + qty(retries) },
    noProduct: outs.filter((x) => !x.item).length,
    backNow: { lines: backs.filter((x) => x.item).length, quantity: qty(backs.filter((x) => x.counted || outs.some((o) => o.key === x.key))) },
    waitForScan: { lines: awaits.length, orders: [...new Set(awaits.map((x) => x.orderId))] },
    skipped,
    unmatchedSkus: [...unmatched.entries()].map(([sku, n]) => ({ sku, lines: n })),
    lines: [
      ...outs.map((x) => ({ orderId: x.orderId, sku: x.sku, name: x.name, quantity: x.quantity, action: x.item ? `Stock out (${x.type === "FreeReplacement" ? "free replacement" : x.channel === "MFN" ? "self-ship" : x.warehouse})` : "SKU not linked to a stock product — nothing taken out" })),
      ...retries.map((x) => ({ orderId: x.orderId, sku: "", name: x.name, quantity: x.quantity, action: "Stock out (SKU now linked)" })),
      ...backs.map((x) => ({ orderId: x.orderId, sku: x.sku, name: x.name, quantity: x.quantity, action: x.how === "cancel" ? "Cancelled — stock back now" : "Refund within 24 h — stock back now" })),
      ...awaits.map((x) => ({ orderId: x.orderId, sku: x.sku, name: x.name, quantity: x.quantity, action: "Refund — stock back when the parcel is scanned" })),
    ],
  };
}

/* ---------------- apply ---------------- */
async function adjust(ctx, date, reason, reference, lines) {
  const { call } = require("./import/commit");
  const per = new Map();
  for (const l of lines) per.set(String(l.item), (per.get(String(l.item)) || 0) + l.quantity);
  return call(require("../routes/inventoryAdjustments"), "POST", "/", ctx, {
    mode: "quantity",
    date,
    reason,
    account: "cogs",
    status: "adjusted",
    reference: reference.slice(0, 200),
    lines: [...per.entries()].filter(([, q]) => q).map(([item, q]) => ({ item, quantityAdjusted: q })),
  });
}
const byDay = (xs, f) => {
  const m = new Map();
  for (const x of xs) {
    const d = istDay(f(x));
    if (!m.has(d)) m.set(d, []);
    m.get(d).push(x);
  }
  return m;
};
const fmtDay = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

async function apply(ctx, planId) {
  const p = plans.get(planId);
  if (!p || p.org !== String(ctx.org)) throw new Error("This upload has expired — upload the file again");
  plans.delete(planId);
  const by = ctx.user?.name || "";
  const upload = planId;
  const res = { out: 0, back: 0, waiting: 0, noProduct: 0, adjustments: [], errors: [] };
  // 1. new lines (claimed by the unique key, so a second upload of the same file counts nothing)
  const fresh = [];
  for (const l of p.outs) {
    try {
      const doc = await Line.create({ ...l, item: l.item || undefined, organization: ctx.org, source: "amazon", upload, state: l.item ? "pending" : "no_item" });
      if (l.item) fresh.push({ ...l, id: String(doc._id) });
      else res.noProduct++;
    } catch (e) {
      if (e.code !== 11000) res.errors.push(`${l.orderId}: ${e.message}`);
    }
  }
  for (const r of p.retries) {
    const c = await Line.updateOne({ _id: r.id, state: { $in: ["no_item", "failed"] } }, { $set: { state: "pending", item: r.item, name: r.name } });
    if (c.modifiedCount) fresh.push(r);
  }
  for (const [day, ls] of byDay(fresh, (x) => x.shippedAt)) {
    const ids = ls.map((x) => x.id);
    try {
      const adj = await adjust(ctx, day, "Amazon orders", `Amazon orders shipped ${fmtDay(day)} (${new Set(ls.map((x) => x.orderId)).size}) — daily upload`, ls.map((x) => ({ item: x.item, quantity: -x.quantity })));
      await Line.updateMany({ _id: { $in: ids } }, { $set: { state: "out", out: { adjustment: adj._id, number: adj.number, at: new Date(), by } } });
      res.out += ls.length;
      res.adjustments.push(adj.number);
    } catch (e) {
      await Line.updateMany({ _id: { $in: ids } }, { $set: { state: "failed" } });
      res.errors.push(`Stock out for ${fmtDay(day)}: ${e.message}`);
    }
  }
  // 2. refunds / cancels: find the saved line by key now (it may have been made just above)
  const keys = [...p.backs, ...p.awaits].map((x) => x.key);
  const saved = new Map((await Line.find({ organization: ctx.org, source: "amazon", key: { $in: keys } }).lean()).map((l) => [l.key, l]));
  const toBack = [];
  for (const b of p.backs) {
    const l = saved.get(b.key);
    if (!l) continue;
    if (l.state === "out") {
      const c = await Line.updateOne({ _id: l._id, state: "out" }, { $set: { state: "back", refund: { at: b.at, creditNote: b.creditNote }, back: { how: b.how, at: new Date(), by } } });
      if (c.modifiedCount) toBack.push({ ...b, id: String(l._id), item: String(l.item), quantity: l.quantity });
    } else if (["no_item", "failed"].includes(l.state)) await Line.updateOne({ _id: l._id }, { $set: { refund: { at: b.at, creditNote: b.creditNote }, state: "closed" } });
  }
  for (const [day, ls] of byDay(toBack, (x) => x.at)) {
    try {
      const adj = await adjust(ctx, day, "Sales return", `Amazon ${ls.some((x) => x.how === "cancel") ? "cancelled / " : ""}refunded within 24 h (${[...new Set(ls.map((x) => x.orderId))].join(", ")})`.slice(0, 200), ls.map((x) => ({ item: x.item, quantity: x.quantity })));
      await Line.updateMany({ _id: { $in: ls.map((x) => x.id) } }, { $set: { "back.adjustment": adj._id, "back.number": adj.number } });
      res.back += ls.length;
      res.adjustments.push(adj.number);
    } catch (e) {
      await Line.updateMany({ _id: { $in: ls.map((x) => x.id) } }, { $set: { state: "out" }, $unset: { back: 1 } });
      res.errors.push(`Stock back for ${fmtDay(day)}: ${e.message}`);
    }
  }
  for (const w of p.awaits) {
    const l = saved.get(w.key);
    if (!l) continue;
    const c = await Line.updateOne({ _id: l._id, state: "out" }, { $set: { state: "awaiting_scan", refund: { at: w.at, creditNote: w.creditNote } } });
    if (c.modifiedCount) res.waiting++;
    else if (["no_item", "failed"].includes(l.state)) await Line.updateOne({ _id: l._id }, { $set: { refund: { at: w.at, creditNote: w.creditNote }, state: "closed" } });
  }
  return res;
}

/* ---------------- return parcel ---------------- */
// Put the stock back for the counted lines of an order (scan or "Received"). Returns the lines put back.
async function putBack(orgs, filter, { how, code = "", user } = {}) {
  const lines = await Line.find({ organization: { $in: orgs }, source: "amazon", state: { $in: ["out", "awaiting_scan"] }, ...filter }).lean();
  const done = [];
  const byOrg = new Map();
  for (const l of lines) {
    const c = await Line.updateOne({ _id: l._id, state: l.state }, { $set: { state: "back", back: { how, code, at: new Date(), by: user?.name || "" } } });
    if (!c.modifiedCount) continue;
    const k = String(l.organization);
    if (!byOrg.has(k)) byOrg.set(k, []);
    byOrg.get(k).push({ ...l, was: l.state });
  }
  for (const [org, ls] of byOrg) {
    try {
      const adj = await adjust({ org, user }, istDay(new Date()), "Sales return", `Amazon return ${[...new Set(ls.map((x) => x.orderId))].join(", ")} — ${how === "scan" ? "parcel scanned" : "marked received"}`, ls.map((x) => ({ item: x.item, quantity: x.quantity })));
      await Line.updateMany({ _id: { $in: ls.map((x) => x._id) } }, { $set: { "back.adjustment": adj._id, "back.number": adj.number } });
      done.push(...ls.map((x) => ({ orderId: x.orderId, name: x.name, quantity: x.quantity, adjustment: adj.number })));
    } catch (e) {
      for (const x of ls) await Line.updateOne({ _id: x._id }, { $set: { state: x.was }, $unset: { back: 1 } });
      throw e;
    }
  }
  return done;
}

// The return scan of a marketplace parcel: an Amazon order ID among the codes → its stock back (once).
async function backOnScan(orgs, codes, user) {
  const ids = orderIdsIn(codes);
  if (!ids.length) return null;
  const lines = await Line.find({ organization: { $in: orgs }, source: "amazon", orderId: { $in: ids } }, { state: 1, orderId: 1 }).lean();
  if (!lines.length) return null;
  const done = await putBack(orgs, { orderId: { $in: ids } }, { how: "scan", code: ids[0], user });
  return { orderIds: ids, done, already: !done.length && lines.some((l) => l.state === "back") };
}

async function receive(org, id, user) {
  const done = await putBack([org], { _id: id }, { how: "manual", user });
  if (!done.length) throw new Error("This line's stock is already back (or wasn't taken out)");
  return done;
}

async function list(org, { state = "awaiting_scan", q = "" } = {}) {
  const f = { organization: org, source: "amazon" };
  if (state && state !== "all") f.state = state;
  const want = String(q || "").trim().toUpperCase();
  const rows = (await Line.find(f).sort({ shippedAt: -1 }).limit(want ? 3000 : 500).lean()).filter((l) => !want || l.orderId.includes(want) || l.sku.toUpperCase().includes(want) || l.name.toUpperCase().includes(want));
  const counts = {};
  for (const c of await Line.find({ organization: org, source: "amazon" }, { state: 1 }).lean()) counts[c.state] = (counts[c.state] || 0) + 1;
  return { counts, rows: rows.slice(0, 500) };
}

// Order lines whose stock the daily upload handles ("orderId|sku"): the month-end import makes them money-only.
const lineKey = (orderId, sku) => `${String(orderId || "").trim()}|${squash(sku)}`;
async function handledLines(org, orderIds) {
  const ids = [...new Set(orderIds.filter(Boolean))];
  if (!ids.length) return new Set();
  const ls = await Line.find({ organization: org, source: "amazon", orderId: { $in: ids }, state: { $in: ["out", "awaiting_scan", "back", "pending"] } }, { orderId: 1, sku: 1 }).lean();
  return new Set(ls.map((l) => lineKey(l.orderId, l.sku)));
}

module.exports = { preview, apply, backOnScan, receive, list, handledLines, lineKey, dateOf, matcher, orderIdsIn, QUICK_HOURS };
