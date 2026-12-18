// Invoice series naming the financial year: follows the invoice date and starts from 1 in each new year.
const test = require("node:test");
const assert = require("node:assert");
const { fySeries } = require("../src/utils/salesDoc");

test("SH/26-27/ rolls to SH/27-28/ from 1 April 2027 (India time) on its own counter", () => {
  assert.deepEqual(fySeries(["invoice", "SH/26-27/"], new Date("2026-12-18")), ["invoice", "SH/26-27/"]);
  assert.deepEqual(fySeries(["invoice", "SH/26-27/"], new Date("2027-03-31T19:00:00Z")), ["invoice@SH/27-28/", "SH/27-28/"]);
  assert.deepEqual(fySeries(["invoice", "SH/26-27/"], new Date("2027-03-31T10:00:00Z")), ["invoice", "SH/26-27/"]);
  assert.deepEqual(fySeries(["invoice", "SH/26-27/"], new Date("2028-06-01")), ["invoice@SH/28-29/", "SH/28-29/"]);
  assert.deepEqual(fySeries(["invoice:b1", "MG/26-27/"], new Date("2027-06-01")), ["invoice:b1@MG/27-28/", "MG/27-28/"]);
  assert.deepEqual(fySeries(["invoice", "INV-"], new Date("2027-06-01")), ["invoice", "INV-"], "no year in the prefix: unchanged");
  assert.deepEqual(fySeries(["invoice", "SH/12-34/"], new Date("2027-06-01")), ["invoice", "SH/12-34/"], "not a year pair");
});
