// M5 store credit rules: amount, earning once, cancel on return, delay → approval, giving claimed once, unclear answer.
process.env.SANDBOX = "1";
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const rules = install(require("../src/models/CreditRule"));
const awards = install(require("../src/models/CreditAward"), { unique: ["rule", "order"] });
const orders = install(require("../src/models/ShopifyOrder"));
install(require("../src/models/MarketingEvent"));
const policies = install(require("../src/models/Integration_App").AppPolicy);
const CR = require("../src/utils/marketing/credits");
const SW = require("../src/utils/integration/switches");
const id = () => new mongoose.Types.ObjectId();
const org = id();
const now = Date.parse("2026-12-20T06:00:00Z");
const ord = (total, extra = {}) => {
  const o = { _id: id(), organization: org, name: `#${orders.length + 1}`, total, paymentMode: "prepaid", shopifyId: "gid://shopify/Order/1", ...extra };
  orders.push(o);
  return o;
};
const ev = (kind, o, extra = {}) => ({ _id: id(), organization: org, kind, state: "accepted", order: o._id, phone: "9876543210", at: new Date(now), props: {}, ...extra });

test("amount: percent with cap, fixed, tiers by order value", () => {
  assert.equal(CR.amountOf({ reward: { type: "percent", value: 5, max: 200 } }, 2000), 100);
  assert.equal(CR.amountOf({ reward: { type: "percent", value: 5, max: 200 } }, 10000), 200);
  assert.equal(CR.amountOf({ reward: { type: "fixed", value: 150 } }, 999), 150);
  const t = { reward: { type: "fixed", value: 0, tiers: [{ minValue: 1000, value: 100 }, { minValue: 5000, value: 500 }] } };
  assert.equal(CR.amountOf(t, 800), 0);
  assert.equal(CR.amountOf(t, 1200), 100);
  assert.equal(CR.amountOf(t, 7000), 500);
  assert.ok(CR.problems({ reward: { type: "percent", value: 5 } }).some((p) => /most/.test(p)));
  assert.deepEqual(CR.problems({ reward: { type: "fixed", value: 100 } }), []);
});

test("earned once per rule + order, waits, cancelled if the order comes back first", async () => {
  const r = { _id: id(), organization: org, name: "Cashback 5%", status: "active", trigger: "order_delivered", payment: "any", reward: { type: "percent", value: 5, max: 300 }, delayDays: 7, approval: "manual" };
  rules.push(r);
  const o = ord(3000);
  assert.equal((await CR.onEvent(ev("order_delivered", o), now)).earned, 1);
  assert.equal((await CR.onEvent(ev("order_delivered", o), now)).earned, 0, "never twice");
  const a = awards[0];
  assert.equal(a.amount, 150);
  assert.equal(new Date(a.dueAt).getTime(), now + 7 * 86400000);
  await CR.onEvent(ev("return_event", o, { props: { event: "return.requested", type: "return" } }), now);
  assert.equal(a.status, "waiting", "a request alone doesn't cancel");
  await CR.onEvent(ev("return_event", o, { props: { event: "return.closed", type: "return" } }), now);
  assert.equal(a.status, "cancelled");
});

test("due: manual → approval; approve gives it once (test copy); switch off blocks", async () => {
  policies.push({ organization: org, switches: { storeCredit: false } });
  SW.forget(org);
  const r = rules[0];
  const o = ord(2000);
  await CR.onEvent(ev("order_delivered", o), now);
  const a = awards.find((x) => String(x.order) === String(o._id));
  await CR.tick(now + 8 * 86400000);
  assert.equal(a.status, "awaiting_approval");
  await assert.rejects(CR.act(a, "approve", { by: "Ravi" }), /switch/);
  policies[0].switches.storeCredit = true;
  SW.forget(org);
  const g = await CR.act({ ...a }, "approve", { by: "Ravi" });
  assert.equal(g.issued, true);
  assert.equal(a.status, "issued");
  assert.equal(a.txId, "sandbox");
  const again = await CR.give({ ...a, status: "awaiting_approval" }, "Ravi");
  assert.equal(again.skipped, "already handled", "claimed once");
  await CR.onEvent(ev("order_rto", o), now);
  assert.equal(a.status, "reverse_needed");
  await CR.act(a, "reverse", { by: "Ravi" });
  assert.equal(a.status, "reversed");
  assert.ok(r);
});

test("auto rule gives when due with the switch on; prepaid-only rule skips COD", async () => {
  const r = { _id: id(), organization: org, name: "Prepaid ₹100", status: "active", trigger: "order_placed", payment: "prepaid", reward: { type: "fixed", value: 100 }, delayDays: 0, approval: "auto" };
  rules.push(r);
  const cod = ord(1500, { paymentMode: "cod" });
  const pre = ord(1500);
  await CR.onEvent(ev("order_placed", cod), now);
  await CR.onEvent(ev("order_placed", pre), now);
  const mine = awards.filter((x) => String(x.rule) === String(r._id));
  assert.equal(mine.length, 1);
  await CR.tick(now + 1000);
  assert.equal(mine[0].status, "issued");
});
