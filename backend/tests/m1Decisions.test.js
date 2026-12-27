// Owner's decisions of 19 Dec 2026: what a push tap opens; events older than 3 years move to the archive.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const ME = require("../src/models/MarketingEvent");
const live = install(ME);
const arch = install(ME.Archive);
const { tapData } = require("../src/utils/marketing/push");
const EVS = require("../src/utils/marketing/eventStore");

test("push tap: known screen with its id; missing id or unknown screen opens home", () => {
  assert.deepEqual(tapData({ screen: "order", order_id: "o1" }), { screen: "order", order_id: "o1" });
  assert.equal(tapData({ screen: "return" }).screen, "home");
  assert.equal(tapData({ screen: "cart" }).screen, "bag", "the app calls it bag");
  assert.equal(tapData({ screen: "checkout" }).screen, "bag");
  assert.equal(tapData({ screen: "order", order_number: "#200128" }).screen, "order");
  assert.equal(tapData({ screen: "product", handle: "tray" }).screen, "product");
  assert.equal(tapData({ screen: "wallet", url: "https://woodentwist.com/x" }).screen, undefined, "a plain url link");
  assert.equal(tapData({ screen: "product", sku: "AFR1" }).screen, "product");
  assert.equal(tapData({ screen: "wallet" }).screen, "home");
  assert.equal(tapData({ kind: "test" }).screen, "home");
});

test("events older than 3 years move to the archive, newer ones stay", async () => {
  const org = new mongoose.Types.ObjectId();
  const now = Date.parse("2026-12-19T00:00:00Z");
  const old = { _id: new mongoose.Types.ObjectId(), organization: org, kind: "order_placed", uniqueId: "a", at: new Date("2023-06-01T00:00:00Z") };
  const recent = { _id: new mongoose.Types.ObjectId(), organization: org, kind: "order_placed", uniqueId: "b", at: new Date("2025-06-01T00:00:00Z") };
  live.push(old, recent);
  assert.equal(await EVS.archiveOld(now), 1);
  assert.deepEqual(live.map((e) => e.uniqueId), ["b"]);
  assert.deepEqual(arch.map((e) => e.uniqueId), ["a"]);
  assert.equal(await EVS.archiveOld(now), 0, "nothing twice");
});
