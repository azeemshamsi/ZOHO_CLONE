// No cost price on the item → it's costed at 30% of its selling price (below-zero sales, returns with no price).
const test = require("node:test");
const assert = require("node:assert");
const { computeStock, defaultCost } = require("../src/utils/inventory");

test("default cost: cost price when set, else 30% of the selling price", () => {
  assert.equal(defaultCost({ purchaseRate: 400, rate: 1000 }), 400);
  assert.equal(defaultCost({ purchaseRate: 0, rate: 2844.5 }), 853.35);
  assert.equal(defaultCost({}), 0);
});

test("a sale with no stock and no cost price takes 30% of the selling price out", () => {
  const it = { _id: "i1", trackInventory: true, rate: 1000, purchaseRate: 0 };
  const r = computeStock({
    items: [it],
    invoices: [{ _id: "inv1", status: "sent", date: new Date("2026-12-10"), createdAt: new Date("2026-12-10"), lineItems: [{ item: "i1", quantity: 2, amount: 2000 }] }],
  });
  assert.equal(r.docCost["Invoice|inv1"], 600);
  assert.equal(r.items.i1.qty, -2);
});
