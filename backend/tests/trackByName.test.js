// 2 Jan 2027: a shipment entered without a courier account (Urban Ladder order, "Add courier & AWB") is tracked
// through the company's own account of the courier it names.
const test = require("node:test");
const assert = require("node:assert");
const { CARRIERS } = require("../src/utils/couriers");
const calls = [];
CARRIERS.shadowfax.track = async (acc, sh) => (calls.push([acc.name, sh.awb]), { status: "in_transit", events: [] });
const CourierAccount = require("../src/models/CourierAccount");
const sfx = { _id: "s1", name: "Shadowfax main", carrier: "shadowfax", options: {} };
CourierAccount.findOne = async (q) => (q.carrier === "shadowfax" ? sfx : null);
CourierAccount.findById = async () => null;
require("../src/models/ShopifyStore").findOne = () => ({ lean: async () => null, catch: () => null });
const SH = require("../src/utils/shopify/ship");

test("Urban Ladder order with a SHADOWFAX AWB and no account: tracked through the Shadowfax account", async () => {
  const o = { _id: "o1", name: "UL6B1", organization: "org1", channel: "other", status: "ready_to_ship", shipment: { carrier: "custom", courierName: "SHADOWFAX", awb: "SF47568271598" }, markModified() {}, save: async () => {} };
  await SH.trackOrder(o);
  assert.deepEqual(calls, [["Shadowfax main", "SF47568271598"]]);
  assert.equal(o.shipment.trackVia, "Shadowfax main");
  assert.equal(o.shipment.trackStatus, "in_transit");
});
