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
    return { lineId: i.lineId, sku: i.sku || "", title: i.title || "", expected: i.quantity, good: s ? s.good : i.quantity, damaged: s ? s.damaged : 0, missing: s ? s.missing : 0, rack: s?.rack || "", note: s?.note || "", photos: s?.photos || [] };
  });
}

// Racks for each line's item, in the company that holds the stock: [{ lineId, item, tracked, racks: [{ id, code, qty }], suggested }]
async function rackHints(r) {
  const order = await ShopifyOrder.findById(r.order, { invoiceOrg: 1, organization: 1 }).lean();
  if (!order) return { racks: [], lines: [] };
  const org = stockOrgOf(order);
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
    out.push({ lineId: it.lineId, sku: it.sku || "", title: it.title || "", expected: it.quantity, good, damaged, missing, rack: /^[a-f0-9]{24}$/i.test(String(l.rack || "")) ? String(l.rack) : "", note, photos });
  }
  for (const l of lines || []) if (!items.has(l.lineId)) throw err(400, "qc_line_unknown", `Line ${l.lineId} isn't on ${r.number}`);
  return out;
}

// Save the check (a draft); complete: true finishes it (see completeQc).
async function saveQc(r, lines, { by, complete = false }) {
  const st = E.stageOf(r);
  if (st !== "received") throw err(409, "qc_not_received", `${r.number} is ${E.STAGES[st]?.label.toLowerCase() || st} — QC is for received returns`);
  if (["processing", "done"].includes(r.qc?.state)) throw err(409, "qc_busy", `QC of ${r.number} is ${r.qc.state === "done" ? "already done" : "being completed"}`);
  const clean = checkLines(r, lines);
  if (complete)
    for (const l of clean) {
      if (l.missing && !l.note) throw err(400, "qc_note_missing", `${l.sku}: say what is missing (note)`);
      if (l.damaged && !l.note && !l.photos.length) throw err(400, "qc_note_damaged", `${l.sku}: add a note or a photo of the damage`);
    }
  r.qc = { ...(r.qc || {}), state: r.qc?.state === "error" ? "error" : "draft", lines: clean, by, at: new Date() };
  r.markModified("qc");
  await r.save();
  if (clean.some((l) => l.photos.length)) await require("../integration/media").markAttached(clean.flatMap((l) => l.photos)).catch(() => {});
  return complete ? completeQc(r, { by }) : r;
}

const setResults = (id, results) => AppReturn.collection.updateOne({ _id: id }, { $set: { "qc.results": results } });

async function completeQc(r0, { by }) {
  const claim = await AppReturn.collection.updateOne({ _id: r0._id, stage: "received", "qc.state": { $nin: ["processing", "done"] }, "qc.lines.0": { $exists: true } }, { $set: { "qc.state": "processing", "qc.startedAt": new Date() } });
  if (!claim.modifiedCount) throw err(409, "qc_busy", `QC of ${r0.number} is already done or being completed`);
  const r = await AppReturn.findById(r0._id);
  const res = { ...(r.qc.results || {}) };
  const warnings = [];
  try {
    const order = await ShopifyOrder.findById(r.order).lean();
    if (!order) throw new Error("The order of this return isn't in OrdexaGo");
    const org = stockOrgOf(order);
    const lines = r.qc.lines;
    const items = await itemsBySku(org, lines.map((l) => l.sku));
    // the item on the order's invoice wins (the credit note uses the same one)
    for (const [k, v] of await invoiceItems(order)) items.set(k, v);
    const { call } = require("../import/commit");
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
    // 3. missing units → a claim
    const missing = lines.filter((l) => l.missing > 0);
    if (missing.length && !res.claim) {
      const unit = new Map((r.items || []).map((i) => [i.lineId, i.unitPrice || 0]));
      const cl = await AppClaim.create({
        organization: r.organization,
        number: await nextNum(AppClaim, r.organization, "CLM", 5),
        return: r._id,
        returnNumber: r.number,
        order: r.order,
        orderName: r.orderName,
        courier: r.pickup?.courierName || r.pickup?.courier || "",
        awb: r.pickup?.awb || "",
        lines: missing.map((l) => ({ sku: l.sku, title: l.title, quantity: l.missing, value: r2(l.missing * (unit.get(l.lineId) || 0)) })),
        amount: r2(missing.reduce((a, l) => a + l.missing * (unit.get(l.lineId) || 0), 0)),
        note: missing.map((l) => `${l.sku}: ${l.note}`).join("; ").slice(0, 1000),
        history: [{ status: "open", at: new Date(), by, note: `from the QC of ${r.number}` }],
      });
      res.claim = { id: String(cl._id), number: cl.number, amount: cl.amount };
      await setResults(r._id, res);
    }
    // 4. a refund return: credit note for the received units (good + damaged)
    if (["return", "refund_only"].includes(r.type) && !res.creditNote && !r.credit?.id) {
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

module.exports = { findReturn, openSheet, addToSheet, closeSheet, qcLines, rackHints, checkLines, saveQc, completeQc, creditReturn, damagedWarehouse, damagedStock, damagedAction, updateClaim, stockOrgOf, itemsBySku };
