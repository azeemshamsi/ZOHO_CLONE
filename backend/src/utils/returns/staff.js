/**
 * Staff work on returns (R2): the list with stage counts and search, editing a return (money worked out again and
 * logged), reopening and cancelling with a reason, returns made by staff, the return slip, and the free
 * replacement order with its zero-value delivery challan.
 *
 * Replacement order rules (India, 4 Dec 2026):
 *   - a Shopify order made from a draft at 100 % discount, tagged "replacement" and "replacement-of-<order no.>",
 *     marked paid: never COD, collects nothing;
 *   - shown in OrdexaGo as "#<original>-R1" (Shopify gives it its own number; the label is ours);
 *   - never invoiced (it isn't a sale), so it stays out of sales reports; flagged so store credit and marketing
 *     (M2 / M5) leave it out; no credit note is made for the original sale (see shopify/returns finishReturn);
 *   - booked as a zero-value delivery challan when the policy's replacementPosting is "challan" (the default),
 *     nothing when "none" — the accountant's decision is a setting.
 * Nothing here moves money.
 */
const mongoose = require("mongoose");
const { AppReturn, AppChallan } = require("../../models/Integration_App");
const ShopifyOrder = require("../../models/ShopifyOrder");
const E = require("./engine");
const S = require("./service");

const err = S.err;
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const EDITABLE = ["requested", "accepted", "pickup_scheduled"];
// Stage groups shown as tabs (each tab = one or more stages).
const TABS = {
  requested: ["requested"],
  accepted: ["accepted"],
  pickup_scheduled: ["pickup_scheduled"],
  in_transit: ["picked_up", "in_transit", "rto_in_transit"],
  received: ["received", "qc_completed"],
  refund_waiting: ["refund_waiting"],
  refund_pending: ["refund_pending"],
  completed: ["refunded", "completed"],
  rejected: ["rejected"],
  cancelled: ["cancelled"],
};

/* ---------------- list ---------------- */
async function list(org, { tab = "requested", q = "", type = "", source = "", limit = 300 } = {}) {
  const base = { organization: org };
  if (type) base.type = type;
  if (source) base.source = source;
  const s = String(q || "").trim();
  // Searched here, not in the database (the live database doesn't run regular expressions): the newest returns
  // of the company with their orders' customer name and AWB.
  let all = await AppReturn.find(base).sort({ createdAt: -1 }).limit(s ? 5000 : 20000).lean();
  if (s) {
    const needle = s.replace(/^#/, "").toLowerCase();
    const digits = s.replace(/\D/g, "");
    const orders = new Map((await ShopifyOrder.find({ _id: { $in: [...new Set(all.filter((r) => r.order).map((r) => String(r.order)))] } }, { "customer.name": 1, "shipment.awb": 1, name: 1 }).lean()).map((o) => [String(o._id), o]));
    all = all.filter((r) => {
      const o = orders.get(String(r.order)) || {};
      return (
        String(r.number || "").toLowerCase().includes(needle) ||
        String(r.orderName || "").toLowerCase().replace(/^#/, "").includes(needle) ||
        String(r.market?.orderId || "").toLowerCase() === needle ||
        String(r.market?.code || "").toLowerCase() === s.toLowerCase() ||
        String(r.pickup?.awb || "").toLowerCase() === s.toLowerCase() ||
        String(o.shipment?.awb || "").toLowerCase() === s.toLowerCase() ||
        String(o.customer?.name || "").toLowerCase().includes(needle) ||
        (digits.length >= 6 && String(r.phoneNorm || "").includes(digits.slice(-10)))
      );
    });
  }
  const counts = Object.fromEntries(Object.keys(TABS).map((t) => [t, 0]));
  counts.all = all.length;
  for (const r of all) {
    const t = Object.keys(TABS).find((k) => TABS[k].includes(E.stageOf(r)));
    if (t) counts[t] += 1;
  }
  // Received more than 24 hours ago and still waiting for the quality check: counted, flagged, and a tab of their own.
  const QC = require("./qc");
  const now = Date.now();
  const late = new Set(all.filter((r) => QC.qcOverdue(r, now)).map((r) => String(r._id)));
  counts.qc_overdue = late.size;
  const pick = tab === "qc_overdue" ? all.filter((r) => late.has(String(r._id))) : tab && tab !== "all" ? all.filter((r) => (TABS[tab] || []).includes(E.stageOf(r))) : all;
  const rows = pick.slice(0, Math.min(500, limit));
  return {
    list: rows.map((r) => ({ ...r, stage: E.stageOf(r), stageLabel: E.STAGES[E.stageOf(r)]?.label, ...(late.has(String(r._id)) ? { qcOverdue: true, receivedAt: QC.receivedAt(r) } : {}) })),
    counts,
    tabs: Object.keys(TABS),
    qcAlertHours: QC.QC_ALERT_HOURS,
  };
}

/* ---------------- find an order to make a return on ---------------- */
async function findOrder(org, ref) {
  const s = String(ref || "").trim();
  if (!s) return null;
  if (mongoose.isValidObjectId(s)) {
    const o = await ShopifyOrder.findOne({ _id: s, organization: org }).lean();
    if (o) return o;
  }
  const n = s.replace(/^#/, "");
  return ShopifyOrder.findOne({ organization: org, $or: [{ name: { $in: [`#${n}`, n] } }, { "shipment.awb": s }] }).lean();
}

// What staff may make on an order: every line with its reasons (open = inside the rules; closed ones need an
// exception note), plus the order summary.
async function offer(org, ref, policy) {
  const o = await findOrder(org, ref);
  if (!o) throw err(404, "order_not_found", "No order with that number or AWB");
  const el = await S.eligibility(o, policy, { staff: true });
  return {
    order: { id: o._id, name: o.name, status: o.status, total: o.total, paymentMode: o.paymentMode, deliveredAt: o.deliveredAt, customer: o.customer, replacement: o.replacement || null },
    eligibility: el,
    reasons: E.activeReasons(policy).map((x) => ({ code: x.code, label: x.label, types: x.types, refundMethods: x.refundMethods })),
  };
}

/* ---------------- staff-made return ---------------- */
async function staffCreate(org, { ref, type, reason, items, note = "", exchangeFor = "", exception = "", refundMethod = "", charges = 0 }, { by, policy }) {
  const order = await findOrder(org, ref);
  if (!order) throw err(404, "order_not_found", "No order with that number or AWB");
  if (!items?.length) throw err(400, "items_required", "Choose at least one item");
  const exc = String(exception || "").trim();
  if (refundMethod) checkMethod(policy, reason, refundMethod, exc);
  const r = await S.create({ org, order, policy, source: "staff", by, type, reason, items, note, exchangeFor, staff: true, exception: exc || null, stage: "accepted", method: type === "return" || type === "refund_only" ? refundMethod || policy.returns.refundDefault : "none" });
  if (charges || refundMethod) {
    r.money = E.refundFor({ type: r.type, items: r.items, order, reason: r.reason, method: r.money.method, charges, policy });
    r.markModified("money");
  }
  r.decision = { by, at: new Date(), note: "made by staff", refundMethod: ["return", "refund_only"].includes(type) ? r.money.method || "" : "none", refundAmount: r.money.refund, deductionPct: r.money.method === "bank" ? policy.returns.bankDeductionPct : 0, refundIssued: false };
  await r.save();
  await require("../integration/events")
    .returnEvent(r, "return.approved")
    .catch(() => {});
  return r;
}

function checkMethod(policy, reason, method, exception) {
  const rp = E.reasonPolicy(policy, reason);
  if (rp && method !== "none" && !rp.refundMethods.includes(method) && !exception) throw err(400, "method_not_allowed", `"${rp.label}" refunds by ${rp.refundMethods.join(" / ")} — add a note to make an exception`);
}

/* ---------------- edit ---------------- */
// Change type / reason / items / note / exchange / charges / refund method while the return is open (before
// pickup). Everything is checked again, the refund is worked out again, and the change is written in the history.
async function edit(r, body, { by, policy }) {
  const st = E.stageOf(r);
  if (!EDITABLE.includes(st)) throw err(409, "not_editable", `A return that is ${E.STAGES[st].label.toLowerCase()} can't be edited — reopen it first`);
  if (r.replacementOrder?.order) throw err(409, "not_editable", "The replacement order is already made — cancel it in Shopify and cancel this return instead");
  const order = await ShopifyOrder.findById(r.order).lean();
  const type = body.type || r.type;
  const reason = body.reason || r.reason;
  const exc = String(body.exception || r.exception?.note || "").trim();
  const items = body.items || r.items.map((i) => ({ line_id: i.lineId, quantity: i.quantity }));
  const v = await S.validate(order, policy, { type, reason, items, exchangeFor: body.exchangeFor ?? r.exchangeFor, staff: true, exception: exc || undefined, except: r._id, now: r.createdAt }); // windows as on the day it was asked
  const method = body.refundMethod || (["return", "refund_only"].includes(type) ? r.money?.method || r.decision?.refundMethod || policy.returns.refundDefault : "none");
  if (body.refundMethod) checkMethod(policy, reason, body.refundMethod, exc);
  const charges = body.charges ?? r.money?.charges ?? 0;
  const money = E.refundFor({ type, items: v.items, order, reason, method, charges, policy });
  const changes = [];
  const was = (a, b, label, fmt = (x) => x) => String(a ?? "") !== String(b ?? "") && changes.push(`${label} ${fmt(a) || "—"} → ${fmt(b) || "—"}`);
  was(r.type, type, "type");
  was(r.reason, reason, "reason");
  const itemsText = (l) => l.map((i) => `${i.quantity}×${i.sku}`).join(", ");
  was(itemsText(r.items), itemsText(v.items), "items");
  was(r.exchangeFor, body.exchangeFor ?? r.exchangeFor, "wants");
  was(r.note, body.note ?? r.note, "note");
  was(r.money?.refund, money.refund, "refund", (x) => (x === "" || x == null ? "" : `₹${x}`));
  was(r.money?.method, money.method, "method");
  if (!changes.length) return { r, changes };
  r.type = type;
  r.reason = reason;
  r.items = v.items;
  if (body.exchangeFor != null) r.exchangeFor = body.exchangeFor;
  if (body.note != null) r.note = body.note;
  if (exc && exc !== r.exception?.note) r.exception = { by, at: new Date(), note: exc };
  r.money = money;
  r.markModified("money");
  if (r.decision?.refundMethod || st !== "requested") {
    r.decision.refundMethod = ["return", "refund_only"].includes(type) ? money.method : "none";
    r.decision.refundAmount = money.refund;
    r.decision.deductionPct = money.method === "bank" ? policy.returns.bankDeductionPct : 0;
    r.markModified("decision");
  }
  r.history.push({ status: r.status, stage: st, at: new Date(), by, note: `edited: ${changes.join("; ")}${body.why ? ` — ${body.why}` : ""}` });
  await r.save();
  return { r, changes };
}

/* ---------------- replacement order ---------------- */
async function nextChallan(org) {
  const last = await AppChallan.findOne({ organization: org }, { number: 1 }).sort({ createdAt: -1 }).lean();
  let n = Number(String(last?.number || "").replace(/\D/g, "")) || 0;
  for (;;) {
    const number = `DC-${String(++n).padStart(5, "0")}`;
    if (!(await AppChallan.exists({ organization: org, number }))) return number;
  }
}

/**
 * Make the free replacement order for a replacement / exchange return.
 * lines: optional [{ sku, quantity }] — what goes out (an exchange's new size / colour); default = the items
 * coming back. On the test copy (sandbox) a made-up order goes through the real Shopify intake code; on live the
 * order is made in Shopify (draft → complete as paid) and pulled in.
 */
async function replacementOrder(r, { lines, by, user, policy }) {
  if (!["replacement", "exchange"].includes(r.type)) throw err(409, "not_replacement", "Only replacements and exchanges get a replacement order");
  const st = E.stageOf(r);
  if (["requested", "rejected", "cancelled"].includes(st)) throw err(409, "not_accepted", "Accept the request first");
  if (r.replacementOrder?.order) throw err(409, "already_made", `Replacement order ${r.replacementOrder.label} is already made`);
  const orig = await ShopifyOrder.findById(r.order).lean();
  if (!orig) throw err(404, "order_not_found", "The original order is gone");
  // what goes out
  let out = (r.items || []).map((i) => {
    const l = (orig.lines || []).find((x) => x.lineId === i.lineId) || {};
    return { sku: i.sku, title: i.title, quantity: i.quantity, variantId: l.variantId, price: i.unitPrice || E.unitPaid(l) || 1 };
  });
  if (lines?.length) out = lines.map((l) => ({ sku: String(l.sku).trim(), title: l.title || l.sku, quantity: Math.max(1, Number(l.quantity) || 1), variantId: l.variantId, price: Number(l.price) || 1 }));
  const label = `${orig.name}-R${1 + (await AppReturn.countDocuments({ order: orig._id, "replacementOrder.order": { $exists: true } }))}`;
  const origNo = String(orig.name || "").replace(/^#/, "");
  const tags = ["replacement", `replacement-of-${origNo}`, r.number];
  const note = `Free replacement for ${orig.name} (return ${r.number}). Nothing to collect — not COD.`;
  let doc;
  if (require("../../config/sandbox").on) {
    const { fakeOrder } = require("../integration/fakeShopify");
    const { normalise, upsert } = require("../shopify/sync");
    const last = await ShopifyOrder.findOne({ organization: orig.organization }).sort({ orderNumber: -1 }).lean();
    const number = Math.max(900000, (last?.orderNumber || 0) + 1);
    const raw = fakeOrder({
      number,
      phone: orig.customer?.phone || r.phoneNorm || "",
      name: orig.customer?.name || "Customer",
      lines: out.map((l) => ({ sku: l.sku, title: l.title, quantity: l.quantity, price: l.price, discount: r2(l.price * l.quantity) })),
      pay: "prepaid_cashfree",
      tags,
    });
    raw.tags = raw.tags.filter((t) => !["from-app", "mobile-app"].includes(t));
    raw.note = note;
    await upsert(orig.organization, normalise(raw));
    doc = await ShopifyOrder.findOne({ organization: orig.organization, shopifyId: raw.id });
  } else {
    const ShopifyStore = require("../../models/ShopifyStore");
    const store = await ShopifyStore.findOne({ organization: orig.organization });
    if (!store) throw err(409, "no_store", "No Shopify store is connected");
    const C = require("../shopify/createOrder");
    for (const l of out)
      if (!l.variantId) {
        const hit = (await C.searchProducts(store, l.sku)).find((v) => String(v.sku).toLowerCase() === l.sku.toLowerCase());
        if (!hit) throw err(400, "unknown_sku", `${l.sku} isn't an active product in Shopify`);
        l.variantId = hit.variantId;
      }
    const a = orig.shippingAddress || {};
    const res = await C.createOrder(
      store,
      {
        customer: { name: orig.customer?.name, email: orig.customer?.email, phone: orig.customer?.phone },
        address: { name: a.name || orig.customer?.name, company: a.company, address1: a.address1, address2: a.address2, city: a.city, state: a.state, zip: a.zip, phone: a.phone || orig.customer?.phone },
        lines: out.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
        discount: { type: "percent", value: 100, reason: `Replacement for ${orig.name}` },
        payment: "paid",
        tags,
        note,
      },
      { user }
    );
    if (!res.order?.id) throw err(502, "shopify_failed", "Shopify didn't return the new order — check Shopify → Orders before trying again");
    doc = await ShopifyOrder.findById(res.order.id);
  }
  doc.replacement = { of: orig._id, ofName: orig.name, returnId: r._id, returnNumber: r.number, label, noSale: true, noStoreCredit: true, noMarketing: true };
  doc.paymentMode = "prepaid";
  doc.codAmount = 0;
  doc.markModified("replacement");
  await doc.save();
  let challan = null;
  if ((policy.returns.replacementPosting || "challan") === "challan") {
    const a = orig.shippingAddress || {};
    challan = await AppChallan.create({
      organization: orig.organization,
      number: await nextChallan(orig.organization),
      order: doc._id,
      orderName: doc.name,
      originalOrder: orig._id,
      originalName: orig.name,
      return: r._id,
      returnNumber: r.number,
      customer: { name: orig.customer?.name || "", phone: orig.customer?.phone || "", address: [a.address1, a.address2, a.city, a.zip].filter(Boolean).join(", ") },
      lines: out.map((l) => ({ sku: l.sku, title: l.title, quantity: l.quantity, value: 0 })),
      total: 0,
      by,
    });
  }
  r.replacementOrder = { order: doc._id, name: doc.name, label, at: new Date(), by, ...(challan ? { challan: challan._id } : {}) };
  r.history.push({ status: r.status, stage: st, at: new Date(), by, note: `replacement order ${label} (${doc.name}) made — free, nothing to collect${challan ? `; delivery challan ${challan.number} (₹0)` : ""}` });
  await r.save();
  return { order: doc, challan, label };
}

// Cancelling a return that has a replacement order: its challan is cancelled (kept); the Shopify order is
// cancelled in Shopify by staff (said in the history).
// Once the replacement has shipped (or been delivered / come back) a plain cancel isn't allowed: the item is out.
// Before it ships, cancelling puts the replacement order on hold — packing, booking and shipping are refused until
// it is cancelled in Shopify (India, 5 Dec 2026).
const SHIPPED = ["shipped", "delivered", "rto", "return_created", "returned"];
async function cancel(r, { by, note }) {
  if (!String(note || "").trim()) throw err(400, "note_required", "Say why it is cancelled");
  let repl = null;
  if (r.replacementOrder?.order) {
    repl = await ShopifyOrder.findById(r.replacementOrder.order);
    if (repl && repl.status !== "cancelled" && (SHIPPED.includes(repl.status) || repl.awbScannedAt))
      throw err(409, "replacement_shipped", `Replacement ${r.replacementOrder.label} has already ${repl.status === "delivered" ? "been delivered" : "shipped"} — this return can't simply be cancelled`);
  }
  // a courier pickup still booked is cancelled with the courier first (refused if it's already picked up)
  if (E.stageOf(r) === "pickup_scheduled" && r.pickup?.awb) await require("./pickup").cancel(r, { by });
  await S.move(r, "cancelled", { by, note });
  if (repl && repl.status !== "cancelled") {
    repl.replacement = { ...(repl.replacement || {}), hold: { at: new Date(), by, reason: `return ${r.number} cancelled: ${note}` } };
    repl.markModified("replacement");
    await repl.save();
  }
  if (r.replacementOrder?.challan) await AppChallan.updateOne({ _id: r.replacementOrder.challan }, { $set: { status: "cancelled" } });
  if (r.replacementOrder?.order) {
    r.history.push({ status: r.status, stage: "cancelled", at: new Date(), by, note: `replacement order ${r.replacementOrder.label} (${r.replacementOrder.name}) is on hold — it can't be packed or shipped; cancel it in Shopify` });
    await r.save();
  }
  return r;
}

async function reopen(r, { by, note }) {
  const to = E.REOPEN[E.stageOf(r)];
  if (!to) throw err(409, "not_reopenable", "Only rejected, cancelled or completed returns can be reopened");
  return S.move(r, to, { by, note, reopen: true });
}

/* ---------------- slip (placeholder until R3's pickup slip) ---------------- */
function slip(r, order, res) {
  const path = require("path");
  const PDFDocument = require("pdfkit");
  const FONT = path.join(__dirname, "..", "..", "..", "assets", "fonts", "DejaVuSans.ttf");
  const BOLD = path.join(__dirname, "..", "..", "..", "assets", "fonts", "DejaVuSans-Bold.ttf");
  const doc = new PDFDocument({ size: "A6", margin: 18 });
  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", `inline; filename="${r.number}.pdf"`);
  doc.pipe(res);
  doc.font(BOLD).fontSize(13).text(`Return ${r.number}`);
  doc.font(FONT).fontSize(8).fillColor("#6b7280").text(`${E.STAGES[E.stageOf(r)]?.label || ""} · ${r.type.replace("_", " ")} · ${String(r.reason).replace(/_/g, " ")}`);
  doc.moveDown(0.5).fillColor("#000").fontSize(9).text(`Order ${r.orderName}${r.replacementOrder?.label ? `   Replacement ${r.replacementOrder.label}` : ""}`);
  const a = order?.shippingAddress || {};
  doc.text(order?.customer?.name || "");
  doc.text([a.address1, a.address2, a.city, a.zip].filter(Boolean).join(", "));
  doc.text(order?.customer?.phone || r.phoneNorm || "");
  doc.moveDown(0.5).font(BOLD).text("Items");
  doc.font(FONT);
  for (const i of r.items) doc.text(`${i.quantity} × ${i.sku} — ${i.title || ""}`);
  if (r.pickup?.awb) doc.moveDown(0.5).text(`Pickup: ${r.pickup.courier || ""} ${r.pickup.awb}`);
  doc.moveDown(1).fontSize(7).fillColor("#6b7280").text("Placeholder slip — the courier pickup slip with barcode comes with R3.");
  doc.end();
}

module.exports = { TABS, EDITABLE, list, findOrder, offer, staffCreate, edit, replacementOrder, cancel, reopen, slip };
