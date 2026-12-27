// Customer-app push for order updates: switch, once per order and event, marketplace orders skipped, shared stores.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");

const PushDevice = require("../src/models/PushDevice");
const PushMessage = require("../src/models/PushMessage");
const ShopifyStore = require("../src/models/ShopifyStore");
const devices = install(PushDevice);
const pushes = install(PushMessage);
const stores = install(ShopifyStore);

const SW = require("../src/utils/integration/switches");
const PUSH = require("../src/utils/marketing/push");
const FL = require("../src/utils/marketing/flows");
const OP = require("../src/utils/marketing/orderPush");

let on = true;
const onSw = new Set(["orderPush", "pushDeliveryFailed", "pushCancelled", "pushReturns", "pushStoreCredit"]);
SW.isOn = async (org, name) => onSw.has(name) && on;
const sent = [];
PUSH.sendToPhone = async (org, phone, m) => {
  sent.push({ org: String(org), phone, ...m });
  await PushMessage.create({ organization: org, phone, title: m.title, body: m.body, data: m.data, source: m.source, status: "sent" });
  return { devices: 1, sent: 1 };
};
FL.activeOf = async () => [];

const A = new mongoose.Types.ObjectId();
const B = new mongoose.Types.ObjectId();
const order = (x = {}) => ({ _id: new mongoose.Types.ObjectId(), organization: A, name: "#5001", channel: "shopify", paymentMode: "cod", codAmount: 2499, customer: { phone: "+91 98765 43210" }, shipment: { courierName: "Delhivery" }, ...x });

test("order push: sends once per order and event, opens the order", async () => {
  devices.push({ _id: new mongoose.Types.ObjectId(), organization: A, phone: "9876543210", active: true, token: "ExponentPushToken[abcdefghijk]" });
  const o = order();
  const r = await OP.send(o, "shipped");
  assert.strictEqual(r.sent, 1);
  assert.strictEqual(sent[0].data.screen, "order");
  assert.strictEqual(sent[0].data.order_id, String(o._id));
  assert.strictEqual(sent[0].data.order_number, "#5001", "the app opens it without another call");
  assert.match(sent[0].title, /#5001 is on its way/);
  assert.match(sent[0].body, /Delhivery/);
  assert.strictEqual((await OP.send(o, "shipped")).skipped, "already sent");
  const ofd = await OP.send(o, "out_for_delivery");
  assert.strictEqual(ofd.sent, 1);
  assert.match(sent[1].body, /₹2,499 ready/);
});

test("order push: switch off, marketplace orders, no device, other events → nothing", async () => {
  on = false;
  assert.strictEqual((await OP.send(order(), "delivered")).skipped, "switch off");
  on = true;
  assert.strictEqual((await OP.send(order({ channel: "flipkart" }), "delivered")).skipped, "not an app update");
  assert.strictEqual((await OP.send(order(), "rto")).skipped, "not an app update");
  assert.strictEqual((await OP.send(order({ customer: { phone: "9000000001" } }), "delivered")).skipped, "no app device");
});

test("order push: device registered under a company the store is shared with", async () => {
  const S = new mongoose.Types.ObjectId();
  stores.push({ _id: new mongoose.Types.ObjectId(), organization: S, sharedWith: [B] });
  devices.push({ _id: new mongoose.Types.ObjectId(), organization: B, phone: "9111111111", active: true, token: "ExponentPushToken[zzzzzzzzzzz]" });
  const r = await OP.send(order({ organization: S, customer: { phone: "9111111111" } }), "delivered");
  assert.strictEqual(r.org, B.toString() === String(r.org) ? r.org : String(B));
  assert.strictEqual(sent.at(-1).org, String(B));
});

test("order push: a journey with its own push step sends instead", async () => {
  FL.activeOf = async () => [{ replaces: "delivered", steps: [{ type: "whatsapp" }, { type: "push" }] }];
  devices.push({ _id: new mongoose.Types.ObjectId(), organization: A, phone: "9222222222", active: true, token: "ExponentPushToken[yyyyyyyyyyy]" });
  assert.strictEqual((await OP.send(order({ customer: { phone: "9222222222" } }), "delivered")).skipped, "journey sends it");
  FL.activeOf = async () => [];
});

test("app team (G): failed delivery once per attempt, cancelled, returns and store credit — each with its own switch", async () => {
  sent.length = 0;
  const o = order({ shipment: { courierName: "Delhivery", events: [{ status: "Undelivered - customer not available" }] } });
  assert.strictEqual((await OP.send(o, "delivery_attempted")).sent, 1);
  assert.strictEqual((await OP.send(o, "delivery_attempted")).skipped, "already sent", "same attempt");
  o.shipment.events.push({ status: "Undelivered - address not found" });
  assert.strictEqual((await OP.send(o, "delivery_attempted")).sent, 1, "second attempt");
  assert.match(sent[0].title, /couldn't deliver #5001/);
  assert.strictEqual((await OP.send(order({ paymentMode: "prepaid" }), "cancelled")).sent, 1);
  const r = { _id: new mongoose.Types.ObjectId(), organization: A, number: "RET-7", orderName: "#5001", phoneNorm: "9876543210", type: "return", decision: { refundIssued: true, refundAmount: 999, refundMethod: "original" } };
  assert.strictEqual((await OP.returnPush(r, "return.approved")).sent, 1);
  assert.strictEqual((await OP.returnPush(r, "return.picked_up")).sent, 1);
  assert.strictEqual((await OP.returnPush(r, "return.closed")).sent, 1);
  assert.strictEqual((await OP.returnPush(r, "return.requested")).skipped, "not an app update");
  assert.strictEqual(sent.at(-1).data.screen, "return");
  assert.match(sent.at(-1).title, /Refund for RET-7/);
  const a = { _id: new mongoose.Types.ObjectId(), organization: A, phone: "9876543210", amount: 150, orderName: "#5001", expiresAt: new Date(Date.UTC(2027, 0, 10)) };
  assert.strictEqual((await OP.creditPush(a, "added")).sent, 1);
  assert.strictEqual((await OP.creditPush(a, "expiring")).sent, 1);
  assert.strictEqual((await OP.creditPush(a, "expiring")).skipped, "already sent");
  onSw.delete("pushReturns");
  assert.strictEqual((await OP.returnPush({ ...r, _id: new mongoose.Types.ObjectId() }, "return.approved")).skipped, "switch off");
  onSw.add("pushReturns");
});
