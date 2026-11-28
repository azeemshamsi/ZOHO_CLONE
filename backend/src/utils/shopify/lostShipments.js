/**
 * Probably lost shipments (Store → Lost Shipments): parcels stuck too long —
 *  - In transit: shipped more than N days ago and still not delivered;
 *  - RTO not received: marked RTO more than N days ago and not back yet;
 *  - Return not closed: return created more than N days ago and not closed.
 * Orders placed from 1 April 2026 only. N defaults to 10 days. Each row shows the last tracking scan so you can raise a claim with the courier.
 */
const XLSX = require("xlsx");
const ShopifyOrder = require("../../models/ShopifyOrder");
const CourierAccount = require("../../models/CourierAccount");

const DAY = 86400000;
const START = new Date("2026-04-01T00:00:00+05:30"); // orders from 1 April 2026 only
const ymd = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10) : "");
const up = (s) => String(s || "").trim().toUpperCase();
const KIND = { shipped: "in_transit", rto: "rto", return_created: "return_open" };
const LABEL = { in_transit: "In transit too long", rto: "RTO not received", return_open: "Return not closed" };

async function load(org, q) {
  const days = Math.min(Math.max(parseInt(q.days, 10) || 10, 1), 365);
  const cutoff = Date.now() - days * DAY;
  const list = await ShopifyOrder.find(
    { organization: org, status: { $in: ["shipped", "rto", "return_created"] }, orderDate: { $gte: START } },
    { name: 1, orderDate: 1, status: 1, statusChangedAt: 1, paymentMode: 1, total: 1, codAmount: 1, shipment: 1, extraShipments: 1, channel: 1, "shippingAddress.name": 1, "shippingAddress.city": 1, "shippingAddress.province": 1, returnStatus: 1, lostReimbursed: 1 },
  ).lean();
  const accs = new Map((await CourierAccount.find({ organization: org }, { name: 1 }).lean()).map((a) => [String(a._id), a.name]));
  const rows = [];
  for (const o of list) {
    const kind = KIND[o.status];
    const sh = o.shipment || {};
    // When the clock started: booking / shipping for parcels in transit, the status change for RTO and returns.
    const since = kind === "in_transit" ? sh.bookedAt || o.statusChangedAt || o.orderDate : o.statusChangedAt || sh.bookedAt || o.orderDate;
    if (!since || new Date(since).getTime() > cutoff) continue;
    const evs = [sh, ...(o.extraShipments || [])].flatMap((x) => (x?.events || []).map((e) => ({ ...e, awb: x.awb })));
    const last = evs.filter((e) => e.at).sort((a, b) => new Date(b.at) - new Date(a.at))[0];
    rows.push({
      _id: o._id,
      name: o.name,
      orderDate: o.orderDate,
      kind,
      label: LABEL[kind],
      since,
      days: Math.floor((Date.now() - new Date(since).getTime()) / DAY),
      lastScanAt: last?.at || sh.trackedAt || null,
      lastScan: last ? [last.status, last.location].filter(Boolean).join(" — ") : sh.trackStatus || "",
      quietDays: last?.at ? Math.floor((Date.now() - new Date(last.at).getTime()) / DAY) : null,
      account: (sh.account && accs.get(String(sh.account))) || sh.carrier || "—",
      courier: sh.courierName || sh.carrier || "",
      awbs: [sh.awb, ...(o.extraShipments || []).map((x) => x?.awb)].filter(Boolean),
      payment: o.paymentMode === "cod" ? "COD" : o.paymentMode === "partial" ? "Part-paid" : "Prepaid",
      value: o.total || 0,
      channel: o.channel || "shopify",
      customer: o.shippingAddress?.name || "",
      city: [o.shippingAddress?.city, o.shippingAddress?.province].filter(Boolean).join(", "),
      reimbursed: o.lostReimbursed || null,
    });
  }
  return { rows, days };
}

function filter(rows, q) {
  const term = up(q.q).replace(/^#/, "");
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? q.from : "";
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? q.to : "";
  const show = q.show || "open";
  return rows.filter((r) => {
    if (show === "open" && r.reimbursed) return false;
    if (show === "reimbursed" && !r.reimbursed) return false;
    if (q.kind && q.kind !== "all" && r.kind !== q.kind) return false;
    if (q.account && r.account !== q.account) return false;
    if (q.courier && r.courier !== q.courier) return false;
    if (q.payment && r.payment !== q.payment) return false;
    const d = ymd(r.orderDate);
    if (from && d < from) return false;
    if (to && d > to) return false;
    if (term && !(up(r.name).replace(/^#/, "") === term || r.awbs.some((a) => up(a).includes(term)) || up(r.customer).includes(term) || up(r.city).includes(term))) return false;
    return true;
  });
}

async function report(org, q) {
  const { rows: all, days } = await load(org, q);
  const rows = filter(all, q).sort((a, b) => b.days - a.days);
  const open = all.filter((r) => !r.reimbursed);
  const paid = all.filter((r) => r.reimbursed);
  const count = (k) => open.filter((r) => r.kind === k).length;
  const value = (list) => Math.round(list.reduce((s, r) => s + (r.value || 0), 0) * 100) / 100;
  return {
    days,
    rows,
    totals: {
      all: open.length,
      in_transit: count("in_transit"),
      rto: count("rto"),
      return_open: count("return_open"),
      value: value(rows),
      shown: rows.length,
      reimbursed: paid.length,
      reimbursedAmount: Math.round(paid.reduce((s, r) => s + (Number(r.reimbursed.amount) || 0), 0) * 100) / 100,
    },
    accounts: [...new Set(all.map((r) => r.account))].sort(),
    couriers: [...new Set(all.map((r) => r.courier).filter(Boolean))].sort(),
  };
}

function toExcel(rep) {
  const head = ["Order", "Order date", "Problem", "Since", "Days", "Last scan", "Last scan date", "No scan for (days)", "Courier account", "Courier", "AWB", "Payment", "Order value", "Customer", "City", "Channel", "Reimbursed on", "Reimbursed amount", "Reference"];
  const body = rep.rows.map((r) => [r.name, ymd(r.orderDate), r.label, ymd(r.since), r.days, r.lastScan, ymd(r.lastScanAt), r.quietDays ?? "", r.account, r.courier, r.awbs.join(", "), r.payment, r.value, r.customer, r.city, r.channel, r.reimbursed ? ymd(r.reimbursed.at) : "", r.reimbursed ? r.reimbursed.amount : "", r.reimbursed?.ref || ""]);
  const ws = XLSX.utils.aoa_to_sheet([[`Probably lost shipments — orders from 1 Apr 2026, stuck more than ${rep.days} days (${ymd(new Date())})`], [], head, ...body]);
  ws["!cols"] = [12, 11, 20, 11, 6, 34, 12, 10, 18, 18, 18, 9, 11, 20, 18, 9, 12, 12, 18].map((wch) => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Probably lost");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

// The courier paid for the loss: off the lost list (kept under "Reimbursed"). undo puts it back.
async function markReimbursed(org, user, { ids, date, amount, ref, note, undo }) {
  const at = date ? new Date(`${date}T12:00:00+05:30`) : new Date();
  let n = 0;
  for (const id of ids) {
    const o = await ShopifyOrder.findOne({ _id: id, organization: org }, { total: 1, lostReimbursed: 1 });
    if (!o) continue;
    o.lostReimbursed = undo
      ? undefined
      : { at, amount: ids.length === 1 && amount !== undefined && amount !== null && amount !== "" ? Number(amount) : o.total || 0, ref: String(ref || "").slice(0, 100), note: String(note || "").slice(0, 300), by: user?._id, byName: user?.name || "", markedAt: new Date() };
    o.markModified("lostReimbursed");
    await o.save();
    n++;
  }
  return { done: n };
}

module.exports = { report, toExcel, markReimbursed };
