// "Sales without stock cost": each sales line, the cost it took out of stock, and why it's low or none.
const test = require("node:test");
const assert = require("node:assert");
const inventory = require("../src/utils/inventory");
const Item = require("../src/models/Item");
const Invoice = require("../src/models/Invoice");
const Adj = require("../src/models/InventoryAdjustment");
const A = "64b000000000000000000001"; // tracked, normal
const B = "64b000000000000000000002"; // tracked, cost 0
const C = "64b000000000000000000003"; // seller product
const D = "64b000000000000000000004"; // tracked, sold below zero
const I1 = "64c000000000000000000001";
inventory.loadStock = async () => ({
  items: {
    [A]: { moves: [{ type: "Invoice", id: I1, qtyOut: 1, unitCost: 600, qty: 4 }] },
    [B]: { moves: [{ type: "Invoice", id: I1, qtyOut: 2, unitCost: 0, qty: 3 }] },
    [D]: { moves: [{ type: "Invoice", id: I1, qtyOut: 1, unitCost: 500, qty: -1 }] },
  },
  docInv: { "Inventory Adjustment|adj1": -250 },
});
const lean = (v) => ({ sort: () => ({ lean: async () => v }), lean: async () => v });
Invoice.find = () => lean([{ _id: I1, invoiceNumber: "INV-1", date: new Date("2026-11-10"), customerName: "Amazon B2C", lineItems: [
  { item: A, name: "Chair", quantity: 1, amount: 1000 },
  { item: B, name: "Stool", quantity: 2, amount: 2000 },
  { item: C, name: "Seller lamp", quantity: 1, amount: 500 },
  { name: "Amazon order money-only", quantity: 1, amount: 3000 },
  { item: D, name: "Table", quantity: 1, amount: 4000 },
] }]);
Adj.find = () => lean([{ _id: "adj1" }]);
Item.find = () => lean([
  { _id: A, name: "Chair", sku: "A1", trackInventory: true },
  { _id: B, name: "Stool", sku: "B1", trackInventory: true },
  { _id: C, name: "Seller lamp", sku: "C1", trackInventory: false, seller: "s1" },
  { _id: D, name: "Table", sku: "D1", trackInventory: true },
]);
const { REPORTS } = require("../src/utils/reportCatalog");

test("each line gets its reason and cost; the note sums it up", async () => {
  const d = await REPORTS["sales-stock-cost"]({ org: "o" }, { from: "2026-11-01", to: "2026-11-30" });
  const by = Object.fromEntries(d.rows.map((r) => [r.product.split(" · ").pop(), [r.reason.slice(0, 2), r.cost]]));
  assert.deepStrictEqual(by, {
    Chair: ["7.", 600],
    Stool: ["4.", 0],
    "Seller lamp": ["3.", 0],
    "Amazon order money-only": ["1.", 0],
    Table: ["5.", 500],
  });
  assert.match(d.note, /10,500\.00 took ₹1,100\.00/);
  assert.match(d.note, /₹5,500\.00 of sales took no cost/);
  assert.match(d.note, /₹250\.00/);
});
