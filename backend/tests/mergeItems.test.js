const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const stub = (rel, exp) => {
  const p = require.resolve(path.join("../src", rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
};
const items = [
  { _id: "s1", name: "Floating Wall Bracket", sku: "AFR1449", source: "shopify" },
  { _id: "t1", name: "AFR1449", sku: "", source: "tally" },
  { _id: "t2", name: "AFR1449 A", sku: "", source: "tally" },
  { _id: "t3", name: "Paint", sku: "", source: "tally" },
];
stub("models/Item.js", { find: () => ({ lean: async () => items }) });
stub("utils/inventory.js", { loadStock: async () => ({ items: { t1: { qty: 3 }, s1: { qty: 2 } } }) });
const M = require("../src/utils/mergeItems");

test("suggests a Tally item named like a Shopify SKU (exact) and with a suffix (similar)", async () => {
  const s = await M.suggestions("org");
  assert.deepStrictEqual(s.map((x) => [x.from._id, x.into._id, x.kind]), [["t1", "s1", "exact"], ["t2", "s1", "similar"]]);
  assert.strictEqual(s[0].from.qty, 3);
});
