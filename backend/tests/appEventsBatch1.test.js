// App team request (27 Dec 2026), batch 1: new event kinds, push_opened marks the push, language + Hindi words,
// order_number in order pushes.
process.env.SANDBOX = "1";
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const events = install(require("../src/models/MarketingEvent"), { unique: ["organization", "uniqueId"] });
const msgs = install(require("../src/models/PushMessage"));
const devices = install(require("../src/models/PushDevice"));
install(require("../src/models/MarketingContact"));
install(require("../src/models/ConsentLog"));
const EV = require("../src/utils/marketing/eventStore");
const PUSH = require("../src/utils/marketing/push");

const org = new mongoose.Types.ObjectId();
const now = Date.UTC(2026, 11, 27, 8);
const app = (id, kind, data = {}, min = 0) => EV.fromApp(org, { id, kind, phone: "9876543210", occurred_at: new Date(now - min * 60000).toISOString(), data }, now);

test("new kinds exist; cart_cleared and push_opened are never held by the 48-hour rule", async () => {
  for (const k of ["payment_failed", "cart_cleared", "push_opened"]) assert.ok(EV.APP_KINDS[k]);
  assert.equal((await app("a1", "cart_cleared", {}, 30)).status, "accepted");
  assert.equal((await app("a2", "cart_cleared", {}, 10)).status, "accepted");
  assert.equal((await app("p1", "payment_failed", { order_number: "#1" }, 30)).status, "accepted");
  assert.equal((await app("p2", "payment_failed", { order_number: "#2" }, 10)).status, "suppressed", "one per 48 h");
});

test("push_opened marks the push it names as opened", async () => {
  const m = { _id: new mongoose.Types.ObjectId(), organization: org, phone: "9876543210", status: "delivered", openedAt: null };
  msgs.push(m);
  assert.equal((await app("o1", "push_opened", { push_id: String(m._id), kind: "journey" })).status, "accepted");
  assert.ok(m.openedAt);
});

test("a phone whose app is in Hindi gets the Hindi words; others the English", async () => {
  devices.push({ _id: new mongoose.Types.ObjectId(), organization: org, phone: "9876543210", active: true, token: "ExponentPushToken[aaaaaaaaaaaa]", language: "hi" });
  devices.push({ _id: new mongoose.Types.ObjectId(), organization: org, phone: "9876543210", active: true, token: "ExponentPushToken[bbbbbbbbbbbb]", language: "en" });
  msgs.length = 0;
  const r = await PUSH.sendToPhone(org, "9876543210", { title: "Your bag", body: "Tap to finish", hi: { title: "आपका बैग", body: "पूरा करें" }, data: { screen: "cart" } });
  assert.equal(r.devices, 2);
  assert.deepEqual(msgs.map((m) => m.title).sort(), ["Your bag", "आपका बैग"].sort());
  assert.equal(msgs[0].data.screen, "bag");
});

test("F: push and journey webhooks go only to webhooks that name them (not to * or all-events ones)", async () => {
  const { AppWebhook, AppWebhookDelivery } = require("../src/models/Integration_App");
  const hooks = install(AppWebhook);
  const deliveries = install(AppWebhookDelivery);
  AppWebhookDelivery.insertMany = async (rows) => rows.forEach((r) => deliveries.push(r));
  const W = require("../src/utils/integration/webhooks");
  W.tick = async () => {};
  const o2 = new mongoose.Types.ObjectId();
  hooks.push({ _id: new mongoose.Types.ObjectId(), organization: o2, active: true, events: ["*"] });
  hooks.push({ _id: new mongoose.Types.ObjectId(), organization: o2, active: true, events: ["push.opened", "order.shipped"] });
  assert.equal(await W.enqueue(o2, "push.opened", { push_id: "x" }), 1);
  assert.equal(await W.enqueue(o2, "push.sent", { push_id: "x" }), 0);
  assert.equal(await W.enqueue(o2, "order.shipped", {}), 2);
});
