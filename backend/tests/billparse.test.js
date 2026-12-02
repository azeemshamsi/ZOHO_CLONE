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

test("learning from the last bill: month names move to the new bill's month", () => {
  const { _shiftMonth: s } = require("../src/routes/billScan");
  const a = new Date("2026-11-01T00:00:00+05:30");
  const b = new Date("2026-12-01T00:00:00+05:30");
  assert.strictEqual(s("Meta ads Nov-26", a, b), "Meta ads Dec-26");
  assert.strictEqual(s("Advertising November 2026", a, b), "Advertising December 2026");
  assert.strictEqual(s("Rent for 11/2026", a, b), "Rent for 12/2026");
  assert.strictEqual(s("Novelty items", a, b), "Novelty items");
  assert.strictEqual(s("Ads Dec 2026", new Date("2026-12-05T00:00:00+05:30"), new Date("2027-01-05T00:00:00+05:30")), "Ads Jan 2027");
});
