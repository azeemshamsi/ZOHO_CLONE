/**
 * An order cancelled before it left (invoice already made at booking): a credit note for the whole invoice, so the
 * sale and its GST are cancelled out and the stock comes back at once. A COD invoice is closed by the credit; a
 * prepaid one keeps the credit for the customer's refund. Never twice: skipped when the invoice already has a credit
 * note (e.g. made by hand) — that one is linked instead.
 */
const ShopifyOrder = require("../../models/ShopifyOrder");

// Automatic for orders cancelled from 19 Dec 2026 (IST); older ones only with the button.
const AUTO_FROM = new Date("2026-12-18T18:30:00Z");
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// The parcel is with the courier (picked up, moving, delivered, RTO): the returns flow handles it, not this.
function parcelMoved(o) {
  const all = [o.shipment, ...(o.extraShipments || [])].filter((s) => s && s.awb);
  return all.some((s) => /pick(ed)?_?up|picked|transit|out_for|deliver|rto|return|lost|shipped|dispatch/i.test(String(s.trackStatus || "")) && !/pickup_(scheduled|pending|generated)|not_picked/i.test(String(s.trackStatus || "")));
}

async function creditForCancelled(order, { force = false } = {}) {
  if (order.status !== "cancelled") throw new Error(`${order.name} isn't cancelled`);
  if (!order.invoice) throw new Error(`${order.name} has no invoice`);
  if (order.returnCreditNote) return { already: true };
  if (!force && !(+(order.cancelledAt || 0) >= +AUTO_FROM)) return { skipped: "older" };
  if (parcelMoved(order)) throw new Error(`${order.name}'s parcel is already with the courier — close it as a return when it comes back`);
  const Invoice = require("../../models/Invoice");
  const CreditNote = require("../../models/CreditNote");
  const inv = await Invoice.findById(order.invoice).lean();
  if (!inv) throw new Error(`Invoice ${order.invoiceNumber || ""} not found`);
  if (["void", "draft"].includes(inv.status)) return { skipped: `invoice is ${inv.status}` };
  const had = await CreditNote.findOne({ organization: inv.organization, invoice: inv._id, status: { $ne: "void" } }).lean();
  let cn = had;
  if (!had) {
    const { creditNoteFor } = require("./returns");
    cn = await creditNoteFor({ org: inv.organization, user: null }, order, null, {
      reason: "Order cancelled",
      notes: `Cancellation of ${order.channel === "amazon" ? "Amazon" : order.channel === "flipkart" ? "Flipkart" : "Shopify"} order ${order.name} before dispatch (invoice ${inv.invoiceNumber})`,
    });
    if (!cn) return { skipped: "no credit note made" };
    // COD / unpaid: the credit closes the invoice. Paid: the credit stays for the refund.
    const amount = r2(Math.min(Number(cn.total) || 0, Number(inv.balance) || 0));
    if (amount > 0) {
      const { call } = require("../import/commit");
      await call(require("../../routes/creditNotes"), "POST", `/${cn._id}/apply`, { org: inv.organization, user: null }, { allocations: [{ invoice: String(inv._id), amount }] }).catch((e) =>
        console.error(`Credit note ${cn.number} not applied to ${inv.invoiceNumber}: ${e.message}`),
      );
    }
  }
  await ShopifyOrder.updateOne(
    { _id: order._id },
    { $set: { returnCreditNote: cn._id, cancelCreditNote: { id: cn._id, number: cn.number, at: new Date(), linked: !!had } } },
  );
  return { creditNote: cn.number, linked: !!had };
}

// After each sync: every newly cancelled order with an invoice and no credit note yet.
async function sweep(orgId) {
  const list = (await ShopifyOrder.find({ organization: orgId, status: "cancelled" }).lean()).filter(
    (o) => o.invoice && !o.returnCreditNote && +(o.cancelledAt || 0) >= +AUTO_FROM && !parcelMoved(o),
  );
  let made = 0;
  for (const o of list)
    try {
      const r = await creditForCancelled(o);
      if (r.creditNote) made++;
    } catch (e) {
      console.error(`Cancel credit note for ${o.name}: ${e.message}`);
    }
  return made;
}

module.exports = { creditForCancelled, sweep, parcelMoved, AUTO_FROM };
