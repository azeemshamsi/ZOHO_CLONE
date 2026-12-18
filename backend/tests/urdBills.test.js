// Unregistered purchases: the company's own consecutive Bill# series per financial year.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const bills = install(require("../src/models/Bill"));
const { urdPrefix, nextUrd, isUnregistered } = require("../src/routes/bills")._urd;

test("URD series: per financial year (April–March, India time), consecutive, ignores other numbers", async () => {
  assert.equal(urdPrefix(new Date("2026-12-18T10:00:00Z")), "URD/26-27/");
  assert.equal(urdPrefix(new Date("2027-03-31T20:00:00Z")), "URD/27-28/", "1 Apr 01:30 IST is the new year");
  assert.equal(urdPrefix(new Date("2027-03-31T10:00:00Z")), "URD/26-27/");
  const org = new mongoose.Types.ObjectId();
  assert.equal(await nextUrd(org, new Date("2026-12-18")), "URD/26-27/0001");
  bills.push({ organization: org, billNumber: "URD/26-27/0001" }, { organization: org, billNumber: "URD/26-27/0007" }, { organization: org, billNumber: "INV-99" }, { organization: new mongoose.Types.ObjectId(), billNumber: "URD/26-27/0050" });
  assert.equal(await nextUrd(org, new Date("2026-12-18")), "URD/26-27/0008");
  assert.equal(await nextUrd(org, new Date("2027-05-01")), "URD/27-28/0001");
});

test("unregistered = no GSTIN (not an overseas supplier)", () => {
  assert.equal(isUnregistered({ gstin: "", gstTreatment: "unregistered" }), true);
  assert.equal(isUnregistered({ gstin: "", gstTreatment: "registered" }), true);
  assert.equal(isUnregistered({ gstin: "09AAAAA0000A1Z5", gstTreatment: "registered" }), false);
  assert.equal(isUnregistered({ gstin: "", gstTreatment: "overseas" }), false);
});
