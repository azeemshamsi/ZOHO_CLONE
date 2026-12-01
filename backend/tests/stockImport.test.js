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
  { _id: "i1", name: "Chair", sku: "AFR1", trackInventory: true, virtualStock: 5, purchaseRate: 100 },
  { _id: "i2", name: "Table", sku: "AFR2", trackInventory: true, virtualStock: 0, purchaseRate: 0 },
];
const created = { racks: [], moves: [], adj: [], items: [] };
stub("models/Item.js", { find: () => q(items), updateOne: async (f, u) => created.items.push([f._id, u]) });
stub("models/Rack.js", { find: () => q([{ _id: "r1", code: "T11", warehouse: null }]), create: async (d) => (created.racks.push(d), { _id: "new" }) });
stub("models/RackMove.js", { find: () => q([{ item: "i1", to: "r1", qty: 1 }]), create: async (d) => created.moves.push(d) });
stub("models/Warehouse.js", { find: () => q([{ _id: "w1", name: "Main", primary: true }]) });
stub("models/InventoryAdjustment.js", { exists: async () => false, create: async (d) => (created.adj.push(d), { _id: "a1" }) });
stub("models/ShopifyStore.js", { findOne: () => q({ inventorySync: true }) });
stub("models/Counter.js", { nextNumber: async () => "IA-99" });
stub("utils/stockview.js", { stockView: async () => ({ rows: [{ _id: "i1", unassigned: [{ warehouse: "w1", qty: 1 }] }, { _id: "i2", unassigned: [] }] }) });
const S = require("../src/utils/stockImport");

const file = () => {
  const ws = XLSX.utils.aoa_to_sheet([
    ["SKU", "Product Name", "Warehouse", "Rack", "Actual Inventory"],
    ["AFR1", "Chair", "Wooden Twist", "Unassigned", 10],
    ["AFR1", "Chair", "Wooden Twist", "VIRTUAL", 3],
    ["AFR1", "Chair", "Wooden Twist", "T11", 4],
    ["AFR2", "Table", "Wooden Twist", "GATE", 2],
    ["AFR9", "Missing", "Wooden Twist", "Unassigned", 7],
    ["AFR2", "Table", "Wooden Twist", "T13", -1],
  ]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Inventory");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
};

test("preview: unassigned + VIRTUAL → virtual stock, racks → rack stock, missing SKUs listed", async () => {
  const p = await S.preview("org", file());
  assert.deepStrictEqual(p.missing.map((m) => [m.sku, m.qty]), [["AFR9", 7]]);
  assert.deepStrictEqual(p.virtual.changes, [{ item: "i1", sku: "AFR1", name: "Chair", from: 5, to: 13 }]);
  const t11 = p.racks.moves.find((m) => m.rack === "T11");
  assert.deepStrictEqual([t11.now, t11.target, t11.move, t11.fromFree, t11.added], [1, 4, 3, 1, 2]);
  assert.deepStrictEqual(p.racks.create.map((r) => r.code), ["GATE"]);
  assert.strictEqual(p.adjustments[0].qty, 4); // 2 chairs + 2 tables not yet in stock
  assert.strictEqual(p.skipped.length, 1); // negative
  assert.strictEqual(created.items.length + created.moves.length + created.adj.length, 0); // preview writes nothing
});

test("apply: draft adjustment, rack put-away, virtual replaced", async () => {
  const r = await S.apply("org", { name: "Admin" }, file());
  assert.strictEqual(created.adj[0].status, "draft");
  assert.deepStrictEqual(created.items, [["i1", { virtualStock: 13 }]]);
  assert.strictEqual(created.racks[0].code, "GATE");
  assert.strictEqual(r.done.rackMoves, 1); // GATE id only known after create in the real DB; T11 moved
});
