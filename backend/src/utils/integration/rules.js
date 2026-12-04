/**
 * Returns / cancel rules for the customer app — every value comes from the company's AppPolicy (admins change
 * it in OrdexaGo → Customer App → Policy). Nothing here approves anything: requests wait for staff.
 */
const { AppPolicy, AppReturn } = require("../../models/Integration_App");

async function policyOf(org) {
  let p = await AppPolicy.findOne({ organization: org });
  if (!p) p = await AppPolicy.create({ organization: org }).catch(() => AppPolicy.findOne({ organization: org }));
  return p.toObject();
}

const low = (a) => (a || []).map((x) => String(x).trim().toLowerCase()).filter(Boolean);
const RESTRICTED_REASONS = ["damaged_in_transit", "defective", "wrong_product"];
const OPEN = ["requested", "approved", "pickup_booked", "picked_up"];

// Per line: sale (any discount on it, or a sale tag) and non-returnable (custom-made etc. tags).
function lineFlags(l, policy) {
  const tags = low(l.tags);
  const sale = (l.discount || 0) > 0 || tags.some((t) => low(policy.returns.saleTags).includes(t));
  const nonReturnable = tags.some((t) => low(policy.returns.nonReturnableTags).includes(t));
  return { sale, nonReturnable };
}

// What a customer must / may attach to a request (shown in the policy and on eligibility).
function mediaRules(r) {
  const videoAllowed = !!r.videoAllowed;
  return { video_required: videoAllowed && !!r.videoRequired, video_allowed: videoAllowed, photos_allowed: !!r.photosAllowed, photo_required: !!r.photoRequired, min_photos: r.photoRequired ? Math.max(1, r.minPhotos || 1) : 0 };
}

// What may be requested on a delivered order.
async function eligibility(order, policy, { now = Date.now() } = {}) {
  const r = policy.returns;
  const reasons = r.reasons.map((x) => x.code);
  const out = { eligible: false, reason: "", deadline: null, lines: [], reasons: r.reasons, ...mediaRules(r) };
  if (order.status !== "delivered") {
    out.reason = order.status === "return_created" ? "A return is already in progress for this order" : "Returns and replacements can be requested once the order is delivered";
    return out;
  }
  const delivered = order.deliveredAt ? new Date(order.deliveredAt).getTime() : null;
  if (r.windowDays > 0 && delivered) {
    const deadline = delivered + r.windowDays * 86400000;
    out.deadline = new Date(deadline).toISOString();
    if (now > deadline) {
      out.reason = `The ${r.windowDays}-day request window ended on ${new Date(deadline).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}`;
      return out;
    }
  }
  const open = await AppReturn.find({ order: order._id, status: { $in: OPEN } }).lean();
  const taken = {};
  for (const x of open) for (const i of x.items || []) taken[i.lineId] = (taken[i.lineId] || 0) + (i.quantity || 0);
  for (const l of order.lines || []) {
    if (!(l.quantity > 0)) continue;
    const f = lineFlags(l, policy);
    const restricted = f.nonReturnable || (f.sale && r.saleNoReturn);
    const left = Math.max(0, l.quantity - (taken[l.lineId] || 0));
    out.lines.push({
      line_id: l.lineId,
      sku: l.sku,
      title: l.title,
      quantity: l.quantity,
      available_quantity: left,
      sale: f.sale,
      non_returnable: f.nonReturnable,
      allowed_types: left ? (restricted ? ["replacement"] : ["return", "replacement", "exchange"]) : [],
      allowed_reasons: left ? (restricted ? reasons.filter((c) => RESTRICTED_REASONS.includes(c)) : reasons) : [],
      note: restricted ? (f.nonReturnable ? "Custom-made / non-returnable: replacement only, for damage or defect" : "Sale product: no change-of-mind return; replacement for damage or defect") : "",
    });
  }
  out.eligible = out.lines.some((l) => l.available_quantity > 0);
  if (!out.eligible && !out.reason) out.reason = "Everything on this order already has a request open";
  return out;
}

// Can the customer cancel now?
function cancelCheck(order, policy, { now = Date.now() } = {}) {
  const c = policy.cancel;
  if (order.status === "cancelled") return { ok: false, code: "already_cancelled", message: "This order is already cancelled" };
  if (c.beforeBookingOnly && (order.shipment?.awb || !["new", "packed"].includes(order.status))) return { ok: false, code: "courier_booked", message: "The courier is already booked — the order can't be cancelled now" };
  const age = now - new Date(order.orderDate).getTime();
  if (c.windowMinutes > 0 && age > c.windowMinutes * 60000) return { ok: false, code: "window_passed", message: `Orders can be cancelled within ${c.windowMinutes} minutes of ordering` };
  if (c.saleNoCancel && (order.lines || []).some((l) => l.quantity > 0 && lineFlags(l, policy).sale)) return { ok: false, code: "sale_item", message: "Orders with sale or discounted products can't be cancelled" };
  return { ok: true, deadline: c.windowMinutes > 0 ? new Date(new Date(order.orderDate).getTime() + c.windowMinutes * 60000).toISOString() : null };
}

module.exports = { mediaRules, policyOf, eligibility, cancelCheck, lineFlags, RESTRICTED_REASONS, OPEN };
