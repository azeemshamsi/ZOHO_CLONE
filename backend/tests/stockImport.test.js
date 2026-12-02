const test = require("node:test");
const assert = require("node:assert");
const path = require("path");
const XLSX = require("xlsx");

const stub = (rel, exp) => {
  const p = require.resolve(path.join("../src", rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
};
const q = (v) => ({ lean: async () => v });
const items = [
  { _id: "i1", name: "Chair", sku: "AFR1", trackInventory: true, virtualStock: 5, purchaseRate: 100, rate: 800, openingStock: 2, openingStockRate: 100, openingWarehouse: null },
  { _id: "i2", name: "Table", sku: "AFR2", trackInventory: true, virtualStock: 0, purchaseRate: 0, rate: 500 },
];
const created = { racks: [], moves: [], adj: [], items: [] };
const qq = (v) => ({ lean: async () => v, select: () => ({ lean: async () => v.map((i) => ({ _id: i._id })) }) });
stub("models/Item.js", {
  find: () => qq(items),
  updateOne: async (f, u) => created.items.push([f._id, u]),
  updateMany: async () => ({}),
  bulkWrite: async (ops) => ops.forEach((o) => created.items.push([o.updateOne.filter._id, o.updateOne.update.$set])),
});
stub("models/Rack.js", { find: () => q([{ _id: "r1", code: "T11", warehouse: null }]), create: async (d) => (created.racks.push(d), { _id: "new" }) });
stub("models/RackMove.js", { find: () => q([{ item: "i1", to: "r1", qty: 1 }]), create: async (d) => created.moves.push(d) });
stub("models/Warehouse.js", { find: () => q([{ _id: "w1", name: "Main", primary: true }]) });
stub("models/InventoryAdjustment.js", { find: () => q([]), deleteOne: async () => created.adj.push("del") });
stub("models/ShopifyStore.js", { findOne: () => ({ lean: async () => ({ inventorySync: true }), then: (res) => res({ connected: true, organization: "org" }) }) });
stub("utils/marketing/match.js", { storeOrgFor: async (o) => o });
stub("utils/shopify/client.js", { gql: async () => ({ productVariants: { nodes: [{ id: "gid://shopify/ProductVariant/9", sku: "afr9", title: "Default Title", price: "999", product: { title: "Missing" }, inventoryItem: { id: "inv9" } }] } }) });
const madeFromShopify = [];
stub("utils/shopify/catalog.js", { itemFor: async (org, line) => (madeFromShopify.push(line.sku), { item: { _id: "i9" }, created: true }) });
stub("models/Counter.js", { nextNumber: async () => "IA-99" });
stub("utils/stockview.js", { stockView: async () => ({ rows: [{ _id: "i1", unassigned: [{ warehouse: "w1", qty: 1 }] }, { _id: "i2", unassigned: [{ warehouse: "w1", qty: -1 }] }] }) });
const S = require("../src/utils/stockImport");

const file = () => {
  const ws = XLSX.utils.aoa_to_sheet([
    ["SKU", "Product Name", "Warehouse", "Rack", "Actual Inventory", "Cost Price", "Selling Price"],
    ["AFR1", "Chair", "Wooden Twist", "Unassigned", 10, 0, 1000],
    ["AFR1", "Chair", "Wooden Twist", "VIRTUAL", 3, 0, 1000],
    ["AFR1", "Chair", "Wooden Twist", "T11", 4, 0, 1000],
    ["AFR2", "Table", "Wooden Twist", "GATE", 2, 0, ""],
    ["AFR9", "Missing", "Wooden Twist", "Unassigned", 7, 0, 99],
    ["AFR2", "Table", "Wooden Twist", "T13", -1, 0, 0],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Inventory");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};

test("preview: unassigned + VIRTUAL → virtual stock, racks → rack stock, missing SKUs listed", async () => {
  const p = await S.preview("org", file());
  // AFR9 isn't in OrdexaGo but is on Shopify: it will be created, not skipped.
  assert.deepStrictEqual(p.missing, []);
  assert.deepStrictEqual(p.fromShopify.map((m) => [m.sku, m.qty]), [["afr9", 7]]);
  assert.ok(p.virtual.changes.some((v) => v.item === "new:AFR9" && v.to === 7)); // counted in the preview
  assert.deepStrictEqual(p.virtual.changes[0], { item: "i1", sku: "AFR1", name: "Chair", from: 5, to: 13 });
  const t11 = p.racks.moves.find((m) => m.rack === "T11");
  assert.deepStrictEqual([t11.now, t11.target, t11.move, t11.fromFree, t11.added], [1, 4, 3, 1, 2]);
  assert.deepStrictEqual(p.racks.create.map((r) => r.code), ["GATE"]);
  // Opening stock at 30% of the selling price: chair 2 × ₹300 (file price 1000); table 2 + 1 already sold × ₹150 (item price 500).
  const chair = p.opening.rows.find((o) => o.sku === "AFR1");
  const table = p.opening.rows.find((o) => o.sku === "AFR2");
  assert.deepStrictEqual([chair.addQty, chair.cost, chair.value, chair.newOpening, chair.newRate], [2, 300, 600, 4, 200]);
  assert.deepStrictEqual([table.addQty, table.sold, table.cost, table.value, table.priceFrom], [3, 1, 150, 450, "item"]);
  assert.strictEqual(p.accounts.inventory, 1050);
  assert.strictEqual(p.skipped.length, 0);
  assert.strictEqual(p.negatives.length, 1); // negative → 10 virtual
  assert.ok(p.virtual.changes.some((v) => v.item === "i2" && v.to === 10));
  assert.strictEqual(created.items.length + created.moves.length + created.adj.length, 0); // preview writes nothing
});

test("apply: opening stock, rack put-away, virtual replaced", async () => {
  const r = await S.apply("org", { name: "Admin" }, file(), { date: "2026-12-01" });
  const upd = (id, k) => created.items.find(([i, u]) => i === id && k in u)?.[1][k];
  assert.strictEqual(upd("i1", "virtualStock"), 13);
  assert.strictEqual(upd("i2", "virtualStock"), 10);
  assert.strictEqual(upd("i1", "openingStock"), 4);
  assert.strictEqual(upd("i2", "openingStock"), 3);
  assert.strictEqual(r.done.openingValue, 1050);
  assert.deepStrictEqual(madeFromShopify, ["afr9"]);
  assert.strictEqual(created.racks[0].code, "GATE");
  assert.strictEqual(r.done.rackMoves, 1); // GATE id only known after create in the real DB; T11 moved
});

test("tracking off: rack stock imported and tracking turned on; SHOPIFY-<variant id> SKUs match the linked item", async () => {
  items.push({ _id: "i3", name: "Lamp", sku: "", shopifyVariantId: "gid://shopify/ProductVariant/42959535407260", trackInventory: false, virtualStock: 0, rate: 1000 });
  const ws = XLSX.utils.aoa_to_sheet([
    ["SKU", "Product Name", "Warehouse", "Rack", "Actual Inventory", "Cost Price", "Selling Price"],
    ["SHOPIFY-42959535407260", "Lamp", "W", "1001", 1, 0, 1000],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Inventory");
  const p = await S.preview("org", XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  assert.deepStrictEqual(p.missing, []);
  assert.deepStrictEqual(p.trackOn.map((t) => t.item), ["i3"]);
  assert.strictEqual(p.opening.rows[0].value, 300);
});
