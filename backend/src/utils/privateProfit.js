/**
 * Private profit (Settings → Zakat → Private profit) — the owner's own valuation, admins only. Posts nothing and
 * appears in no accounting report, P&L or balance sheet.
 *
 *   per item:  sale price on Shopify (line total after discounts; GST taken out unless asked)
 *              − zakat cost × units − courier charges (from the courier bills, shared over the order's lines by value)
 *   aggregate: the items' profit − Meta and Google marketing spend (entered by month / day)
 *
 * Cancelled orders are left out. RTO and returned orders earn nothing and cost no goods, but their courier
 * charges (forward + return) are counted as a loss.
 */
const ShopifyOrder = require("../models/ShopifyOrder");
const Item = require("../models/Item");
const ShopifyStore = require("../models/ShopifyStore");
const PrivateSpend = require("../models/PrivateSpend");
const { round2 } = require("./http");

const DAY = 86400000;
const RETURNED = new Set(["rto", "return_created", "returned"]);
const { isReplacement } = require("./shopify/invoice");
const ymd = (d) => new Date(new Date(d).getTime() + 19800000).toISOString().slice(0, 10);
const month = (d) => ymd(d).slice(0, 7);

async function storeOrgs(org) {
  const { storeOrgFor } = require("./marketing/match");
  const storeOrg = await storeOrgFor(org);
  const st = await ShopifyStore.findOne({ organization: storeOrg }, { sharedWith: 1 }).lean();
  return { storeOrg, itemOrgs: [...new Set([String(storeOrg), String(org), ...(st?.sharedWith || []).map(String)])] };
}

// Courier charges of an order: billed (gross, as paid) per box; boxes not billed yet only with `estimate`
// (booking / rate-card charge, doubled for RTO).
function courierOf(o, estimate) {
  let billed = 0;
  let est = 0;
  let unbilled = 0;
  for (const sh of [o.shipment, ...(o.extraShipments || [])]) {
    if (!sh?.awb) continue;
    const lines = (sh.bill?.lines || []).filter((l) => l && !l.dup);
    if (lines.length) billed += lines.reduce((s, l) => s + (Number(l.gross ?? l.amount) || 0), 0);
    else {
      unbilled++;
      const c = Number(sh.charge) || 0;
      est += c * (o.status === "rto" ? 2 : 1);
    }
  }
  return { billed: round2(billed), est: round2(est), unbilled, used: round2(billed + (estimate ? est : 0)) };
}

async function report(org, q = {}) {
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") ? new Date(`${q.to}T23:59:59.999+05:30`) : new Date();
  const from = /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? new Date(`${q.from}T00:00:00+05:30`) : new Date(to.getTime() - 30 * DAY);
  const withGst = q.gst === "include";
  const estimate = q.estimate === "1";
  const deliveredOnly = q.only === "delivered";
  const { storeOrg, itemOrgs } = await storeOrgs(org);
  const orders = await ShopifyOrder.find(
    { organization: storeOrg, orderDate: { $gte: from, $lte: to } },
    { name: 1, orderDate: 1, status: 1, channel: 1, shippingTotal: 1, lines: 1, shipment: 1, extraShipments: 1, replacement: 1, tags: 1 },
  ).lean();
  const ids = [...new Set(orders.flatMap((o) => (o.lines || []).map((l) => l.item && String(l.item)).filter(Boolean)))];
  const items = ids.length ? await Item.find({ _id: { $in: ids }, organization: { $in: itemOrgs } }, { name: 1, sku: 1, taxRate: 1 }).select("+zakatCost").lean() : [];
  const itemById = new Map(items.map((i) => [String(i._id), i]));

  const per = new Map(); // item key → row
  const months = new Map();
  const tot = { replacements: 0, orders: 0, sold: 0, returnedOrders: 0, revenue: 0, zakat: 0, courier: 0, shippingCollected: 0, unbilled: 0, unbilledEst: 0, noZakatUnits: 0 };
  for (const o of orders) {
    if (o.channel && o.channel !== "shopify") continue;
    if (o.status === "cancelled") continue;
    // A free replacement isn't a sale: counted on its own, not in orders, units sold or revenue.
    if (isReplacement(o)) {
      tot.replacements = (tot.replacements || 0) + 1;
      continue;
    }
    const returned = RETURNED.has(o.status);
    if (deliveredOnly && o.status !== "delivered" && !returned) continue;
    const c = courierOf(o, estimate);
    tot.unbilled += c.unbilled;
    tot.unbilledEst = round2(tot.unbilledEst + c.est);
    const lines = (o.lines || []).filter((l) => (Number(l.quantity) || 0) > 0);
    const gross = lines.reduce((s, l) => s + (Number(l.total) || 0), 0);
    const m = months.get(month(o.orderDate)) || { month: month(o.orderDate), orders: 0, revenue: 0, zakat: 0, courier: 0, shipping: 0 };
    tot.orders++;
    m.orders++;
    if (returned) tot.returnedOrders++;
    const ship = returned ? 0 : Number(o.shippingTotal) || 0;
    tot.shippingCollected = round2(tot.shippingCollected + ship);
    m.shipping = round2(m.shipping + ship);
    lines.forEach((l) => {
      const it = l.item ? itemById.get(String(l.item)) : null;
      const key = it ? String(it._id) : `t:${l.sku || l.title}`;
      const r = per.get(key) || { key, item: it ? String(it._id) : "", name: it?.name || [l.title, l.variantTitle].filter(Boolean).join(" - "), sku: it?.sku || l.sku || "", zakatCost: it?.zakatCost || 0, orders: 0, units: 0, returnedUnits: 0, revenue: 0, zakat: 0, courier: 0 };
      const qty = Number(l.quantity) || 0;
      const rate = Number(l.shopifyTaxRate) || Number(it?.taxRate) || 0;
      const total = Number(l.total) || 0;
      const share = gross > 0 ? total / gross : 1 / lines.length;
      const courier = round2(c.used * share);
      r.orders++;
      r.courier = round2(r.courier + courier);
      if (returned) r.returnedUnits += qty;
      else {
        const rev = withGst || !rate ? total : total / (1 + rate / 100);
        r.units += qty;
        r.revenue = round2(r.revenue + rev);
        r.zakat = round2(r.zakat + qty * (r.zakatCost || 0));
        if (!r.zakatCost) tot.noZakatUnits += qty;
        m.revenue = round2(m.revenue + rev);
        m.zakat = round2(m.zakat + qty * (r.zakatCost || 0));
      }
      m.courier = round2(m.courier + courier);
      per.set(key, r);
    });
    if (!lines.length) m.courier = round2(m.courier + c.used);
    months.set(m.month, m);
  }
  const rows = [...per.values()].map((r) => {
    const profit = round2(r.revenue - r.zakat - r.courier);
    return { ...r, profit, margin: r.revenue ? round2((profit / r.revenue) * 100) : null, missingZakat: !r.zakatCost && r.units > 0 };
  });
  rows.sort((a, b) => b.revenue - a.revenue);
  for (const r of rows) {
    tot.sold += r.units;
    tot.revenue = round2(tot.revenue + r.revenue);
    tot.zakat = round2(tot.zakat + r.zakat);
    tot.courier = round2(tot.courier + r.courier);
  }
  // Marketing (aggregate only).
  const spends = await PrivateSpend.find({ organization: org, date: { $gte: from, $lte: to } }).sort({ date: 1 }).lean();
  const meta = round2(spends.filter((s) => s.channel === "meta").reduce((s, x) => s + x.amount, 0));
  const google = round2(spends.filter((s) => s.channel === "google").reduce((s, x) => s + x.amount, 0));
  for (const s of spends) {
    const m = months.get(month(s.date)) || { month: month(s.date), orders: 0, revenue: 0, zakat: 0, courier: 0, shipping: 0 };
    m.marketing = round2((m.marketing || 0) + s.amount);
    months.set(m.month, m);
  }
  const addShipping = q.shipping !== "0";
  const itemsProfit = round2(tot.revenue - tot.zakat - tot.courier);
  const net = round2(itemsProfit + (addShipping ? tot.shippingCollected : 0) - meta - google);
  return {
    from: ymd(from),
    to: ymd(to),
    options: { withGst, estimate, deliveredOnly, addShipping },
    totals: { ...tot, itemsProfit, meta, google, marketing: round2(meta + google), net, margin: tot.revenue ? round2((net / tot.revenue) * 100) : null },
    months: [...months.values()]
      .map((m) => ({ ...m, marketing: m.marketing || 0, profit: round2(m.revenue - m.zakat - m.courier + (addShipping ? m.shipping : 0) - (m.marketing || 0)) }))
      .sort((a, b) => a.month.localeCompare(b.month)),
    rows: rows.slice(0, 5000),
    spends: spends.map((s) => ({ _id: s._id, date: ymd(s.date), channel: s.channel, amount: s.amount, note: s.note, byName: s.byName })),
  };
}

function toExcel(rep) {
  const XLSX = require("xlsx");
  const t = rep.totals;
  const sum = [
    [`PP — ${rep.from} to ${rep.to} (not part of the accounts)`],
    [],
    ["Sales (" + (rep.options.withGst ? "incl. GST" : "excl. GST") + ")", t.revenue],
    ["ZC of goods sold", -t.zakat],
    ["Courier charges" + (rep.options.estimate ? " (bills + booking charges not yet billed)" : " (courier bills)"), -t.courier],
    ["Profit on items", t.itemsProfit],
    ...(rep.options.addShipping ? [["Shipping charged to customers", t.shippingCollected]] : []),
    ["Meta ads", -t.meta],
    ["Google ads", -t.google],
    ["Net profit", t.net],
    [],
    ["Orders", t.orders],
    ["RTO / returned orders", t.returnedOrders],
    ["Units sold", t.sold],
    ["Units sold with no ZC", t.noZakatUnits],
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sum), "Summary");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Item", "SKU", "Orders", "Units sold", "Units returned / RTO", "Sales", "ZC / unit", "ZC", "Courier", "Profit", "Margin %"], ...rep.rows.map((r) => [r.name, r.sku, r.orders, r.units, r.returnedUnits, r.revenue, r.zakatCost, r.zakat, r.courier, r.profit, r.margin ?? ""])]), "By item");
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([["Month", "Orders", "Sales", "ZC", "Courier", "Shipping charged", "Marketing", "Profit"], ...rep.months.map((m) => [m.month, m.orders, m.revenue, m.zakat, m.courier, rep.options.addShipping ? m.shipping : 0, m.marketing, m.profit])]), "By month");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = { report, courierOf, toExcel };
