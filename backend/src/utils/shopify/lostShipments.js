/**
 * Probably lost shipments (Store → Lost Shipments): parcels stuck too long —
 *  - In transit: shipped more than N days ago and still not delivered;
 *  - RTO not received: marked RTO more than N days ago and not back yet;
 *  - Return not closed: return created more than N days ago and not closed.
 * N defaults to 10 days. Each row shows the last tracking scan so you can raise a claim with the courier.
 */
const XLSX = require("xlsx");
const ShopifyOrder = require("../../models/ShopifyOrder");
const CourierAccount = require("../../models/CourierAccount");

const DAY = 86400000;
const ymd = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10) : "");
const up = (s) => String(s || "").trim().toUpperCase();
const KIND = { shipped: "in_transit", rto: "rto", return_created: "return_open" };
const LABEL = { in_transit: "In transit too long", rto: "RTO not received", return_open: "Return not closed" };

async function load(org, q) {
  const days = Math.min(Math.max(parseInt(q.days, 10) || 10, 1), 365);
  const cutoff = Date.now() - days * DAY;
  const list = await ShopifyOrder.find(
    { organization: org, status: { $in: ["shipped", "rto", "return_created"] } },
    { name: 1, orderDate: 1, status: 1, statusChangedAt: 1, paymentMode: 1, total: 1, codAmount: 1, shipment: 1, extraShipments: 1, channel: 1, "shippingAddress.name": 1, "shippingAddress.city": 1, "shippingAddress.province": 1, returnStatus: 1 },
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
    });
  }
  return { rows, days };
}

function filter(rows, q) {
  const term = up(q.q).replace(/^#/, "");
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? q.from : "";
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? q.to : "";
  return rows.filter((r) => {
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
  const count = (k) => all.filter((r) => r.kind === k).length;
  const value = (list) => Math.round(list.reduce((s, r) => s + (r.value || 0), 0) * 100) / 100;
  return {
    days,
    rows,
    totals: { all: all.length, in_transit: count("in_transit"), rto: count("rto"), return_open: count("return_open"), value: value(rows), shown: rows.length },
    accounts: [...new Set(all.map((r) => r.account))].sort(),
    couriers: [...new Set(all.map((r) => r.courier).filter(Boolean))].sort(),
  };
}

function toExcel(rep) {
  const head = ["Order", "Order date", "Problem", "Since", "Days", "Last scan", "Last scan date", "No scan for (days)", "Courier account", "Courier", "AWB", "Payment", "Order value", "Customer", "City", "Channel"];
  const body = rep.rows.map((r) => [r.name, ymd(r.orderDate), r.label, ymd(r.since), r.days, r.lastScan, ymd(r.lastScanAt), r.quietDays ?? "", r.account, r.courier, r.awbs.join(", "), r.payment, r.value, r.customer, r.city, r.channel]);
  const ws = XLSX.utils.aoa_to_sheet([[`Probably lost shipments — stuck more than ${rep.days} days (${ymd(new Date())})`], [], head, ...body]);
  ws["!cols"] = [12, 11, 20, 11, 6, 34, 12, 10, 18, 18, 18, 9, 11, 20, 18, 9].map((wch) => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Probably lost");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = { report, toExcel };
