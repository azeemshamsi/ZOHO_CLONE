/**
 * The return engine (R1): one return record for every source (customer app, staff, Store → Returns, website
 * portal, Shopify, RTO, imported from Opswarex), detailed stages with server-checked moves, product rules, per-reason
 * policies, eligibility and the refund calculation. Pure functions are exported for tests; nothing here moves money.
 *
 * Stage → the app API's `status` (unchanged for the app):
 *   requested → requested · accepted → approved · rejected → rejected · pickup_scheduled → pickup_booked ·
 *   picked_up / in_transit / rto_in_transit → picked_up · received / qc_completed / refund_pending / refunded /
 *   completed → closed · cancelled → cancelled
 */
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

const STAGES = {
  requested: { label: "Requested", status: "requested", next: ["accepted", "rejected", "cancelled"] },
  accepted: { label: "Accepted", status: "approved", next: ["pickup_scheduled", "received", "rejected", "cancelled"] }, // received: self-shipped / handed over
  pickup_scheduled: { label: "Pickup scheduled", status: "pickup_booked", next: ["picked_up", "accepted", "cancelled"] }, // accepted: pickup cancelled
  picked_up: { label: "Picked up", status: "picked_up", next: ["in_transit", "received"] },
  in_transit: { label: "On the way back", status: "picked_up", next: ["received"] },
  rto_in_transit: { label: "RTO on the way back", status: "picked_up", next: ["received"] },
  received: { label: "Received at the warehouse", status: "closed", next: ["qc_completed"] },
  qc_completed: { label: "Checked (QC done)", status: "closed", next: ["refund_pending", "completed"] },
  refund_pending: { label: "Refund to issue", status: "closed", next: ["refunded"] },
  // "Refund instead": the refund return waits until the replacement is cancelled in Shopify or comes back through QC
  refund_waiting: { label: "Refund waits (replacement still with the customer)", status: "approved", next: ["refund_pending", "cancelled"] },
  refunded: { label: "Refund issued", status: "closed", next: ["completed"] },
  completed: { label: "Completed", status: "closed", next: [] },
  rejected: { label: "Rejected", status: "rejected", next: [] },
  cancelled: { label: "Cancelled", status: "cancelled", next: [] },
};
// Staff-only moves that undo a decision (with a reason, logged).
const REOPEN = { rejected: "requested", cancelled: "requested", completed: "accepted" };
const OPEN_STAGES = ["requested", "accepted", "pickup_scheduled", "picked_up", "in_transit", "rto_in_transit", "received", "qc_completed", "refund_waiting", "refund_pending", "refunded"];
// Stages that use up an item: it can't be requested again (everything but rejected / cancelled).
const BLOCKING = [...OPEN_STAGES, "completed"];
// The status the old records had → their stage.
const STAGE_OF_STATUS = { requested: "requested", approved: "accepted", rejected: "rejected", pickup_booked: "pickup_scheduled", picked_up: "picked_up", closed: "completed", cancelled: "cancelled" };

const stageOf = (r) => r.stage || STAGE_OF_STATUS[r.status] || "requested";
const statusOfStage = (st) => STAGES[st]?.status || "requested";
function canMove(from, to, { reopen = false } = {}) {
  if (reopen) return REOPEN[from] === to;
  return !!STAGES[from]?.next.includes(to);
}

/* ---------------- rules ---------------- */
const RESTRICTED = ["damaged_in_transit", "defective", "wrong_product"];
const low = (a) => (a || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);

// The rules in force: the saved ones, or (never saved) the two built from the old tag settings.
function rulesOf(policy) {
  const r = policy.returns;
  if (Array.isArray(r.rules) && r.rules.length) return [...r.rules].filter((x) => x.active !== false).sort((a, b) => (a.sort || 0) - (b.sort || 0));
  const out = [];
  if ((r.nonReturnableTags || []).length) out.push({ name: "Custom-made / non-returnable", match: { kind: "tag", values: r.nonReturnableTags }, action: "replacement_only", message: "Custom-made / non-returnable: replacement only, for damage or defect" });
  if (r.saleNoReturn) out.push({ name: "Sale products", match: { kind: "sale", values: r.saleTags || [] }, action: "replacement_only", message: "Sale product: no change-of-mind return; replacement for damage or defect" });
  return out;
}
const SPECIFIC = { sku: 0, product: 0, tag: 1, sale: 1, collection: 2, default: 3 };
// The rule for one order line: the most specific match (SKU → tag → collection → default), then the first in order.
function ruleFor(line, policy, { collections = [] } = {}) {
  const tags = low(line.tags);
  const sku = String(line.sku || "").trim().toLowerCase();
  const cols = low(collections);
  const hits = rulesOf(policy).filter((r) => {
    const v = low(r.match?.values);
    switch (r.match?.kind) {
      case "sku":
      case "product":
        return !!sku && v.includes(sku);
      case "tag":
        return tags.some((t) => v.includes(t));
      case "sale":
        return (line.discount || 0) > 0 || tags.some((t) => v.includes(t));
      case "collection":
        return cols.some((c) => v.includes(c));
      case "default":
        return true;
      default:
        return false;
    }
  });
  hits.sort((a, b) => (SPECIFIC[a.match.kind] ?? 9) - (SPECIFIC[b.match.kind] ?? 9));
  return hits[0] || null;
}

// A reason's settings (its entry in reasonPolicies, else defaults).
function reasonPolicy(policy, code) {
  const r = policy.returns;
  const base = (r.reasons || []).find((x) => x.code === code);
  if (!base) return null;
  const p = (r.reasonPolicies || []).find((x) => x.code === code) || {};
  return {
    code,
    label: base.label,
    helpText: p.helpText || "",
    internalNote: p.internalNote || "",
    windowDays: p.windowDays ?? null,
    types: p.types?.length ? p.types : ["return", "replacement", "exchange"],
    refundMethods: p.refundMethods?.length ? p.refundMethods : ["store_credit", "bank"],
    refundShipping: !!p.refundShipping,
    fee: p.fee?.kind ? p.fee : { kind: "none", value: 0, tiers: [] },
    storeCreditBonusPct: p.storeCreditBonusPct || 0,
    autoApprove: !!p.autoApprove,
    active: p.active !== false,
    sort: p.sort ?? (r.reasons || []).findIndex((x) => x.code === code),
  };
}
const activeReasons = (policy) =>
  (policy.returns.reasons || [])
    .map((x) => reasonPolicy(policy, x.code))
    .filter((x) => x && x.active)
    .sort((a, b) => a.sort - b.sort);

/**
 * What one delivered line offers: per reason, its window end and the types it allows, after the line's rule.
 * `deliveredMs` = delivery time; `now` for tests.
 */
function lineOffer(line, policy, { deliveredMs, now = Date.now(), collections } = {}) {
  const rule = ruleFor(line, policy, { collections });
  const out = { rule: rule ? { name: rule.name, action: rule.action } : null, note: rule?.message || "", reasons: [] };
  if (rule?.action === "exclude") return { ...out, excluded: true };
  let reasons = activeReasons(policy);
  if (rule?.action === "replacement_only") reasons = reasons.filter((x) => RESTRICTED.includes(x.code));
  if (rule?.reasons?.length) reasons = reasons.filter((x) => rule.reasons.includes(x.code));
  for (const x of reasons) {
    const days = x.windowDays ?? rule?.windowDays ?? policy.returns.windowDays;
    const ends = days > 0 && deliveredMs ? deliveredMs + days * 86400000 : null;
    let types = x.types;
    if (rule?.action === "replacement_only") types = types.filter((t) => t === "replacement");
    out.reasons.push({ code: x.code, label: x.label, help_text: x.helpText, window_days: days || 0, window_ends: ends ? new Date(ends).toISOString() : null, open: !ends || now <= ends, types });
  }
  return out;
}

/* ---------------- money ---------------- */
// Restocking fee for one reason on `value`: percent / fixed, with tiers (the highest tier whose `from` ≤ value).
function feeFor(fee, value) {
  if (!fee || fee.kind === "none" || !(value > 0)) return 0;
  let v = Number(fee.value) || 0;
  const tiers = [...(fee.tiers || [])].sort((a, b) => a.from - b.from).filter((t) => value >= t.from);
  if (tiers.length) v = Number(tiers[tiers.length - 1].value) || 0;
  return r2(Math.min(value, fee.kind === "percent" ? (value * v) / 100 : v));
}

/**
 * The refund for a return: items value (+ shipping when the whole order comes back and the reason refunds it)
 * − restocking fee − other charges; store credit gets the reason's bonus, a bank refund loses the bank deduction.
 * Replacements and exchanges refund nothing.
 */
function refundFor({ type, items, order, reason, method, charges = 0, policy }) {
  const itemsValue = r2(items.reduce((t, i) => t + (i.value ?? i.unitPrice * i.quantity), 0));
  const out = { itemsValue, shipping: 0, fee: 0, charges: r2(charges), bonus: 0, bankDeduction: 0, refund: 0, method: method || "" };
  if (!["return", "refund_only"].includes(type) || method === "none") return out;
  const rp = reasonPolicy(policy, reason) || {};
  const all = (order?.lines || []).filter((l) => l.quantity > 0);
  const whole = all.length && all.every((l) => items.filter((i) => i.lineId === l.lineId).reduce((t, i) => t + i.quantity, 0) >= l.quantity);
  out.shipping = whole && rp.refundShipping ? r2(order.shippingTotal || 0) : 0;
  out.fee = feeFor(rp.fee, itemsValue);
  let base = r2(Math.max(0, itemsValue + out.shipping - out.fee - out.charges));
  if (method === "store_credit") out.bonus = r2((base * (rp.storeCreditBonusPct || 0)) / 100);
  if (method === "bank") out.bankDeduction = r2((base * (policy.returns.bankDeductionPct || 0)) / 100);
  out.refund = r2(base + out.bonus - out.bankDeduction);
  return out;
}

// What the customer paid per unit of a line: the line total already carries its share of order-level discounts
// (Shopify allocates them to lines).
const unitPaid = (l) => (l?.quantity ? r2(l.total / l.quantity) : 0);

module.exports = { STAGES, REOPEN, OPEN_STAGES, BLOCKING, STAGE_OF_STATUS, RESTRICTED, stageOf, statusOfStage, canMove, rulesOf, ruleFor, reasonPolicy, activeReasons, lineOffer, feeFor, refundFor, unitPaid };
