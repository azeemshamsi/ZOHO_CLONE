// Flipkart 2 (inventory-only channel): one "Damaged goods" adjustment per day, edited as orders leave and come back.
const test = require("node:test");
const assert = require("node:assert");
const { Types } = require("mongoose");

const B = "../src/";
const ShopifyOrder = require(B + "models/ShopifyOrder");
const InventoryAdjustment = require(B + "models/InventoryAdjustment");
const Item = require(B + "models/Item");
const FlipkartAccount = require(B + "models/FlipkartAccount");

const oid = () => new Types.ObjectId();
const lean = (v) => ({ lean: async () => v, then: (r, j) => Promise.resolve(v).then(r, j) });
const SHIRAZ = oid();
const A = oid();
const B1 = oid();
Item.find = () => lean([{ _id: A, sku: "AFR1", name: "Table", trackInventory: true }, { _id: B1, sku: "AFR2", name: "Shelf", trackInventory: true }]);
Item.findOne = () => lean(null);

// orders in memory, with dotted-path $set / $unset and $exists filters
const orders = new Map();
const get = (o, path) => path.split(".").reduce((x, k) => (x == null ? undefined : x[k]), o);
const setPath = (o, path, v) => {
  const ks = path.split(".");
  let x = o;
  for (const k of ks.slice(0, -1)) x = x[k] = x[k] || {};
  if (v === undefined) delete x[ks.at(-1)];
  else x[ks.at(-1)] = v;
};
const matches = (o, q) => Object.entries(q).every(([k, v]) => (k === "_id" ? String(o._id) === String(v) : v && typeof v === "object" && "$exists" in v ? (get(o, k) !== undefined) === v.$exists : get(o, k) === v));
ShopifyOrder.updateOne = async (q, u) => {
  const o = [...orders.values()].find((x) => matches(x, q));
  if (!o) return { modifiedCount: 0 };
  for (const [k, v] of Object.entries(u.$set || {})) setPath(o, k, v);
  for (const k of Object.keys(u.$unset || {})) setPath(o, k, undefined);
  return { modifiedCount: 1 };
};
ShopifyOrder.find = (q) => lean([...orders.values()].filter((o) => matches(o, q)).map((o) => JSON.parse(JSON.stringify(o))));

const adjs = [];
InventoryAdjustment.findOne = async (q) => adjs.find((a) => a.autoKey === q.autoKey) || null;
InventoryAdjustment.updateOne = async (q, u) => Object.assign(adjs.find((a) => String(a._id) === String(q._id)), u.$set);
require(B + "utils/import/commit").call = async (_r, method, path, ctx, body) => {
  if (method === "POST") {
    const a = { _id: oid(), number: `IA-${adjs.length + 1}`, organization: ctx.org, ...body };
    adjs.push(a);
    return a;
  }
  const a = adjs.find((x) => path === `/${x._id}`);
  Object.assign(a, body);
  return a;
};

const acc = { _id: oid(), organization: oid(), processOrg: SHIRAZ, inventoryOnly: true, label: "Flipkart 2", inventoryFrom: new Date("2026-12-23T00:00:00+05:30"), skuMap: {} };
FlipkartAccount.findById = async () => acc;
const SO = require(B + "utils/flipkart/stockOut");
const order = (name, lines) => {
  const o = { _id: oid(), name, channel: "flipkart", status: "shipped", orderDate: new Date("2026-12-23T10:00:00+05:30"), lines, flipkart: { account: acc._id, inventoryOnly: true, label: "Flipkart 2" } };
  orders.set(String(o._id), o);
  return o;
};
const qty = (a) => Object.fromEntries(a.lines.map((l) => [String(l.item), l.quantityAdjusted]));

test("orders leaving the same day share one Damaged goods adjustment; a return takes its units off it again", async () => {
  const o1 = order("OD1", [{ sku: "AFR1", quantity: 2 }]);
  const o2 = order("OD2", [{ sku: "AFR1", quantity: 1 }, { sku: "AFR2", quantity: 1 }]);
  await SO.stockOutIfDue(o1, acc);
  await SO.stockOutIfDue(o2, acc);
  await SO.stockOutIfDue(orders.get(String(o1._id)), acc); // twice: nothing more
  assert.equal(adjs.length, 1);
  assert.equal(adjs[0].reason, "Damaged goods");
  assert.deepEqual(qty(adjs[0]), { [A]: -3, [B1]: -1 });
  assert.equal(adjs[0].status, "adjusted");

  await SO.reverseStockOut(orders.get(String(o2._id)));
  await SO.reverseStockOut(orders.get(String(o2._id))); // once only
  assert.equal(adjs.length, 1);
  assert.deepEqual(qty(adjs[0]), { [A]: -2 });

  await SO.reverseStockOut(orders.get(String(o1._id)));
  assert.equal(adjs[0].status, "draft"); // all back: kept as a draft, never deleted
});

test("not shipped yet, or placed before the channel was turned on: nothing", async () => {
  const before = adjs.length;
  assert.equal(await SO.stockOutIfDue(order("OD3", [{ sku: "AFR1", quantity: 1 }]).valueOf() && { ...orders.get([...orders.keys()].at(-1)), status: "ready_to_ship" }, acc), null);
  const old = order("OD4", [{ sku: "AFR1", quantity: 1 }]);
  old.orderDate = new Date("2026-12-20");
  assert.equal(await SO.stockOutIfDue(old, acc), null);
  assert.equal(adjs.length, before);
});
