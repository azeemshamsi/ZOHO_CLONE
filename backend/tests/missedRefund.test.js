// 29 Dec 2026: a return that reached QC without the approve step keeps the customer's refund (Refund to issue).
const test = require("node:test");
const assert = require("node:assert");
const { missedRefund } = require("../src/utils/returns/qc");

test("missedRefund: a refund request with no decision is caught; exchanges, decided or 'none' ones aren't", () => {
  const base = { type: "return", money: { method: "store_credit", refund: 2159.1 }, decision: {} };
  assert.equal(missedRefund(base), true);
  assert.equal(missedRefund({ ...base, decision: { refundMethod: "none" } }), false);
  assert.equal(missedRefund({ ...base, decision: { refundMethod: "store_credit" } }), false);
  assert.equal(missedRefund({ ...base, type: "exchange" }), false);
  assert.equal(missedRefund({ ...base, money: { method: "", refund: 100 } }), false);
  assert.equal(missedRefund({ ...base, money: { method: "bank", refund: 0 } }), false);
});
