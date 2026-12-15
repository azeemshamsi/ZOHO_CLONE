/**
 * Receipt ledgers: where the money for Store invoices comes in, so an invoice is marked paid from the right one.
 *   prepaid Shopify order → "Cash free receipt"
 *   COD order             → the courier's receipt ledger: "Bluedart receipt" / "Delhivery receipt"
 *   Pepperfry order       → "Pepperfry receipt"
 * Ledgers are found by name (any spelling of receipt/reciept, spaces ignored). A payment is recorded only when the
 * ledger has money available for it: its credit balance (money received into it, e.g. a Cashfree settlement or a
 * courier's COD remittance, not yet set against invoices) must cover the invoice amount. Otherwise the invoice stays
 * unpaid and a note says why.
 */
const Account = require("../models/Account");

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z]/g, "");
const isReceipt = (n) => /rec(ei|ie|e|i)pt|rcpt/.test(n);
const KINDS = { cashfree: /cashfree/, bluedart: /bluedart/, delhivery: /delhivery/, pepperfry: /pepperfry/ };
const LABEL = { cashfree: "Cash free receipt", bluedart: "Bluedart receipt", delhivery: "Delhivery receipt", pepperfry: "Pepperfry receipt" };

// The company's receipt ledgers by kind: { cashfree: { code, name }, … } (one per kind; two of a kind → not used).
async function ledgersOf(org) {
  const accts = await Account.find({ organization: org, active: { $ne: false } }, { name: 1 }).lean();
  const out = {};
  const seen = {};
  for (const a of accts) {
    const n = norm(a.name);
    if (!isReceipt(n)) continue;
    for (const [k, re] of Object.entries(KINDS))
      if (re.test(n)) {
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

module.exports = { ledgersOf, kindFor, available, payFromReceipt, forget, LABEL, norm };
