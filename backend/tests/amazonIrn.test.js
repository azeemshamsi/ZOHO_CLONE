// 31 Dec 2026: the MTR's IRN goes on B2B invoices OrdexaGo already has (from the order, or an earlier daily upload).
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const invoices = install(require("../src/models/Invoice"));
const AI = require("../src/utils/import/amazonImport");

test("fillIrn: fills an empty IRN, never replaces one or touches a cancelled e-invoice", async () => {
  const org = new mongoose.Types.ObjectId();
  const a = { _id: new mongoose.Types.ObjectId(), organization: org, einvoice: { status: "none", irn: "" } };
  const b = { _id: new mongoose.Types.ObjectId(), organization: org, einvoice: { status: "generated", irn: "OLD" } };
  invoices.push(a, b);
  const d = { irn: "abc123irn", irnDate: "2026-12-30 14:05:00" };
  assert.equal(await AI.fillIrn([a._id, b._id], d, org, "amazon"), 1);
  assert.equal(a.einvoice.irn, "abc123irn");
  assert.equal(a.einvoice.status, "generated");
  assert.equal(b.einvoice.irn, "OLD");
});
