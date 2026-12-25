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
SW.isOn = async (org, name) => name === "orderPush" && on;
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
