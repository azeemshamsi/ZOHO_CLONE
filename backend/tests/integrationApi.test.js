const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const { normPhone } = require("../src/utils/integration/phone");
const { normalise } = require("../src/utils/shopify/sync");
const { fakeOrder } = require("../src/utils/integration/fakeShopify");
const R = require("../src/utils/integration/rules");
const W = require("../src/utils/integration/webhooks");
const C = require("../src/utils/integration/core");
const E = require("../src/utils/integration/events");

test("phone numbers normalise to one form; partial numbers don't match", () => {
  for (const v of ["9876543210", "+91 98765 43210", "09876543210", "919876543210", "+91-9876543210"]) assert.strictEqual(normPhone(v), "+919876543210");
  assert.strictEqual(normPhone("98765"), "");
  assert.strictEqual(normPhone("+971501234567"), "+971501234567");
});

const L = [{ sku: "A", price: 2000 }];
const mode = (o) => {
  const n = normalise(o);
  return [n.paymentMode, n.prepaidAmount, n.codAmount];
};
test("app orders: COD, COD marked paid with the COD tag, Cashfree paid", () => {
  assert.deepStrictEqual(mode(fakeOrder({ number: 1, phone: "9000000001", lines: L, pay: "cod" })), ["cod", 0, 2000]);
  assert.deepStrictEqual(mode(fakeOrder({ number: 2, phone: "9000000001", lines: L, pay: "cod_tagged", codPaid: true })), ["cod", 0, 2000]);
  assert.deepStrictEqual(mode(fakeOrder({ number: 3, phone: "9000000001", lines: L, pay: "prepaid_cashfree" })), ["prepaid", 2000, 0]);
  // Without the COD tag, a COD order marked paid on delivery reads as prepaid — why the app adds "COD".
  assert.strictEqual(mode(fakeOrder({ number: 4, phone: "9000000001", lines: L, pay: "cod", codPaid: true }))[0], "prepaid");
});
test("store credit + COD reads as partial with COD = the rest (with the COD tag, also after cash is marked paid)", () => {
  assert.deepStrictEqual(mode(fakeOrder({ number: 5, phone: "9000000001", lines: L, pay: "store_credit_cod" })), ["partial", 500, 1500]);
  assert.deepStrictEqual(mode(fakeOrder({ number: 6, phone: "9000000001", lines: L, pay: "store_credit_cod", codPaid: true })), ["partial", 500, 1500]);
  assert.deepStrictEqual(mode(fakeOrder({ number: 7, phone: "9000000001", lines: L, pay: "store_credit_online" })), ["prepaid", 2000, 0]);
});

const policy = {
  returns: { windowDays: 7, saleNoReturn: true, saleTags: ["sale"], nonReturnableTags: ["custom-made"], reasons: ["damaged_in_transit", "defective", "wrong_product", "size_colour_exchange", "other"].map((code) => ({ code, label: code })), videoRequired: true, photosAllowed: true },
  cancel: { windowMinutes: 60, beforeBookingOnly: true, saleNoCancel: true },
};
const order = (o) => ({ _id: "x", status: "delivered", deliveredAt: new Date(Date.now() - 2 * 86400000), orderDate: new Date(), lines: [], ...o });

test("cancel: within 1 hour, before booking, no sale items", () => {
  assert.strictEqual(R.cancelCheck(order({ status: "new", orderDate: new Date(Date.now() - 30 * 60000), lines: [{ quantity: 1, discount: 0, tags: [] }] }), policy).ok, true);
  assert.strictEqual(R.cancelCheck(order({ status: "new", orderDate: new Date(Date.now() - 61 * 60000) }), policy).code, "window_passed");
  assert.strictEqual(R.cancelCheck(order({ status: "ready_to_ship", shipment: { awb: "X" } }), policy).code, "courier_booked");
  assert.strictEqual(R.cancelCheck(order({ status: "new", lines: [{ quantity: 1, discount: 100, tags: [] }] }), policy).code, "sale_item");
});

test("returns: window, sale and custom-made lines are replacement-only for damage / defect", async () => {
  const AppReturn = require("../src/models/Integration_App").AppReturn;
  const orig = AppReturn.find;
  AppReturn.find = () => ({ lean: async () => [] });
  try {
    const e = await R.eligibility(order({ lines: [{ lineId: "1", sku: "N", quantity: 1, discount: 0, tags: [] }, { lineId: "2", sku: "S", quantity: 1, discount: 500, tags: [] }, { lineId: "3", sku: "C", quantity: 1, discount: 0, tags: ["Custom-Made"] }] }), policy);
    assert.strictEqual(e.eligible, true);
    assert.deepStrictEqual(e.lines[0].allowed_types, ["return", "replacement", "exchange"]);
    assert.deepStrictEqual(e.lines[1].allowed_types, ["replacement"]);
    assert.deepStrictEqual(e.lines[1].allowed_reasons, ["damaged_in_transit", "defective", "wrong_product"]);
    assert.deepStrictEqual(e.lines[2].allowed_types, ["replacement"]);
    const late = await R.eligibility(order({ deliveredAt: new Date(Date.now() - 8 * 86400000), lines: [{ lineId: "1", quantity: 1, tags: [] }] }), policy);
    assert.strictEqual(late.eligible, false);
    assert.match(late.reason, /7-day/);
  } finally {
    AppReturn.find = orig;
  }
});

test("webhook signature: HMAC-SHA256 over '<t>.<body>'", () => {
  const body = JSON.stringify({ a: 1 });
  const sig = W.sign("whsec_x", body, 1700000000);
  assert.strictEqual(sig, `t=1700000000,v1=${crypto.createHmac("sha256", "whsec_x").update(`1700000000.${body}`).digest("hex")}`);
});
test("webhook URLs: public https only", async () => {
  await assert.rejects(W.checkUrl("http://example.com/x"), /https/);
  await assert.rejects(W.checkUrl("https://127.0.0.1/x"), /public/);
  await assert.rejects(W.checkUrl("https://10.0.0.5/x"), /public/);
  await assert.rejects(W.checkUrl("https://user:pw@example.com/x"), /user name/);
  assert.strictEqual(W.privateIp("192.168.1.2"), true);
  assert.strictEqual(W.privateIp("8.8.8.8"), false);
});
test("API keys: format, environment prefix, only a hash kept", () => {
  const k = C.newKeyString("test");
  assert.match(k, /^oxk_test_[A-Za-z0-9]{40}$/);
  assert.strictEqual(C.sha(k).length, 64);
  assert.notStrictEqual(C.newKeyString("test"), k);
});
test("signed file links expire and can't be altered", () => {
  const { url } = C.signLink("invoice", "abc", 15);
  const token = url.split("/files/")[1];
  assert.deepStrictEqual(C.readLink(token).i, "abc");
  assert.strictEqual(C.readLink(token.replace(/.$/, (c) => (c === "A" ? "B" : "A"))), null);
});
test("order changes → webhook events", () => {
  assert.deepStrictEqual(E.eventsFor({ isNew: true }).map((x) => x[0]), ["order.created"]);
  assert.deepStrictEqual(E.eventsFor({ prevStatus: "ready_to_ship", status: "shipped", prevTrack: "", track: "in_transit" }).map((x) => x[0]), ["order.updated", "order.shipped"]);
  assert.deepStrictEqual(E.eventsFor({ prevStatus: "shipped", status: "shipped", prevTrack: "in_transit", track: "out_for_delivery" }).map((x) => x[0]), ["order.out_for_delivery"]);
  assert.deepStrictEqual(E.eventsFor({ prevStatus: "shipped", status: "rto", prevTrack: "", track: "rto" }).map((x) => x[0]), ["order.updated", "order.rto"]);
});
test("OpenAPI document builds", () => {
  const s = require("../src/utils/integration/openapi").spec();
  assert.strictEqual(s.openapi, "3.0.3");
  assert.ok(Object.keys(s.paths).length >= 25);
});
