/**
 * Return records for every source, through one door (R1):
 *   eligibility(order, policy)  — what may be asked for, per line and reason
 *   create({...})               — a new return (app, staff, Store → Returns, portal, Shopify, RTO, import)
 *   move(r, stage, {...})       — a stage change, checked against the allowed moves; keeps the app's `status`,
 *                                 the timeline and the webhooks in step
 * Every amount comes from the order; nothing here moves money.
 */
const { AppReturn } = require("../../models/Integration_App");
const E = require("./engine");

const err = (status, code, message) => Object.assign(new Error(message), { status, code });

async function nextNumber(org) {
  const last = await AppReturn.findOne({ organization: org }, { number: 1 }).sort({ createdAt: -1 }).lean();
  let n = Number(String(last?.number || "").replace(/\D/g, "")) || 0;
  for (;;) {
    const number = `RR-${String(++n).padStart(5, "0")}`;
    if (!(await AppReturn.exists({ organization: org, number }))) return number;
  }
}

// Quantities already used per line by returns that weren't rejected / cancelled (also completed and imported ones:
// an item returned, replaced or refunded once can't be asked for again).
async function usedQty(orderId, { except } = {}) {
  const list = await AppReturn.find({ order: orderId, ...(except ? { _id: { $ne: except } } : {}) }, { items: 1, stage: 1, status: 1, converted: 1 }).lean();
  const used = {};
  // a return converted by "Refund instead" stops counting: its linked refund return counts instead
  for (const x of list) if (E.BLOCKING.includes(E.stageOf(x)) && !x.converted?.to) for (const i of x.items || []) used[i.lineId] = (used[i.lineId] || 0) + (i.quantity || 0);
  return used;
}

/**
 * What may be requested on an order. Same shape as before (eligible, reason, deadline, lines[].allowed_types /
 * allowed_reasons …), plus per line: deadline, rule and `reasons` (each with its window and types).
 * staff: true ignores the delivered-only and window rules (a staff exception, recorded on the return).
 */
async function eligibility(order, policy, { now = Date.now(), staff = false, except } = {}) {
  const R = require("../integration/rules");
  const reasons = policy.returns.reasons;
  const out = { eligible: false, reason: "", deadline: null, lines: [], reasons, ...R.mediaRules(policy.returns) };
  const deliveredOk = order.status === "delivered" || (staff && ["delivered", "return_created", "returned", "shipped", "rto"].includes(order.status));
  if (!deliveredOk) {
    out.reason = order.status === "return_created" ? "A return is already in progress for this order" : "Returns and replacements can be requested once the order is delivered";
    return out;
  }
  const deliveredMs = order.deliveredAt ? new Date(order.deliveredAt).getTime() : null;
  const used = await usedQty(order._id, { except });
  let latest = null;
  let latestDays = 0;
  for (const l of order.lines || []) {
    if (!(l.quantity > 0)) continue;
    const offer = E.lineOffer(l, policy, { deliveredMs, now });
    // R2: a free replacement order can still be reported damaged / defective / wrong — for another replacement only
    // (nothing was paid, so nothing to refund).
    if (order.replacement) {
      offer.reasons = offer.reasons.filter((x) => E.RESTRICTED.includes(x.code)).map((x) => ({ ...x, types: x.types.includes("replacement") ? ["replacement"] : [] }));
      offer.note = offer.note || "Free replacement: report damage or a defect for another replacement";
    }
    const left = Math.max(0, l.quantity - (used[l.lineId] || 0));
    const open = offer.reasons.filter((x) => x.open || staff);
    for (const x of offer.reasons)
      if (x.window_ends && (!latest || x.window_ends > latest)) {
        latest = x.window_ends;
        latestDays = x.window_days;
      }
    const f = R.lineFlags(l, policy);
    out.lines.push({
      line_id: l.lineId,
      sku: l.sku,
      title: l.title,
      quantity: l.quantity,
      available_quantity: left,
      sale: f.sale,
      non_returnable: f.nonReturnable,
      allowed_types: left && !offer.excluded ? [...new Set(open.flatMap((x) => x.types))] : [],
      allowed_reasons: left && !offer.excluded ? open.map((x) => x.code) : [],
      note: offer.excluded ? offer.note || "This product can't be returned" : offer.note,
      // R1 additions
      unit_paid: E.unitPaid(l),
      rule: offer.rule,
      reasons: left && !offer.excluded ? offer.reasons : [],
      deadline: offer.reasons.reduce((m, x) => (x.window_ends && (!m || x.window_ends > m) ? x.window_ends : m), null),
    });
  }
  out.deadline = latest;
  out.eligible = out.lines.some((l) => l.available_quantity > 0 && l.allowed_reasons.length);
  if (!out.eligible && !out.reason) {
    const anyLeft = out.lines.some((l) => l.available_quantity > 0);
    out.reason = !anyLeft
      ? "Everything on this order already has a request"
      : latest && now > new Date(latest).getTime()
        ? `The ${latestDays}-day request window ended on ${new Date(latest).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}`
        : "Nothing on this order can be returned or replaced";
  }
  return out;
}

/**
 * Check a request against eligibility and build its items. Throws { status, code, message } errors (the app API
 * turns them into its error format). staff = an exception (after the window / outside a rule) with a note.
 */
async function validate(order, policy, { type, reason, items, exchangeFor, staff = false, exception, except, now }) {
  if (staff && type !== "refund_only" && !["return", "replacement", "exchange"].includes(type)) throw err(400, "invalid_type", "Type must be return, replacement, exchange or refund_only");
  if (!staff && type === "refund_only") throw err(400, "invalid_type", "Refund only is for staff");
  if (!policy.returns.reasons.some((x) => x.code === reason)) throw err(400, "invalid_reason", `Reason must be one of: ${policy.returns.reasons.map((x) => x.code).join(", ")}`);
  if (type === "exchange" && !exchangeFor) throw err(400, "exchange_for_required", "Say what they want instead (size / colour / product)");
  const el = await eligibility(order, policy, { staff: staff && !!exception, except, ...(now ? { now: new Date(now).getTime() } : {}) });
  if (!el.eligible && !(staff && exception)) throw err(409, "not_eligible", el.reason || "Nothing on this order can be requested");
  const out = [];
  for (const it of items) {
    const l = el.lines.find((x) => x.line_id === it.line_id);
    if (!l) throw err(400, "invalid_line", `Line ${it.line_id} isn't on this order`);
    if (it.quantity > l.available_quantity) throw err(409, "quantity_too_high", `${l.sku}: up to ${l.available_quantity} can be requested`);
    const rr = l.reasons.find((x) => x.code === reason);
    const allowedHere = rr && (rr.open || exception) && (type === "refund_only" || rr.types.includes(type));
    if (!allowedHere && !(staff && exception)) {
      if (!rr) throw err(409, "reason_not_allowed", `${l.sku}: allowed reasons ${l.allowed_reasons.join(", ") || "none"}`);
      if (!rr.open) throw err(409, "window_passed", `${l.sku}: the window for "${rr.label}" ended on ${new Date(rr.window_ends).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}`);
      throw err(409, "type_not_allowed", `${l.sku}: ${l.note || "not allowed"} (allowed for this reason: ${rr.types.join(", ") || "none"})`);
    }
    const ol = (order.lines || []).find((x) => x.lineId === it.line_id);
    const unit = E.unitPaid(ol);
    out.push({ lineId: it.line_id, sku: l.sku, title: l.title, quantity: it.quantity, unitPrice: unit, value: Math.round(unit * it.quantity * 100) / 100 });
  }
  return { items: out, eligibility: el };
}

/**
 * A new return. by = who ("app (oxk_test_ab12)", staff name…). Returns the saved record.
 * stage defaults to requested; staff-made ones can start accepted.
 */
async function create({ org, order, policy, source, by, type, reason, items, note = "", exchangeFor = "", media = [], staff = false, exception = null, stage = "requested", method, createdByKey, imported, trusted = false }) {
  // trusted / imported: items already worked out by the caller (whole order in Store → Returns, an import)
  const v = imported || trusted ? { items } : await validate(order, policy, { type, reason, items, exchangeFor, staff, exception });
  const rule = v.eligibility ? v.eligibility.lines.find((l) => l.line_id === v.items[0]?.lineId)?.rule : null;
  const money = E.refundFor({ type, items: v.items, order, reason, method: method || policy.returns.refundDefault, policy });
  const at = new Date();
  const r = await AppReturn.create({
    organization: org,
    number: await nextNumber(org),
    order: order._id,
    orderName: order.name,
    shopifyId: order.shopifyId,
    phoneNorm: order.phoneNorm || "",
    type,
    reason,
    items: v.items,
    note,
    exchangeFor,
    media,
    status: E.statusOfStage(stage),
    stage,
    source,
    ...(rule ? { rule } : {}),
    money,
    ...(exception ? { exception: { by, at, note: exception } } : {}),
    ...(imported ? { imported } : {}),
    history: [{ status: E.statusOfStage(stage), stage, at, by, note: exception ? `staff exception: ${exception}` : imported ? `imported from ${imported.from}` : "" }],
    ...(createdByKey ? { createdByKey } : {}),
  });
  return r;
}

/**
 * Move a return to another stage (checked). Fires the app webhook when the app-visible status changes.
 * reopen: staff undo (rejected / cancelled → requested, completed → accepted) — needs a note.
 */
async function move(r, stage, { by, note = "", reopen = false, set = {}, silent = false } = {}) {
  const from = E.stageOf(r);
  if (from === stage) return r;
  if (!E.canMove(from, stage, { reopen })) throw err(409, "stage_not_allowed", `A return that is ${E.STAGES[from]?.label.toLowerCase() || from} can't become ${E.STAGES[stage]?.label.toLowerCase() || stage}`);
  if (reopen && !String(note).trim()) throw err(400, "note_required", "Say why it is reopened");
  const oldStatus = r.status;
  Object.assign(r, set);
  r.stage = stage;
  r.status = E.statusOfStage(stage);
  r.history.push({ status: r.status, stage, at: new Date(), by, note: reopen ? `reopened: ${note}` : note });
  await r.save();
  // R5: the matching Shopify return follows (in the background; failures go on the timeline). A change that came
  // from Shopify itself isn't sent back.
  if (by !== "Shopify")
    setImmediate(() =>
      require("./shopifySync")
        .onStage(r, from, stage)
        .catch(() => {}),
    );
  if (!silent && r.status !== oldStatus && !["import", "marketplace"].includes(r.source)) {
    const Ev = require("../integration/events");
    const ev = { approved: "return.approved", rejected: "return.rejected", pickup_booked: "return.pickup_booked", picked_up: "return.picked_up", closed: "return.closed", cancelled: "return.cancelled", requested: "return.requested" }[r.status];
    if (ev) await Ev.returnEvent(r, ev).catch(() => {});
  }
  return r;
}

/* ---------------- Store → Returns (order level) on the same record ---------------- */
// "Return created" on an order in Store → Returns: one return record for the whole order (unless one is open).
async function fromOrderReturn(order, { by, note } = {}) {
  const open = await AppReturn.findOne({ order: order._id, stage: { $in: E.OPEN_STAGES } });
  if (open) return open;
  const R = require("../integration/rules");
  const policy = await R.policyOf(order.organization);
  const used = await usedQty(order._id);
  const items = (order.lines || [])
    .filter((l) => l.quantity > (used[l.lineId] || 0))
    .map((l) => {
      const q = l.quantity - (used[l.lineId] || 0);
      const unit = E.unitPaid(l);
      return { lineId: l.lineId, sku: l.sku, title: l.title, quantity: q, unitPrice: unit, value: Math.round(unit * q * 100) / 100 };
    });
  if (!items.length) return null;
  return create({ org: order.organization, order, policy, source: "order", by, type: "return", reason: "other", items, note: note || "", stage: "accepted", trusted: true });
}
// "Return closed" (parcel scanned back in Store → Returns, an RTO, or the return closed in Shopify): the order's open
// return records are received, and whatever of the order no record covers (an RTO, nobody asked) gets one record,
// received too. Nothing more happens here: the quality check (R4, India 8 Dec 2026) puts the stock back and makes the
// credit note — "stock only through QC", for RTO and whole-order returns as well.
async function closeOrderReturn(order, { by, was = "" } = {}) {
  const list = await AppReturn.find({ order: order._id, stage: { $in: E.OPEN_STAGES } });
  for (const r of list) {
    if (["requested", "accepted", "pickup_scheduled", "picked_up", "in_transit", "rto_in_transit"].includes(E.stageOf(r))) {
      r.stage = "received";
      r.status = "closed";
      r.history.push({ status: "closed", stage: "received", at: new Date(), by, note: `parcel scanned back in${was === "rto" ? " (RTO)" : ""}` });
      await r.save();
      await require("../integration/events").returnEvent(r, "return.closed").catch(() => {});
    }
  }
  const used = await usedQty(order._id);
  const items = (order.lines || [])
    .filter((l) => l.quantity > (used[l.lineId] || 0))
    .map((l) => {
      const q = l.quantity - (used[l.lineId] || 0);
      const unit = E.unitPaid(l);
      return { lineId: l.lineId, sku: l.sku, title: l.title, quantity: q, unitPrice: unit, value: Math.round(unit * q * 100) / 100 };
    });
  if (items.length) {
    const R = require("../integration/rules");
    const policy = await R.policyOf(order.organization);
    const rto = was === "rto";
    // an RTO isn't the customer's request: no refund decided, no webhook to the app
    await create({ org: order.organization, order, policy, source: rto ? "rto" : "order", by, type: "return", reason: "other", items, note: rto ? "RTO — returned by the courier" : "whole order returned", stage: "received", method: "none", trusted: true });
  }
  return list.length;
}

/**
 * "Scan closes the return" (policy returns.scanCloses, on by default): after the scan received this order's return
 * records, each one is finished at once with every unit good — stock back and the credit note, exactly as today's
 * scan does (the quality check's own rules decide the credit: refunds and RTO credited, replacements not).
 * Returns [{ number, ok, error? }].
 */
async function scanClose(order, { by }) {
  const R = require("../integration/rules");
  const policy = await R.policyOf(order.organization);
  if (policy.returns?.scanCloses === false) return [];
  const QC = require("./qc");
  const list = await AppReturn.find({ order: order._id, stage: "received", "qc.state": { $nin: ["processing", "done"] } });
  const out = [];
  for (const r of list) {
    try {
      const lines = QC.qcLines(r).map((l) => ({ lineId: l.lineId, good: l.expected, damaged: 0, missing: 0 }));
      await QC.saveQc(r, lines, { by: `${by} (scan)`, complete: true });
      out.push({ number: r.number, ok: true });
    } catch (e) {
      out.push({ number: r.number, ok: false, error: e.message });
    }
  }
  return out;
}

module.exports = { nextNumber, usedQty, eligibility, validate, create, move, fromOrderReturn, closeOrderReturn, scanClose, err };
