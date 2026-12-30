/**
 * R4 — inwarding and quality check.
 *
 *  Inwarding sheet (RIM-0001): the returned parcels checked in at the warehouse in one sitting. A return is added by
 *  its number, its pickup AWB or its order number (scanner or typed). Adding a return still on its way back marks it
 *  received (as the pickup scan does).
 *
 *  Quality check, per line: good / damaged / missing (they must add up to what was expected), a rack for the good
 *  units (suggested: where the item already sits), a note (needed for damaged and missing) and photos. Completing
 *  the QC is the only way a received return's stock comes back ("stock only through QC"):
 *   - good units → back in stock (inventory adjustment "Return received (QC good)") and put away on the rack;
 *   - damaged units → into the company's "Damaged stock" warehouse (in the books, never offered for sale);
 *   - missing units → a missing-stock claim (CLM-00001) with the courier and AWB;
 *   - a return (refund) → a credit note for the received units only (good + damaged), each line in its invoice
 *     line's sales ledger; a replacement / exchange makes no credit note (the item went out again for free).
 *  Completion is claimed in one atomic step, and each part (stock, put-away, claim, credit note) is recorded as it
 *  is done, so a retry after an error never puts stock back or credits twice.
 */
const { AppReturn, AppInward, AppClaim } = require("../../models/Integration_App");
const ShopifyOrder = require("../../models/ShopifyOrder");
const E = require("./engine");
const RS = require("./service");

const err = RS.err;
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const up = (s) => String(s || "").trim().toUpperCase();
const iso = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);

async function nextNum(Model, org, prefix, width) {
  const last = await Model.findOne({ organization: org }, { number: 1 }).sort({ createdAt: -1 }).lean();
  let n = Number(String(last?.number || "").replace(/\D/g, "")) || 0;
  for (;;) {
    const number = `${prefix}-${String(++n).padStart(width, "0")}`;
    if (!(await Model.exists({ organization: org, number }))) return number;
  }
}

// The company's damaged-stock warehouse (made the first time it's needed).
async function damagedWarehouse(org) {
  const Warehouse = require("../../models/Warehouse");
  return (await Warehouse.findOne({ organization: org, damaged: true })) || Warehouse.create({ organization: org, name: "Damaged stock", damaged: true, active: true });
}

// The company that sold the order (and holds its stock): shared stores bill some orders from the other company.
const stockOrgOf = (order) => order.invoiceOrg || order.organization;

/* ---------------- inwarding sheets ---------------- */
// A return by its number, its pickup AWB or its order number (the newest open return of that order).
async function findReturn(org, ref) {
  const s = String(ref || "").trim();
  if (!s) return null;
  const U = s.toUpperCase();
  if (/^RR-\d+$/i.test(s)) return AppReturn.findOne({ organization: org, number: U });
  const byAwb = await AppReturn.findOne({ organization: org, "pickup.awb": { $in: [s, U] } }).sort({ createdAt: -1 });
  if (byAwb) return byAwb;
  // a marketplace return: its parcel AWB or the marketplace order ID
  const mk = await AppReturn.findOne({ organization: org, source: "marketplace", $or: [{ "market.code": { $in: [s, U] } }, { "market.orderId": { $in: [s, U] } }] }).sort({ createdAt: -1 });
  if (mk) return mk;
  const name = s.startsWith("#") ? s : `#${s}`;
  const list = await AppReturn.find({ organization: org, orderName: { $in: [s, name] }, stage: { $in: E.OPEN_STAGES } }).sort({ createdAt: -1 });
  return list.find((r) => ["pickup_scheduled", "picked_up", "in_transit", "rto_in_transit", "accepted", "received"].includes(E.stageOf(r))) || list[0] || null;
}

async function openSheet(org, { by }) {
  return AppInward.create({ organization: org, number: await nextNum(AppInward, org, "RIM", 4), status: "open", createdBy: by, entries: [] });
}

async function addToSheet(sheet, ref, { by }) {
  if (sheet.status !== "open") throw err(409, "sheet_closed", `${sheet.number} is closed — open a new sheet`);
  const r = await findReturn(sheet.organization, ref);
  if (!r) throw err(404, "not_found", `No return found for "${String(ref).slice(0, 40)}" (return number, pickup AWB or order number)`);
  if (r.inward?.sheet) {
    if (String(r.inward.sheet) === String(sheet._id)) return { sheet, ret: r, already: true };
    throw err(409, "on_other_sheet", `${r.number} is already on ${r.inward.number}`);
  }
  const st = E.stageOf(r);
  if (["pickup_scheduled", "picked_up", "in_transit", "rto_in_transit"].includes(st)) await require("./pickup").advance(r, "delivered", { by: `${by} (inwarding ${sheet.number})` });
  else if (st === "accepted") await RS.move(r, "received", { by, note: `handed over / self-shipped — inwarding ${sheet.number}` });
  else if (st !== "received") throw err(409, "not_receivable", `${r.number} is ${E.STAGES[st]?.label.toLowerCase() || st} — only returns on their way back or received can be checked in`);
  const at = new Date();
  r.inward = { sheet: sheet._id, number: sheet.number, at, by };
  await r.save();
  sheet.entries.push({ return: r._id, number: r.number, orderName: r.orderName, awb: r.pickup?.awb || "", at, by });
  await sheet.save();
  return { sheet, ret: r };
}

async function closeSheet(sheet, { by }) {
  if (sheet.status === "closed") return sheet;
  sheet.status = "closed";
  sheet.closedAt = new Date();
  sheet.closedBy = by;
  await sheet.save();
  return sheet;
}

/* ---------------- quality check ---------------- */
// The QC lines for a return: what was saved, else one line per item with everything good.
function qcLines(r) {
  const saved = new Map((r.qc?.lines || []).map((l) => [l.lineId, l]));
  return (r.items || []).map((i) => {
    const s = saved.get(i.lineId);
    return { lineId: i.lineId, sku: i.sku || "", title: i.title || "", expected: i.quantity, good: s ? s.good : i.quantity, damaged: s ? s.damaged : 0, missing: s ? s.missing : 0, claim: !!s?.claim, rack: s?.rack || "", note: s?.note || "", photos: s?.photos || [] };
  });
}

// Racks for each line's item, in the company that holds the stock: [{ lineId, item, tracked, racks: [{ id, code, qty }], suggested }]
async function rackHints(r) {
  const order = r.order ? await ShopifyOrder.findById(r.order, { invoiceOrg: 1, organization: 1 }).lean() : null;
  if (!order && !r.market) return { racks: [], lines: [] };
  const org = order ? stockOrgOf(order) : r.market.stockOrg || r.organization;
  const Rack = require("../../models/Rack");
  const Warehouse = require("../../models/Warehouse");
  const damagedWh = new Set((await Warehouse.find({ organization: org, damaged: true }, { _id: 1 }).lean()).map((w) => String(w._id)));
  const racks = (await Rack.find({ organization: org }).sort({ code: 1 }).lean()).filter((x) => !x.warehouse || !damagedWh.has(String(x.warehouse)));
  const items = await itemsBySku(org, (r.items || []).map((i) => i.sku));
  const { stockView } = require("../stockview");
  const ids = [...items.values()].map((i) => i._id);
  const rows = ids.length ? (await stockView(org, { itemIds: ids })).rows : [];
  const byId = new Map(rows.map((x) => [String(x._id), x]));
  return {
    racks: racks.map((x) => ({ id: String(x._id), code: x.code, name: x.name || "" })),
    lines: (r.items || []).map((i) => {
      const it = items.get(up(i.sku));
      const row = it ? byId.get(String(it._id)) : null;
      const on = (row?.racks || []).filter((x) => !damagedWh.has(String(x.warehouse))).sort((a, b) => b.qty - a.qty);
      return { lineId: i.lineId, item: it ? it.name : "", tracked: !!it?.trackInventory, racks: on.map((x) => ({ id: x.rack, code: x.code, qty: x.qty })), suggested: on[0]?.rack || "" };
    }),
  };
}

// SKU → item of the company (exact SKU first, then ignoring case — matched here, not in the database).
async function itemsBySku(org, skus) {
  const Item = require("../../models/Item");
  const want = [...new Set(skus.map(up).filter(Boolean))];
  const out = new Map();
  if (!want.length) return out;
  const exact = await Item.find({ organization: org, sku: { $in: skus.filter(Boolean) } }, { sku: 1, name: 1, trackInventory: 1, active: 1, createdAt: 1 }).lean();
  // two items with one SKU: the active, stock-tracked, oldest one
  const rank = (i) => [i.active === false ? 1 : 0, i.trackInventory ? 0 : 1, new Date(i.createdAt || 0).getTime()];
  exact.sort((a, b) => { const x = rank(a), y = rank(b); return x[0] - y[0] || x[1] - y[1] || x[2] - y[2]; });
  for (const i of exact) if (!out.has(up(i.sku))) out.set(up(i.sku), i);
  if (want.some((k) => !out.has(k))) {
    const all = await Item.find({ organization: org, sku: { $nin: ["", null] } }, { sku: 1, name: 1, trackInventory: 1 }).lean();
    for (const i of all) if (want.includes(up(i.sku)) && !out.has(up(i.sku))) out.set(up(i.sku), i);
  }
  return out;
}

// SKU → the item on the order's invoice lines (same company).
async function invoiceItems(order) {
  const out = new Map();
  if (!order.invoice) return out;
  const inv = await require("../../models/Invoice").findById(order.invoice, { lineItems: 1 }).lean();
  const ids = (inv?.lineItems || []).filter((l) => l.item).map((l) => l.item);
  if (!ids.length) return out;
  const Item = require("../../models/Item");
  for (const i of await Item.find({ _id: { $in: ids } }, { sku: 1, name: 1, trackInventory: 1 }).lean()) if (i.sku) out.set(up(i.sku), i);
  return out;
}

// Check the entered lines; returns clean lines.
function checkLines(r, lines) {
  const items = new Map((r.items || []).map((i) => [i.lineId, i]));
  const out = [];
  for (const it of r.items || []) {
    const l = (lines || []).find((x) => x.lineId === it.lineId);
    if (!l) throw err(400, "qc_line_missing", `Enter the check for ${it.sku || it.title}`);
    const good = Number(l.good) || 0;
    const damaged = Number(l.damaged) || 0;
    const missing = Number(l.missing) || 0;
    for (const n of [good, damaged, missing]) if (!Number.isInteger(n) || n < 0) throw err(400, "qc_bad_number", `${it.sku}: whole numbers only`);
    if (good + damaged + missing !== it.quantity) throw err(400, "qc_count", `${it.sku}: good + damaged + missing must be ${it.quantity} (now ${good + damaged + missing})`);
    const note = String(l.note || "").trim().slice(0, 1000);
    const photos = (Array.isArray(l.photos) ? l.photos : []).map(String).filter((x) => /^[a-f0-9]{24}$/i.test(x)).slice(0, 10);
    // claim: the damaged units are claimed from the courier / marketplace too (photos go on the claim)
    out.push({ lineId: it.lineId, sku: it.sku || "", title: it.title || "", expected: it.quantity, good, damaged, missing, claim: !!l.claim && damaged > 0, rack: /^[a-f0-9]{24}$/i.test(String(l.rack || "")) ? String(l.rack) : "", note, photos });
  }
  for (const l of lines || []) if (!items.has(l.lineId)) throw err(400, "qc_line_unknown", `Line ${l.lineId} isn't on ${r.number}`);
  return out;
}

// Save the check (a draft); complete: true finishes it (see completeQc).
async function saveQc(r, lines, { by, complete = false }) {
  const st = E.stageOf(r);
  if (st !== "received") throw err(409, "qc_not_received", `${r.number} is ${E.STAGES[st]?.label.toLowerCase() || st} — QC is for received returns`);
  if (r.qc?.state === "done") throw err(409, "qc_busy", `QC of ${r.number} is already done`);
  if (r.qc?.state === "processing" && !stale(r.qc)) throw err(409, "qc_busy", `QC of ${r.number} is still being completed (started ${Math.max(1, Math.round((Date.now() - new Date(r.qc.startedAt || Date.now())) / 60000))} min ago) — refresh in a minute to see it done`);
  if (r.market?.needsDetails) throw err(400, "needs_details", `${r.number}: enter the order ID and the products first`);
  const clean = checkLines(r, lines);
  if (complete)
    for (const l of clean) {
      if (l.missing && !l.note) throw err(400, "qc_note_missing", `${l.sku}: say what is missing (note)`);
      if (l.damaged && !l.note && !l.photos.length) throw err(400, "qc_note_damaged", `${l.sku}: add a note or a photo of the damage`);
      if (l.claim && !l.photos.length) throw err(400, "qc_claim_photo", `${l.sku}: add a photo for the claim`);
    }
  r.qc = { ...(r.qc || {}), state: r.qc?.state === "error" || r.qc?.state === "processing" ? "error" : "draft", lines: clean, by, at: new Date() };
  r.markModified("qc");
  await r.save();
  if (clean.some((l) => l.photos.length)) await require("../integration/media").markAttached(clean.flatMap((l) => l.photos)).catch(() => {});
  return complete ? completeQc(r, { by }) : r;
}

const setResults = (id, results) => AppReturn.collection.updateOne({ _id: id }, { $set: { "qc.results": results } });

// No refund decided, but the request is a refund with an amount and a method (store credit / bank).
const missedRefund = (r) => ["return", "refund_only"].includes(r.type) && !r.decision?.refundMethod && !r.decision?.refundIssued && ["store_credit", "bank"].includes(r.money?.method) && (Number(r.money?.refund) || 0) > 0;

// A completion that stopped half-way (the server restarted, the phone lost the connection and the request was cut)
// stays "processing": after 5 minutes it can be completed again — it carries on from the steps already done.
const STALE_MS = 5 * 60000;
const stale = (qc) => qc?.state === "processing" && (!qc.startedAt || Date.now() - new Date(qc.startedAt).getTime() > STALE_MS);

async function completeQc(r0, { by }) {
  const claim = await AppReturn.collection.updateOne(
    { _id: r0._id, stage: "received", "qc.lines.0": { $exists: true }, $or: [{ "qc.state": { $nin: ["processing", "done"] } }, { "qc.state": "processing", "qc.startedAt": { $lt: new Date(Date.now() - STALE_MS) } }] },
    { $set: { "qc.state": "processing", "qc.startedAt": new Date() } },
  );
  if (!claim.modifiedCount) throw err(409, "qc_busy", `QC of ${r0.number} is already done or being completed`);
  const r = await AppReturn.findById(r0._id);
  const res = { ...(r.qc.results || {}) };
  const warnings = [];
  try {
    // A marketplace return (no OrdexaGo order): stock, put-away and claim only — no credit note.
    if (r.source === "marketplace" && !r.order) {
      const { call } = require("../import/commit");
      const adj = (org, list, reason, warehouse, reference, description) =>
        list.length
          ? call(require("../../routes/inventoryAdjustments"), "POST", "/", { org, user: null }, { mode: "quantity", date: iso(), reason, reference, description, account: "cogs", status: "adjusted", ...(warehouse ? { warehouse: String(warehouse) } : {}), lines: list })
          : null;
      await require("./market").completeQc(r, r.qc.lines, res, warnings, { by, adj, damagedWarehouse, setResults, nextNum, AppClaim });
      res.warnings = warnings;
      const fresh = await AppReturn.findById(r._id);
      fresh.qc = { ...fresh.qc, state: "done", doneAt: new Date(), results: res, message: "" };
      fresh.markModified("qc");
      await RS.move(fresh, "qc_completed", { by, note: [`QC: ${r.qc.lines.map((l) => `${l.sku} ${l.good} good${l.damaged ? ` / ${l.damaged} damaged` : ""}${l.missing ? ` / ${l.missing} missing` : ""}`).join("; ")}`, res.claim ? `claim ${res.claim.number}` : ""].filter(Boolean).join(" · ") });
      await RS.move(fresh, "completed", { by, silent: true });
      return fresh;
    }
    const order = await ShopifyOrder.findById(r.order).lean();
    if (!order) throw new Error("The order of this return isn't in OrdexaGo");
    const org = stockOrgOf(order);
    const lines = r.qc.lines;
    const items = await itemsBySku(org, lines.map((l) => l.sku));
    // the item on the order's invoice wins (the credit note uses the same one)
    for (const [k, v] of await invoiceItems(order)) items.set(k, v);
    const { call } = require("../import/commit");
    // Inventory-only Flipkart channel (Flipkart 2): the units come off the day's stock-out adjustment instead.
    if (!res.stock && require("../flipkart/stockOut").isInventoryOnly(order)) {
      const no = await require("../flipkart/stockOut").reverseStockOut(order);
      res.stock = { at: new Date(), org: String(org), good: no || "", damaged: "", note: "taken off the day's stock-out adjustment" };
      await setResults(r._id, res);
    }
    // 1. stock: good back to the main warehouse, damaged into the damaged-stock warehouse
    if (!res.stock) {
      const good = [];
      const damaged = [];
      for (const l of lines) {
        const it = items.get(up(l.sku));
        if (!it) {
          if (l.good + l.damaged) warnings.push(`No OrdexaGo item for ${l.sku || l.title} — its stock wasn't put back`);
          continue;
        }
        if (!it.trackInventory) continue;
        if (l.good) good.push({ item: String(it._id), quantityAdjusted: l.good });
        if (l.damaged) damaged.push({ item: String(it._id), quantityAdjusted: l.damaged });
      }
      const adj = async (list, reason, warehouse) =>
        list.length
          ? call(require("../../routes/inventoryAdjustments"), "POST", "/", { org, user: null }, {
              mode: "quantity",
              date: iso(),
              reason,
              reference: `${r.number} (${r.orderName})`.slice(0, 100),
              description: `Return ${r.number} of ${r.orderName} — quality check${r.inward?.number ? ` on ${r.inward.number}` : ""}`,
              account: "cogs",
              status: "adjusted",
              ...(warehouse ? { warehouse: String(warehouse) } : {}),
              lines: list,
            })
          : null;
      const g = await adj(good, "Return received (QC good)");
      const d = damaged.length ? await adj(damaged, "Return received (QC damaged)", (await damagedWarehouse(org))._id) : null;
      // valued like today's credit-note stock (see InventoryAdjustment.returnIn)
      const ids = [g, d].filter((x) => x && x._id).map((x) => x._id);
      if (ids.length) await require("../../models/InventoryAdjustment").updateMany({ _id: { $in: ids } }, { $set: { returnIn: true } });
      res.stock = { at: new Date(), org: String(org), good: g ? g.referenceNumber || g.number || String(g._id) : "", damaged: d ? d.referenceNumber || d.number || String(d._id) : "" };
      await setResults(r._id, res);
    }
    // 2. put-away of the good units on their racks
    if (!res.putAway) {
      const Rack = require("../../models/Rack");
      const RackMove = require("../../models/RackMove");
      const done = [];
      for (const l of lines) {
        const it = items.get(up(l.sku));
        if (!l.rack || !l.good || !it?.trackInventory) continue;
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
    // 3. missing units (and damaged ones marked "claim") → a claim, with the QC photos
    const missing = lines.filter((l) => l.missing > 0);
    const claimed = lines.filter((l) => l.missing > 0 || (l.claim && l.damaged > 0));
    if (claimed.length && !res.claim) {
      const unit = new Map((r.items || []).map((i) => [i.lineId, i.unitPrice || 0]));
      const cq = (l) => l.missing + (l.claim ? l.damaged : 0);
      const cl = await AppClaim.create({
        organization: r.organization,
        number: await nextNum(AppClaim, r.organization, "CLM", 5),
        return: r._id,
        returnNumber: r.number,
        order: r.order,
        orderName: r.orderName,
        courier: r.pickup?.courierName || r.pickup?.courier || "",
        awb: r.pickup?.awb || "",
        lines: claimed.map((l) => ({ sku: l.sku, title: l.title, quantity: cq(l), value: r2(cq(l) * (unit.get(l.lineId) || 0)), kind: l.missing ? (l.claim && l.damaged ? "missing + damaged" : "missing") : "damaged" })),
        amount: r2(claimed.reduce((a, l) => a + cq(l) * (unit.get(l.lineId) || 0), 0)),
        photos: claimed.flatMap((l) => l.photos || []).slice(0, 30),
        note: claimed.map((l) => `${l.sku}: ${l.note || (l.missing ? "missing" : "damaged")}`).join("; ").slice(0, 1000),
        history: [{ status: "open", at: new Date(), by, note: `from the QC of ${r.number}` }],
      });
      res.claim = { id: String(cl._id), number: cl.number, amount: cl.amount };
      await setResults(r._id, res);
    }
    // 4. a refund return: credit note for the received units (good + damaged)
    // (Amazon orders: no credit note — Amazon's refund comes with the Amazon upload / month-end import.)
    if (["return", "refund_only"].includes(r.type) && !res.creditNote && !r.credit?.id && order.channel === "amazon") warnings.push("Amazon order — no credit note from OrdexaGo (Amazon's refund comes with the Amazon upload)");
    else if (["return", "refund_only"].includes(r.type) && !res.creditNote && !r.credit?.id) {
      const got = new Map();
      for (const l of lines) if (l.good + l.damaged) got.set(up(l.sku), (got.get(up(l.sku)) || 0) + l.good + l.damaged);
      if (got.size) {
        // a whole-order return / RTO fully back: the whole invoice is reversed (shipping too)
        const whole = ["order", "rto"].includes(r.source) && !missing.length;
        const c = await creditReturn(r, order, got, { by, note: `${r.source === "rto" ? "RTO" : "return"} ${r.number}, after QC`, whole });
        if (c.warning) warnings.push(c.warning);
        if (c.creditNote) res.creditNote = c.creditNote;
        await setResults(r._id, res);
      }
    }
    if (missing.length) warnings.push(`Missing: ${missing.map((l) => `${l.missing} × ${l.sku}`).join(", ")} — claim ${res.claim?.number || ""}; not credited. Check the refund amount.`);
    res.warnings = warnings;
    // stage: QC done → refund to issue (a refund was decided) or completed
    const fresh = await AppReturn.findById(r._id);
    fresh.qc = { ...fresh.qc, state: "done", doneAt: new Date(), results: res, message: "" };
    fresh.markModified("qc");
    await RS.move(fresh, "qc_completed", { by, note: [`QC: ${lines.map((l) => `${l.sku} ${l.good} good${l.damaged ? ` / ${l.damaged} damaged` : ""}${l.missing ? ` / ${l.missing} missing` : ""}`).join("; ")}`, res.creditNote ? `credit note ${res.creditNote.number}` : "", res.claim ? `claim ${res.claim.number}` : ""].filter(Boolean).join(" · ") });
    // A return that reached the warehouse without the approve step (e.g. a Shopify return request scanned straight
    // in) has no refund decision yet: the refund the customer asked for (its method and amount) becomes the
    // decision, so it waits under "Refund to issue" instead of closing with nothing paid (owner, 29 Dec 2026).
    if (missedRefund(fresh)) {
      fresh.decision = { ...(fresh.decision?.toObject?.() || fresh.decision || {}), by, at: new Date(), note: `${fresh.decision?.note ? `${fresh.decision.note} · ` : ""}refund as requested (no approve step before QC)`, refundMethod: fresh.money.method, refundAmount: fresh.money.refund, deductionPct: fresh.money.method === "bank" && fresh.money.bankDeduction ? Math.round((fresh.money.bankDeduction / (fresh.money.refund + fresh.money.bankDeduction)) * 100) : 0, refundIssued: false };
      fresh.markModified("decision");
    }
    const refund = fresh.decision?.refundMethod && fresh.decision.refundMethod !== "none" && (fresh.decision.refundAmount ?? fresh.money?.refund ?? 0) > 0 && !fresh.decision.refundIssued;
    await RS.move(fresh, refund ? "refund_pending" : "completed", { by, silent: true });
    // "Refund instead", case (b): this was the free replacement coming back
    if (order.replacement) await require("./refundInstead").onReplacementBack(order._id, { by }).catch((e) => console.error(`[refund instead] ${e.message}`));
    return fresh;
  } catch (e) {
    await AppReturn.collection.updateOne({ _id: r._id }, { $set: { "qc.state": "error", "qc.message": e.message, "qc.results": res } });
    throw err(e.status || 500, "qc_failed", `QC of ${r.number} couldn't be completed: ${e.message} (what was already done is kept; try again)`);
  }
}

/**
 * A credit note for some units of the order's invoice (SKU → quantity), money only (stock is moved by the QC),
 * each line in its invoice line's sales ledger. Records it on the return (r.credit) so it's never credited twice.
 */
async function creditReturn(r, order, qtyBySku, { by, note, whole = false }) {
  const Invoice = require("../../models/Invoice");
  if (!order.invoice) return { warning: "The order has no invoice — no credit note made" };
  if (order.returnCreditNote) return { warning: "The whole order was already credited when it was returned — no credit note made" };
  const inv = await Invoice.findById(order.invoice).lean();
  if (!inv || ["void", "draft"].includes(inv.status)) return { warning: "The order's invoice is void or a draft — no credit note made" };
  const Item = require("../../models/Item");
  const ids = inv.lineItems.filter((l) => l.item).map((l) => l.item);
  const skuOf = new Map((ids.length ? await Item.find({ _id: { $in: ids } }, { sku: 1 }).lean() : []).map((i) => [String(i._id), up(i.sku)]));
  const left = new Map(qtyBySku);
  const plan = [];
  for (const l of inv.lineItems) {
    if (!l.item && whole && /shipping/i.test(l.name || "")) {
      plan.push({ line: l, qty: l.quantity, shipping: true });
      continue;
    }
    const sku = l.item ? skuOf.get(String(l.item)) : "";
    const q = Math.min(l.quantity, left.get(sku) || 0);
    if (q > 0) left.set(sku, left.get(sku) - q);
    plan.push({ line: l, qty: q });
  }
  // shipping only when every item of the invoice came back (nothing replaced or kept)
  if (plan.some((p) => !p.shipping && p.line.item && p.qty !== p.line.quantity)) for (const p of plan) if (p.shipping) p.qty = 0;
  const notFound = [...left].filter(([, q]) => q > 0);
  if (!plan.some((p) => p.qty > 0)) return { warning: `No invoice line matches ${[...qtyBySku.keys()].join(", ")} — credit by hand` };
  const ShopifyStore = require("../../models/ShopifyStore");
  const store = await ShopifyStore.findOne({ organization: order.organization }).lean();
  if (store?.returnCreditNote === false) return { warning: "Return credit notes are off in Store settings — no credit note made" };
  const partial = plan.some((p) => p.qty !== p.line.quantity);
  const cn = await require("../shopify/returns").creditNoteFor({ org: stockOrgOf(order), user: null }, order, store, { plan: { plan, partial }, restock: false, note });
  if (!cn) return { warning: "No credit note made (invoice void or missing)" };
  const credit = { id: String(cn._id), number: cn.number, org: String(stockOrgOf(order)), lines: plan.filter((p) => p.qty > 0).map((p) => ({ sku: p.line.item ? skuOf.get(String(p.line.item)) : "", quantity: p.qty })), at: new Date(), by };
  await AppReturn.collection.updateOne({ _id: r._id }, { $set: { credit } });
  r.credit = credit;
  // the whole invoice reversed: the order shows it as its return credit note (as the scan used to)
  if (!partial) await ShopifyOrder.updateOne({ _id: order._id, returnCreditNote: null }, { $set: { returnCreditNote: cn._id, "returnSync.creditNoteNumber": cn.number } }).catch(() => {});
  return { creditNote: { id: credit.id, number: credit.number }, warning: notFound.length ? `Not on the invoice: ${notFound.map(([s, q]) => `${q} × ${s}`).join(", ")}` : "" };
}

/* ---------------- damaged stock ---------------- */
async function damagedStock(org) {
  const { stockView } = require("../stockview");
  const { rows } = await stockView(org);
  return rows.filter((x) => x.damaged > 0).map((x) => ({ item: String(x._id), name: x.name, sku: x.sku, qty: x.damaged }));
}
// Write off (scrap) or put back for sale (repaired) some damaged units.
async function damagedAction(org, { item, action, qty, note, by }) {
  const rows = await damagedStock(org);
  const row = rows.find((x) => x.item === String(item));
  if (!row) throw err(404, "not_damaged", "This item has no damaged stock");
  if (!Number.isInteger(qty) || qty < 1 || qty > row.qty) throw err(400, "bad_qty", `Enter 1 to ${row.qty}`);
  const wh = await damagedWarehouse(org);
  const { call } = require("../import/commit");
  const mk = (reason, warehouse, q, description) =>
    call(require("../../routes/inventoryAdjustments"), "POST", "/", { org, user: null }, { mode: "quantity", date: iso(), reason, reference: `Damaged stock — ${row.sku || row.name}`.slice(0, 100), description: `${description}${note ? ` — ${note}` : ""} (${by})`.slice(0, 500), account: "cogs", status: "adjusted", ...(warehouse ? { warehouse: String(warehouse) } : {}), lines: [{ item: String(item), quantityAdjusted: q }] });
  if (action === "write_off") {
    const a = await mk("Damaged stock written off", wh._id, -qty, `${qty} × ${row.sku || row.name} written off`);
    return { done: "written off", adjustment: a?.referenceNumber || "" };
  }
  const a = await mk("Damaged stock repaired (out of Damaged stock)", wh._id, -qty, `${qty} × ${row.sku || row.name} repaired`);
  const b = await mk("Damaged stock repaired (back for sale)", null, qty, `${qty} × ${row.sku || row.name} repaired, back for sale`);
  return { done: "back for sale", adjustment: [a?.referenceNumber, b?.referenceNumber].filter(Boolean).join(", ") };
}

/* ---------------- claims ---------------- */
async function updateClaim(c, { status, ref, settledAmount, note, by }) {
  const order = { open: ["filed", "rejected"], filed: ["settled", "rejected", "open"], settled: [], rejected: ["open"] };
  if (status && status !== c.status && !order[c.status].includes(status)) throw err(409, "claim_move", `A claim that is ${c.status} can't become ${status}`);
  if (status === "settled" && !(Number(settledAmount) >= 0)) throw err(400, "amount_required", "Enter the amount the courier paid");
  if (ref !== undefined) c.ref = String(ref).slice(0, 100);
  if (status === "settled") c.settledAmount = r2(settledAmount);
  if (status) c.status = status;
  c.history.push({ status: c.status, at: new Date(), by, note: [note, ref ? `ref ${ref}` : "", status === "settled" ? `settled ₹${c.settledAmount}` : ""].filter(Boolean).join(" · ") });
  await c.save();
  return c;
}


/* ---------------- admin correction of a finished QC ---------------- */
/**
 * An admin moves units of one line from one QC result to another after the QC was completed (a counting mistake
 * found later). Each correction is one record on the return (qc.corrections), claimed before it does anything, so
 * a retry never moves stock twice. What it does:
 *   good → damaged / damaged → good: stock moves between the main warehouse and the Damaged-stock warehouse
 *     (two inventory adjustments, nothing else changes in the books).
 *   missing → good / damaged ("found later"): the units come into stock (main or Damaged stock); a refund return
 *     gets a credit note for them; the courier claim is reduced (rejected when nothing is left to claim).
 *   good / damaged → missing ("wasn't there after all"): only when the return made no credit note (a credit note is
 *     never reversed here — do that by hand): the stock goes out again and the claim grows (made if there is none).
 *   A correction can't move units the QC doesn't have on that line, and needs a note.
 */
const KINDS = ["good", "damaged", "missing"];
async function correctQc(r0, { lineId, from, to, qty, note, by }) {
  if (r0.qc?.state !== "done") throw err(409, "qc_not_done", `QC of ${r0.number} isn't completed — change the check itself`);
  if (r0.source === "marketplace" && !r0.order) throw err(409, "marketplace", `${r0.number} is a marketplace return — correct its stock with an inventory adjustment`);
  if (!KINDS.includes(from) || !KINDS.includes(to) || from === to) throw err(400, "bad_move", "Pick what to move from and to");
  if (!Number.isInteger(qty) || qty < 1) throw err(400, "bad_qty", "Enter how many");
  if (!String(note || "").trim()) throw err(400, "note_required", "Say why the check is corrected");
  const line = (r0.qc.lines || []).find((l) => l.lineId === lineId);
  if (!line) throw err(404, "line_unknown", "That line isn't on this return");
  if ((line[from] || 0) < qty) throw err(400, "bad_qty", `${line.sku}: only ${line[from] || 0} ${from}`);
  if (to === "missing" && r0.credit?.id) throw err(409, "credited", `${r0.number} already has credit note ${r0.credit.number} for these units — a credit note isn't reversed here; correct it by hand`);
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const entry = { id, lineId, sku: line.sku, from, to, qty, note: String(note).trim().slice(0, 500), by, at: new Date(), state: "processing", done: {} };
  // Claim: the line still has the units (nobody corrected it meanwhile), and no other correction is running.
  const claim = await AppReturn.collection.updateOne(
    { _id: r0._id, "qc.state": "done", "qc.correcting": { $ne: true }, qc: { $exists: true } },
    { $set: { "qc.correcting": true }, $push: { "qc.corrections": entry } },
  );
  if (!claim.modifiedCount) throw err(409, "qc_busy", `Another correction of ${r0.number} is running — try again in a moment`);
  const r = await AppReturn.findById(r0._id);
  const setDone = (done) => AppReturn.collection.updateOne({ _id: r._id, "qc.corrections.id": id }, { $set: { "qc.corrections.$.done": done } });
  const done = {};
  try {
    const order = await ShopifyOrder.findById(r.order).lean();
    const org = stockOrgOf(order);
    const items = await itemsBySku(org, [line.sku]);
    for (const [k, v] of await invoiceItems(order)) items.set(k, v);
    const it = items.get(up(line.sku));
    const { call } = require("../import/commit");
    const adj = (q, reason, warehouse) =>
      call(require("../../routes/inventoryAdjustments"), "POST", "/", { org, user: null }, { mode: "quantity", date: iso(), reason, reference: `${r.number} QC correction`.slice(0, 100), description: `${r.number} (${r.orderName}) QC corrected by ${by}: ${qty} × ${line.sku} ${from} → ${to} — ${entry.note}`.slice(0, 500), account: "cogs", status: "adjusted", ...(warehouse ? { warehouse: String(warehouse) } : {}), lines: [{ item: String(it._id), quantityAdjusted: q }] });
    const tracked = !!it?.trackInventory;
    const dmg = tracked ? (await damagedWarehouse(org))._id : null;
    const wh = (k) => (k === "damaged" ? dmg : null);
    // stock
    if (tracked) {
      if (from !== "missing") done.out = (await adj(-qty, "Return QC corrected (out)", wh(from)))?.referenceNumber || "";
      if (to !== "missing") done.in = (await adj(qty, "Return QC corrected (in)", wh(to)))?.referenceNumber || "";
      await setDone(done);
    }
    // credit note for units found later (refund returns)
    if (from === "missing" && ["return", "refund_only"].includes(r.type)) {
      const c = await extraCredit(r, order, new Map([[up(line.sku), qty]]), { by, note: `${r.number}: ${qty} × ${line.sku} found after QC` });
      if (c.creditNote) done.creditNote = c.creditNote.number;
      if (c.warning) done.warning = c.warning;
      await setDone(done);
    }
    // the claim
    const unit = (r.items || []).find((i) => i.lineId === lineId)?.unitPrice || 0;
    if (from === "missing" && r.qc.results?.claim?.id) {
      const c = await AppClaim.findById(r.qc.results.claim.id);
      if (c && !["settled"].includes(c.status)) {
        const l = c.lines.find((x) => up(x.sku) === up(line.sku));
        if (l) {
          l.quantity = Math.max(0, l.quantity - qty);
          l.value = r2(l.quantity * unit);
        }
        c.amount = r2(c.lines.reduce((a, x) => a + (x.value || 0), 0));
        const empty = !c.lines.some((x) => x.quantity > 0);
        if (empty && c.status !== "rejected") c.status = "rejected";
        c.history.push({ status: c.status, at: new Date(), by, note: `QC corrected: ${qty} × ${line.sku} found${empty ? " — nothing left to claim" : ""}` });
        c.markModified("lines");
        await c.save();
        done.claim = c.number;
      } else if (c) done.warning = [done.warning, `claim ${c.number} is already settled — sort it out with the courier`].filter(Boolean).join(" · ");
    }
    if (to === "missing") {
      let c = r.qc.results?.claim?.id ? await AppClaim.findById(r.qc.results.claim.id) : null;
      if (c && c.status === "open") {
        const l = c.lines.find((x) => up(x.sku) === up(line.sku));
        if (l) l.quantity += qty;
        else c.lines.push({ sku: line.sku, title: line.title, quantity: qty, value: 0 });
        for (const x of c.lines) if (up(x.sku) === up(line.sku)) x.value = r2(x.quantity * unit);
        c.amount = r2(c.lines.reduce((a, x) => a + (x.value || 0), 0));
        c.history.push({ status: c.status, at: new Date(), by, note: `QC corrected: ${qty} × ${line.sku} missing` });
        c.markModified("lines");
        await c.save();
      } else {
        c = await AppClaim.create({ organization: r.organization, number: await nextNum(AppClaim, r.organization, "CLM", 5), return: r._id, returnNumber: r.number, order: r.order, orderName: r.orderName, courier: r.pickup?.courierName || r.pickup?.courier || "", awb: r.pickup?.awb || "", lines: [{ sku: line.sku, title: line.title, quantity: qty, value: r2(qty * unit) }], amount: r2(qty * unit), note: `QC corrected: ${entry.note}`.slice(0, 1000), history: [{ status: "open", at: new Date(), by, note: `from the QC correction of ${r.number}` }] });
        await AppReturn.collection.updateOne({ _id: r._id }, { $set: { "qc.results.claim": { id: String(c._id), number: c.number, amount: c.amount } } });
      }
      done.claim = c.number;
    }
    // the line's new counts, the history line, release
    const lines = r.qc.lines.map((l) => (l.lineId === lineId ? { ...l, [from]: l[from] - qty, [to]: (l[to] || 0) + qty } : l));
    await AppReturn.collection.updateOne(
      { _id: r._id, "qc.corrections.id": id },
      { $set: { "qc.lines": lines, "qc.correcting": false, "qc.corrections.$.state": "done", "qc.corrections.$.done": done }, $push: { history: { status: r.status, stage: E.stageOf(r), at: new Date(), by, note: `QC corrected: ${qty} × ${line.sku} ${from} → ${to} (${entry.note})${done.creditNote ? ` · credit note ${done.creditNote}` : ""}${done.claim ? ` · claim ${done.claim}` : ""}` } } },
    );
    return { ...entry, state: "done", done };
  } catch (e) {
    await AppReturn.collection.updateOne({ _id: r._id, "qc.corrections.id": id }, { $set: { "qc.correcting": false, "qc.corrections.$.state": "error", "qc.corrections.$.error": e.message, "qc.corrections.$.done": done } });
    throw err(e.status || 500, "correction_failed", `The correction stopped: ${e.message}. What was already done is kept: ${JSON.stringify(done)} — check before trying again.`);
  }
}

// A further credit note on a return that may already have one (units found after QC): recorded in r.credit.lines
// too, so a later whole-order credit leaves them out.
async function extraCredit(r, order, qtyBySku, { by, note }) {
  if (!r.credit?.id) return creditReturn(r, order, qtyBySku, { by, note });
  const before = r.credit;
  const tmp = { ...r.toObject?.() || r, _id: r._id, credit: undefined };
  const c = await creditReturn(tmp, order, qtyBySku, { by, note });
  if (c.creditNote) {
    const added = tmp.credit;
    const credit = { ...before, lines: [...(before.lines || []), ...(added?.lines || [])], extra: [...(before.extra || []), { id: added.id, number: added.number, at: added.at, by }] };
    await AppReturn.collection.updateOne({ _id: r._id }, { $set: { credit } });
  } else await AppReturn.collection.updateOne({ _id: r._id }, { $set: { credit: before } });
  return c;
}

/* ---------------- received, QC not done ---------------- */
const QC_ALERT_HOURS = 24;
// When the return reached "received" (its history), or null.
function receivedAt(r) {
  const h = [...(r.history || [])].reverse().find((x) => x.stage === "received");
  return h ? new Date(h.at) : null;
}
// Received more than `hours` ago and the QC isn't completed.
function qcOverdue(r, now = Date.now(), hours = QC_ALERT_HOURS) {
  if (E.stageOf(r) !== "received" || r.qc?.state === "done") return false;
  const at = receivedAt(r);
  return !!at && now - at.getTime() > hours * 3600000;
}

module.exports = { missedRefund, correctQc, extraCredit, receivedAt, qcOverdue, QC_ALERT_HOURS, findReturn, openSheet, addToSheet, closeSheet, qcLines, rackHints, checkLines, saveQc, completeQc, creditReturn, damagedWarehouse, damagedStock, damagedAction, updateClaim, stockOrgOf, itemsBySku };
