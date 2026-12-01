const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const stub = (rel, exp) => {
  const p = require.resolve(path.join("../src", rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
};
const lean = (v) => ({ lean: async () => v, sort: () => ({ lean: async () => v }) });
const day = new Date("2026-11-10T10:00:00+05:30");
const orders = [
  // Delivered: 2 chairs ₹2,360 incl. 18% GST (₹2,000), courier billed ₹236.
  { name: "#1", orderDate: day, status: "delivered", shippingTotal: 100, lines: [{ item: "i1", quantity: 2, total: 2360, shopifyTaxRate: 18 }], shipment: { awb: "A1", bill: { lines: [{ amount: 200, gross: 236 }] } } },
  // RTO: no sale, courier (forward + return) billed ₹400 is a loss.
  { name: "#2", orderDate: day, status: "rto", shippingTotal: 50, lines: [{ item: "i1", quantity: 1, total: 1180, shopifyTaxRate: 18 }], shipment: { awb: "A2", bill: { lines: [{ amount: 400, gross: 400 }] } } },
  { name: "#3", orderDate: day, status: "cancelled", lines: [{ item: "i1", quantity: 5, total: 5900 }] },
];
stub("models/ShopifyOrder.js", { find: () => lean(orders) });
stub("models/Item.js", { find: () => ({ select: () => lean([{ _id: "i1", name: "Chair", sku: "C1", taxRate: 18, zakatCost: 300 }]) }) });
stub("models/ShopifyStore.js", { findOne: () => lean(null) });
stub("models/PrivateSpend.js", { find: () => lean([{ date: day, channel: "meta", amount: 500 }, { date: day, channel: "google", amount: 100 }]) });
stub("utils/marketing/match.js", { storeOrgFor: async (o) => o });
const P = require("../src/utils/privateProfit");

test("private profit: sale excl. GST − zakat cost − courier bills; marketing in the aggregate only", async () => {
  const r = await P.report("org", { from: "2026-11-01", to: "2026-11-30" });
  const chair = r.rows[0];
  assert.deepStrictEqual([chair.units, chair.returnedUnits, chair.revenue, chair.zakat, chair.courier, chair.profit], [2, 1, 2000, 600, 636, 764]);
  assert.strictEqual(r.totals.orders, 2);
  assert.strictEqual(r.totals.marketing, 600);
  assert.strictEqual(r.totals.net, 764 + 100 - 600); // + shipping charged on the delivered order
});
