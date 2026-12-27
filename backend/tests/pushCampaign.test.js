// I + J (app team, 27 Dec 2026): app push broadcasts (audience, Hindi, shared limit) and one cart reminder across
// the website and the app.
process.env.SANDBOX = "1";
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const devices = install(require("../src/models/PushDevice"));
const msgs = install(require("../src/models/PushMessage"));
const recips = install(require("../src/models/CampaignRecipient"));
install(require("../src/models/Campaign"));
const sends = install(require("../src/models/JourneySend"));
install(require("../src/models/MarketingConfig"));
const runs = install(require("../src/models/JourneyRun"));
const journeys = install(require("../src/models/Journey"));
const carts = install(require("../src/models/AbandonedCart"));
install(require("../src/models/ShopifyStore"));
const C = require("../src/utils/marketing/campaigns");
const F = require("../src/utils/marketing/flows");

const id = () => new mongoose.Types.ObjectId();
const org = id();

test("push broadcast to every app user: Hindi words for Hindi phones, device-only users included, limit shared", async () => {
  devices.push({ _id: id(), organization: org, phone: "9876543210", deviceId: "a", active: true, token: "ExponentPushToken[aaaaaaaaaaaa]", language: "hi" });
  devices.push({ _id: id(), organization: org, phone: "", deviceId: "b", active: true, token: "ExponentPushToken[bbbbbbbbbbbb]", language: "en" });
  devices.push({ _id: id(), organization: org, phone: "9876543212", deviceId: "c", active: false, token: "ExponentPushToken[cccccccccccc]" });
  const c = { _id: id(), organization: org, channel: "push", audience: { source: "app" }, push: { title: "Sale", body: "50% off", titleHi: "सेल", bodyHi: "50% छूट", screen: "collection", handle: "sale" } };
  const list = await C.pushAudience(c);
  assert.deepEqual(list.map((x) => x.to).sort(), ["9876543210", "device:b"]);
  assert.deepEqual((await C.pushAudience({ ...c, audience: { source: "app", language: "hi" } })).map((x) => x.to), ["9876543210"]);
  for (const x of list) await C.sendOne(c, x, { org: { name: "WT" } });
  assert.deepEqual(msgs.map((m) => m.title).sort(), ["Sale", "सेल"].sort());
  assert.equal(msgs[0].data.campaign_id, String(c._id));
  assert.equal(msgs[0].data.handle, "sale");
  // a broadcast push counts towards the journeys' daily limit (1 a day by default)
  recips.push({ organization: org, campaign: c._id, to: "9876543210", channel: "push", status: "sent", sentAt: new Date() });
  assert.equal(await F.capOk(org, "9876543210", Date.now()), false);
  assert.equal(await F.capOk(org, "9876543211", Date.now()), true);
});

test("J: an app cart reminder doesn't start if the website reminded this number in the last 48 hours, and the other way", async () => {
  const app = { _id: id(), organization: org, trigger: { kind: "cart_abandoned" } };
  const web = { _id: id(), organization: org, trigger: { kind: "checkout_abandoned_web" } };
  journeys.push(app, web);
  const ev = { organization: org, phone: "9000000001" };
  assert.equal(await F.remindedElsewhere(app, ev), "");
  carts.push({ organization: org, phone: "9000000001", at: new Date(), sent: [{ step: 0, status: "sent" }] });
  assert.equal(await F.remindedElsewhere(app, ev), "reminded on the website");
  runs.push({ organization: org, phone: "9000000002", flow: app._id, createdAt: new Date() });
  assert.equal(await F.remindedElsewhere(web, { organization: org, phone: "9000000002" }), "reminded in the app");
  assert.equal(await F.remindedElsewhere(app, { organization: org, phone: "9000000002" }), "", "same side: handled by the 48 h rule and the stops");
});
