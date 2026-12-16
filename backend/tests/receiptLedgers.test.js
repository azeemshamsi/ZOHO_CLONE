// Store invoices are marked paid from the receipt ledger the money comes into, only when it has the money.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const Account = require("../src/models/Account");
const ledger = require("../src/utils/ledger");
const commit = require("../src/utils/import/commit");
const RL = require("../src/utils/receiptLedgers");

const org = new mongoose.Types.ObjectId();
const ids = { cf: new mongoose.Types.ObjectId(), bd: new mongoose.Types.ObjectId(), dl: new mongoose.Types.ObjectId(), pf: new mongoose.Types.ObjectId(), ks: new mongoose.Types.ObjectId() };
Account.find = () => ({ lean: async () => [
  { _id: ids.cf, name: "Cash free reciept" },
  { _id: ids.bd, name: "Bluedart Reciept" },
  { _id: ids.dl, name: "Delhivery receipt" },
  { _id: ids.pf, name: "Pepperfry Reciept" },
  { _id: ids.ks, name: "Krishna Services" },
  { _id: new mongoose.Types.ObjectId(), name: "Cashfree charges" },
] });
let balances = {};
ledger.buildEntries = async () => [];
ledger.movements = () => Object.fromEntries(Object.entries(balances).map(([k, v]) => [k, { debit: v < 0 ? -v : 0, credit: v > 0 ? v : 0 }]));
const calls = [];
commit.call = async (router, m, url, ctx, body) => calls.push({ ctx, body });

test("receipt ledgers are found by name (reciept / receipt, spaces ignored)", async () => {
  const l = await RL.ledgersOf(org);
  assert.equal(l.cashfree.code, String(ids.cf));
  assert.equal(l.bluedart.code, String(ids.bd));
  assert.equal(l.delhivery.code, String(ids.dl));
  assert.equal(l.pepperfry.code, String(ids.pf));
  assert.equal(l.krishna.code, String(ids.ks));
});

test("which ledger: prepaid → Cash free; COD → the courier's; Pepperfry → Pepperfry; others none", () => {
  assert.equal(RL.kindFor({ channel: "shopify", paymentMode: "prepaid" }), "cashfree");
  assert.equal(RL.kindFor({ channel: "shopify", paymentMode: "cod", shipment: { carrier: "bluedart" } }), "bluedart");
  assert.equal(RL.kindFor({ channel: "shopify", paymentMode: "cod", shipment: { courierName: "Delhivery Surface" } }), "delhivery");
  assert.equal(RL.kindFor({ channel: "shopify", paymentMode: "cod", shipment: {} }), null);
  assert.equal(RL.kindFor({ channel: "shopify", paymentMode: "cod", shipment: { carrier: "dtdc" } }), "krishna");
  assert.equal(RL.kindFor({ channel: "shopify", paymentMode: "cod", shipment: { courierName: "Shadowfax" } }), "krishna");
  assert.equal(RL.kindFor({ channel: "other", marketplace: "Pepperfry" }), "pepperfry");
  assert.equal(RL.kindFor({ channel: "other", marketplace: "Urban Ladder" }), null);
  assert.equal(RL.kindFor({ channel: "amazon" }), null);
});

const inv = { _id: new mongoose.Types.ObjectId() };
const customer = { _id: new mongoose.Types.ObjectId() };
test("paid only when the ledger's money covers it; the cached balance goes down as invoices use it", async () => {
  RL.forget();
  calls.length = 0;
  balances = { [String(ids.cf)]: 1500 };
  const ctx = { org, user: null };
  const a = await RL.payFromReceipt(ctx, { order: { channel: "shopify", paymentMode: "prepaid" }, inv, customer, amount: 1000, date: "2026-12-15", reference: "Shopify #1" });
  assert.equal(a.paid, 1000);
  assert.equal(calls[0].body.bankAccount, String(ids.cf));
  assert.equal(calls[0].ctx.allowLedger, String(ids.cf));
  const b = await RL.payFromReceipt(ctx, { order: { channel: "shopify", paymentMode: "prepaid" }, inv, customer, amount: 1000, date: "2026-12-15", reference: "Shopify #2" });
  assert.equal(b.paid, 0);
  assert.match(b.note, /₹500 available/);
  assert.equal(calls.length, 1);
});

test("a ledger with a debit balance (nothing received) marks nothing", async () => {
  RL.forget();
  calls.length = 0;
  balances = { [String(ids.bd)]: -200 };
  const r = await RL.payFromReceipt({ org }, { order: { channel: "shopify", paymentMode: "cod", shipment: { carrier: "bluedart" } }, inv, customer, amount: 100, date: "2026-12-15", reference: "x" });
  assert.equal(r.paid, 0);
  assert.equal(calls.length, 0);
});

/* ---------- once delivered ---------- */
const { install } = require("./helpers/fakeModel");
const orders = install(require("../src/models/ShopifyOrder"));
const invoices = install(require("../src/models/Invoice"));
install(require("../src/models/ShopifyStore"));
const mk = (o, inv) => {
  const i = { _id: new mongoose.Types.ObjectId(), organization: org, customer: customer._id, status: "sent", amountPaid: 0, ...inv };
  invoices.push(i);
  const x = { _id: new mongoose.Types.ObjectId(), organization: org, name: `#${orders.length + 1}`, channel: "shopify", status: "delivered", invoice: i._id, ...o };
  orders.push(x);
  return x;
};

test("not delivered yet → nothing; delivered prepaid → Cash free receipt", async () => {
  RL.forget();
  calls.length = 0;
  balances = { [String(ids.cf)]: 10000 };
  const a = mk({ status: "shipped", paymentMode: "prepaid", financialStatus: "PAID" }, { total: 2000, balance: 2000 });
  assert.equal((await RL.settleOrder(a._id)).skipped, "not delivered / not invoiced");
  const b = mk({ paymentMode: "prepaid", financialStatus: "PAID" }, { total: 2000, balance: 2000 });
  const r = await RL.settleOrder(b._id);
  assert.equal(r.paid, 2000);
  assert.equal(calls[0].body.bankAccount, String(ids.cf));
  assert.equal(orders.find((x) => x._id === b._id).paymentSync.paid, 2000);
});

test("DTDC COD → Krishna Services; partly prepaid → prepaid part from Cash free, rest from the courier", async () => {
  RL.forget();
  calls.length = 0;
  balances = { [String(ids.cf)]: 10000, [String(ids.ks)]: 10000, [String(ids.bd)]: 10000 };
  const c = mk({ paymentMode: "cod", shipment: { carrier: "dtdc" } }, { total: 3000, balance: 3000 });
  await RL.settleOrder(c._id);
  assert.deepEqual(calls.map((x) => [x.body.bankAccount, x.body.amount]), [[String(ids.ks), 3000]]);
  calls.length = 0;
  const d = mk({ paymentMode: "prepaid", prepaidAmount: 500, financialStatus: "PARTIALLY_PAID", shipment: { carrier: "bluedart" } }, { total: 4000, balance: 4000 });
  await RL.settleOrder(d._id);
  assert.deepEqual(calls.map((x) => [x.body.bankAccount, x.body.amount]), [[String(ids.cf), 500], [String(ids.bd), 3500]]);
});

test("nothing due on the invoice → nothing paid (never twice)", async () => {
  calls.length = 0;
  const e = mk({ paymentMode: "prepaid", financialStatus: "PAID" }, { total: 1000, balance: 0, status: "paid" });
  assert.equal((await RL.settleOrder(e._id)).skipped, "nothing due");
  assert.equal(calls.length, 0);
});

/* ---------- a credit note reverses the automatic payment ---------- */
test("a return's credit note reverses the payment: refund to the same ledger, up to the credit note", async () => {
  const CreditNote = require("../src/models/CreditNote");
  const cns = install(CreditNote);
  calls.length = 0;
  const inv2 = { _id: new mongoose.Types.ObjectId(), organization: org, total: 3000, balance: 0, status: "paid" };
  invoices.push(inv2);
  const o = { _id: new mongoose.Types.ObjectId(), organization: org, name: "#R1", status: "returned", invoice: inv2._id, paymentSync: { open: true, payments: [{ code: String(ids.ks), ledger: "Krishna Services", amount: 3000 }], reversed: [] } };
  orders.push(o);
  cns.push({ _id: new mongoose.Types.ObjectId(), organization: org, invoice: inv2._id, number: "CN-9", status: "open", balance: 1200, createdAt: new Date() });
  const r = await RL.reverseForInvoice(inv2._id);
  assert.deepEqual(r.reversed, [{ ledger: "Krishna Services", amount: 1200, creditNote: "CN-9" }]);
  assert.equal(calls[0].body.bankAccount, String(ids.ks));
  assert.equal(calls[0].ctx.allowLedger, String(ids.ks));
  const saved = orders.find((x) => x._id === o._id).paymentSync;
  assert.equal(saved.open, true, "1800 still marked paid (partial return)");
  // the same credit note again: nothing more (its balance is now 0)
  cns[0].balance = 0;
  calls.length = 0;
  assert.deepEqual((await RL.reverseForInvoice(inv2._id)).reversed, []);
  assert.equal(calls.length, 0);
});
