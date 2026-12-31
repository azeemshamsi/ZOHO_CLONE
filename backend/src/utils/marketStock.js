/**
 * Daily marketplace stock (Amazon). The owner uploads Amazon's daily MTR "CUSTOM" report (B2C / B2B, zipped or
 * not) every day; OrdexaGo takes the stock out for each order line once and puts it back once:
 *   • Shipment / FreeReplacement rows of this company's GSTIN that left our own premises — self-ship (MFN), or
 *     Amazon-fulfilled from one of our own warehouses (Seller Flex, e.g. KNSF) — take stock out (one inventory
 *     adjustment per shipment day, reason "Amazon orders", at cost to COGS — the same books an invoice makes).
 *     Amazon's own fulfilment centres (DEL4, DED3 … another state's GSTIN) are not in our books: skipped.
 *   • Refund within 24 hours of shipping, or Cancel of a counted line: the parcel never left → stock back at once.
 *   • Refund later than that: the line waits for its parcel — the return scan (Amazon order ID scanned / typed)
 *     or "Received" puts the stock back. A scan before the refund also puts it back. Never twice (claimed per line).
 * The month-end MTR import then makes money-only invoices / credit notes for these orders (no stock).
 * Shopify stock follows automatically (every adjustment schedules a push).
 */
const crypto = require("crypto");
const Line = require("../models/MarketStockLine");
const Item = require("../models/Item");
const Organization = require("../models/Organization");
const A = require("./import/amazon");

const QUICK_HOURS = 24;
const plans = new Map();
const sweep = () => {
  const old = Date.now() - 2 * 3600000;
  for (const [k, v] of plans) if (v.at < old) plans.delete(k);
};

// Amazon dates: "16/12/26 13:07" (daily custom report), "16/12/2026 13:07:00", "2026-12-16 13:07:00" or ISO with
// an offset. Without an offset the time is India time.
function dateOf(s) {
  const t = String(s || "").trim();
  if (!t) return null;
  let m = t.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{2}|\d{4})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return new Date(Date.UTC(y, m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 5.5 * 3600000);
  }
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(t)) {
    const d = new Date(t);
    return isNaN(d) ? null : d;
  }
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) return new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) - 5.5 * 3600000);
  return null;
}
const istDay = (d) => new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
const squash = (s) => String(s || "").toLowerCase().replace(/\s+/g, "");

// SKU → stock product: the item's SKU or a linked Amazon SKU; spaces ignored ("AFR1449  A" = "AFR1449A"), "-FBA" too.
function matcher(items) {
  const by = new Map();
  for (const i of items) if (i.sku) by.set(squash(i.sku), i);
  for (const i of items) for (const a of [...(i.amazonSkus || []), ...(i.flipkartSkus || [])]) if (a) by.set(squash(a), i);
  return (sku) => {
    const s = squash(sku);
    if (!s) return null;
    return by.get(s) || by.get(s.replace(/[-_]?fba$/, "")) || by.get(s.replace(/^fba[-_]?/, "")) || null;
  };
}

// An Amazon order ID in what was scanned / typed (also 17 digits without dashes).
function orderIdsIn(codes) {
  const out = new Set();
  for (const c of [].concat(codes || [])) {
    const t = String(c || "").trim();
    for (const m of t.matchAll(/\d{3}-\d{7}-\d{7}/g)) out.add(m[0]);
    for (const m of t.toUpperCase().matchAll(/\bOD\d{12,22}\b/g)) out.add(m[0]);
    const bare = t.replace(/\D/g, "");
    if (/^\d{17}$/.test(bare) && !out.size) out.add(`${bare.slice(0, 3)}-${bare.slice(3, 10)}-${bare.slice(10)}`);
  }
  return [...out];
}

const ownList = (s) =>
  String(s || "KNSF")
    .split(/[\s,]+/)
    .map((x) => x.trim().toUpperCase())
    .filter(Boolean);

/* ---------------- reading the reports ---------------- */
// Every report becomes the same events: { type: "Shipment" | "FreeReplacement" | "Cancel" | "Refund", orderId, key
// (one per order line), sku, quantity, name, shippedAt / at, creditNote, invoiceNumber, channel, warehouse } — or a
// skip reason.
const LABEL = { amazon: "Amazon", flipkart: "Flipkart" };
// Every marketplace a return can be scanned for (the daily upload exists for Amazon and Flipkart only).
const ALL = { ...LABEL, pepperfry: "Pepperfry", other: "Marketplace" };

function amazonEvents(files, { gstin, own }) {
  const u = A.unpack(files);
  if (!u.mtr.length) throw new Error(`No Amazon MTR (B2C / B2B) CSV found${u.unknown.length ? ` — not recognised: ${u.unknown.join(", ")}` : ""}. Download the daily MTR report (Reports → Tax Document Library).`);
  const ev = [];
  for (const r of u.mtr) {
    const type = String(r["Transaction Type"] || "").trim();
    const orderId = String(r["Order Id"] || "").trim();
    const g = String(r["Seller Gstin"] || "").trim().toUpperCase();
    const channel = String(r["Fulfillment Channel"] || "").trim().toUpperCase();
    const wh = String(r["Warehouse Id"] || "").trim().toUpperCase();
    const e = {
      type,
      orderId,
      key: String(r["Shipment Item Id"] || "").trim() || `${orderId}|${squash(r.Sku)}|${type}`,
      sid: String(r["Shipment Item Id"] || "").trim(),
      sku: String(r.Sku || "").trim(),
      quantity: Math.abs(Number(r.Quantity)) || 1,
      name: String(r["Item Description"] || "").replace(/\s+/g, " ").trim().slice(0, 200),
      channel,
      warehouse: wh,
      invoiceNumber: String(r["Invoice Number"] || "").trim(),
      shippedAt: dateOf(r["Shipment Date"]) || dateOf(r["Invoice Date"]) || dateOf(r["Order Date"]),
      at: type === "Cancel" ? new Date() : dateOf(r["Credit Note Date"]) || dateOf(r["Invoice Date"]) || new Date(),
      creditNote: String(r["Credit Note No"] || "").trim(),
      action: channel === "MFN" ? "self-ship" : wh,
    };
    if (g && g !== gstin) e.skip = ["otherGstin", g];
    else if ((type === "Shipment" || type === "FreeReplacement") && channel === "AFN" && !own.includes(wh)) e.skip = ["marketWarehouse", wh || "?"];
    ev.push(e);
  }
  return { names: u.names, unknown: u.unknown, events: ev };
}

// Flipkart's Orders report (Reports → Orders, .xlsx / .csv / zipped): one row per order item, its latest status.
// Dispatched (or later) → out; cancelled / returned after dispatch → refund (24-hour rule). FBF (Flipkart's
// warehouses) is skipped: that stock isn't ours.
function flipkartSheet(files) {
  const XLSX = require("xlsx");
  const { readZip, isZip } = require("./zip");
  const flat = [];
  for (const f of files) {
    if (isZip(f.data) && !/\.xlsx$/i.test(f.name)) flat.push(...readZip(f.data));
    else flat.push(f);
  }
  const rows = [];
  const names = [];
  const unknown = [];
  for (const f of flat) {
    let wb;
    try {
      wb = XLSX.read(f.data, { type: "buffer", cellDates: true });
    } catch {
      unknown.push(f.name);
      continue;
    }
    const sheet = wb.SheetNames.find((n) => /^orders?$/i.test(n.trim())) || wb.SheetNames.find((n) => {
      const h = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, range: 0 })[0] || [];
      return h.map((x) => String(x).trim().toLowerCase()).includes("order_item_id");
    });
    if (!sheet) {
      unknown.push(f.name);
      continue;
    }
    const all = XLSX.utils.sheet_to_json(wb.Sheets[sheet], { header: 1, defval: "", raw: true });
    const head = (all[0] || []).map((h) => String(h).trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""));
    if (!head.includes("order_item_id")) {
      unknown.push(f.name);
      continue;
    }
    const got = all.slice(1).filter((r) => r.some((x) => x !== "" && x != null)).map((r) => Object.fromEntries(head.map((k, i) => [k, r[i]])));
    rows.push(...got);
    names.push(`${f.name} (Flipkart Orders report, ${got.length} rows)`);
  }
  return { rows, names, unknown };
}
const fkDate = (v) => (v instanceof Date ? (isNaN(v) ? null : v) : typeof v === "number" ? new Date(Math.round((v - 25569) * 86400000) - 5.5 * 3600000) : dateOf(v));

// Flipkart's Sales Report (Reports → Tax reports, for the day): the invoices are made from it like Amazon's, and its
// rows give the stock: Sale → out (Non-FBF), Return → back by the 24-hour rule, Cancellation → back at once (the item
// was invoiced but never left).
function flipkartSalesEvents(u, gstin) {
  const c = (v) => String(v ?? "").replace(/^"+|"+$/g, "").trim();
  const n = (v) => Number(String(v ?? "").replace(/,/g, "")) || 0;
  const ev = [];
  for (const r of u.sales) {
    const orderId = c(r["Order ID"]);
    const item = c(r["Order Item ID"]).replace(/^OI:/i, "");
    const taxable = n(r["Taxable Value (Final Invoice Amount -Taxes)"]);
    const type = c(r["Event Type"]);
    if (!orderId || !item || !taxable) continue;
    const g = c(r["Seller GSTIN"]).toUpperCase();
    const fulfil = c(r["Fulfilment Type"]).toUpperCase();
    const base = { orderId, key: `FK:${item}`, sid: `FK:${item}`, sku: c(r.SKU).replace(/^SKU:/i, "").trim(), quantity: Math.abs(n(r["Item Quantity"])) || 1, name: c(r["Product Title/Description"]).replace(/\s+/g, " ").slice(0, 200), channel: fulfil, warehouse: "", invoiceNumber: c(r["Buyer Invoice ID"]) };
    const when = dateOf(r["Buyer Invoice Date"]) || dateOf(r["Order Date"]) || new Date();
    if (g && gstin && g !== gstin) {
      ev.push({ ...base, type: "Shipment", skip: ["otherGstin", g] });
      continue;
    }
    if (taxable > 0 && /^sale$/i.test(type)) {
      if (fulfil === "FBF") ev.push({ ...base, type: "Shipment", skip: ["marketWarehouse", "Flipkart (FBF)"] });
      else ev.push({ ...base, type: "Shipment", shippedAt: when, action: "Flipkart order" });
    } else if (taxable < 0) ev.push({ ...base, type: "Refund", at: when, creditNote: base.invoiceNumber, quick: /cancel/i.test(type) });
  }
  return ev;
}

function flipkartEvents(files) {
  const { rows, names, unknown } = flipkartSheet(files);
  if (!names.length) throw new Error(`No Flipkart Orders report found${unknown.length ? ` — not recognised: ${unknown.join(", ")}` : ""}. Download it from Flipkart Seller Hub → Reports → Orders.`);
  const ev = [];
  for (const r of rows) {
    const itemId = String(r.order_item_id || "").trim();
    const orderId = String(r.order_id || "").trim();
    if (!itemId || !orderId) continue;
    const status = String(r.order_item_status || "").toLowerCase();
    const type = String(r.fulfilment_type || "").trim();
    const base = { orderId, key: `FK:${itemId}`, sid: `FK:${itemId}`, sku: String(r.sku || "").trim(), quantity: Math.abs(Number(r.quantity)) || 1, name: String(r.product_title || "").replace(/\s+/g, " ").trim().slice(0, 200), channel: type, warehouse: String(r.fulfilment_source || "").trim().slice(0, 60), invoiceNumber: "" };
    const shippedAt = fkDate(r.dispatched_date) || (/self/i.test(type) ? fkDate(r.order_ready_for_dispatch_on_date) : null);
    const dispatched = !!shippedAt || /ship|deliver|return|rto|in_transit|transit/.test(status);
    if (/^\s*fbf\s*$/i.test(type) || /fulfil+ed by flipkart/i.test(type)) {
      ev.push({ ...base, type: "Shipment", skip: ["marketWarehouse", "Flipkart (FBF)"] });
      continue;
    }
    if (!dispatched) {
      if (/cancel/.test(status)) ev.push({ ...base, type: "Cancel", at: fkDate(r.order_cancellation_date) || new Date() });
      continue; // not dispatched yet: counted when it is
    }
    const when = shippedAt || fkDate(r.order_ready_for_dispatch_on_date) || fkDate(r.order_approval_date) || fkDate(r.order_date) || new Date();
    ev.push({ ...base, type: "Shipment", shippedAt: when, action: /self/i.test(type) ? "self-ship" : "Flipkart pickup" });
    const back = fkDate(r.order_return_approval_date) || (/cancel/.test(status) ? fkDate(r.order_cancellation_date) : null) || (/return|rto/.test(status) && String(r.return_id || "").trim() ? new Date() : null);
    if (back) ev.push({ ...base, type: "Refund", at: back, creditNote: String(r.return_id || "").trim() });
  }
  return { names, unknown, events: ev };
}

/* ---------------- preview ---------------- */
async function preview(org, files, { ownWarehouses, source = "amazon" } = {}) {
  sweep();
  if (!LABEL[source]) throw new Error("Unknown marketplace");
  const o = await Organization.findById(org, { gstin: 1 }).lean();
  let gstin = "";
  if (source === "amazon") {
    if (!o?.gstin) throw new Error("Add this company's GSTIN in Settings first: Amazon rows are matched by seller GSTIN");
    gstin = o.gstin.toUpperCase();
  }
  const own = ownList(ownWarehouses);
  // Flipkart: the Sales Report (invoices made too) or the Orders report (stock only).
  let fkSales = null;
  if (source === "flipkart") {
    const fu = require("./import/flipkart").unpack(files);
    if (fu.sales.length) {
      if (!o?.gstin) throw new Error("Add this company's GSTIN in Settings first: Flipkart rows are matched by seller GSTIN");
      gstin = o.gstin.toUpperCase();
      fkSales = { names: fu.names, unknown: fu.unknown, events: flipkartSalesEvents(fu, gstin) };
    }
  }
  const u = source === "amazon" ? amazonEvents(files, { gstin, own }) : fkSales || flipkartEvents(files);
  const match = matcher(await Item.find({ organization: org }, { sku: 1, amazonSkus: 1, flipkartSkus: 1, name: 1, trackInventory: 1, seller: 1 }).lean());
  const events = u.events;
  const orderIds = [...new Set(events.map((e) => e.orderId).filter(Boolean))];
  const existing = await Line.find({ organization: org, source, orderId: { $in: orderIds } }).lean();
  // Orders already in OrdexaGo's order list (marketplace API): their stock moves there, not here.
  const ShopifyOrder = require("../models/ShopifyOrder");
  const inApp = new Set((await ShopifyOrder.find({ shopifyId: { $in: orderIds.map((x) => `${source}:${x}`) } }, { shopifyId: 1 }).lean()).map((x) => x.shopifyId.slice(source.length + 1)));
  // Flipkart orders invoiced when they left (Flipkart connection): their stock went out on that invoice.
  if (source === "flipkart") for (const k of (await require("./import/amazonImport").flipkartApiOrders(org, orderIds)).keys()) inApp.add(k);
  const byKey = new Map(existing.map((l) => [l.key, { ...l, id: String(l._id) }]));
  const skipped = { otherGstin: {}, marketWarehouse: {}, already: 0, cancelNotCounted: 0, refundNotCounted: 0, refundAlready: 0, other: 0 };
  const unmatched = new Map();
  const outs = [];
  const retries = [];
  const backs = [];
  const awaits = [];
  const olderReturns = [];
  const order = { Shipment: 0, FreeReplacement: 0, Cancel: 1, Refund: 2 };
  events.sort((a, b) => (order[a.type] ?? 3) - (order[b.type] ?? 3));
  for (const e of events) {
    const { type, orderId } = e;
    if (e.skip) {
      skipped[e.skip[0]][e.skip[1]] = (skipped[e.skip[0]][e.skip[1]] || 0) + 1;
      continue;
    }
    if (!orderId) {
      skipped.other++;
      continue;
    }
    if (inApp.has(orderId)) {
      skipped.inOrders = (skipped.inOrders || 0) + 1;
      continue;
    }
    if (type === "Shipment" || type === "FreeReplacement") {
      const it = match(e.sku);
      const stockItem = it && it.trackInventory && !it.seller ? it : null;
      const ex = byKey.get(e.key);
      if (ex) {
        if (["no_item", "failed"].includes(ex.state) && stockItem && !ex.refund?.at) retries.push({ id: ex.id, item: String(stockItem._id), name: stockItem.name, quantity: ex.quantity, shippedAt: ex.shippedAt, orderId });
        else skipped.already++;
        continue;
      }
      if (!stockItem) {
        const k = e.sku || "(no SKU)";
        const u0 = unmatched.get(k) || { lines: 0, name: e.name, why: !it ? "no product has this SKU" : it.seller ? `${it.name} is a seller's product` : `${it.name} doesn't track stock`, item: it ? String(it._id) : "" };
        u0.lines++;
        unmatched.set(k, u0);
      }
      const line = {
        key: e.key,
        orderId,
        type,
        sku: e.sku,
        item: stockItem ? String(stockItem._id) : "",
        name: stockItem?.name || e.name,
        quantity: e.quantity,
        channel: e.channel,
        warehouse: e.warehouse,
        invoiceNumber: e.invoiceNumber,
        shippedAt: e.shippedAt || new Date(),
        state: stockItem ? "out" : "no_item",
        action: e.action,
      };
      outs.push(line);
      byKey.set(e.key, { ...line, id: "", planned: true });
      continue;
    }
    if (type === "Cancel" || type === "Refund") {
      // the counted line(s) of this order: same order line, else same SKU
      const cands = [...byKey.values()].filter((l) => l.orderId === orderId && l.type === "Shipment");
      let ls = cands.filter((l) => e.sid && l.key === e.sid);
      if (!ls.length) ls = cands.filter((l) => squash(l.sku) === squash(e.sku));
      if (type === "Refund" && !ls.length && source === "amazon") ls = cands;
      if (!ls.length) {
        if (type === "Cancel") skipped.cancelNotCounted++;
        else {
          // A return of an order shipped before the daily uploads (its stock went out on the month-end invoice):
          // the same rule — the stock comes back when the parcel is scanned (its credit note stays money-only).
          const it = match(e.sku);
          const key = `R:${e.creditNote || e.sid || orderId}:${squash(e.sku)}`;
          if (it && it.trackInventory && !it.seller && !byKey.has(key)) {
            const line = { key, orderId, type: "Shipment", sku: e.sku, item: String(it._id), name: it.name, quantity: e.quantity, channel: e.channel || "", warehouse: "", invoiceNumber: "", shippedAt: null, refundAt: e.at || new Date(), creditNote: e.creditNote || "" };
            olderReturns.push(line);
            byKey.set(key, { ...line, state: "awaiting_scan", refund: { at: line.refundAt } });
          } else skipped.refundNotCounted++;
        }
        continue;
      }
      const at = e.at || new Date();
      for (const l of ls) {
        if (l.state === "back" || l.state === "awaiting_scan" || l.refund?.at) {
          skipped.refundAlready++;
          continue;
        }
        const quick = type === "Cancel" || e.quick || (l.shippedAt && at - new Date(l.shippedAt) <= QUICK_HOURS * 3600000);
        const op = { key: l.key, id: l.id, orderId, sku: l.sku, name: l.name, item: l.item ? String(l.item) : "", quantity: l.quantity, at, creditNote: e.creditNote || "", how: type === "Cancel" ? "cancel" : "quick", counted: l.state === "out" };
        if (quick) backs.push(op);
        else awaits.push(op);
        l.state = quick ? "back" : "awaiting_scan";
        l.refund = { at };
      }
      continue;
    }
    skipped.other++;
  }
  // Amazon: the day's sales invoices and credit notes too (the stock goes out on the invoice, not an adjustment).
  let imp = null;
  if (source === "amazon" || fkSales) {
    const ip = await require("./import/amazonImport").preview(org, files, source);
    imp = { planId: ip.planId, toCreate: ip.toCreate, already: ip.alreadyImported, fromOrders: ip.fromOrders, conflicts: ip.conflicts, invoices: ip.b2cInvoices.count + ip.b2bInvoices.count, creditNotes: ip.creditNotes.count, newBuyers: ip.newBuyers, month: ip.month };
  }
  const id = crypto.randomUUID();
  plans.set(id, { org: String(org), source, at: Date.now(), outs, retries, backs, awaits, olderReturns, files: u.names, importPlan: imp?.planId || "" });
  const qty = (xs) => xs.reduce((t, x) => t + (x.item ? x.quantity : 0), 0);
  return {
    planId: id,
    source,
    invoices: imp,
    gstin,
    ownWarehouses: own,
    files: u.names,
    unknownFiles: u.unknown,
    stockOut: { lines: outs.filter((x) => x.item).length + retries.length, quantity: qty(outs) + qty(retries) },
    noProduct: outs.filter((x) => !x.item).length,
    backNow: { lines: backs.filter((x) => x.item).length, quantity: qty(backs.filter((x) => x.counted || outs.some((o) => o.key === x.key))) },
    waitForScan: { lines: awaits.length + olderReturns.length, orders: [...new Set([...awaits, ...olderReturns].map((x) => x.orderId))] },
    skipped,
    unmatchedSkus: [...unmatched.entries()].map(([sku, u0]) => ({ sku, ...u0 })),
    lines: [
      ...outs.map((x) => ({ orderId: x.orderId, sku: x.sku, name: x.name, quantity: x.quantity, action: x.item ? `Stock out (${x.type === "FreeReplacement" ? "free replacement" : x.action || "shipped"})` : "SKU not linked to a stock product — nothing taken out" })),
      ...retries.map((x) => ({ orderId: x.orderId, sku: "", name: x.name, quantity: x.quantity, action: "Stock out (SKU now linked)" })),
      ...backs.map((x) => ({ orderId: x.orderId, sku: x.sku, name: x.name, quantity: x.quantity, action: x.how === "cancel" ? "Cancelled — stock back now" : "Cancelled / returned within 24 h — stock back now" })),
      ...awaits.map((x) => ({ orderId: x.orderId, sku: x.sku, name: x.name, quantity: x.quantity, action: "Return — stock back when the parcel is scanned" })),
      ...olderReturns.map((x) => ({ orderId: x.orderId, sku: x.sku, name: x.name, quantity: x.quantity, action: "Return of an earlier order — stock back when the parcel is scanned" })),
    ],
  };
}

/* ---------------- apply ---------------- */
async function adjust(ctx, date, reason, reference, lines) {
  const { call } = require("./import/commit");
  const per = new Map();
  for (const l of lines) per.set(String(l.item), (per.get(String(l.item)) || 0) + l.quantity);
  return call(require("../routes/inventoryAdjustments"), "POST", "/", ctx, {
    mode: "quantity",
    date,
    reason,
    account: "cogs",
    status: "adjusted",
    reference: reference.slice(0, 200),
    lines: [...per.entries()].filter(([, q]) => q).map(([item, q]) => ({ item, quantityAdjusted: q })),
  });
}
const byDay = (xs, f) => {
  const m = new Map();
  for (const x of xs) {
    const d = istDay(f(x));
    if (!m.has(d)) m.set(d, []);
    m.get(d).push(x);
  }
  return m;
};
const fmtDay = (d) => new Date(`${d}T00:00:00Z`).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" });

async function apply(ctx, planId, source = "") {
  const p = plans.get(planId);
  if (!p || p.org !== String(ctx.org) || (source && p.source !== source)) throw new Error("This upload has expired — upload the file again");
  plans.delete(planId);
  const by = ctx.user?.name || "";
  const upload = planId;
  const L = LABEL[p.source];
  // Amazon: sales invoices / credit notes are made from the same file; the invoice takes the stock out.
  const invoiceMode = !!p.importPlan;
  const res = { out: 0, back: 0, waiting: 0, noProduct: 0, adjustments: [], errors: [], invoices: 0, creditNotes: 0, outByInvoice: 0, backByCreditNote: 0 };
  // 1. new lines (claimed by the unique key, so a second upload of the same file counts nothing)
  const fresh = [];
  const retried = [];
  for (const l of p.outs) {
    try {
      const doc = await Line.create({ ...l, item: l.item || undefined, organization: ctx.org, source: p.source, upload, state: l.item ? "pending" : "no_item" });
      if (l.item) fresh.push({ ...l, id: String(doc._id) });
      else res.noProduct++;
    } catch (e) {
      if (e.code !== 11000) res.errors.push(`${l.orderId}: ${e.message}`);
    }
  }
  for (const r of p.retries) {
    const c = await Line.updateOne({ _id: r.id, state: { $in: ["no_item", "failed"] } }, { $set: { state: "pending", item: r.item, name: r.name } });
    if (c.modifiedCount) retried.push(r);
  }
  // 2. refunds / cancels on counted lines (claimed now, so nothing comes back twice)
  const keys = [...p.backs, ...p.awaits].map((x) => x.key);
  const saved = new Map((await Line.find({ organization: ctx.org, source: p.source, key: { $in: keys } }).lean()).map((l) => [l.key, l]));
  const claimed = [];
  for (const b of p.backs) {
    const l = saved.get(b.key);
    if (!l) continue;
    if (["out", "pending"].includes(l.state)) {
      const c = await Line.updateOne({ _id: l._id, state: l.state }, { $set: { state: "back", refund: { at: b.at, creditNote: b.creditNote }, back: { how: b.how, at: new Date(), by } } });
      if (c.modifiedCount) claimed.push({ ...b, id: String(l._id), item: String(l.item), quantity: l.quantity, sku: l.sku, was: l.state, viaCn: invoiceMode && b.how === "quick" && !!b.creditNote });
    } else if (["no_item", "failed"].includes(l.state)) await Line.updateOne({ _id: l._id }, { $set: { refund: { at: b.at, creditNote: b.creditNote }, state: "closed" } });
  }
  for (const w of p.awaits) {
    const l = saved.get(w.key);
    if (!l) continue;
    const c = await Line.updateOne({ _id: l._id, state: { $in: ["out", "pending"] } }, { $set: { state: "awaiting_scan", refund: { at: w.at, creditNote: w.creditNote } } });
    if (c.modifiedCount) res.waiting++;
    else if (["no_item", "failed"].includes(l.state)) await Line.updateOne({ _id: l._id }, { $set: { refund: { at: w.at, creditNote: w.creditNote }, state: "closed" } });
  }
  for (const r of p.olderReturns || []) {
    try {
      await Line.create({ key: r.key, orderId: r.orderId, type: "Shipment", sku: r.sku, item: r.item, name: r.name, quantity: r.quantity, channel: r.channel, organization: ctx.org, source: p.source, upload, state: "awaiting_scan", out: { number: "before daily uploads" }, refund: { at: r.refundAt, creditNote: r.creditNote } });
      res.waiting++;
    } catch (e) {
      if (e.code !== 11000) res.errors.push(`${r.orderId}: ${e.message}`);
    }
  }
  // Already scanned at Scan Returns before the refund came in: back now.
  try {
    const waiting = await Line.find({ organization: ctx.org, source: p.source, state: "awaiting_scan", orderId: { $in: [...new Set([...(p.olderReturns || []), ...p.awaits].map((x) => x.orderId))] } }, { orderId: 1 }).lean();
    const done = await backIfScanned(ctx.org, waiting, ctx.user);
    if (done.length) {
      res.back += done.length;
      res.waiting = Math.max(0, res.waiting - done.length);
      res.adjustments.push(...new Set(done.map((x) => x.adjustment)));
    }
  } catch (e) {
    res.errors.push(`Returns already scanned: ${e.message}`);
  }
  // 3. Amazon: the invoices and credit notes. Invoices carry the product for the lines counted now; credit notes
  // carry it only when the stock comes back now (refund within 24 h). Free replacements have no invoice.
  let made = { invoice: new Set(), creditNote: new Set() };
  let failed = new Set();
  if (invoiceMode) {
    const invoiceCarry = new Set(fresh.filter((x) => x.type !== "FreeReplacement").map((x) => lineKey(x.orderId, x.sku)));
    const cnCarry = new Set(claimed.filter((x) => x.viaCn).map((x) => lineKey(x.orderId, x.sku)));
    try {
      const job = await require("./import/amazonImport").runNow(ctx, p.importPlan, { invoiceCarry, cnCarry });
      for (const m of job.made || []) made[m.kind].add(m.number);
      failed = new Set(job.errors.map((e) => e.number));
      res.invoices = job.created.invoices;
      res.creditNotes = job.created.creditNotes;
      res.irnFilled = job.irnFilled || 0;
      for (const e of job.errors) res.errors.push(`${e.number ? `${e.number}: ` : ""}${e.message}`);
      for (const w of job.warnings) res.errors.push(`${w.number}: ${w.message}`);
    } catch (e) {
      res.errors.push(`Invoices: ${e.message}`);
      failed = new Set([...fresh.map((x) => x.invoiceNumber), ...claimed.map((x) => x.creditNote)]);
    }
  }
  // 4. stock out: on the invoice where one was made now; else an adjustment (no invoice now: free replacement, an
  // invoice that already existed, Flipkart). A failed invoice leaves the line to be tried again on the next upload.
  const adjOut = [...retried];
  for (const x of fresh) {
    if (invoiceMode && x.type !== "FreeReplacement" && made.invoice.has(x.invoiceNumber)) {
      await Line.updateOne({ _id: x.id }, { $set: { out: { number: x.invoiceNumber, at: new Date(), by, invoice: true } } });
      await Line.updateOne({ _id: x.id, state: "pending" }, { $set: { state: "out" } });
      res.outByInvoice++;
      res.out++;
    } else if (invoiceMode && x.type !== "FreeReplacement" && failed.has(x.invoiceNumber)) {
      await Line.updateOne({ _id: x.id }, { $set: { state: "failed" } });
    } else adjOut.push(x);
  }
  for (const [day, ls] of byDay(adjOut, (x) => x.shippedAt)) {
    const ids = ls.map((x) => x.id);
    const invs = [...new Set(ls.map((x) => x.invoiceNumber).filter(Boolean))];
    try {
      const fr = ls.every((x) => x.type === "FreeReplacement");
      const adj = await adjust(ctx, day, fr ? `${L} free replacements` : `${L} orders`, `${L} ${fr ? "free replacements" : "orders"} shipped ${fmtDay(day)} (${new Set(ls.map((x) => x.orderId)).size})${invs.length ? ` · ${invs.join(", ")}` : ""}`, ls.map((x) => ({ item: x.item, quantity: -x.quantity })));
      await Line.updateMany({ _id: { $in: ids } }, { $set: { out: { adjustment: adj._id, number: adj.number, at: new Date(), by } } });
      await Line.updateMany({ _id: { $in: ids }, state: "pending" }, { $set: { state: "out" } });
      res.out += ls.length;
      res.adjustments.push(adj.number);
    } catch (e) {
      await Line.updateMany({ _id: { $in: ids } }, { $set: { state: "failed" } });
      res.errors.push(`Stock out for ${fmtDay(day)}: ${e.message}`);
    }
  }
  // 5. stock back now: on the credit note where one was made now; else an adjustment
  const adjBack = [];
  for (const x of claimed) {
    if (x.viaCn && made.creditNote.has(x.creditNote)) {
      await Line.updateOne({ _id: x.id }, { $set: { "back.number": x.creditNote, "back.creditNote": true } });
      res.backByCreditNote++;
      res.back++;
    } else if (x.viaCn && failed.has(x.creditNote)) {
      await Line.updateOne({ _id: x.id }, { $set: { state: x.was === "pending" ? "out" : x.was }, $unset: { back: 1, refund: 1 } });
    } else adjBack.push(x);
  }
  for (const [day, ls] of byDay(adjBack, (x) => x.at)) {
    try {
      const cns = [...new Set(ls.map((x) => x.creditNote).filter(Boolean))];
      const adj = await adjust(ctx, day, "Sales return", `${L} ${ls.some((x) => x.how === "cancel") ? "cancelled / " : ""}refunded within 24 h (${[...new Set(ls.map((x) => x.orderId))].join(", ")})${cns.length ? ` · ${cns.join(", ")}` : ""}`.slice(0, 200), ls.map((x) => ({ item: x.item, quantity: x.quantity })));
      await Line.updateMany({ _id: { $in: ls.map((x) => x.id) } }, { $set: { "back.adjustment": adj._id, "back.number": adj.number } });
      res.back += ls.length;
      res.adjustments.push(adj.number);
    } catch (e) {
      await Line.updateMany({ _id: { $in: ls.map((x) => x.id) } }, { $set: { state: "out" }, $unset: { back: 1 } });
      res.errors.push(`Stock back for ${fmtDay(day)}: ${e.message}`);
    }
  }
  return res;
}

/* ---------------- linking a marketplace SKU to a product ---------------- */
const SKU_FIELD = { amazon: "amazonSkus", flipkart: "flipkartSkus" };
async function items(org) {
  return (await Item.find({ organization: org }, { name: 1, sku: 1, trackInventory: 1, seller: 1, amazonSkus: 1, flipkartSkus: 1, active: 1 }).lean())
    .filter((i) => i.active !== false && !i.seller)
    .map((i) => ({ _id: i._id, name: i.name, sku: i.sku || "", tracked: !!i.trackInventory, amazonSkus: i.amazonSkus || [], flipkartSkus: i.flipkartSkus || [] }));
}
// The marketplace SKU now means this item (taken off any other item first). Turns stock tracking on if asked.
async function link(org, source, sku, itemId, { track = false } = {}) {
  const f = SKU_FIELD[source];
  const s0 = String(sku || "").trim();
  if (!f || !s0) throw new Error("Nothing to link");
  const item = await Item.findOne({ _id: itemId, organization: org });
  if (!item) throw new Error("Product not found");
  const same = (x) => squash(x) === squash(s0);
  for (const h of (await Item.find({ organization: org, [f]: { $exists: true, $ne: [] } }, { [f]: 1 }).lean()).filter((i) => String(i._id) !== String(item._id) && (i[f] || []).some(same)))
    await Item.updateOne({ _id: h._id, organization: org }, { $set: { [f]: h[f].filter((x) => !same(x)) } });
  if (!same(item.sku || "")) item[f] = [...(item[f] || []).filter((x) => !same(x)), s0];
  if (track && !item.trackInventory) item.trackInventory = true;
  await item.save();
  return { item: { _id: item._id, name: item.name, sku: item.sku, tracked: !!item.trackInventory } };
}

/* ---------------- return parcel ---------------- */
// Put the stock back for the counted lines of an order (scan or "Received"). Returns the lines put back.
async function putBack(orgs, filter, { how, code = "", user } = {}) {
  const lines = await Line.find({ organization: { $in: orgs }, source: { $in: Object.keys(ALL) }, state: { $in: ["out", "awaiting_scan"] }, ...filter }).lean();
  const done = [];
  const byOrg = new Map();
  for (const l of lines) {
    const c = await Line.updateOne({ _id: l._id, state: l.state }, { $set: { state: "back", back: { how, code, at: new Date(), by: user?.name || "" } } });
    if (!c.modifiedCount) continue;
    const k = String(l.organization);
    if (!byOrg.has(k)) byOrg.set(k, []);
    byOrg.get(k).push({ ...l, was: l.state });
  }
  for (const [org, ls] of byOrg) {
    try {
      const adj = await adjust({ org, user }, istDay(new Date()), "Sales return", `${ALL[ls[0].source] || "Marketplace"} return received ${[...new Set(ls.map((x) => x.orderId))].join(", ")} — ${how === "scan" ? "parcel scanned" : "marked received"}${ls.some((x) => x.refund?.creditNote) ? ` · credit note ${[...new Set(ls.map((x) => x.refund?.creditNote).filter(Boolean))].join(", ")}` : ""}`.slice(0, 200), ls.map((x) => ({ item: x.item, quantity: x.quantity })));
      await Line.updateMany({ _id: { $in: ls.map((x) => x._id) } }, { $set: { "back.adjustment": adj._id, "back.number": adj.number } });
      done.push(...ls.map((x) => ({ orderId: x.orderId, name: x.name, quantity: x.quantity, adjustment: adj.number, item: String(x.item), org: String(org) })));
    } catch (e) {
      for (const x of ls) await Line.updateOne({ _id: x._id }, { $set: { state: x.was }, $unset: { back: 1 } });
      throw e;
    }
  }
  return done;
}

// The return scan of a marketplace parcel: an Amazon order ID among the codes → its stock back (once).
async function backOnScan(orgs, codes, user) {
  const ids = orderIdsIn(codes);
  if (!ids.length) return null;
  const lines = await Line.find({ organization: { $in: orgs }, source: { $in: Object.keys(ALL) }, orderId: { $in: ids } }, { state: 1, orderId: 1, source: 1, item: 1 }).lean();
  if (!lines.length) return null;
  const done = await putBack(orgs, { orderId: { $in: ids } }, { how: "scan", code: ids[0], user });
  return { orderIds: ids, source: lines[0].source, label: ALL[lines[0].source] || "Marketplace", noItem: lines.every((l) => !l.item), done, already: !done.length && lines.some((l) => l.state === "back") };
}

// A marketplace return OrdexaGo knows nothing about (scanned at Scan Returns): staff say which products came back,
// and the stock goes back once — recorded against the order ID, so the daily upload and the month-end import of
// that order's refund don't put it back again.
async function manualBack(org, { source, orderId, code = "", lines, user }) {
  const src = ALL[source] ? source : "other";
  const oid = String(orderId || "").trim().toUpperCase().replace(/^(\d{3}-\d{7}-\d{7})$/i, "$1");
  if (!oid) throw new Error("Enter the order ID from the parcel's label");
  const have = await Line.find({ organization: org, orderId: oid }, { state: 1, name: 1, quantity: 1, back: 1 }).lean();
  // Already back (refunded within a day of shipping, an earlier scan, or entered before): nothing more to do — the
  // scan is done, not an error.
  const back = have.filter((l) => l.state === "back");
  if (back.length && !have.some((l) => ["out", "awaiting_scan"].includes(l.state))) return { done: [], via: "already", already: back.map((l) => ({ name: l.name, quantity: l.quantity, at: l.back?.at || null, how: l.back?.how || "", number: l.back?.number || "", by: l.back?.by || "" })) };
  if (have.some((l) => ["out", "awaiting_scan"].includes(l.state))) {
    const done = await putBack([org], { orderId: oid }, { how: "scan", code, user });
    if (done.length) return { done, via: "known" };
  }
  const its = await Item.find({ organization: org, _id: { $in: lines.map((l) => l.item) } }, { name: 1, sku: 1, trackInventory: 1 }).lean();
  const ok = [];
  for (const l of lines) {
    const it = its.find((x) => String(x._id) === String(l.item));
    if (!it) throw new Error("A product wasn't found");
    if (!it.trackInventory) throw new Error(`${it.name} doesn't track stock`);
    const q = Math.max(1, Math.round(Number(l.quantity) || 1));
    const doc = await Line.create({ organization: org, source: src, key: `M:${oid}:${it._id}`, orderId: oid, type: "Shipment", sku: it.sku || "", item: it._id, name: it.name, quantity: q, state: "back", out: { number: "not in OrdexaGo" }, back: { how: "manual", code, at: new Date(), by: user?.name || "" } }).catch((e) => {
      if (e.code === 11000) throw new Error(`${it.name} for ${oid} is already back`);
      throw e;
    });
    ok.push({ id: doc._id, item: String(it._id), name: it.name, quantity: q });
  }
  try {
    const adj = await adjust({ org, user }, istDay(new Date()), "Sales return", `${ALL[src]} return received ${oid} — scanned, products entered by ${user?.name || "staff"}${code && code !== oid ? ` · ${code}` : ""}`.slice(0, 200), ok.map((x) => ({ item: x.item, quantity: x.quantity })));
    await Line.updateMany({ _id: { $in: ok.map((x) => x.id) } }, { $set: { "back.adjustment": adj._id, "back.number": adj.number } });
    return { done: ok.map((x) => ({ orderId: oid, name: x.name, quantity: x.quantity, adjustment: adj.number, item: String(x.item), org: String(org) })), via: "entered" };
  } catch (e) {
    await Line.updateMany({ _id: { $in: ok.map((x) => x.id) } }, { $set: { state: "failed" } });
    throw e;
  }
}

// Lines now waiting for their parcel whose order ID was already scanned at Scan Returns: stock back now, once.
async function backIfScanned(org, lines, user) {
  const ids = [...new Set(lines.map((l) => l.orderId))];
  if (!ids.length) return [];
  const ShopifyStore = require("../models/ShopifyStore");
  const stores = await ShopifyStore.find({ $or: [{ organization: org }, { sharedWith: org }] }, { organization: 1 }).lean().catch(() => []);
  const orgs = [String(org), ...stores.map((x) => String(x.organization))];
  const scans = await require("../models/ReturnScan").find({ organization: { $in: orgs }, code: { $in: [...ids, ...ids.map((x) => x.replace(/-/g, ""))] } }, { code: 1, at: 1 }).lean();
  const seen = new Set(scans.map((x) => String(x.code).replace(/-/g, "")));
  const hit = ids.filter((x) => seen.has(x.replace(/-/g, "")));
  return hit.length ? putBack([org], { orderId: { $in: hit }, state: "awaiting_scan" }, { how: "scan", code: "scanned earlier", user }) : [];
}

async function receive(org, id, user, source = "") {
  const done = await putBack([org], { _id: id, ...(source ? { source } : {}) }, { how: "manual", user });
  if (!done.length) throw new Error("This line's stock is already back (or wasn't taken out)");
  return done;
}

async function list(org, { state = "awaiting_scan", q = "", source = "amazon" } = {}) {
  const f = { organization: org, source };
  if (state && state !== "all") f.state = state;
  const want = String(q || "").trim().toUpperCase();
  const rows = (await Line.find(f).sort({ shippedAt: -1 }).limit(want ? 3000 : 500).lean()).filter((l) => !want || l.orderId.includes(want) || l.sku.toUpperCase().includes(want) || l.name.toUpperCase().includes(want));
  const counts = {};
  for (const c of await Line.find({ organization: org, source }, { state: 1 }).lean()) counts[c.state] = (counts[c.state] || 0) + 1;
  return { counts, rows: rows.slice(0, 500) };
}

// Order lines whose stock the daily upload handles ("orderId|sku"): the month-end import makes them money-only.
const lineKey = (orderId, sku) => `${String(orderId || "").trim()}|${squash(sku)}`;
async function handledLines(org, orderIds, source = "amazon") {
  const ids = [...new Set(orderIds.filter(Boolean))];
  if (!ids.length) return new Set();
  const ls = await Line.find({ organization: org, source, orderId: { $in: ids }, state: { $in: ["out", "awaiting_scan", "back", "pending", "qc"] } }, { orderId: 1, sku: 1, key: 1 }).lean();
  const keys = new Set(ls.map((l) => lineKey(l.orderId, l.sku)));
  // Returns put back by hand at Scan Returns hold OrdexaGo's product, not the marketplace SKU: the whole order counts.
  const orders = new Set(ls.filter((l) => String(l.key).startsWith("M:")).map((l) => l.orderId));
  return { has: (k) => keys.has(k) || orders.has(String(k).split("|")[0]), size: keys.size };
}

module.exports = { LABEL, ALL, manualBack, backIfScanned, items, link, preview, apply, backOnScan, receive, list, handledLines, lineKey, dateOf, matcher, orderIdsIn, QUICK_HOURS };
