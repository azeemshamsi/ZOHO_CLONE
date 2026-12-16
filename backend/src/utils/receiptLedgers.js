/**
 * Receipt ledgers: where the money for Store invoices comes in, so an invoice is marked paid from the right one.
 *   prepaid Shopify order → "Cash free receipt"
 *   COD order             → the courier's receipt ledger: "Bluedart receipt" / "Delhivery receipt";
 *                           DTDC and Shadowfax COD comes in the name of "Krishna Services"
 *   Pepperfry order       → "Pepperfry receipt"
 * When: once the order is delivered (and invoiced). A delivered order whose ledger didn't have the money yet is
 * tried again every 6 hours for 45 days, so it's marked paid when the settlement / remittance is recorded.
 * Ledgers are found by name (any spelling of receipt/reciept, spaces ignored). A payment is recorded only when the
 * ledger has money available for it: its credit balance (money received into it, e.g. a Cashfree settlement or a
 * courier's COD remittance, not yet set against invoices) must cover the invoice amount. Otherwise the invoice stays
 * unpaid and a note says why.
 */
const Account = require("../models/Account");

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");
const isReceipt = (n) => /rec(ei|ie|e|i)pt|rcpt/.test(n);
const KINDS = { cashfree: /cashfree/, bluedart: /bluedart/, delhivery: /delhivery/, pepperfry: /pepperfry/, krishna: /krishnaservice/ };
const NO_RECEIPT_WORD = new Set(["krishna"]); // "Krishna Services" is the ledger's whole name
const LABEL = { cashfree: "Cash free receipt", bluedart: "Bluedart receipt", delhivery: "Delhivery receipt", pepperfry: "Pepperfry receipt", krishna: "Krishna Services" };

// The company's receipt ledgers by kind: { cashfree: { code, name }, … } (one per kind; two of a kind → not used).
async function ledgersOf(org) {
  const accts = await Account.find({ organization: org, active: { $ne: false } }, { name: 1 }).lean();
  const out = {};
  const seen = {};
  for (const a of accts) {
    const n = norm(a.name);
    for (const [k, re] of Object.entries(KINDS))
      if (re.test(n) && (isReceipt(n) || NO_RECEIPT_WORD.has(k))) {
        seen[k] = (seen[k] || 0) + 1;
        out[k] = { code: String(a._id), name: a.name };
      }
  }
  for (const k of Object.keys(seen)) if (seen[k] > 1) delete out[k];
  return out;
}

// Which receipt ledger an order's money comes from (null = none).
function kindFor(order) {
  const mp = norm(order.marketplace || order.channelName || "");
  if (order.channel === "other" && /pepperfry/.test(mp)) return "pepperfry";
  if (order.channel && !["shopify", "other"].includes(order.channel)) return null;
  if (order.channel === "other") return null;
  if (order.paymentMode === "cod") {
    const c = norm(`${order.shipment?.carrier || ""} ${order.shipment?.courierName || ""}`);
    if (/bluedart/.test(c)) return "bluedart";
    if (/delhivery/.test(c)) return "delhivery";
    if (/dtdc|shadowfax/.test(c)) return "krishna";
    return null;
  }
  return "cashfree";
}

// Money available in a ledger: credit balance (credits − debits) over everything posted. Cached briefly and
// reduced as payments are made, so invoicing many orders at once doesn't rebuild the books each time.
const cache = new Map();
async function available(org, code) {
  const k = `${org}|${code}`;
  const c = cache.get(k);
  if (c && Date.now() - c.at < 120000) return c.value;
  const { buildEntries, movements } = require("./ledger");
  const m = movements(await buildEntries(org))[code];
  const value = m ? Math.round((m.credit - m.debit) * 100) / 100 : 0;
  cache.set(k, { at: Date.now(), value });
  return value;
}
const used = (org, code, amount) => {
  const k = `${org}|${code}`;
  const c = cache.get(k);
  if (c) c.value = Math.round((c.value - amount) * 100) / 100;
};
const forget = () => cache.clear();

/**
 * Mark an invoice paid from the order's receipt ledger. Returns { paid, ledger, note }.
 * ctx: { org, user }; inv: the invoice just made; amount: what to mark received.
 */
async function payFromReceipt(ctx, { order, inv, customer, amount, date, reference }) {
  const kind = kindFor(order);
  if (!kind) return { paid: 0, note: order.paymentMode === "cod" ? "COD: no courier receipt ledger for this courier yet — not marked paid" : "" };
  const led = (await ledgersOf(ctx.org))[kind];
  if (!led) return { paid: 0, note: `No “${LABEL[kind]}” ledger found — not marked paid` };
  const amt = Math.round(Number(amount) * 100) / 100;
  if (!(amt > 0)) return { paid: 0, note: "" };
  const have = await available(ctx.org, led.code);
  if (have < amt) return { paid: 0, ledger: led.name, note: `${led.name} has ₹${have.toLocaleString("en-IN")} available, less than ₹${amt.toLocaleString("en-IN")} — not marked paid` };
  const { call } = require("./import/commit");
  await call(require("../routes/payments"), "POST", "/", { ...ctx, allowLedger: led.code }, { customer: String(customer._id), date, amount: amt, mode: "bank_transfer", reference, bankAccount: led.code, allocations: [{ invoice: String(inv._id), amount: amt }] });
  used(ctx.org, led.code, amt);
  return { paid: amt, ledger: led.name, note: "" };
}

/**
 * A delivered, invoiced order: mark what's still due on its invoice received from the right ledger(s).
 * The prepaid part (if any, not yet paid) from Cash free receipt; the rest from the courier's / Pepperfry ledger.
 * Saves the outcome on the order (paymentSync). Never pays more than the invoice's balance; runs once at a time.
 */
const running = new Set();
// Only orders delivered from this day are marked paid automatically (older unpaid ones are left to staff).
const FROM = new Date(process.env.RECEIPTS_FROM || "2026-12-16T00:00:00+05:30");
const todayIst = () => new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
async function settleOrder(orderId) {
  const k = String(orderId);
  if (running.has(k)) return { skipped: "running" };
  running.add(k);
  try {
    const ShopifyOrder = require("../models/ShopifyOrder");
    const Invoice = require("../models/Invoice");
    const o = await ShopifyOrder.findById(orderId).lean();
    if (!o || o.status !== "delivered" || !o.invoice) return { skipped: "not delivered / not invoiced" };
    if (o.deliveredAt && new Date(o.deliveredAt) < FROM) return { skipped: "delivered before automatic payments began" };
    const inv = await Invoice.findById(o.invoice).lean();
    if (!inv || ["draft", "void"].includes(inv.status) || !(inv.balance > 0)) return { skipped: "nothing due" };
    const ctx = { org: inv.organization, user: null };
    const customer = { _id: inv.customer };
    const date = todayIst();
    const out = { paid: 0, notes: [] };
    const pay = async (order, amount) => {
      if (!(amount > 0.009)) return;
      const r = await payFromReceipt(ctx, { order, inv, customer, amount: Math.round(amount * 100) / 100, date, reference: `${o.channel === "other" ? o.marketplace || "Order" : "Shopify"} ${o.name}` }).catch((e) => ({ paid: 0, note: `Not marked paid: ${e.message}` }));
      out.paid += r.paid || 0;
      if (r.note) out.notes.push(r.note);
      return r;
    };
    let due = inv.balance;
    if (o.channel === "other") {
      if (kindFor(o) === "pepperfry") await pay(o, due);
    } else if (!o.channel || o.channel === "shopify") {
      const online = Math.min(inv.total, o.paymentMode === "cod" ? 0 : o.prepaidAmount || (o.financialStatus === "PAID" ? inv.total : 0));
      const prepaidDue = Math.min(due, Math.max(0, online - (inv.amountPaid || 0)));
      if (prepaidDue > 0) {
        const r = await pay({ ...o, paymentMode: "prepaid" }, prepaidDue);
        if (r?.paid) due -= r.paid;
        else if (/No “/.test(r?.note || "")) {
          // no Cash free receipt ledger: the store's own payment account, as before
          const store = await require("../models/ShopifyStore").findOne({ organization: inv.organization }, { invoice: 1 }).lean();
          if (store?.invoice?.recordPayment && store.invoice.paymentAccount) {
            out.notes.pop();
            const { call } = require("./import/commit");
            await call(require("../routes/payments"), "POST", "/", ctx, { customer: String(inv.customer), date, amount: prepaidDue, mode: "bank_transfer", reference: `Shopify ${o.name}`, bankAccount: store.invoice.paymentAccount, allocations: [{ invoice: String(inv._id), amount: prepaidDue }] });
            out.paid += prepaidDue;
            due -= prepaidDue;
          }
        }
      }
      // the cash-on-delivery part: whatever is due beyond the prepaid part
      const codDue = Math.round((inv.balance - prepaidDue) * 100) / 100;
      if (codDue > 0.009 && (o.paymentMode === "cod" || online > 0)) await pay({ ...o, paymentMode: "cod" }, codDue);
    }
    await ShopifyOrder.updateOne({ _id: o._id }, { $set: { paymentSync: { at: new Date(), paid: out.paid, note: out.notes.join(" · ") } } });
    return out;
  } finally {
    running.delete(k);
  }
}

// Delivered → settle; and every 6 hours, delivered invoiced orders of the last 45 days still unpaid.
let listening = false;
function start() {
  if (listening) return;
  listening = true;
  require("./marketing/orderEvents").bus.on("change", (doc, ch) => {
    if (ch.status === "delivered" && ch.prevStatus !== "delivered" && doc.invoice) setTimeout(() => settleOrder(doc._id).catch((e) => console.error(`[receipts] ${doc.name}: ${e.message}`)), 2000);
  });
  const sweep = async () => {
    const ShopifyOrder = require("../models/ShopifyOrder");
    const since = new Date(Math.max(Date.now() - 45 * 86400000, FROM.getTime()));
    const list = await ShopifyOrder.find({ status: "delivered", invoice: { $exists: true }, deliveredAt: { $gt: since } }, { _id: 1, paymentSync: 1 }).lean();
    forget();
    for (const o of list) {
      if (o.paymentSync && !o.paymentSync.note && o.paymentSync.paid > 0) continue; // done
      await settleOrder(o._id).catch((e) => console.error(`[receipts] sweep: ${e.message}`));
    }
  };
  setTimeout(() => sweep().catch((e) => console.error("Receipt sweep failed:", e.message)), 60000);
  setInterval(() => sweep().catch((e) => console.error("Receipt sweep failed:", e.message)), 6 * 3600000).unref();
}

module.exports = { ledgersOf, kindFor, available, payFromReceipt, settleOrder, start, forget, LABEL, norm };
