const test = require("node:test");
const assert = require("node:assert");
const XLSX = require("xlsx");
const { _readRows } = require("../src/utils/stockImport");

test("blocked / reserved units are taken off: VIRTUAL / Unassigned rows first, then racks", () => {
  const aoa = [
    ["SKU", "Product Name", "Warehouse", "Rack", "Actual Inventory", "Total Quantity", "Blocked / Reserved", "Virtual / Sellable"],
    ["A1", "Chair", "W", "T14", 2, 24, 24, 0],
    ["A1", "Chair", "W", "Unassigned", 22, null, null, null],
    ["B2", "Table", "W", "GATE", 27, 38, 17, 21],
    ["B2", "Table", "W", "VIRTUAL", 11, null, null, null],
    ["C3", "Stool", "W", "1001", 5, 5, 0, 5],
  ];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(aoa), "Inventory");
  const rows = _readRows(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  const q = (sku, rack) => rows.find((r) => r.sku === sku && r.rack === rack).qty;
  assert.equal(q("A1", "UNASSIGNED"), 0);
  assert.equal(q("A1", "T14"), 0);
  assert.equal(q("B2", "VIRTUAL"), 0);
  assert.equal(q("B2", "GATE"), 21);
  assert.equal(q("C3", "1001"), 5);
  assert.equal(rows.blocked.units, 41);
  assert.equal(rows.blocked.items, 2);
});
