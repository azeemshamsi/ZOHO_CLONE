// WhatsApp journeys: welcome (first order) and winback (restarted by each order).
const test = require("node:test");
const assert = require("node:assert");
const WA = require("../src/utils/marketing/whatsapp");
const INBOX = require("../src/utils/marketing/inbox");
const OPT = require("../src/utils/marketing/optout");
const WaTemplate = require("../src/models/WaTemplate");
const MarketingContact = require("../src/models/MarketingContact");
const JR = require("../src/utils/marketing/journeys");

const sent = [];
WA.sendTemplate = async (i, to, tpl) => (sent.push({ to, tpl }), `wamid.${sent.length}`);
INBOX.recordOutgoing = async () => ({});
WaTemplate.findOne = () => ({ lean: async () => ({ buttons: [] }) });
OPT.isOptedOut = async () => false;
let lastOrderAt = null;
MarketingContact.findOne = () => ({ lean: async () => ({ lastOrderAt }) });

const H = 3600000;
const D = 24 * H;
const winback = { enabled: true, quiet: true, steps: [{ afterMin: 30 * 1440, template: "winback_soft_touch", params: ["customer_name", "text:COMEBACK10"] }, { afterMin: 2 * 1440, template: "winback_discovery", params: ["customer_name"] }] };
const order = { name: "#201500", total: 2499, lines: [{ title: "Mango board", quantity: 1 }, { title: "Tray", quantity: 2 }], customer: { name: "Asha Rao" } };
const anchor = new Date("2026-11-01T05:00:00Z").getTime(); // 10:30 IST

test("joining point: first step not more than 12 h overdue; past the end → none", () => {
  assert.deepEqual(JR.placeRun(JR.stepsOf(winback), anchor, anchor).next, 0);
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 31 * D).next, 1, "step 1 a day overdue is skipped");
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 40 * D), null);
});

test("variables: first name, order, products, fixed text", () => {
  const v = JR.varsOf(order, { anchorAt: anchor }, "Wooden Twist", anchor + 30 * D);
  assert.equal(v.customer_name, "Asha");
  assert.equal(v.product_name, "Mango board and 1 more");
  assert.equal(v.order_total, "₹2,499");
  assert.equal(v.days_since, "30");
  assert.deepEqual(JR.templateOf(winback.steps[0], v).body, ["Asha", "COMEBACK10"]);
});

const runOf = (x = {}) => ({ journey: "winback", phone: "9876543210", name: "Asha Rao", anchorAt: new Date(anchor), next: 0, nextAt: new Date(anchor + 30 * D), state: "active", sent: [], async save() {}, markModified() {}, ...x });

test("winback: sends each step on time, then done", async () => {
  sent.length = 0;
  lastOrderAt = new Date(anchor);
  const r = runOf();
  await JR.processRun("org", winback, {}, r, anchor + 30 * D, "WT", "store");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].tpl.body.slice(1), ["COMEBACK10"]);
  assert.equal(r.next, 1);
  assert.equal(new Date(r.nextAt).getTime(), anchor + 32 * D);
  await JR.processRun("org", winback, {}, r, anchor + 32 * D, "WT", "store");
  assert.equal(sent.length, 2);
  assert.equal(r.state, "done");
});

test("winback stops when the buyer ordered again; quiet hours wait", async () => {
  sent.length = 0;
  lastOrderAt = new Date(anchor + 10 * D);
  const r = runOf();
  await JR.processRun("org", winback, {}, r, anchor + 30 * D, "WT", "store");
  assert.equal(r.state, "stopped");
  assert.equal(r.reason, "Ordered again");
  lastOrderAt = new Date(anchor);
  const r2 = runOf();
  await JR.processRun("org", winback, {}, r2, anchor + 30 * D + 12 * H, "WT", "store"); // 22:30 IST
  assert.equal(sent.length, 0);
  assert.equal(r2.state, "active");
});

test("included buyers skip steps already due (no grace)", () => {
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 30 * D + H, 0).next, 1);
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 20 * D, 0).next, 0);
});

test("delivered & cashback: amount fixed or % with cap; credit added once, then the message waits its delay", async () => {
  assert.equal(JR.creditAmountOf({ type: "fixed", value: 100 }, { total: 5000 }), 100);
  assert.equal(JR.creditAmountOf({ type: "percent", value: 5, max: 200 }, { total: 2499 }), 124.95);
  assert.equal(JR.creditAmountOf({ type: "percent", value: 5, max: 200 }, { total: 9999 }), 200);
  const JourneyRun = require("../src/models/JourneyRun");
  const client = require("../src/utils/shopify/client");
  const ShopifyStore = require("../src/models/ShopifyStore");
  let exists = false;
  JourneyRun.exists = async () => exists;
  JourneyRun.prototype.save = async function () {
    return this;
  };
  ShopifyStore.findOne = async () => ({ connected: true });
  const calls = [];
  client.gql = async (store, q, v) => (calls.push(v), /order\(id/.test(q) ? { order: { customer: { id: "gid://shopify/Customer/9" } } } : { storeCreditAccountCredit: { storeCreditAccountTransaction: { id: "tx1" }, userErrors: [] } });
  const now = Date.now();
  const cfg = { organization: "org", journeys: { delivered: { enabled: true, credit: { enabled: true, type: "fixed", value: 100, expiryDays: 30 }, steps: [{ afterMin: 15, template: "cashback_credited", params: ["customer_name", "credit_amount"] }] } } };
  const doc = { _id: "o1", organization: "store", shopifyId: "gid://shopify/Order/1", name: "#2001", total: 3000, orderDate: new Date(now - 5 * D), deliveredAt: new Date(now), customer: { name: "Asha Rao", phone: "9876543210" } };
  const run = await JR.onDelivered(cfg, doc, now);
  assert.equal(run.credit.status, "added");
  assert.equal(calls[1].c.creditAmount.amount, "100");
  assert.equal(calls[1].c.creditAmount.currencyCode, "INR");
  assert.equal(calls[1].id, "gid://shopify/Customer/9");
  assert.equal(run.state, "active");
  assert.equal(new Date(run.nextAt).getTime(), now + 15 * 60000);
  assert.equal(JR.varsOf(doc, run, "WT").credit_amount, "₹100");
  exists = true;
  assert.equal(await JR.onDelivered(cfg, doc, now), null, "never twice for one order");
  exists = false;
  assert.equal(await JR.onDelivered(cfg, { ...doc, shopifyId: "manual:x" }, now), null, "Shopify orders only");
  assert.equal(await JR.onDelivered(cfg, { ...doc, deliveredAt: new Date(now - 10 * D) }, now), null, "old deliveries ignored");
  client.gql = async (store, q) => {
    if (/order\(id/.test(q)) return { order: { customer: { id: "gid://shopify/Customer/9" } } };
    throw new Error("Access denied for storeCreditAccountCredit field");
  };
  const r2 = await JR.onDelivered(cfg, doc, now);
  assert.equal(r2.credit.status, "failed");
  assert.match(r2.credit.error, /write_store_credit_account_transactions/);
  assert.equal(r2.state, "stopped", "no cashback message without the credit");
});
