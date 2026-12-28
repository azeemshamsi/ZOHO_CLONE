// Shipway (app.shipway.com/api): Basic auth, rates, one-call booking with label, tracking, cancel.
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
const acc = { _id: "sw1", name: "Shipway", carrier: "shipway", credentials: { email: "me@shop.in", licenceKey: "LK1" }, options: { warehouseId: "6430" }, pickup: { pincode: "110025" } };
const s = { reference: "202601", orderDate: new Date(), cod: true, codAmount: 1499, value: 1499, invoiceNumber: "SH/26-27/9", weight: 2, length: 30, breadth: 20, height: 10, items: [{ name: "Stool", sku: "AFR1", quantity: 1, price: 1499 }], consignee: { name: "Ravi Kumar", phone: "9876543210", email: "", address1: "Flat 2", address2: "MG Road", city: "Pune", stateName: "Maharashtra", pincode: "411001" } };

test("rates: cheapest courier first, Basic auth with email:licence key", async () => {
  reply = () => ({ status: 200, data: { success: "success", rate_card: [{ carrier_id: 7377, courier_name: "Shipway Bluedart (0.5kg)", delivery_charge: 150, rto_charge: 140, zone: 3 }, { carrier_id: 7666, courier_name: "Shipway Delhivery (0.5kg)", delivery_charge: 95, rto_charge: 90, zone: 3 }] } });
  const q = await R.quoteAccount(acc, { ...s, packages: 1 });
  assert.equal(q.serviceable, true);
  assert.equal(q.charge, 95);
  assert.equal(q.courierId, "7666");
  const r = sent.at(-1);
  assert.match(r.url, /\/api\/getshipwaycarrierrates\?fromPincode=110025&toPincode=411001&paymentType=cod/);
  assert.match(r.url, /cummulativePrice=1499/);
  assert.equal(r.headers.authorization, `Basic ${Buffer.from("me@shop.in:LK1").toString("base64")}`);
});

test("book: chosen courier, AWB and label back; an order number Shipway already has gets -2", async () => {
  let n = 0;
  reply = () => (++n === 1 ? { status: 200, data: { success: false, message: "Order id already exists." } } : { status: 200, data: { success: true, message: "Order has been added successfully.", awb_response: { success: true, AWB: "1333110020164", carrier_id: "7666", shipping_url: "https://app.shipway.com/shipping_labels/x_thermal.pdf" } } });
  const b = await CARRIERS.shipway.book(acc, s, { courierId: "7666" });
  assert.equal(b.awb, "1333110020164");
  assert.match(b.labelUrl, /thermal\.pdf$/);
  const r = sent.at(-1);
  assert.match(r.url, /\/api\/v2orders$/);
  assert.equal(r.json.order_id, "202601-2");
  assert.equal(r.json.carrier_id, 7666);
  assert.equal(r.json.payment_type, "C");
  assert.equal(r.json.order_weight, "2000");
  assert.equal(r.json.shipping_firstname, "Ravi");
  assert.equal(r.json.warehouse_id, "6430");
  reply = () => ({ status: 200, data: { success: false, message: "warehouse_id not exists." } });
  await assert.rejects(CARRIERS.shipway.book(acc, s), /warehouse_id not exists/);
});

test("track and cancel", async () => {
  reply = () => ({ status: 200, data: [{ awb: 1333110020164, tracking_details: { shipment_status: "OFD", shipment_details: [{ current_status: "Out for Delivery" }], track_url: "https://x.shipway.com/t/1", tracking_history: [{ status: "Picked up", location: "Delhi", timestamp: "2026-12-28 10:00:00" }] } }] });
  const t = await CARRIERS.shipway.track(acc, { awb: "1333110020164" });
  assert.equal(t.status, "out_for_delivery");
  assert.equal(t.events.length, 1);
  assert.equal(t.trackingUrl, "https://x.shipway.com/t/1");
  reply = () => ({ status: 200, data: { error: false, success: true, shipment_success_tracking_numbers: "1333110020164", shipment_failed_tracking_numbers: "" } });
  await CARRIERS.shipway.cancel(acc, { awb: "1333110020164" });
  assert.deepEqual(sent.at(-1).json, { awb_number: ["1333110020164"] });
  reply = () => ({ status: 200, data: { error: false, success: true, message: "0 out of 1", shipment_failed_tracking_numbers: "1333110020164" } });
  await assert.rejects(CARRIERS.shipway.cancel(acc, { awb: "1333110020164" }), /couldn't cancel/);
});
