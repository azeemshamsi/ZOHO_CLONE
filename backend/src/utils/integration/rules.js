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
const OPEN = ["requested", "approved", "pickup_booked", "picked_up"]; // app statuses still open (stages: returns/engine OPEN_STAGES)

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

// What may be requested on a delivered order (the return engine, R1: product rules, per-reason windows).
async function eligibility(order, policy, opts = {}) {
  return require("../returns/service").eligibility(order, policy, opts);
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
