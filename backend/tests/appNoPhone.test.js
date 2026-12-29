// App team request A (27 Dec 2026): app users with no phone — device_id only, push-only journeys, phone attached later.
process.env.SANDBOX = "1";
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const journeys = install(require("../src/models/Journey"));
const runs = install(require("../src/models/JourneyRun"));
const sends = install(require("../src/models/JourneySend"), { unique: ["organization", "key"] });
const events = install(require("../src/models/MarketingEvent"), { unique: ["organization", "uniqueId"] });
install(require("../src/models/MarketingConfig"));
install(require("../src/models/ShopifyOrder"));
install(require("../src/models/Organization")).push();
install(require("../src/models/OptOut"));
install(require("../src/models/ConsentLog"));
install(require("../src/models/MarketingContact"));
install(require("../src/models/PushMessage"));
install(require("../src/models/Integration_App").AppPolicy);
const devices = install(require("../src/models/PushDevice"));
const F = require("../src/utils/marketing/flows");
const S = require("../src/utils/marketing/flowStarters");
const EV = require("../src/utils/marketing/eventStore");
const PUSH = require("../src/utils/marketing/push");

const id = () => new mongoose.Types.ObjectId();
const org = id();
// relative to now: events older than the start limit never start a journey
const T0 = Date.now() - 3 * 3600000;
const IST = (h, m = 0) => T0 + ((h - 12) * 60 + m) * 60000;
const DEV = "install-7f3a9c";

test("device-only cart: push-only journey; WhatsApp skipped; phone attached later keeps the run", async () => {
  const d = S.draftOf("app_cart");
  d.steps.forEach((s) => s.type === "whatsapp" && (s.template = "tpl"));
  const j = { _id: id(), organization: org, status: "active", ...d, quietHours: false };
  journeys.push(j);
  F.forget(org);
  // the app registers a token with no phone
  devices.push({ _id: id(), organization: org, phone: "", deviceId: DEV, active: true, token: "ExponentPushToken[devonly123456]" });
  const r1 = await EV.fromApp(org, { id: "cart-0001", kind: "cart_abandoned", device_id: DEV, occurred_at: new Date(IST(12)).toISOString() }, IST(12));
  assert.equal(r1.status, "accepted");
  const run = runs.find((r) => String(r.flow) === String(j._id));
  assert.ok(run, "started without a phone");
  assert.equal(run.deviceId, DEV);
  // second one within 48 h for the same device: held
  assert.equal((await EV.fromApp(org, { id: "cart-0002", kind: "cart_abandoned", device_id: DEV, occurred_at: new Date(IST(13)).toISOString() }, IST(13))).status, "suppressed");
  const t0 = new Date(run.nextAt).getTime(); // record() started it at the real time
  await F.tick(t0 + 60000);
  await F.tick(t0 + 12 * 60000); // push: device-only app push (test copy: recorded, not sent)
  assert.equal(sends[0].status, "sandbox");
  assert.equal(sends[0].phone, `device:${DEV}`, "cap counted per install");
  // they sign in: the phone is attached to the device, its event and the waiting run
  await PUSH.attachPhone(org, DEV, "9876543210");
  assert.equal(run.phone, "9876543210");
  assert.equal(devices[0].phone, "9876543210");
  assert.equal(events.find((e) => e.uniqueId === "app:cart-0001").phone, "9876543210");
  // an order by phone now ends the run
  await F.onEvent({ _id: id(), organization: org, kind: "order_placed", state: "accepted", phone: "9876543210", order: id(), at: new Date() });
  assert.equal(run.state, "stopped");
});

test("cart_cleared by device stops a device-only run", async () => {
  runs.length = 0;
  const r = await EV.fromApp(org, { id: "cart-1001", kind: "cart_abandoned", device_id: "install-other", occurred_at: new Date(IST(15)).toISOString() }, IST(15));
  assert.equal(runs.length, 1);
  const c = await EV.fromApp(org, { id: "clear-1001", kind: "cart_cleared", device_id: "install-other", occurred_at: new Date(IST(15, 5)).toISOString() }, IST(15, 5));
  assert.equal(runs[0].state, "stopped");
});
