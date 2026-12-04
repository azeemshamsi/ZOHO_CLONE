/**
 * Moving over from Opswarex returns (R1). Returns already handled in Opswarex are brought in as finished return
 * records (source "import", stage completed, no refund to issue), so OrdexaGo counts those items as used: they can't
 * be requested again here, and nothing is paid for them again. Open Opswarex returns are finished in Opswarex and
 * imported once done (or imported now with state "open_in_opswarex", which also blocks the items here).
 *
 * rows: [{ order: "#201563", sku: "ABC-1", quantity: 1, type: "return|replacement|refund_only|exchange",
 *          state: "done|open_in_opswarex", ref: "Opswarex id", date: "2026-11-20", note: "" }]
 * commit: false = dry run (what would happen, nothing saved). Already-imported refs are skipped (safe to re-run).
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const { AppReturn } = require("../../models/Integration_App");
const S = require("./service");
const E = require("./engine");

async function importRows(org, rows, { commit = false, by = "import" } = {}) {
  const out = { would: 0, imported: 0, skipped: [], problems: [] };
  const R = require("../integration/rules");
  const policy = await R.policyOf(org);
  // group lines of one Opswarex return (same ref) into one record
  const groups = new Map();
  for (const [i, x] of rows.entries()) {
    const key = String(x.ref || `${x.order}#${i}`);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(x);
  }
  for (const [ref, list] of groups) {
    const first = list[0];
    if (await AppReturn.exists({ organization: org, "imported.from": "opswarex", "imported.ref": ref })) {
      out.skipped.push({ ref, why: "already imported" });
      continue;
    }
    const name = String(first.order || "").trim();
    const order = await ShopifyOrder.findOne({ organization: org, name: { $in: [name, `#${name.replace(/^#/, "")}`] } }).lean();
    if (!order) {
      out.problems.push({ ref, order: name, why: "order not found" });
      continue;
    }
    const used = await S.usedQty(order._id);
    const items = [];
    let bad = "";
    for (const x of list) {
      const l = (order.lines || []).find((y) => String(y.sku || "").toLowerCase() === String(x.sku || "").toLowerCase() && y.quantity > 0);
      const q = Math.max(1, Number(x.quantity) || 1);
      if (!l) bad = `SKU ${x.sku} not on ${order.name}`;
      else if (q > l.quantity - (used[l.lineId] || 0)) bad = `${x.sku}: ${q} asked, only ${l.quantity - (used[l.lineId] || 0)} not yet returned in OrdexaGo`;
      else {
        const unit = E.unitPaid(l);
        items.push({ lineId: l.lineId, sku: l.sku, title: l.title, quantity: q, unitPrice: unit, value: Math.round(unit * q * 100) / 100 });
        used[l.lineId] = (used[l.lineId] || 0) + q;
      }
    }
    if (bad) {
      out.problems.push({ ref, order: order.name, why: bad });
      continue;
    }
    const type = ["return", "replacement", "exchange", "refund_only"].includes(first.type) ? first.type : "return";
    out.would++;
    if (!commit) continue;
    const r = await S.create({
      org,
      order,
      policy,
      source: "import",
      by,
      type,
      reason: "other",
      items,
      note: `${first.note || ""} (handled in Opswarex${first.state === "open_in_opswarex" ? ", still open there" : ""})`.trim(),
      stage: "completed",
      method: "none",
      imported: { from: "opswarex", ref, at: first.date ? new Date(first.date) : new Date() },
    });
    r.decision = { by, at: new Date(), note: "settled in Opswarex — nothing to refund here", refundMethod: "none", refundAmount: 0, refundIssued: false };
    await r.save();
    out.imported++;
  }
  return out;
}

module.exports = { importRows };
