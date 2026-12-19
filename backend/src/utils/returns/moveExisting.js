/**
 * Go-live step for the new returns process: the returns OrdexaGo already has (Store → Returns, kept on the order)
 * get a return record, so the new list shows them. Nothing else happens: no credit note, no stock, no Shopify call.
 *
 *   finished    — order "returned" (scanned back in, credit note and stock already done the old way):
 *                 a completed record, marked "returned before the new process" (source order, or rto when the
 *                 parcel came back as an RTO), its items counted as used so they can't be asked for again.
 *   in progress — order "return created" (parcel not back yet): an accepted record. The reverse pickup, if one
 *                 was booked, stays on the order (its AWB is noted on the record), so scanning the parcel works
 *                 as now; the scan then receives this record and the quality check does the rest.
 * Orders that already have a return record are left alone; running it again makes no doubles.
 * commit: false = dry run (counts and a sample, nothing saved).
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const { AppReturn } = require("../../models/Integration_App");
const S = require("./service");
const E = require("./engine");

const FROM = "ordexago_before_qc";

async function moveExisting(org, { commit = false, by = "go-live move" } = {}) {
  const out = { finished: 0, inProgress: 0, skipped: 0, made: 0, sample: [], problems: [] };
  const R = require("../integration/rules");
  const policy = await R.policyOf(org);
  const orders = await ShopifyOrder.find({ organization: org, status: { $in: ["returned", "return_created"] } }).lean();
  for (const order of orders) {
    if (await AppReturn.exists({ order: order._id })) {
      out.skipped++;
      continue;
    }
    const items = (order.lines || [])
      .filter((l) => l.quantity > 0)
      .map((l) => {
        const unit = E.unitPaid(l);
        return { lineId: l.lineId, sku: l.sku, title: l.title, quantity: l.quantity, unitPrice: unit, value: Math.round(unit * l.quantity * 100) / 100 };
      });
    if (!items.length) {
      out.problems.push({ order: order.name, why: "no items left on the order" });
      continue;
    }
    const finished = order.status === "returned";
    const rto = finished && (order.returnSync?.was === "rto" || !!order.rtoAt);
    const rev = order.reverse?.awb && order.reverse?.trackStatus !== "cancelled" ? `${order.reverse.courierName || "courier"} ${order.reverse.awb}` : "";
    if (finished) out.finished++;
    else out.inProgress++;
    if (out.sample.length < 15) out.sample.push({ order: order.name, as: finished ? (rto ? "RTO, completed" : "completed") : "accepted", items: items.map((i) => `${i.quantity} × ${i.sku || i.title}`).join(", "), creditNote: order.returnSync?.creditNoteNumber || "", pickup: rev });
    if (!commit) continue;
    try {
      const r = await S.create({
        org,
        order,
        policy,
        source: rto ? "rto" : "order",
        by,
        type: "return",
        reason: "other",
        items,
        note: finished
          ? `returned before the new process${order.returnSync?.creditNoteNumber ? ` — credit note ${order.returnSync.creditNoteNumber}` : ""}; stock and credit note were done then`
          : `return created before the new process${rev ? ` — reverse pickup ${rev} (on the order)` : ""}`,
        stage: finished ? "completed" : "accepted",
        method: "none",
        trusted: true,
        ...(finished ? { imported: { from: FROM, ref: String(order._id), at: order.returnedAt || order.statusChangedAt || new Date() } } : {}),
      });
      if (finished) {
        // already credited the old way: recorded so nothing is ever credited again for these items
        if (order.returnCreditNote) await AppReturn.collection.updateOne({ _id: r._id }, { $set: { credit: { id: String(order.returnCreditNote), number: order.returnSync?.creditNoteNumber || "", lines: items.map((i) => ({ sku: i.sku, quantity: i.quantity })), at: order.returnedAt || new Date(), by: "before the new process" } } });
        r.decision = { by, at: new Date(), note: "handled before the new process — nothing to refund here", refundMethod: "none", refundAmount: 0, refundIssued: false };
        await r.save();
      }
      out.made++;
    } catch (e) {
      out.problems.push({ order: order.name, why: e.message });
    }
  }
  return out;
}

module.exports = { moveExisting, FROM };
