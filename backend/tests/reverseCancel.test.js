// Reverse pickups the courier cancelled can be booked again; tracking never brings a cancelled pickup back.
const test = require("node:test");
const assert = require("node:assert");
const ShopifyOrder = require("../src/models/ShopifyOrder");
const CourierAccount = require("../src/models/CourierAccount");
const { CARRIERS } = require("../src/utils/couriers");
const RV = require("../src/utils/shopify/reverse");

test("tracking: 'pickup cancelled' before any pickup scan → cancelled; written only onto the same AWB", async () => {
  const writes = [];
  ShopifyOrder.updateOne = async (q, u) => (writes.push({ q, u }), {});
  CourierAccount.findById = async () => ({ carrier: "bluedart" });
  const orig = CARRIERS.bluedart.track;
  CARRIERS.bluedart.track = async () => ({ status: "exception", text: "PICKUP CANCELLED BY CALL", events: [] });
  const o = { _id: "o1", channel: "shopify", reverse: { awb: "537", account: "a1", shopifyAwb: "537" } };
  await RV.trackReverse(o);
  assert.equal(o.reverse.trackStatus, "cancelled");
  assert.deepEqual(writes[0].q, { _id: "o1", "reverse.awb": "537" });
  assert.equal(writes[0].u.$set["reverse.trackStatus"], "cancelled");
  CARRIERS.bluedart.track = async () => ({ status: "in_transit", text: "SHIPPER INSTRUCTED TO RTO", events: [{ status: "Picked up", at: new Date() }] });
  await RV.trackReverse(o);
  assert.equal(o.reverse.trackStatus, "in_transit", "after a pickup scan it's not treated as cancelled");
  CARRIERS.bluedart.track = orig;
});

test("cancel: written directly and checked", async () => {
  let saved = null;
  ShopifyOrder.updateOne = async (q, u) => ((saved = u.$set), {});
  ShopifyOrder.findById = () => ({ lean: async () => ({ reverse: saved.reverse }) });
  const o = { _id: "o1", remarks: "", reverse: { awb: "537", courierName: "Blue Dart", trackStatus: "cancelled" } };
  await RV.cancelReverse(o, { force: true });
  assert.equal(o.reverse.awb, undefined);
  assert.equal(o.reverse.cancelled[0].awb, "537");
  assert.match(saved.remarks, /537 cancelled/);
});
