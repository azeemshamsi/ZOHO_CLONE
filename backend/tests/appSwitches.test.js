// The owner's switches for the customer app: off on live until turned on; while off OrdexaGo works as before.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { AppPolicy, AppKey } = require("../src/models/Integration_App");
const SW = require("../src/utils/integration/switches");
const sandbox = require("../src/config/sandbox");

const org = new mongoose.Types.ObjectId();
let stored = null;
AppPolicy.findOne = () => ({ lean: async () => (stored ? { switches: stored } : null) });

test("live: a switch never set is OFF; the test copy treats it as ON", async () => {
  const was = sandbox.on;
  sandbox.on = false;
  SW.forget(org);
  assert.deepEqual(await SW.all(org), { api: false, orderChanges: false, newReturns: false, eventMarketing: false, storeCredit: false, orderPush: false, marketReturns: false, pushDeliveryFailed: false, pushCancelled: false, pushReturns: false, pushStoreCredit: false });
  sandbox.on = true;
  SW.forget(org);
  assert.equal(await SW.isOn(org, "newReturns"), true);
  sandbox.on = was;
});

test("a stored value wins over the default", async () => {
  const was = sandbox.on;
  sandbox.on = false;
  stored = { api: true, newReturns: false };
  SW.forget(org);
  assert.equal(await SW.isOn(org, "api"), true);
  assert.equal(await SW.isOn(org, "newReturns"), false);
  assert.equal(await SW.isOn(org, "orderChanges"), false);
  sandbox.on = was;
  stored = null;
});

test("app API: key valid but the app switched off → 503 api_switched_off; on → through", async () => {
  const was = sandbox.on;
  sandbox.on = false;
  const C = require("../src/utils/integration/core");
  const key = "oxk_live_" + "b".repeat(40);
  AppKey.findOne = async () => ({ _id: new mongoose.Types.ObjectId(), organization: org, active: true, scopes: ["read"], lastUsedAt: new Date() });
  const run = () => new Promise((ok) => C.keyAuth({ headers: { authorization: `Bearer ${key}` }, method: "GET", path: "/orders" }, { setHeader() {} }, (e) => ok(e)));
  stored = { api: false };
  SW.forget(org);
  const e = await run();
  if (C.ENV !== "live") return; // the key prefix must match this server's environment
  assert.equal(e?.status, 503);
  assert.equal(e?.code, "api_switched_off");
  stored = { api: true };
  SW.forget(org);
  assert.equal(await run(), undefined);
  sandbox.on = was;
  stored = null;
});
