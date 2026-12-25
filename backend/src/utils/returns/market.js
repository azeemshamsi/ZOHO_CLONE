/**
 * Marketplace returns through Customer App (owner, 25 Dec 2026; switch "marketReturns").
 *
 * A return parcel of a marketplace order that isn't an OrdexaGo order (Amazon, Flipkart, Pepperfry, Urban Ladder…),
 * scanned at Scan Returns, becomes a return request (RR-…, source "marketplace", no order) that waits in
 * Received → QC. Its stock comes back at the quality check, not the scan:
 *   good → main warehouse, damaged → the damaged-stock warehouse, missing → a claim against the marketplace.
 * No credit note: the marketplace refunds the buyer and the month-end import (or Amazon's daily upload) makes the
 * money-only credit note. Each unit is held on a MarketStockLine in state "qc" (then "back"), so the daily upload and
 * the month-end import never put it back a second time.
 *
 * Lines whose stock was already back before QC (refund within a day of shipping, or returns put back by hand before
 * this switch) are marked stockBack: their QC only corrects — damaged moves from the main to the damaged warehouse,
 * missing comes off the main warehouse (and is claimed). Good needs nothing.
 */
const { AppReturn } = require("../../models/Integration_App");
const Line = require("../../models/MarketStockLine");
const Item = require("../../models/Item");

const LABELS = { amazon: "Amazon", flipkart: "Flipkart", pepperfry: "Pepperfry", urbanladder: "Urban Ladder", other: "Marketplace" };
const keyOf = (s) => {
  const k = String(s || "").toLowerCase().replace(/[^a-z]/g, "");
  return LABELS[k] ? k : k || "other";
};
const labelOf = (s) => LABELS[keyOf(s)] || String(s || "").trim() || "Marketplace";

const on = (org) => require("../integration/switches").isOn(org, "marketReturns");

// An open return request for this marketplace order already?
async function openFor(storeOrg, orderId) {
  const E = require("./engine");
  return AppReturn.findOne({ organization: storeOrg, source: "marketplace", "market.orderId": orderId, stage: { $in: E.OPEN_STAGES } });
}

async function makeRecord(storeOrg, { source, label, orderId, code, stockOrg, lines, by, note }) {
  const RS = require("./service");
  const number = await RS.nextNumber(storeOrg);
  const at = new Date();
  const items = lines.map((l) => ({ lineId: String(l.id), sku: l.sku || "", title: l.name || l.sku || "", quantity: l.quantity, unitPrice: 0, value: 0 }));
  return AppReturn.create({
    organization: storeOrg,
    number,
    orderName: `${label} ${orderId}`,
    source: "marketplace",
    type: "return",
    reason: "other",
    items,
    note: note || `${label} return — parcel scanned${code && code !== orderId ? ` (${code})` : ""}`,
    status: "closed",
    stage: "received",
    market: { source, label, orderId, code: code || "", stockOrg: String(stockOrg), lines: lines.map((l) => ({ id: String(l.id), item: l.item ? String(l.item) : "", sku: l.sku || "", name: l.name || "", quantity: l.quantity, stockBack: !!l.stockBack })) },
    history: [{ status: "closed", stage: "received", at, by, note: `${label} ${orderId} — parcel scanned at Scan Returns; stock follows the quality check` }],
  });
}

// SKU of each line: the OrdexaGo item's SKU (QC and the screens use it).
async function withItems(lines) {
  const ids = [...new Set(lines.filter((l) => l.item).map((l) => String(l.item)))];
  const its = new Map((ids.length ? await Item.find({ _id: { $in: ids } }, { sku: 1, name: 1, trackInventory: 1 }).lean() : []).map((i) => [String(i._id), i]));
  return lines.map((l) => {
    const it = l.item ? its.get(String(l.item)) : null;
    return { ...l, sku: it?.sku || l.sku || "", name: it?.name || l.name || "", tracked: !!it?.trackInventory };
  });
}

/**
 * Lines OrdexaGo already knows (Amazon / Flipkart daily upload) for these order IDs → one return request per order.
 * Lines still out (or waiting for the parcel) are held for QC; lines already back are carried as stockBack.
 * Returns { record, already } or null when OrdexaGo has no lines for these IDs.
 */
async function fromKnownLines(storeOrg, orgs, orderIds, { code = "", by }) {
  const lines = await Line.find({ organization: { $in: orgs }, orderId: { $in: orderIds }, state: { $in: ["out", "awaiting_scan", "back", "qc"] } }).lean();
  if (!lines.length) return null;
  const orderId = lines[0].orderId;
  const mine = lines.filter((l) => l.orderId === orderId && l.item);
  const label = labelOf(lines[0].source);
  const open = await openFor(storeOrg, orderId);
  if (open) return { record: open, already: true, label, orderId };
  // claim the lines still out: nothing else puts them back now
  const held = [];
  for (const l of mine) {
    if (["out", "awaiting_scan"].includes(l.state)) {
      const c = await Line.updateOne({ _id: l._id, state: l.state }, { $set: { state: "qc", "back.how": "qc", "back.code": code, "back.at": new Date(), "back.by": by } });
      if (c.modifiedCount) held.push({ ...l, was: l.state, stockBack: false });
    } else if (l.state === "back") held.push({ ...l, stockBack: true });
  }
  if (!held.length) return { record: null, already: true, label, orderId, noLines: true };
  const stockOrg = held[0].organization;
  const rec = await makeRecord(storeOrg, { source: lines[0].source, label, orderId, code, stockOrg, by, lines: await withItems(held.map((l) => ({ id: l._id, item: l.item, sku: l.sku, name: l.name, quantity: l.quantity, stockBack: l.stockBack }))) });
  return { record: rec, label, orderId, stockBack: held.every((l) => l.stockBack) };
}

/**
 * A marketplace return OrdexaGo knows nothing about: staff entered the order ID and the products at Scan Returns.
 * Lines are recorded (state "qc", key M:<order>:<item>, like the manual put-back) and the request waits for QC.
 */
async function fromEntry(storeOrg, stockOrg, { source, orderId, code = "", lines, by }) {
  const oid = String(orderId || "").trim().toUpperCase();
  if (!oid) throw new Error("Enter the order ID from the parcel's label");
  const open = await openFor(storeOrg, oid);
  if (open) return { record: open, already: true };
  const known = await fromKnownLines(storeOrg, [String(stockOrg)], [oid], { code, by });
  if (known?.record) return known;
  const src = keyOf(source);
  const label = labelOf(source);
  const its = await Item.find({ organization: stockOrg, _id: { $in: lines.map((l) => l.item) } }, { name: 1, sku: 1, trackInventory: 1 }).lean();
  const made = [];
  for (const l of lines) {
    const it = its.find((x) => String(x._id) === String(l.item));
    if (!it) throw new Error("A product wasn't found");
    if (!it.trackInventory) throw new Error(`${it.name} doesn't track stock`);
    const q = Math.max(1, Math.round(Number(l.quantity) || 1));
    const key = `M:${oid}:${it._id}`;
    const prev = await Line.findOne({ organization: stockOrg, key, source: { $in: [src, "other"] } }).lean();
    if (prev && prev.state !== "failed") throw new Error(`${it.name} for ${oid} was already returned${prev.back?.at ? ` on ${new Date(prev.back.at).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}` : ""}`);
    const doc = await Line.create({ organization: stockOrg, source: LABELS[src] ? src : "other", key, orderId: oid, type: "Shipment", sku: it.sku || "", item: it._id, name: it.name, quantity: q, state: "qc", out: { number: "not in OrdexaGo" }, back: { how: "qc", code, at: new Date(), by } });
    made.push({ id: doc._id, item: it._id, sku: it.sku || "", name: it.name, quantity: q });
  }
  const rec = await makeRecord(storeOrg, { source: src, label, orderId: oid, code, stockOrg, by, lines: made });
  return { record: rec, label, orderId: oid };
}

/**
 * The quality check of a marketplace return (called from qc.completeQc): stock, put-away, claim. No credit note.
 * res is the results object being filled (kept on errors so a retry continues where it stopped).
 */
async function completeQc(r, lines, res, warnings, { by, adj, damagedWarehouse, setResults, nextNum, AppClaim }) {
  const m = r.market || {};
  const org = m.stockOrg || r.organization;
  const byLine = new Map((m.lines || []).map((l) => [String(l.id), l]));
  const ids = [...new Set((m.lines || []).map((l) => l.item).filter(Boolean))];
  const its = new Map((ids.length ? await Item.find({ _id: { $in: ids } }, { name: 1, sku: 1, trackInventory: 1 }).lean() : []).map((i) => [String(i._id), i]));
  const ref = `${r.number} (${r.orderName})`.slice(0, 100);
  if (!res.stock) {
    const good = [];
    const damagedIn = [];
    const fromMain = []; // already-back units that weren't good: off the main warehouse
    for (const l of lines) {
      const ml = byLine.get(String(l.lineId));
      const it = ml?.item ? its.get(String(ml.item)) : null;
      if (!it) {
        if (l.good + l.damaged) warnings.push(`No OrdexaGo item for ${l.sku || l.title} — its stock wasn't put back`);
        continue;
      }
      if (!it.trackInventory) continue;
      if (ml.stockBack) {
        if (l.damaged + l.missing) fromMain.push({ item: String(it._id), quantityAdjusted: -(l.damaged + l.missing) });
        if (l.damaged) damagedIn.push({ item: String(it._id), quantityAdjusted: l.damaged });
      } else {
        if (l.good) good.push({ item: String(it._id), quantityAdjusted: l.good });
        if (l.damaged) damagedIn.push({ item: String(it._id), quantityAdjusted: l.damaged });
      }
    }
    const desc = `${m.label || "Marketplace"} return ${r.number} of ${m.orderId} — quality check`;
    const g = await adj(org, good, "Return received (QC good)", null, ref, desc);
    const out = await adj(org, fromMain, "Return QC — not good (stock was already back)", null, ref, `${desc}: damaged moved to the damaged warehouse, missing taken off`);
    const d = damagedIn.length ? await adj(org, damagedIn, "Return received (QC damaged)", (await damagedWarehouse(org))._id, ref, desc) : null;
    const num = (x) => (x ? x.referenceNumber || x.number || String(x._id) : "");
    const ins = [g, d].filter((x) => x && x._id).map((x) => x._id);
    if (ins.length) await require("../../models/InventoryAdjustment").updateMany({ _id: { $in: ins } }, { $set: { returnIn: true } });
    res.stock = { at: new Date(), org: String(org), good: num(g), damaged: num(d), corrected: num(out) };
    await setResults(r._id, res);
    // the held lines are back now (once)
    const held = (m.lines || []).filter((l) => !l.stockBack).map((l) => l.id);
    if (held.length) await Line.updateMany({ _id: { $in: held }, state: "qc" }, { $set: { state: "back", "back.how": "qc", "back.at": new Date(), "back.by": by, "back.number": num(g) || num(d) || r.number, ...(g?._id ? { "back.adjustment": g._id } : {}) } });
  }
  if (!res.putAway) {
    const Rack = require("../../models/Rack");
    const RackMove = require("../../models/RackMove");
    const done = [];
    for (const l of lines) {
      const ml = byLine.get(String(l.lineId));
      const it = ml?.item ? its.get(String(ml.item)) : null;
      if (!l.rack || !l.good || !it?.trackInventory || ml.stockBack) continue;
      const rack = await Rack.findOne({ _id: l.rack, organization: org }).lean();
      if (!rack) {
        warnings.push(`${l.sku}: rack not found — left unassigned`);
        continue;
      }
      await RackMove.create({ organization: org, item: it._id, warehouse: rack.warehouse || null, from: null, to: rack._id, qty: l.good, note: `Return ${r.number} (QC)`, user: by, sourceType: "return", sourceId: r._id });
      done.push({ sku: l.sku, rack: rack.code, qty: l.good });
    }
    res.putAway = done;
    await setResults(r._id, res);
  }
  const missing = lines.filter((l) => l.missing > 0);
  if (missing.length && !res.claim) {
    const cl = await AppClaim.create({
      organization: r.organization,
      number: await nextNum(AppClaim, r.organization, "CLM", 5),
      return: r._id,
      returnNumber: r.number,
      orderName: r.orderName,
      courier: m.label || "Marketplace",
      awb: m.code || m.orderId || "",
      lines: missing.map((l) => ({ sku: l.sku, title: l.title, quantity: l.missing, value: 0 })),
      amount: 0,
      note: [`Claim with ${m.label || "the marketplace"} for order ${m.orderId}`, ...missing.map((l) => `${l.sku}: ${l.note}`)].join("; ").slice(0, 1000),
      history: [{ status: "open", at: new Date(), by, note: `from the QC of ${r.number}` }],
    });
    res.claim = { id: String(cl._id), number: cl.number, amount: 0 };
    await setResults(r._id, res);
  }
  if (missing.length) warnings.push(`Missing: ${missing.map((l) => `${l.missing} × ${l.sku}`).join(", ")} — claim ${res.claim?.number || ""} (file it with ${m.label || "the marketplace"})`);
  warnings.push(`No credit note from OrdexaGo — ${m.label || "the marketplace"}'s refund comes with the ${keyOf(m.source) === "amazon" ? "Amazon upload" : "month-end import"}`);
}

/**
 * Bring in marketplace returns already put back in the last N days (before the switch): one request per order, its
 * lines stockBack, so QC only corrects damaged / missing.
 */
async function backfill(storeOrg, orgs, { days = 2, by }) {
  const since = new Date(Date.now() - days * 86400000);
  const lines = await Line.find({ organization: { $in: orgs }, state: "back", "back.how": { $in: ["scan", "manual"] }, "back.at": { $gte: since }, item: { $ne: null } }).lean();
  const byOrder = new Map();
  for (const l of lines) {
    const k = `${l.organization}|${l.orderId}`;
    if (!byOrder.has(k)) byOrder.set(k, []);
    byOrder.get(k).push(l);
  }
  const made = [];
  for (const ls of byOrder.values()) {
    const orderId = ls[0].orderId;
    if (await AppReturn.exists({ organization: storeOrg, source: "marketplace", "market.orderId": orderId })) continue;
    const label = labelOf(ls[0].source);
    const rec = await makeRecord(storeOrg, {
      source: ls[0].source,
      label,
      orderId,
      code: ls[0].back?.code || "",
      stockOrg: ls[0].organization,
      by,
      note: `${label} return scanned ${new Date(ls[0].back.at).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })} — stock already back; the QC corrects damaged / missing`,
      lines: await withItems(ls.map((l) => ({ id: l._id, item: l.item, sku: l.sku, name: l.name, quantity: l.quantity, stockBack: true }))),
    });
    made.push(rec.number);
  }
  return { made };
}

module.exports = { LABELS, keyOf, labelOf, on, openFor, fromKnownLines, fromEntry, completeQc, backfill };
