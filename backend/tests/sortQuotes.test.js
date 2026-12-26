// Courier list order: cheapest first, a rate-card price with an unchecked pincode included; no price / can't deliver last.
const test = require("node:test");
const assert = require("node:assert");
const { sortQuotes } = require("../src/utils/couriers/rates");

test("DTDC rate card (pincode not checked) comes before dearer serviceable couriers", () => {
  const rows = sortQuotes([
    { name: "Velocity · Delhivery", serviceable: true, charge: 2525 },
    { name: "DTDC", serviceable: null, charge: 433.65 },
    { name: "Bluedart Self", serviceable: null, charge: null },
    { name: "Shiprocket · DTDC Air", serviceable: true, charge: 3674.72 },
    { name: "Shadowfax", serviceable: false, charge: 300 },
  ]);
  assert.deepEqual(rows.map((r) => r.name), ["DTDC", "Velocity · Delhivery", "Shiprocket · DTDC Air", "Bluedart Self", "Shadowfax"]);
});
