// Ship together (owner, 1 Jan 2027): only open orders of the same customer at the same address.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const orders = install(require("../src/models/ShopifyOrder"));
const ship = require("../src/utils/shopify/ship");

const org = new mongoose.Types.ObjectId();
const o = (name, extra = {}) => ({ _id: new mongoose.Types.ObjectId(), organization: org, name, status: "new", paymentMode: "cod", codAmount: 999, total: 999, shippingAddress: { zip: "411001", phone: "+91 98765 43210" }, lines: [{ quantity: 1 }], shipment: {}, ...extra });

test("ship together: candidates and checks", async () => {
  const a = o("#202811"), b = o("#202812"), c = o("#202813", { shippingAddress: { zip: "110001", phone: "9876543210" } }), d = o("#202814", { status: "ready_to_ship", shipment: { awb: "X1" } }), e = o("#202815", { shippingAddress: { zip: "411001", phone: "9000000000" } });
  const f = o("#202816", { shippingAddress: { zip: "411 001", phone: "09876543210" } });
  orders.push(a, b, c, d, e, f);
  const cands = await ship.togetherCandidates(a);
  assert.deepEqual(cands.map((x) => x.name).sort(), ["#202812", "#202816"], "pincode with a space, phone with a 0");
  assert.equal((await ship.togetherOrders({}, a, [b._id])).length, 1);
  await assert.rejects(ship.togetherOrders({}, a, [c._id]), /pincode/);
  await assert.rejects(ship.togetherOrders({}, a, [d._id]), /already booked/);
  await assert.rejects(ship.togetherOrders({}, a, [e._id]), /another phone/);
});
