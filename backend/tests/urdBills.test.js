// Unregistered purchases: the company's own consecutive numeric Bill# series (continues from the highest one).
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const bills = install(require("../src/models/Bill"));
const vendors = install(require("../src/models/Vendor"));
const { nextUrd, isUnregistered } = require("../src/routes/bills")._urd;

test("URD series: next after the highest numeric Bill# of unregistered vendors only", async () => {
  const org = new mongoose.Types.ObjectId();
  const u1 = new mongoose.Types.ObjectId();
  const u2 = new mongoose.Types.ObjectId();
  const reg = new mongoose.Types.ObjectId();
  vendors.push({ _id: u1, organization: org, gstin: "", gstTreatment: "unregistered" }, { _id: u2, organization: org, gstin: "" }, { _id: reg, organization: org, gstin: "09AAAAA0000A1Z5" });
  const now = new Date("2026-12-18");
  assert.equal(await nextUrd(org, now), "1");
  bills.push(
    { organization: org, vendor: u1, billNumber: "197" },
    { organization: org, vendor: u2, billNumber: "198" },
    { organization: org, vendor: u1, billNumber: "CASH-5" },
    { organization: org, vendor: reg, billNumber: "5000" },
    { organization: new mongoose.Types.ObjectId(), vendor: u1, billNumber: "900" }
  );
  assert.equal(await nextUrd(org, now), "199");
  // next financial year (from 1 April 2027, India time): URP/27-28/0001 …, restarting every year
  assert.equal(await nextUrd(org, new Date("2027-03-31T10:00:00Z")), "199");
  assert.equal(await nextUrd(org, new Date("2027-03-31T20:00:00Z")), "URP/27-28/0001");
  bills.push({ organization: org, vendor: u1, billNumber: "URP/27-28/0001" }, { organization: org, vendor: u2, billNumber: "URP/27-28/0002" });
  assert.equal(await nextUrd(org, new Date("2027-06-01")), "URP/27-28/0003");
  assert.equal(await nextUrd(org, new Date("2028-04-02")), "URP/28-29/0001");
});

test("unregistered = no GSTIN (not an overseas supplier)", () => {
  assert.equal(isUnregistered({ gstin: "", gstTreatment: "unregistered" }), true);
  assert.equal(isUnregistered({ gstin: "09AAAAA0000A1Z5", gstTreatment: "registered" }), false);
  assert.equal(isUnregistered({ gstin: "", gstTreatment: "overseas" }), false);
});
