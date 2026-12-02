/**
 * Staff incentives (Store → Staff Incentives): a staff member who converts a customer — from an abandoned cart or
 * a chat — and gets them to pay into the company's bank account (in full or in part, saving the payment-gateway
 * charge) claims the order. An admin approves the claim; once the order is delivered the incentive (default 1% of
 * the full order value) is payable. Cancelled, RTO and returned orders earn nothing. Admins mark incentives paid.
 *
 * Stored on the order: incentive = { user, userName, source, bankAmount, note, rate, claimedAt, claimedBy,
 * claimedByName, status: claimed|approved|rejected, reviewedAt, reviewedByName, reason, paid: { at, amount, ref,
 * byName, markedAt } }.
 */
const XLSX = require("xlsx");
const mongoose = require("mongoose");
const ShopifyOrder = require("../../models/ShopifyOrder");
const ShopifyStore = require("../../models/ShopifyStore");
const { round2 } = require("../http");

const ymd = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10) : "");
const SOURCES = { abandoned: "Abandoned cart", chat: "Chat", other: "Other follow-up" };
const DEAD = { cancelled: "Order cancelled", rto: "RTO", return_created: "Returned", returned: "Returned" };
const PROJ = { name: 1, orderNumber: 1, orderDate: 1, status: 1, statusChangedAt: 1, paymentMode: 1, total: 1, prepaidAmount: 1, channel: 1, customer: 1, "shippingAddress.name": 1, "shippingAddress.city": 1, incentive: 1, "paymentProofs.at": 1 };

const isAdmin = (req) => !!(req.user?.superadmin || req.user?.role === "admin");

async function rateOf(org) {
  const st = await ShopifyStore.findOne({ organization: org }, { incentiveRate: 1 }).lean();
  const r = Number(st?.incentiveRate);
  return Number.isFinite(r) && r >= 0 ? r : 1;
}
async function setRate(org, rate) {
  await ShopifyStore.updateOne({ organization: org }, { incentiveRate: rate });
  return rate;
}

// Where a claim stands.
function stateOf(o) {
  const i = o.incentive || {};
  if (i.paid) return ["paid", "Paid"];
  if (i.status === "rejected") return ["rejected", "Rejected"];
  if (DEAD[o.status]) return ["not_eligible", `Not eligible — ${DEAD[o.status]}`];
  if (i.status !== "approved") return ["awaiting_approval", "Awaiting approval"];
  if (o.status === "delivered") return ["payable", "Payable"];
  return ["awaiting_delivery", "Approved — waiting for delivery"];
}

function rowOf(o) {
  const i = o.incentive || {};
  const [state, label] = stateOf(o);
  const value = Number(o.total) || 0;
  const rate = Number.isFinite(Number(i.rate)) ? Number(i.rate) : 1;
  const amount = i.paid ? Number(i.paid.amount) || 0 : round2((value * rate) / 100);
  return {
    _id: o._id,
    name: o.name,
    orderDate: o.orderDate,
    status: o.status,
    deliveredAt: o.status === "delivered" ? o.statusChangedAt || null : null,
    payment: o.paymentMode === "cod" ? "COD" : o.paymentMode === "partial" ? "Part-paid" : "Prepaid",
    customer: o.shippingAddress?.name || o.customer?.name || "",
    city: o.shippingAddress?.city || "",
    value,
    bankAmount: Number(i.bankAmount) || 0,
    proofs: (o.paymentProofs || []).length,
    staff: String(i.user || ""),
    staffName: i.userName || "",
    source: i.source || "other",
    sourceLabel: SOURCES[i.source] || SOURCES.other,
    note: i.note || "",
    rate,
    amount: state === "not_eligible" || state === "rejected" ? 0 : amount,
    claimedAt: i.claimedAt,
    claimedByName: i.claimedByName || "",
    reviewedByName: i.reviewedByName || "",
    reviewedAt: i.reviewedAt || null,
    reason: i.reason || "",
    paid: i.paid ? { at: i.paid.at, amount: i.paid.amount, ref: i.paid.ref || "", byName: i.paid.byName || "" } : null,
    state,
    label,
  };
}

// ?from & to (order date; default the last 90 days) & state & staff & source & q. Staff see only their own claims.
async function report(req, q = {}) {
  const org = req.storeOrg;
  const admin = isAdmin(req);
  // No dates chosen: every claim (an old order can be claimed today). Dates: by order date.
  const hasTo = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "");
  const hasFrom = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "");
  const to = hasTo ? new Date(`${q.to}T23:59:59.999+05:30`) : new Date();
  const from = hasFrom ? new Date(`${q.from}T00:00:00+05:30`) : null;
  const list = (await ShopifyOrder.find({ organization: org, "incentive.status": { $in: ["claimed", "approved", "rejected"] } }, PROJ).lean()).filter((o) => (!from || new Date(o.orderDate) >= from) && (!hasTo || new Date(o.orderDate) <= to));
  let rows = list.map(rowOf);
  if (!admin) rows = rows.filter((r) => r.staff === String(req.user._id));
  const all = rows;
  const term = String(q.q || "").trim().toUpperCase().replace(/^#/, "");
  rows = rows.filter((r) => {
    if (admin && q.staff && r.staff !== q.staff) return false;
    if (q.source && r.source !== q.source) return false;
    if (q.state && q.state !== "all" && r.state !== q.state) return false;
    if (term && !(String(r.name).toUpperCase().replace(/^#/, "") === term || String(r.customer).toUpperCase().includes(term))) return false;
    return true;
  });
  rows.sort((a, b) => new Date(b.orderDate) - new Date(a.orderDate));
  const sum = (l) => round2(l.reduce((s, r) => s + r.amount, 0));
  const by = (st) => all.filter((r) => r.state === st);
  // Per staff member: what they've earned (payable + paid) and what is still coming.
  const people = new Map();
  for (const r of rows) {
    const p = people.get(r.staff) || { staff: r.staff, name: r.staffName, orders: 0, value: 0, payable: 0, paid: 0, pending: 0 };
    p.orders++;
    p.value = round2(p.value + r.value);
    if (r.state === "payable") p.payable = round2(p.payable + r.amount);
    else if (r.state === "paid") p.paid = round2(p.paid + r.amount);
    else if (["awaiting_approval", "awaiting_delivery"].includes(r.state)) p.pending = round2(p.pending + r.amount);
    people.set(r.staff, p);
  }
  return {
    admin,
    rate: await rateOf(org),
    from: from ? ymd(from) : "",
    to: hasTo ? ymd(to) : "",
    rows: rows.slice(0, 3000),
    totals: {
      all: all.length,
      awaiting_approval: by("awaiting_approval").length,
      awaiting_delivery: by("awaiting_delivery").length,
      payable: by("payable").length,
      payableAmount: sum(by("payable")),
      paid: by("paid").length,
      paidAmount: sum(by("paid")),
      not_eligible: by("not_eligible").length,
      rejected: by("rejected").length,
      shown: rows.length,
      shownAmount: sum(rows),
    },
    people: [...people.values()].sort((a, b) => b.payable + b.pending - (a.payable + a.pending)),
    staffList: [...new Map(all.map((r) => [r.staff, r.staffName])).entries()].map(([_id, name]) => ({ _id, name })).sort((a, b) => a.name.localeCompare(b.name)),
  };
}

// Find an order to claim: its id, or its number ("200123" / "#200123").
async function findOrder(org, ref, proj) {
  const s = String(ref || "").trim();
  if (mongoose.isValidObjectId(s) && s.length === 24) {
    const o = await ShopifyOrder.findOne({ _id: s, organization: org }, proj);
    if (o) return o;
  }
  const n = s.replace(/^#/, "");
  if (!n) return null;
  return (await ShopifyOrder.findOne({ organization: org, name: `#${n}` }, proj)) || (/^\d+$/.test(n) ? await ShopifyOrder.findOne({ organization: org, orderNumber: Number(n) }, proj) : null);
}

async function lookup(req, ref) {
  const o = await findOrder(req.storeOrg, ref, PROJ);
  if (!o) return null;
  const x = o.toObject ? o.toObject() : o;
  const rate = await rateOf(req.storeOrg);
  return {
    _id: x._id,
    name: x.name,
    orderDate: x.orderDate,
    status: x.status,
    payment: x.paymentMode === "cod" ? "COD" : x.paymentMode === "partial" ? "Part-paid" : "Prepaid",
    value: Number(x.total) || 0,
    prepaid: Number(x.prepaidAmount) || 0,
    customer: x.shippingAddress?.name || x.customer?.name || "",
    proofs: (x.paymentProofs || []).length,
    rate,
    expected: round2(((Number(x.total) || 0) * rate) / 100),
    claim: x.incentive?.status ? rowOf(x) : null,
    mine: x.incentive?.status ? String(x.incentive.user) === String(req.user._id) : false,
  };
}

const err = (status, message) => Object.assign(new Error(message), { status });

// Claim an order (staff: for themselves; an admin may claim for, or move the claim to, any staff member).
async function claim(req, { order, source, bankAmount, note, user, userName }) {
  const admin = isAdmin(req);
  const o = await findOrder(req.storeOrg, order);
  if (!o) throw err(404, "Order not found");
  if (o.channel && o.channel !== "shopify") throw err(400, "Incentives are for website (Shopify) orders only");
  if (DEAD[o.status]) throw err(400, `${o.name} is ${DEAD[o.status].toLowerCase()} — no incentive`);
  const cur = o.incentive || {};
  const forUser = admin && user ? user : String(req.user._id);
  if (cur.status && !admin && String(cur.user) !== String(req.user._id)) throw err(409, `${o.name} is already claimed by ${cur.userName || "another staff member"}. Ask an admin if this is wrong.`);
  if (cur.paid) throw err(409, `The incentive on ${o.name} is already paid`);
  if (cur.status === "approved" && !admin) throw err(409, `${o.name} is already approved — ask an admin to change it`);
  let name = req.user.name || req.user.email || "";
  if (forUser !== String(req.user._id)) {
    const Membership = require("../../models/Membership");
    const m = await Membership.findOne({ organization: req.org, user: forUser }).populate("user", "name email").lean();
    if (!m?.user) throw err(400, "That person isn't a user of this company");
    name = m.user.name || m.user.email || userName || "";
  }
  o.incentive = {
    ...cur,
    user: new mongoose.Types.ObjectId(forUser),
    userName: name,
    source: SOURCES[source] ? source : "other",
    bankAmount: Math.max(0, Number(bankAmount) || 0),
    note: String(note || "").slice(0, 300),
    rate: cur.status && Number.isFinite(Number(cur.rate)) ? cur.rate : await rateOf(req.storeOrg),
    claimedAt: cur.claimedAt || new Date(),
    claimedBy: cur.claimedBy || req.user._id,
    claimedByName: cur.claimedByName || req.user.name || "",
    status: cur.status === "approved" ? "approved" : "claimed",
    // A rejected claim made again goes back for approval.
    ...(cur.status === "rejected" ? { reason: "", reviewedAt: null, reviewedByName: "" } : {}),
  };
  o.markModified("incentive");
  await o.save();
  return o;
}

async function withdraw(req, order) {
  const o = await findOrder(req.storeOrg, order);
  if (!o?.incentive?.status) throw err(404, "No claim on this order");
  if (!isAdmin(req) && (String(o.incentive.user) !== String(req.user._id) || o.incentive.status === "approved")) throw err(403, "Only an admin can remove this claim");
  if (o.incentive.paid) throw err(409, "Already paid — undo the payment first");
  o.incentive = undefined;
  o.markModified("incentive");
  await o.save();
  return o;
}

// Admin: approve, reject (with a reason) or send back for approval.
async function review(req, { ids, action, reason, rate }) {
  let done = 0;
  for (const id of ids) {
    const o = await ShopifyOrder.findOne({ _id: id, organization: req.storeOrg });
    if (!o?.incentive?.status || o.incentive.paid) continue;
    const i = o.incentive;
    i.status = action === "approve" ? "approved" : action === "reject" ? "rejected" : "claimed";
    i.reason = action === "reject" ? String(reason || "").slice(0, 300) : "";
    i.reviewedAt = action === "reset" ? null : new Date();
    i.reviewedByName = action === "reset" ? "" : req.user.name || "";
    if (rate !== undefined && rate !== null && rate !== "" && ids.length === 1) i.rate = Number(rate);
    o.markModified("incentive");
    await o.save();
    done++;
  }
  return { done };
}

// Admin: paid to the staff (only payable ones), or undo.
async function markPaid(req, { ids, date, ref, undo }) {
  const at = date ? new Date(`${date}T12:00:00+05:30`) : new Date();
  let done = 0;
  const skipped = [];
  for (const id of ids) {
    const o = await ShopifyOrder.findOne({ _id: id, organization: req.storeOrg });
    if (!o?.incentive?.status) continue;
    if (undo) {
      if (!o.incentive.paid) continue;
      delete o.incentive.paid;
    } else {
      const r = rowOf(o.toObject());
      if (r.state !== "payable") {
        skipped.push(o.name);
        continue;
      }
      o.incentive.paid = { at, amount: r.amount, ref: String(ref || "").slice(0, 100), by: req.user._id, byName: req.user.name || "", markedAt: new Date() };
    }
    o.markModified("incentive");
    await o.save();
    done++;
  }
  return { done, skipped };
}

function toExcel(rep) {
  const head = ["Order", "Order date", "Order status", "Delivered", "Staff", "Source", "Order value", "Paid to bank", "Proofs", "Rate %", "Incentive", "Incentive status", "Approved / rejected by", "Reason", "Paid on", "Payment ref", "Customer", "City", "Note"];
  const body = rep.rows.map((r) => [r.name, ymd(r.orderDate), r.status, ymd(r.deliveredAt), r.staffName, r.sourceLabel, r.value, r.bankAmount, r.proofs, r.rate, r.amount, r.label, r.reviewedByName, r.reason, r.paid ? ymd(r.paid.at) : "", r.paid?.ref || "", r.customer, r.city, r.note]);
  const ws = XLSX.utils.aoa_to_sheet([[`Staff incentives — ${rep.from || rep.to ? `orders ${rep.from || "start"} to ${rep.to || "today"}` : "all claims"}`], [], head, ...body]);
  ws["!cols"] = [12, 11, 12, 11, 18, 14, 11, 11, 7, 7, 10, 28, 18, 24, 11, 16, 20, 14, 30].map((wch) => ({ wch }));
  const ws2 = XLSX.utils.aoa_to_sheet([["Staff", "Orders", "Order value", "Payable", "Paid", "Still to come"], ...rep.people.map((p) => [p.name, p.orders, p.value, p.payable, p.paid, p.pending])]);
  ws2["!cols"] = [22, 8, 12, 10, 10, 12].map((wch) => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Incentives");
  XLSX.utils.book_append_sheet(wb, ws2, "By staff");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = { SOURCES, isAdmin, rateOf, setRate, stateOf, rowOf, report, lookup, claim, withdraw, review, markPaid, toExcel };
