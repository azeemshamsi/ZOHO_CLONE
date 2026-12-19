// GatiVia (Auditrax merchant API): rates, one-call booking, tracking, no API cancel.
const test = require("node:test");
const assert = require("node:assert");
const http = require("../src/utils/couriers/http");
const sent = [];
let reply = () => ({ status: 200, data: {} });
http.request = async (url, opts = {}) => (sent.push({ url, ...opts }), reply(url, opts));
delete require.cache[require.resolve("../src/utils/couriers/index")];
delete require.cache[require.resolve("../src/utils/couriers/rates")];
const { CARRIERS } = require("../src/utils/couriers/index");
const R = require("../src/utils/couriers/rates");
const acc = { _id: "a1", name: "GatiVia", carrier: "gativia", credentials: { apiKey: "atx_live_x" }, options: { warehouseId: "wh-1" }, pickup: { pincode: "110025" } };
const s = { reference: "202600", orderDate: new Date(), cod: true, codAmount: 1499, value: 1499, invoiceNumber: "SH/26-27/1", weight: 2, length: 30, breadth: 20, height: 10, items: [{ name: "Stool", sku: "AFR1", quantity: 1, price: 1499, hsn: "9403" }], consignee: { name: "Ravi", phone: "9876543210", email: "", address1: "Flat 2", address2: "MG Road", city: "Pune", stateName: "Maharashtra", pincode: "411001" } };

test("rates: cheapest carrier first, with the key header", async () => {
  reply = () => ({ status: 200, data: { success: true, data: [{ carrierId: "c2", carrierName: "Delhivery", totalCharge: 180, baseCharge: 140, codCharge: 40 }, { carrierId: "c1", carrierName: "Xpress", totalCharge: 120, baseCharge: 100, codCharge: 20 }] } });
  const q = await R.quoteAccount(acc, { ...s, packages: 1 });
  assert.equal(q.serviceable, true);
  assert.equal(q.charge, 120);
  assert.equal(q.courierId, "c1");
  const r = sent.at(-1);
  assert.match(r.url, /\/api\/v1\/carriers\/rates$/);
  assert.equal(r.headers["X-API-Key"], "atx_live_x");
  assert.equal(r.json.paymentMethod, "COD");
  assert.equal(r.json.destinationPincode, "411001");
});

test("book: one call, chosen carrier, AWB back", async () => {
  reply = () => ({ status: 201, data: { success: true, data: { order_id: "o1", shipment_id: "s1", awb_number: "AWB123", courier_name: "Xpress", tracking_url: "https://t/1", shipping_cost: 120 } } });
  const b = await CARRIERS.gativia.book(acc, s, { courierId: "c1" });
  assert.equal(b.awb, "AWB123");
  const r = sent.at(-1);
  assert.match(r.url, /\/api\/v1\/shipments$/);
  assert.equal(r.json.carrierId, "c1");
  assert.equal(r.json.order.paymentMethod, "COD");
  assert.equal(r.json.order.totalAmount, 1499);
  assert.equal(r.json.order.shippingAddress.addressLine2, "MG Road");
  reply = () => ({ status: 400, data: { success: false, error: { code: "BAD_REQUEST", message: "Insufficient wallet balance" } } });
  await assert.rejects(CARRIERS.gativia.book(acc, s), /Insufficient wallet balance/);
});

test("track and cancel", async () => {
  reply = () => ({ status: 200, data: { success: true, data: { shipment: { shipmentStatus: "IN_TRANSIT" }, tracking: { status: "IN_TRANSIT", activities: [{ status: "Picked up", location: "Delhi", timestamp: "2026-12-19T10:00:00Z" }] } } } });
  const t = await CARRIERS.gativia.track(acc, { awb: "AWB123" });
  assert.equal(t.status, "in_transit");
  assert.equal(t.events.length, 1);
  await assert.rejects(CARRIERS.gativia.cancel(acc, { awb: "AWB123" }), /GatiVia panel/);
});
