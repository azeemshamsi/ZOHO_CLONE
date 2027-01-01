/**
 * COD Pending (Store → COD Pending): money couriers have collected (or will collect) on COD and part-paid orders
 * and not yet paid us. Orders from 1 April 2026 only.
 *  - Delivered → the courier has the cash: pending until marked received (by hand or a remittance file).
 *  - In transit (shipped) → still to be collected.
 *  - RTO, returns (in OrdexaGo or Shopify), an "RTO" tag, cancelled or not shipped orders don't count.
 */
const XLSX = require("xlsx");
const ShopifyOrder = require("../../models/ShopifyOrder");
const CourierAccount = require("../../models/CourierAccount");
const { round2 } = require("../http");

const START = new Date("2026-04-01T00:00:00+05:30");
const ymd = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10) : "");
const up = (s) => String(s || "").trim().toUpperCase();

const FIELDS = { shopifyId: 1, financialStatus: 1, returnStatus: 1, tags: 1, name: 1, orderNumber: 1, orderDate: 1, status: 1, paymentMode: 1, codAmount: 1, outstanding: 1, total: 1, prepaidAmount: 1, deliveredAt: 1, statusChangedAt: 1, "shipment.awb": 1, "shipment.account": 1, "shipment.carrier": 1, "shipment.courierName": 1, "shipment.trackingUrl": 1, "shipment.trackStatus": 1, "extraShipments.awb": 1, "extraShipments.trackStatus": 1, codRemit: 1, customerName: 1, "shippingAddress.name": 1, "shippingAddress.city": 1 };

// Not money the courier owes: RTO, a return / RTO in Shopify (return requested, in progress or received — apps
// often record RTOs as returns), an "RTO" tag, or courier tracking that says RTO.
const RETURN_IN_SHOPIFY = ["RETURN_REQUESTED", "IN_PROGRESS", "INSPECTION_COMPLETE", "RETURNED"];
function returnedOrRto(o) {
  if (["rto", "return_created", "returned", "cancelled"].includes(o.status)) return true;
  if (RETURN_IN_SHOPIFY.includes(String(o.returnStatus || "").toUpperCase())) return true;
  if ((o.tags || []).some((t) => /\brto\b|return to origin|rto[ _-]?(initiated|delivered|in[ _-]?transit)/i.test(String(t)))) return true;
  return [o.shipment, ...(o.extraShipments || [])].some((x) => x && x.trackStatus === "rto");
}
function stageOf(o) {
  if (returnedOrRto(o)) return null;
  if (o.status === "delivered") return "delivered";
  if (o.status === "shipped") return "in_transit";
  return null;
}
const amountOf = (o) => round2(o.codAmount > 0 ? o.codAmount : o.paymentMode === "partial" || o.paymentMode === "cod" ? o.outstanding || 0 : 0);
// Shopify already shows it paid (the COD was marked paid there, by you or an app): counts as received.
const paidInShopify = (o) => /^(PAID|PARTIALLY_REFUNDED|REFUNDED)$/i.test(String(o.financialStatus || "").trim());
const awbsOf = (o) => [o.shipment?.awb, ...(o.extraShipments || []).map((s) => s?.awb)].filter(Boolean).map(up);

// Who owes the COD, by name (owner, 25 Dec 2026):
//  - Booked through an aggregator (Shiprocket, Velocity, Bigship, GatiVia, Shipway…) → the aggregator's name, even
//    if the parcel went with DTDC or Shadowfax, so it never mixes with the direct courier account.
//  - Otherwise the courier's name, whichever account or software booked it (OrdexaGo, Shopify, an earlier tool):
//    all of a courier's direct accounts together ("Shadowfax 2 kg", "Shadowfax 5 kg" → Shadowfax).
const AGGREGATORS = [
  [/shiprocket.*cargo|cargo.*shiprocket/i, "Shiprocket Cargo"],
  [/shiprocket/i, "Shiprocket"],
  [/velocity/i, "Velocity"],
  [/big\s*ship/i, "Bigship"],
  [/gati\s*via/i, "GatiVia"],
  [/ship\s*way/i, "Shipway"],
  [/ithink/i, "iThink Logistics"],
  [/nimbus\s*post/i, "NimbusPost"],
  [/pickrr/i, "Pickrr"],
  [/ship\s*yaari/i, "Shipyaari"],
  [/click\s*post/i, "ClickPost"],
  [/e\s*shipz/i, "eShipz"],
  [/shyplite|shypmax/i, "Shyplite"],
  [/ship\s*delight/i, "ShipDelight"],
];
// OrdexaGo's courier integrations that are aggregators (a new aggregator integration is added here).
const AGG_CARRIERS = { shiprocket: "Shiprocket", shiprocket_cargo: "Shiprocket Cargo", velocity: "Velocity", bigship: "Bigship", gativia: "GatiVia", shipway: "Shipway" };
const BRANDS = [
  [/shadow\s*fax/i, "Shadowfax"],
  [/blue\s*dart/i, "Blue Dart"],
  [/delhivery/i, "Delhivery"],
  [/dtdc/i, "DTDC"],
  [/safe\s*e?x\s*press/i, "Safexpress"],
  [/xpress\s*bees/i, "Xpressbees"],
  [/ecom\s*express/i, "Ecom Express"],
  [/ekart/i, "Ekart"],
  [/india\s*post|speed\s*post/i, "India Post"],
  [/amazon|easy\s*ship/i, "Amazon Shipping"],
  [/professional/i, "Professional Couriers"],
  [/trackon/i, "Trackon"],
  [/smartr/i, "Smartr"],
  [/\bdhl\b/i, "DHL"],
  [/fed\s*ex/i, "FedEx"],
  [/\bgati\b|gati[\s-]*kwe/i, "Gati"],
  [/shree\s*maruti/i, "Shree Maruti"],
];
const NOT_A_COURIER = /^(shopify|other|manual|custom|none|n\/a|-|—|manual awb.*)$/i;
function courierOf(courierName, accountName, carrier, awb, trackingUrl) {
  const names = [courierName, accountName, carrier].map((x) => String(x || "").replace(/_/g, " ").trim()).filter(Boolean);
  if (AGG_CARRIERS[carrier]) return AGG_CARRIERS[carrier];
  for (const n of [...names, String(trackingUrl || "")]) for (const [re, name] of AGGREGATORS) if (re.test(n)) return name;
  for (const n of names) for (const [re, brand] of BRANDS) if (re.test(n)) return brand;
  const named = names.find((n) => !NOT_A_COURIER.test(n));
  if (named) return named.replace(/\b\w/g, (c) => c.toUpperCase());
  if (/^SF\d{8,}/i.test(String(awb || ""))) return "Shadowfax";
  return "Courier not known";
}

let accCache = { at: 0, org: "", map: new Map() };
async function accountNames(org) {
  if (accCache.org === String(org) && Date.now() - accCache.at < 60000) return accCache.map;
  const list = await CourierAccount.find({ organization: org }, { name: 1, carrier: 1 }).lean();
  accCache = { at: Date.now(), org: String(org), map: new Map(list.map((a) => [String(a._id), a.name])) };
  return accCache.map;
}

async function loadAll(org) {
  const list = await ShopifyOrder.find({ organization: org, orderDate: { $gte: START }, paymentMode: { $in: ["cod", "partial"] } }, FIELDS).lean();
  const names = await accountNames(org);
  const rows = [];
  for (const o of list) {
    const stage = stageOf(o);
    const amount = amountOf(o);
    if (!stage || !(amount > 0)) continue;
    rows.push({
      _id: o._id,
      name: o.name,
      orderDate: o.orderDate,
      deliveredAt: stage === "delivered" ? o.deliveredAt || o.statusChangedAt : null,
      status: o.status,
      stage,
      paymentMode: o.paymentMode,
      amount,
      total: o.total,
      customer: o.shippingAddress?.name || o.customerName || "",
      city: o.shippingAddress?.city || "",
      account: (o.shipment?.account && names.get(String(o.shipment.account))) || o.shipment?.carrier || "",
      courier: courierOf(o.shipment?.courierName, o.shipment?.account && names.get(String(o.shipment.account)), o.shipment?.carrier, o.shipment?.awb, o.shipment?.trackingUrl),
      awb: o.shipment?.awb || "",
      awbs: awbsOf(o),
      remit: o.codRemit || (paidInShopify(o) ? { via: "shopify", ref: "Paid in Shopify", amount } : null),
    });
  }
  return rows;
}

function applyFilters(rows, q) {
  const from = q.from && /^\d{4}-\d{2}-\d{2}$/.test(q.from) ? q.from : "";
  const to = q.to && /^\d{4}-\d{2}-\d{2}$/.test(q.to) ? q.to : "";
  const by = q.dateBy === "delivered" ? "deliveredAt" : "orderDate";
  const term = up(q.q).replace(/^#/, "");
  return rows.filter((r) => {
    if (q.stage && q.stage !== "all" && r.stage !== q.stage) return false;
    const received = !!r.remit;
    if ((q.remit || "pending") === "pending" && received) return false;
    if (q.remit === "received" && !received) return false;
    if (q.courier && r.courier !== q.courier) return false;
    const d = ymd(r[by]);
    if (from && (!d || d < from)) return false;
    if (to && (!d || d > to)) return false;
    if (term && !(up(r.name).replace(/^#/, "") === term || r.awbs.some((a) => a.includes(term)) || up(r.customer).includes(term))) return false;
    return true;
  });
}

function summarize(rows) {
  const by = {};
  for (const r of rows) {
    const s = (by[r.courier] = by[r.courier] || { courier: r.courier, delivered: 0, deliveredCount: 0, inTransit: 0, inTransitCount: 0, received: 0, receivedCount: 0 });
    if (r.remit) {
      s.received = round2(s.received + (r.remit.amount ?? r.amount));
      s.receivedCount++;
    } else if (r.stage === "delivered") {
      s.delivered = round2(s.delivered + r.amount);
      s.deliveredCount++;
    } else {
      s.inTransit = round2(s.inTransit + r.amount);
      s.inTransitCount++;
    }
  }
  const list = Object.values(by).sort((a, b) => b.delivered - a.delivered);
  const total = list.reduce(
    (t, s) => ({ delivered: round2(t.delivered + s.delivered), deliveredCount: t.deliveredCount + s.deliveredCount, inTransit: round2(t.inTransit + s.inTransit), inTransitCount: t.inTransitCount + s.inTransitCount, received: round2(t.received + s.received), receivedCount: t.receivedCount + s.receivedCount }),
    { delivered: 0, deliveredCount: 0, inTransit: 0, inTransitCount: 0, received: 0, receivedCount: 0 },
  );
  return { byCourier: list, total };
}

async function report(org, q) {
  const all = await loadAll(org);
  const rows = applyFilters(all, q).sort((a, b) => new Date(a.deliveredAt || a.orderDate) - new Date(b.deliveredAt || b.orderDate));
  // Summary over the same filters except "received / pending", so the cards show pending and received together.
  const forSummary = applyFilters(all, { ...q, remit: "all" });
  return {
    rows,
    summary: summarize(forSummary),
    couriers: [...new Set(all.map((r) => r.courier))].sort(),
    since: "2026-04-01",
  };
}

// orderMarkAsPaid in Shopify (settles what's still due). Returns the new financial status.
async function shopifyMarkPaid(o, storeRef) {
  storeRef.store = storeRef.store || (await require("../../models/ShopifyStore").findOne({ organization: o.organization }));
  if (!storeRef.store) throw new Error("Shopify isn't connected");
  const r = await require("./client").gql(storeRef.store, `mutation($input: OrderMarkAsPaidInput!) { orderMarkAsPaid(input: $input) { order { id displayFinancialStatus } userErrors { field message } } }`, { input: { id: o.shopifyId } });
  const errs = r.orderMarkAsPaid?.userErrors || [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
  return r.orderMarkAsPaid?.order?.displayFinancialStatus || "PAID";
}

/**
 * A remittance line for an order (owner, 29 Dec 2026): the courier paid the COD, so it was delivered — mark it paid
 * in Shopify, and delivered (in OrdexaGo and on the Shopify fulfilment) if it still showed shipped.
 */
async function settleFromRemittance(id, at, storeRef) {
  const o = await ShopifyOrder.findById(id);
  if (!o) return {};
  const out = {};
  if (/^gid:\/\/shopify\/Order\//.test(o.shopifyId) && !paidInShopify(o) && (!o.channel || o.channel === "shopify")) {
    try {
      o.financialStatus = await shopifyMarkPaid(o, storeRef);
      out.paid = true;
    } catch (e) {
      out.error = `${o.name}: not marked paid in Shopify — ${e.message}`;
    }
  }
  if (o.status === "shipped") {
    o.status = "delivered";
    o.statusChangedAt = new Date();
    if (!o.deliveredAt) o.deliveredAt = at;
    out.delivered = true;
  }
  if (out.paid || out.delivered) await o.save();
  if (out.delivered) {
    const note = await require("./ship").pushManualStatus(o, "delivered").catch((e) => `Shopify not updated: ${e.message}`);
    if (/not updated/.test(note)) out.error = [out.error, `${o.name}: delivered here; ${note}`].filter(Boolean).join(" · ");
  }
  return out;
}

async function markReceived(org, user, { ids, date, ref, undo, shopify = true }) {
  const at = date ? new Date(`${date}T12:00:00+05:30`) : new Date();
  let n = 0;
  let synced = 0;
  const failed = [];
  let store;
  for (const id of ids) {
    const o = await ShopifyOrder.findOne({ _id: id, organization: org }, FIELDS);
    if (!o) continue;
    if (undo) o.codRemit = undefined; // Shopify can't be "un-paid" — only OrdexaGo's mark is removed
    else {
      if (o.codRemit) continue;
      // Mark it paid in Shopify too (orderMarkAsPaid settles the amount still due on the order).
      if (shopify && /^gid:\/\/shopify\/Order\//.test(o.shopifyId) && !paidInShopify(o)) {
        try {
          store = store || (await require("../../models/ShopifyStore").findOne({ organization: org }));
          if (!store) throw new Error("Shopify isn't connected");
          const r = await require("./client").gql(
            store,
            `mutation($input: OrderMarkAsPaidInput!) { orderMarkAsPaid(input: $input) { order { id displayFinancialStatus } userErrors { field message } } }`,
            { input: { id: o.shopifyId } },
          );
          const errs = r.orderMarkAsPaid?.userErrors || [];
          if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
          o.financialStatus = r.orderMarkAsPaid?.order?.displayFinancialStatus || "PAID";
          synced++;
        } catch (e) {
          failed.push(`${o.name}: ${e.message}`);
        }
      }
      o.codRemit = { at, ref: String(ref || "").slice(0, 100), amount: amountOf(o), by: user?._id, byName: user?.name || "", via: "manual", markedAt: new Date() };
    }
    o.markModified("codRemit");
    await o.save();
    n++;
  }
  return { done: n, synced, failed: failed.slice(0, 20) };
}

// A courier's remittance file (CSV / Excel): AWB column + amount column (+ date / UTR if present).
async function importRemittance(org, user, buffer, fileName) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  let rows = [];
  for (const n of wb.SheetNames) {
    // raw values: long numeric AWBs would otherwise come out as "5.09412E+13".
    const r = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: "" }).map((row) =>
      row.map((v) => (typeof v === "number" && Number.isInteger(v) ? v.toLocaleString("fullwide", { useGrouping: false }) : v instanceof Date ? v : String(v ?? ""))),
    );
    if (r.length > rows.length) rows = r;
  }
  const hi = rows.findIndex((r) => r.some((c) => /awb|waybill|airway|tracking|docket|cn\s*no|consignment/i.test(String(c))));
  if (hi === -1) throw new Error("No AWB column found — the file needs a column named AWB / Waybill / Tracking number");
  const h = rows[hi].map((c) => String(c).toLowerCase().trim());
  const col = (re, not) => h.findIndex((c) => re.test(c) && !(not && not.test(c)));
  const cAwb = col(/awb|waybill|airway|tracking|docket|cn\s*no|consignment/);
  const cAmt = col(/cod.*(amount|amt|value)|remit.*(amount|amt)|collect|amount|amt|value/, /charge|freight|fee|deduct|weight/);
  const cDate = col(/remit.*date|payment date|utr date|date/);
  const cRef = col(/utr|remittance\s*(id|no|number|ref)|reference|crf|batch/);
  const all = await loadAll(org);
  // Ship together: several orders share one AWB (and the courier pays their COD as one amount).
  const byAwb = new Map();
  for (const r of all) for (const a of r.awbs) byAwb.set(a, [...(byAwb.get(a) || []), r]);
  const seen = new Set();
  const out = { marked: 0, already: 0, notFound: [], amountDiff: [], paidInShopify: 0, delivered: 0, failed: [] };
  const storeRef = {};
  const settle = async (o, at) => {
    const s = await settleFromRemittance(o._id, at, storeRef);
    if (s.paid) out.paidInShopify++;
    if (s.delivered) out.delivered++;
    if (s.error) out.failed.push(s.error);
  };
  for (const r of rows.slice(hi + 1)) {
    const awb = up(r[cAwb]).replace(/[^A-Z0-9]/g, "");
    if (!awb || seen.has(awb)) continue;
    seen.add(awb);
    const group = byAwb.get(awb);
    if (!group) {
      out.notFound.push(awb);
      continue;
    }
    const d = cDate >= 0 && r[cDate] ? new Date(r[cDate]) : null;
    const amt = cAmt >= 0 ? Number(String(r[cAmt]).replace(/[^0-9.-]/g, "")) || null : null;
    const expected = group.reduce((t, o) => t + (o.amount || 0), 0);
    if (amt !== null && !group.every((o) => o.remit) && Math.abs(amt - expected) > 1) out.amountDiff.push({ order: group.map((o) => o.name).join(" + "), awb, expected: Math.round(expected * 100) / 100, paid: amt });
    for (const o of group) {
      if (o.remit) {
        out.already++;
        // received before (e.g. an earlier import): still mark it paid / delivered in Shopify if it isn't
        await settle(o, d && !isNaN(d) ? d : new Date());
        continue;
      }
      // one order: the amount paid; orders shipped together: each its own COD
      const amount = group.length === 1 ? amt ?? o.amount : o.amount;
      await ShopifyOrder.updateOne(
        { _id: o._id, organization: org },
        { $set: { codRemit: { at: d && !isNaN(d) ? d : new Date(), ref: String((cRef >= 0 && r[cRef]) || fileName || "").slice(0, 100), amount, by: user?._id, byName: user?.name || "", via: "import", markedAt: new Date() } } },
      );
      o.remit = true;
      out.marked++;
      await settle(o, d && !isNaN(d) ? d : new Date());
    }
  }
  out.notFound = out.notFound.slice(0, 200);
  out.failed = out.failed.slice(0, 30);
  return out;
}

function toExcel(rep, q) {
  const head = ["Order", "Order date", "Delivered on", "Status", "Payment", "Courier", "Booked on (account)", "AWB", "Customer", "City", "Order total", "COD / balance due", "Received on", "Reference", "Received amount"];
  const body = rep.rows.map((r) => [
    r.name,
    ymd(r.orderDate),
    ymd(r.deliveredAt),
    r.stage === "delivered" ? (r.status === "delivered" ? "Delivered" : "Delivered, then returned") : "In transit",
    r.paymentMode === "partial" ? "Part-paid" : "COD",
    r.courier,
    r.account,
    r.awbs.join(", "),
    r.customer,
    r.city,
    r.total,
    r.amount,
    r.remit ? ymd(r.remit.at) : "",
    r.remit?.ref || "",
    r.remit ? r.remit.amount ?? r.amount : "",
  ]);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([[`COD pending report — orders from 1 Apr 2026${q.from ? `, ${q.dateBy === "delivered" ? "delivered" : "ordered"} ${q.from} to ${q.to || "today"}` : ""}`], [], head, ...body]);
  ws["!cols"] = head.map((h, i) => ({ wch: [12, 11, 12, 18, 9, 18, 18, 16, 20, 14, 11, 14, 11, 18, 12][i] }));
  XLSX.utils.book_append_sheet(wb, ws, "Orders");
  const s = rep.summary;
  const sum = [["Courier", "Delivered, pending (₹)", "Orders", "In transit (₹)", "Orders", "Received (₹)", "Orders"], ...s.byCourier.map((a) => [a.courier, a.delivered, a.deliveredCount, a.inTransit, a.inTransitCount, a.received, a.receivedCount]), ["Total", s.total.delivered, s.total.deliveredCount, s.total.inTransit, s.total.inTransitCount, s.total.received, s.total.receivedCount]];
  const ws2 = XLSX.utils.aoa_to_sheet(sum);
  ws2["!cols"] = [{ wch: 22 }, { wch: 20 }, { wch: 8 }, { wch: 16 }, { wch: 8 }, { wch: 14 }, { wch: 8 }];
  XLSX.utils.book_append_sheet(wb, ws2, "By courier");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = { courierOf, report, markReceived, importRemittance, toExcel, START };
