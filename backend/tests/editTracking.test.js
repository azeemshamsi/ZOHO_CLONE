// Tracking number corrected in Shopify reaches OrdexaGo; not OrdexaGo's own push, earlier AWBs or multi-box orders.
const test = require("node:test");
const assert = require("node:assert");
const { upsert } = require("../src/utils/shopify/sync");
const ShopifyOrder = require("../src/models/ShopifyOrder");
const { install } = require("./helpers/fakeModel");
const mongoose = require("mongoose");
const orders = install(ShopifyOrder);
const org = new mongoose.Types.ObjectId();
const H = 3600000;

function seed(x = {}) {
  const o = ({ _id: new mongoose.Types.ObjectId(), organization: org, shopifyId: "gid://shopify/Order/1", name: "#202258", status: "ready_to_ship", fulfillmentStatus: "FULFILLED", shopifyUpdatedAt: new Date(Date.now() - 5 * H), bookingAt: new Date(Date.now() - 5 * H), shipment: { carrier: "shadowfax", account: new mongoose.Types.ObjectId(), courierName: "Shadowfax", awb: "21453354", bookedAt: new Date(Date.now() - 5 * H), trackingUrl: "https://track.example/21453354" }, ...x });
  o.extraShipments = o.extraShipments || [];
  orders.length = 0;
  orders.push(o);
  return o;
}
const n = (num, at = Date.now()) => ({ shopifyId: "gid://shopify/Order/1", fulfillmentStatus: "FULFILLED", shopifyUpdatedAt: new Date(at), shopifyFulfillments: [{ company: "Shadowfax", number: num, url: "" }], shopifyDelivery: null, lines: [] });

const cur = () => orders[0];
test("tracking number changed in Shopify → OrdexaGo follows, account kept", async () => {
  seed();
  await upsert(org, n("SF46809565635"));
  const o = cur();
  assert.equal(o.shipment.awb, "SF46809565635");
  assert.equal(o.shipment.trackingUrl, "https://track.example/SF46809565635");
  assert.ok(o.shipment.account);
  assert.match(o.remarks, /21453354 → SF46809565635/);
});

test("not right after booking, not an earlier AWB, not multi-box", async () => {
  seed({ bookingAt: new Date(Date.now() - 5 * 60000) });
  await upsert(org, n("SF1"));
  assert.equal(cur().shipment.awb, "21453354");
  seed({ cancelledShipments: [{ awb: "OLD123" }] });
  await upsert(org, n("OLD123"));
  assert.equal(cur().shipment.awb, "21453354");
  seed({ extraShipments: [{ awb: "21453355", box: 2 }] });
  await upsert(org, n("SF2"));
  assert.equal(cur().shipment.awb, "21453354");
});
