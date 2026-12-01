const test = require("node:test");
const assert = require("node:assert");
const { rowOf, stateOf } = require("../src/utils/shopify/incentives");

const base = (status, incentive) => ({ _id: "o1", name: "#200123", status, total: 2500, paymentMode: "partial", incentive: { user: "u1", userName: "Rahul", source: "chat", bankAmount: 1000, rate: 1, status: "claimed", ...incentive } });

test("incentive is 1% of the full order value, payable only after delivery and approval", () => {
  assert.strictEqual(stateOf(base("shipped"))[0], "awaiting_approval");
  assert.strictEqual(stateOf(base("shipped", { status: "approved" }))[0], "awaiting_delivery");
  const r = rowOf(base("delivered", { status: "approved" }));
  assert.strictEqual(r.state, "payable");
  assert.strictEqual(r.amount, 25); // 1% of 2500, not of the 1000 paid to the bank
});

test("cancelled, RTO and returned orders earn nothing", () => {
  for (const s of ["cancelled", "rto", "return_created", "returned"]) {
    const r = rowOf(base(s, { status: "approved" }));
    assert.strictEqual(r.state, "not_eligible");
    assert.strictEqual(r.amount, 0);
  }
});

test("a paid incentive keeps the amount paid", () => {
  const r = rowOf(base("returned", { status: "approved", paid: { at: new Date(), amount: 25 } }));
  assert.strictEqual(r.state, "paid");
  assert.strictEqual(r.amount, 25);
});
