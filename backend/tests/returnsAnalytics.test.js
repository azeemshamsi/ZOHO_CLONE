// R7 — returns analytics and the finer Customer App permissions.
const test = require("node:test");
const assert = require("node:assert");
const A = require("../src/utils/returns/analytics");
const { permit, expand, ROLES } = require("../src/utils/roles");
const moduleOf = require("../src/routes/appRequests").moduleOf;

const d = (s) => new Date(s);
test("totals, month rate, RTO apart, converted counted once, refunds, QC, top SKUs", () => {
  const returns = [
    { type: "return", reason: "damaged", source: "app", stage: "refunded", createdAt: d("2026-11-05T05:00:00Z"), items: [{ sku: "TRAY", title: "Tray", quantity: 2, value: 1000 }], decision: { refundIssued: true, refundAmount: 900, refundMethod: "store_credit", at: d("2026-11-06T05:00:00Z") }, money: { bonus: 50 }, qc: { state: "done", lines: [{ good: 1, damaged: 1, missing: 0 }] }, history: [{ stage: "received", at: d("2026-11-09T05:00:00Z") }, { stage: "refunded", at: d("2026-11-10T05:00:00Z") }] },
    { type: "replacement", reason: "wrong_item", source: "portal", stage: "requested", createdAt: d("2026-11-20T05:00:00Z"), items: [{ sku: "TRAY", quantity: 1, value: 500 }] },
    { type: "exchange", reason: "size", source: "app", stage: "completed", createdAt: d("2026-12-02T05:00:00Z"), items: [{ sku: "BOX", quantity: 1, value: 300 }], converted: { state: "converted" } },
    { type: "return", reason: "size", source: "staff", stage: "refund_pending", createdAt: d("2026-12-03T05:00:00Z"), items: [{ sku: "BOX", quantity: 1, value: 300 }], decision: { refundAmount: 300, refundMethod: "bank" } },
    { type: "return", reason: "rto", source: "rto", stage: "completed", createdAt: d("2026-12-04T05:00:00Z"), items: [{ sku: "BOX", quantity: 1 }] },
  ];
  const delivered = [
    { deliveredAt: d("2026-11-02T05:00:00Z"), lines: [{ sku: "TRAY", quantity: 4 }] },
    { deliveredAt: d("2026-11-03T05:00:00Z"), lines: [{ sku: "BOX", quantity: 1 }] },
    { deliveredAt: d("2026-12-01T05:00:00Z"), lines: [{ sku: "BOX", quantity: 1 }] },
  ];
  const r = A.compute(returns, delivered, { reasons: [{ code: "damaged", label: "Damaged" }] });
  assert.equal(r.total, 3);
  assert.equal(r.rto, 1);
  assert.equal(r.delivered, 3);
  assert.equal(r.returnRate, 100);
  const nov = r.months.find((m) => m.month === "2026-11");
  assert.deepEqual([nov.returns, nov.delivered, nov.rate, nov.units], [2, 2, 100, 3]);
  const dec = r.months.find((m) => m.month === "2026-12");
  assert.deepEqual([dec.returns, dec.rto, dec.delivered], [1, 1, 1]);
  assert.equal(r.byReason.find((x) => x.key === "damaged").label, "Damaged");
  assert.equal(r.refunds.issued, 900);
  assert.equal(r.refunds.toIssue, 300);
  assert.equal(r.refunds.bonus, 50);
  assert.deepEqual(r.refunds.byMethod, [{ key: "store_credit", amount: 900 }]);
  assert.deepEqual([r.qc.good, r.qc.damaged, r.qc.checked], [1, 1, 1]);
  assert.equal(r.avgDays.decided, 1);
  assert.equal(r.avgDays.received, 4);
  assert.equal(r.avgDays.refunded, 5);
  assert.equal(r.topSkus[0].sku, "TRAY");
  assert.equal(r.topSkus[0].units, 3);
  assert.equal(r.topSkus[0].delivered, 4);
  assert.equal(r.topSkus[0].rate, 75);
});

test("month in India time", () => {
  assert.equal(A.monthOf("2026-11-30T19:00:00Z"), "2026-12");
});

const run = (perms, method, path) => {
  let ok = false;
  let code = 0;
  permit((req) => moduleOf(req))({ method, path, perms: expand(perms), user: {} }, { status: (c) => ((code = c), { send: () => {} }) }, () => (ok = true));
  return ok || code;
};
test("permissions: existing roles keep the same access; a custom role can take a part away", () => {
  const admin = ROLES.admin.perms;
  for (const p of ["/analytics", "/inward-sheets", "/returns/x/refund-issued", "/claims", "/reviews/x/approve", "/returns/x/pickup"]) assert.equal(run(admin, "POST", p), true, p);
  const viewer = { app_requests: "view" };
  assert.equal(run(viewer, "GET", "/analytics"), true);
  assert.equal(run(viewer, "POST", "/inward-sheets"), 403);
  const qcOnly = { app_requests: "view", "app_requests.inward": "full", "app_requests.analytics": "none" };
  assert.equal(run(qcOnly, "POST", "/inward-sheets/1/add"), true);
  assert.equal(run(qcOnly, "PUT", "/returns/x/qc"), true);
  assert.equal(run(qcOnly, "POST", "/returns/x/refund-issued"), 403);
  assert.equal(run(qcOnly, "GET", "/analytics"), 403);
  assert.equal(run(qcOnly, "GET", "/returns"), true);
  assert.equal(run({}, "GET", "/returns"), 403);
});
