/**
 * "Refund instead" (REPORT_R3 §5, approved by the owner 7 Dec 2026): a replacement failed and the customer wants
 * their money back. Admins only, a note required, audited.
 *
 *  Allowed on a replacement / exchange return whose replacement order:
 *   (a) hasn't shipped — it's put on hold and must be cancelled in Shopify; or is already cancelled;
 *   (b) was delivered and came back against a damage report (a return on the replacement order) — the refund is
 *       payable once that return is received through QC.
 *  Not allowed while the replacement is on its way, twice on one return, or on a return already refunded.
 *
 *  The original return is marked converted (kept; its history says who and why) and stops counting; a linked refund
 *  return (type "return", source "staff") counts for the same line and quantity instead, so the item can't be
 *  requested a third time. The refund return waits ("refund_waiting") until (a) the replacement order is cancelled
 *  (seen by the sync) or (b) its return passes QC; only then is it "refund to issue" and the credit note for the
 *  original sale made (that item only, money only). It can never end with a refund paid and the replacement kept.
 */
const { AppReturn } = require("../../models/Integration_App");
const ShopifyOrder = require("../../models/ShopifyOrder");
const E = require("./engine");
const RS = require("./service");

const err = RS.err;
const ON_THE_WAY = ["in_transit", "out_for_delivery", "picked_up", "shipped"];

async function caseOf(r) {
  const ro = r.replacementOrder?.order ? await ShopifyOrder.findById(r.replacementOrder.order) : null;
  if (!ro) throw err(409, "no_replacement_order", "This return has no replacement order — use an ordinary refund");
  if (ro.status === "cancelled") return { ro, kind: "cancel", payable: true };
  const scanned = !!ro.awbScannedAt; // handed to the courier
  const moving = ["shipped", "rto"].includes(ro.status) || ON_THE_WAY.includes(ro.shipment?.trackStatus) || scanned;
  if (ro.status === "delivered" || ro.shipment?.trackStatus === "delivered" || ["return_created", "returned"].includes(ro.status)) {
    // (b): only against a damage report on the replacement order
    const back = (await AppReturn.find({ order: ro._id, stage: { $in: E.BLOCKING } }).sort({ createdAt: -1 })).find((x) => !x.converted?.to);
    if (!back) throw err(409, "no_damage_report", `The replacement ${ro.name} was delivered: first record the damage report on it (a return on ${ro.name}) and get it picked up`);
    const passed = ["qc_completed", "refund_pending", "refunded", "completed"].includes(E.stageOf(back)) && back.qc?.state === "done";
    return { ro, kind: "qc", back, payable: passed };
  }
  if (moving) throw err(409, "replacement_on_the_way", `The replacement ${ro.name} is on its way to the customer — wait until it's delivered (and reported) or comes back`);
  if (ro.shipment?.awb) throw err(409, "replacement_booked", `The replacement ${ro.name} has a courier booked (AWB ${ro.shipment.awb}) — cancel that shipment first`);
  return { ro, kind: "cancel", payable: false };
}

async function convert(r, { note, method, by, policy }) {
  if (!String(note || "").trim()) throw err(400, "note_required", "Say why the customer gets a refund instead");
  if (!["replacement", "exchange"].includes(r.type)) throw err(409, "not_replacement", "Refund instead is only for replacement / exchange returns");
  if (r.converted) throw err(409, "already_converted", `${r.number} was already converted${r.converted.number ? ` (${r.converted.number})` : ""}`);
  if (r.decision?.refundIssued || E.stageOf(r) === "refunded") throw err(409, "already_refunded", `${r.number} is already refunded`);
  if (["rejected", "cancelled"].includes(E.stageOf(r))) throw err(409, "closed", `${r.number} is ${E.stageOf(r)}`);
  const rp = E.reasonPolicy(policy, r.reason);
  if (!["store_credit", "bank"].includes(method)) throw err(400, "method_required", "Choose the refund method (store credit or bank)");
  if (rp && !rp.refundMethods.includes(method)) throw err(409, "method_not_allowed", `"${rp.label}" refunds by ${rp.refundMethods.join(" / ")}`);
  const c = await caseOf(r);
  // claim the original (only one conversion ever gets past this)
  const claim = await AppReturn.collection.updateOne({ _id: r._id, converted: { $exists: false } }, { $set: { converted: { state: "pending", at: new Date(), by } } });
  if (!claim.modifiedCount) throw err(409, "already_converted", `${r.number} is already being converted`);
  try {
    const order = await ShopifyOrder.findById(r.order).lean();
    const money = E.refundFor({ type: "return", items: r.items, order, reason: r.reason, method, policy });
    const at = new Date();
    const waits = { kind: c.kind, order: c.ro._id, orderName: c.ro.name, ...(c.back ? { return: c.back._id, returnNumber: c.back.number } : {}) };
    const nr = await AppReturn.create({
      organization: r.organization,
      number: await RS.nextNumber(r.organization),
      order: r.order,
      orderName: r.orderName,
      shopifyId: r.shopifyId,
      phoneNorm: r.phoneNorm,
      type: "return",
      reason: r.reason,
      items: r.items,
      note: `Refund instead of ${r.number}: ${note}`.slice(0, 1000),
      source: "staff",
      status: E.statusOfStage("refund_waiting"),
      stage: "refund_waiting",
      money,
      decision: { by, at, note, refundMethod: method, refundAmount: money.refund, deductionPct: method === "bank" ? policy.returns.bankDeductionPct : 0 },
      convertedFrom: { return: r._id, number: r.number },
      waitsFor: waits,
      history: [{ status: E.statusOfStage("refund_waiting"), stage: "refund_waiting", at, by, note: `refund instead of ${r.number}: ${note} — waits until ${c.kind === "cancel" ? `${c.ro.name} is cancelled in Shopify` : `${c.ro.name} comes back through QC (${c.back.number})`}` }],
    });
    r.converted = { state: "done", to: nr._id, number: nr.number, at, by, note };
    r.markModified("converted");
    r.history.push({ status: r.status, stage: E.stageOf(r), at, by, note: `converted: refund instead (${nr.number}) — ${note}` });
    await r.save();
    // (a) not shipped: hold the replacement so nobody packs or books it; it must be cancelled in Shopify
    if (c.kind === "cancel" && c.ro.status !== "cancelled" && !c.ro.replacement?.hold) {
      c.ro.replacement = { ...(c.ro.replacement || {}), hold: { at, by, reason: `Refund instead (${nr.number}) — cancel this order in Shopify` } };
      c.ro.markModified("replacement");
      await c.ro.save();
    }
    if (c.payable) await makePayable(nr, { by });
    return { refund: await AppReturn.findById(nr._id), original: r, waits: !c.payable, kind: c.kind };
  } catch (e) {
    await AppReturn.collection.updateOne({ _id: r._id, "converted.state": "pending" }, { $unset: { converted: "" } });
    throw e;
  }
}

// The refund return becomes "refund to issue", with the credit note for the original sale (that item only).
async function makePayable(nr, { by }) {
  const claim = await AppReturn.collection.updateOne({ _id: nr._id, stage: "refund_waiting" }, { $set: { stage: "refund_pending", status: E.statusOfStage("refund_pending") } });
  if (!claim.modifiedCount) return null;
  const r = await AppReturn.findById(nr._id);
  const note = r.waitsFor?.kind === "cancel" ? `${r.waitsFor.orderName} cancelled in Shopify` : `${r.waitsFor?.orderName} came back through QC (${r.waitsFor?.returnNumber || ""})`;
  let cnNote = "";
  try {
    const order = await ShopifyOrder.findById(r.order).lean();
    const qty = new Map();
    for (const i of r.items || []) qty.set(String(i.sku || "").toUpperCase(), (qty.get(String(i.sku || "").toUpperCase()) || 0) + i.quantity);
    const c = await require("./qc").creditReturn(r, order, qty, { by, note: `refund instead (${r.number})` });
    cnNote = c.creditNote ? `credit note ${c.creditNote.number}` : c.warning;
  } catch (e) {
    cnNote = `credit note not made: ${e.message}`;
  }
  const fresh = await AppReturn.findById(r._id);
  fresh.history.push({ status: fresh.status, stage: "refund_pending", at: new Date(), by, note: `refund to issue: ${note}${cnNote ? ` · ${cnNote}` : ""}` });
  await fresh.save();
  await require("../integration/events").returnEvent(fresh, "return.closed").catch(() => {});
  return fresh;
}

// (a) the replacement order was cancelled (sync / staff) → its waiting refunds become payable.
async function onReplacementCancelled(orderId, { by = "Shopify sync" } = {}) {
  const list = await AppReturn.find({ stage: "refund_waiting", "waitsFor.kind": "cancel", "waitsFor.order": orderId });
  for (const r of list) await makePayable(r, { by });
  return list.length;
}
// (b) the replacement came back and passed QC → its waiting refunds become payable.
async function onReplacementBack(orderId, { by }) {
  const list = await AppReturn.find({ stage: "refund_waiting", "waitsFor.kind": "qc", "waitsFor.order": orderId });
  for (const r of list) await makePayable(r, { by });
  return list.length;
}
// Safety net (list screen): waiting refunds whose replacement is already cancelled / back.
async function sweep(org) {
  const list = await AppReturn.find({ organization: org, stage: "refund_waiting" }).limit(100);
  for (const r of list) {
    const ro = await ShopifyOrder.findById(r.waitsFor?.order, { status: 1 }).lean();
    if (r.waitsFor?.kind === "cancel" && ro?.status === "cancelled") await makePayable(r, { by: "check" });
    if (r.waitsFor?.kind === "qc" && r.waitsFor.return) {
      const back = await AppReturn.findById(r.waitsFor.return, { qc: 1 }).lean();
      if (back?.qc?.state === "done") await makePayable(r, { by: "check" });
    }
  }
}

module.exports = { convert, makePayable, onReplacementCancelled, onReplacementBack, sweep, caseOf };
