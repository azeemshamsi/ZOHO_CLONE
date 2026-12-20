/**
 * R7 — returns analytics (Customer App → Analytics). Read-only: nothing here changes a return, an order or the books.
 *
 * For a period (by the date the request was made):
 *   - totals by stage, type, reason and source; RTO is counted apart (source "rto") so customer returns aren't mixed
 *     with parcels that never reached the customer
 *   - each month: customer returns vs Shopify orders delivered that month → return rate
 *   - refund value (issued / to issue) by method, store-credit bonus, bank deductions
 *   - QC: good / damaged / missing units
 *   - top 10 SKUs returned, with units delivered in the period and their own return rate
 *   - average days: requested → decided, → received, → refund issued
 */
const { AppReturn } = require("../../models/Integration_App");
const ShopifyOrder = require("../../models/ShopifyOrder");
const E = require("./engine");

const IST = 330 * 60000;
const monthOf = (d) => new Date(new Date(d).getTime() + IST).toISOString().slice(0, 7);
const days = (a, b) => (a && b ? (new Date(b) - new Date(a)) / 86400000 : null);
const avg = (a) => (a.length ? Math.round((a.reduce((x, y) => x + y, 0) / a.length) * 10) / 10 : null);
const r2 = (n) => Math.round((n || 0) * 100) / 100;
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const inc = (o, k, n = 1) => (o[k || "—"] = (o[k || "—"] || 0) + n);
const DONE_REFUND = ["refunded", "completed"];

// The first time the return reached one of these stages (from its history).
function firstAt(r, stages) {
  for (const h of r.history || []) if (stages.includes(h.to || h.stage || h.status)) return h.at;
  return null;
}

/**
 * returns: AppReturn docs (lean); delivered: ShopifyOrder docs with deliveredAt and lines (lean); reasons: policy reasons.
 */
function compute(returns, delivered, { reasons = [], from, to } = {}) {
  const reasonLabel = Object.fromEntries(reasons.map((x) => [x.code, x.label]));
  const out = {
    from,
    to,
    total: 0,
    rto: 0,
    byStage: {},
    byType: {},
    byReason: {},
    bySource: {},
    months: {},
    refunds: { issued: 0, issuedCount: 0, toIssue: 0, toIssueCount: 0, byMethod: {}, bonus: 0, bankDeduction: 0 },
    qc: { good: 0, damaged: 0, missing: 0, checked: 0 },
    times: { decided: [], received: [], refunded: [] },
    skus: {},
  };
  for (const r of returns) {
    const rto = r.source === "rto";
    const st = E.stageOf(r);
    const m = monthOf(r.createdAt);
    out.months[m] = out.months[m] || { month: m, returns: 0, rto: 0, delivered: 0, units: 0 };
    if (rto) {
      out.rto++;
      out.months[m].rto++;
      continue;
    }
    if (r.converted?.state) continue; // a converted return is replaced by its refund return: count that one only
    out.total++;
    out.months[m].returns++;
    inc(out.byStage, st);
    inc(out.byType, r.type);
    inc(out.byReason, r.reason);
    inc(out.bySource, r.source || "app");
    for (const i of r.items || []) {
      const k = i.sku || i.title || "—";
      out.skus[k] = out.skus[k] || { sku: i.sku || "", title: i.title || "", units: 0, returns: 0, value: 0, delivered: 0 };
      out.skus[k].units += i.quantity || 0;
      out.skus[k].returns++;
      out.skus[k].value += i.value || 0;
      out.months[m].units += i.quantity || 0;
    }
    const d = r.decision || {};
    const amt = d.refundAmount ?? r.money?.refund ?? 0;
    const method = d.refundMethod || r.money?.method || "";
    if (r.type === "return" || r.type === "refund_only") {
      if (d.refundIssued || DONE_REFUND.includes(st)) {
        out.refunds.issued += amt;
        out.refunds.issuedCount++;
        inc(out.refunds.byMethod, method || "—", amt);
      } else if (st === "refund_pending") {
        out.refunds.toIssue += amt;
        out.refunds.toIssueCount++;
      }
      out.refunds.bonus += r.money?.bonus || 0;
      out.refunds.bankDeduction += r.money?.bankDeduction || 0;
    }
    if (r.qc?.state === "done") {
      out.qc.checked++;
      for (const l of r.qc.lines || []) {
        out.qc.good += l.good || 0;
        out.qc.damaged += l.damaged || 0;
        out.qc.missing += l.missing || 0;
      }
    }
    const t0 = r.createdAt;
    const tDec = d.at || firstAt(r, ["accepted", "rejected", "approved"]);
    const tRec = r.inward?.at || firstAt(r, ["received"]);
    const tRef = firstAt(r, ["refunded"]);
    if (tDec) out.times.decided.push(days(t0, tDec));
    if (tRec) out.times.received.push(days(t0, tRec));
    if (tRef) out.times.refunded.push(days(t0, tRef));
  }
  for (const o of delivered) {
    const m = monthOf(o.deliveredAt);
    if (out.months[m]) out.months[m].delivered++;
    else out.months[m] = { month: m, returns: 0, rto: 0, delivered: 1, units: 0 };
    for (const l of o.lines || []) {
      const k = l.sku || l.title || "—";
      if (out.skus[k]) out.skus[k].delivered += l.quantity || 0;
    }
  }
  const deliveredCount = delivered.length;
  return {
    from,
    to,
    total: out.total,
    rto: out.rto,
    delivered: deliveredCount,
    returnRate: pct(out.total, deliveredCount),
    byStage: Object.entries(out.byStage).map(([k, n]) => ({ key: k, label: E.STAGES[k]?.label || k, count: n })).sort((a, b) => b.count - a.count),
    byType: Object.entries(out.byType).map(([k, n]) => ({ key: k, count: n })).sort((a, b) => b.count - a.count),
    byReason: Object.entries(out.byReason).map(([k, n]) => ({ key: k, label: reasonLabel[k] || k, count: n })).sort((a, b) => b.count - a.count),
    bySource: Object.entries(out.bySource).map(([k, n]) => ({ key: k, count: n })).sort((a, b) => b.count - a.count),
    months: Object.values(out.months)
      .sort((a, b) => a.month.localeCompare(b.month))
      .map((x) => ({ ...x, rate: pct(x.returns, x.delivered) })),
    refunds: {
      issued: r2(out.refunds.issued),
      issuedCount: out.refunds.issuedCount,
      toIssue: r2(out.refunds.toIssue),
      toIssueCount: out.refunds.toIssueCount,
      byMethod: Object.entries(out.refunds.byMethod).map(([k, v]) => ({ key: k, amount: r2(v) })),
      bonus: r2(out.refunds.bonus),
      bankDeduction: r2(out.refunds.bankDeduction),
    },
    qc: out.qc,
    avgDays: { decided: avg(out.times.decided.filter((x) => x != null)), received: avg(out.times.received.filter((x) => x != null)), refunded: avg(out.times.refunded.filter((x) => x != null)) },
    topSkus: Object.values(out.skus)
      .sort((a, b) => b.units - a.units || b.returns - a.returns)
      .slice(0, 10)
      .map((s) => ({ ...s, value: r2(s.value), rate: pct(s.units, s.delivered) })),
  };
}

async function analytics(org, { from, to } = {}) {
  const now = new Date();
  const end = to ? new Date(to) : now;
  const start = from ? new Date(from) : new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - 5, 1) - IST);
  const returns = await AppReturn.find(
    { organization: org, createdAt: { $gte: start, $lte: end } },
    { stage: 1, status: 1, type: 1, reason: 1, source: 1, items: 1, decision: 1, money: 1, qc: 1, history: 1, inward: 1, createdAt: 1, converted: 1 }
  )
    .limit(50000)
    .lean();
  const delivered = await ShopifyOrder.find({ organization: org, deliveredAt: { $gte: start, $lte: end }, channel: { $nin: ["amazon", "flipkart"] } }, { deliveredAt: 1, "lines.sku": 1, "lines.title": 1, "lines.quantity": 1 })
    .limit(200000)
    .lean();
  const policy = await require("../integration/rules").policyOf(org);
  return compute(returns, delivered, { reasons: policy.returns?.reasons || [], from: start, to: end });
}

module.exports = { compute, analytics, monthOf };
