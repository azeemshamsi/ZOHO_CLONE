const test = require("node:test");
const assert = require("node:assert");

test("total: 'Invoice Total' wins over a table header with a SAC code and the word Total", () => {
  const { parseBill } = require("../src/utils/billparse");
  const r = parseBill(
    [
      "GST: 06AABCF5150G1ZZ",
      "Invoice #: 2380978950",
      "Invoice Date: 01-Dec-2026",
      "Payment Terms: NET 30",
      "GST Reg.No: 09ADVFS0745G1ZL",
      "Line# Description - Advertising Services SAC 998365 Campaign Label Total",
      "1 ADVANTAGE PLUS CAMPAIGN 111,762.59",
      "Facebook India Online Services Citibank N.A. Subtotal: 601,259.33",
      "IGST @ 18 % : 108,226.68",
      "Services Pvt. Ltd., Invoice Total: 709,486.01",
    ],
    { ownGstins: ["09ADVFS0745G1ZL"] },
  );
  assert.strictEqual(r.total, 709486.01);
  assert.strictEqual(r.taxable, 601259.33);
  assert.strictEqual(r.adjustment, 0);
  assert.strictEqual(r.dueDate.toISOString().slice(0, 10), "2026-12-31");
});
