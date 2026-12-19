// Milestone 3: R5 Shopify return sync rules, QC alert.
const test = require("node:test");
const assert = require("node:assert");
const SS = require("../src/utils/returns/shopifySync");
const QC = require("../src/utils/returns/qc");

test("R5: what a stage change does in Shopify", () => {
  assert.equal(SS.plan({}, "accepted"), "create");
  assert.equal(SS.plan({ shopify: { returnId: "g", status: "REQUESTED" } }, "accepted"), "approve");
  assert.equal(SS.plan({ shopify: { returnId: "g", status: "OPEN" } }, "accepted"), null);
  assert.equal(SS.plan({ shopify: { returnId: "g", status: "REQUESTED" } }, "rejected"), "decline");
  assert.equal(SS.plan({}, "rejected"), null);
  assert.equal(SS.plan({ shopify: { returnId: "g", status: "OPEN" } }, "cancelled"), "cancel");
  assert.equal(SS.plan({ shopify: { returnId: "g", status: "OPEN" } }, "qc_completed"), "close");
  assert.equal(SS.plan({ shopify: { returnId: "g", status: "CLOSED" } }, "completed"), null);
  assert.equal(SS.plan({ shopify: { returnId: "g", status: "OPEN" } }, "received"), null, "receipt isn't sent; QC closes it");
});

test("R5: Shopify reason handles → our reasons", () => {
  assert.equal(SS.reasonFromShopify("wrong-item"), "wrong_product");
  assert.equal(SS.reasonFromShopify("defective"), "defective");
  assert.equal(SS.reasonFromShopify("arrived-damaged"), "damaged_in_transit");
  assert.equal(SS.reasonFromShopify("size-too-small"), "size_colour_exchange");
  assert.equal(SS.reasonFromShopify("unwanted"), "other");
});

test("received, QC not done: flagged after 24 hours", () => {
  const now = Date.parse("2026-12-20T12:00:00Z");
  const r = (h, extra = {}) => ({ stage: "received", status: "closed", history: [{ stage: "received", at: new Date(now - h * 3600000) }], ...extra });
  assert.equal(QC.qcOverdue(r(25), now), true);
  assert.equal(QC.qcOverdue(r(5), now), false);
  assert.equal(QC.qcOverdue(r(30, { qc: { state: "done" } }), now), false);
  assert.equal(QC.qcOverdue({ ...r(30), stage: "qc_completed" }, now), false);
});
