// Blue Dart's reference (20 letters/digits): box 2 of a long order number must not repeat box 1's.
const test = require("node:test");
const assert = require("node:assert");
const { bdRef } = require("../src/utils/couriers");

test("short Shopify order numbers are unchanged", () => {
  assert.equal(bdRef("201265"), "201265");
  assert.equal(bdRef("201265-2"), "201265R2");
  assert.equal(bdRef("201265-B2"), "201265B2");
  assert.equal(bdRef("SH/26-27/381"), "SH2627381");
});

test("a 20-character Flipkart number keeps its box suffix, so each box is different", () => {
  const b1 = bdRef("OD339331634448734100");
  const b2 = bdRef("OD339331634448734100-B2");
  const rb = bdRef("OD339331634448734100-2");
  assert.equal(b1, "OD339331634448734100");
  assert.equal(b2, "339331634448734100B2");
  assert.equal(rb, "339331634448734100R2");
  for (const r of [b1, b2, rb]) assert.ok(r.length <= 20);
  assert.notEqual(b1, b2);
});

test("invoice no. is at most 10 (Blue Dart's limit); short ones unchanged", () => {
  const { bdInvoice } = require("../src/utils/couriers");
  assert.equal(bdInvoice("SH/26-27/381"), "SH2627381");
  assert.equal(bdInvoice("MG/26-27/01"), "MG262701");
  assert.equal(bdInvoice("201265-B2"), "201265");
  assert.equal(bdInvoice("OD339331634448734100"), "1634448734100".slice(-10));
  assert.equal(bdInvoice("OD339331634448734100-B2").length, 10);
});
