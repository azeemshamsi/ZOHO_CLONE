// R4: QC line checks and the stage map for "Refund instead".
const test = require("node:test");
const assert = require("node:assert");
const QC = require("../src/utils/returns/qc");
const E = require("../src/utils/returns/engine");

const r = { number: "RR-00001", items: [{ lineId: "L1", sku: "A1", title: "Stool", quantity: 3 }] };

test("QC lines must add up to what was expected", () => {
  assert.throws(() => QC.checkLines(r, [{ lineId: "L1", good: 2, damaged: 0, missing: 0 }]), /must be 3/);
  assert.throws(() => QC.checkLines(r, [{ lineId: "L1", good: 1.5, damaged: 1.5, missing: 0 }]), /whole numbers/);
  assert.throws(() => QC.checkLines(r, []), /Enter the check/);
  assert.throws(() => QC.checkLines(r, [{ lineId: "L1", good: 3, damaged: 0, missing: 0 }, { lineId: "X", good: 1, damaged: 0, missing: 0 }]), /isn't on/);
  const ok = QC.checkLines(r, [{ lineId: "L1", good: 1, damaged: 1, missing: 1, note: " leg ", rack: "not-an-id", photos: ["0123456789abcdef01234567", "bad"] }]);
  assert.deepEqual([ok[0].good, ok[0].damaged, ok[0].missing, ok[0].note, ok[0].rack, ok[0].photos.length], [1, 1, 1, "leg", "", 1]);
});

test("QC draft lines default to everything good", () => {
  assert.deepEqual(QC.qcLines(r).map((l) => [l.good, l.damaged, l.missing, l.expected]), [[3, 0, 0, 3]]);
});

test("refund_waiting: app sees approved; it only moves to refund to issue (or cancelled); it blocks the item", () => {
  assert.equal(E.statusOfStage("refund_waiting"), "approved");
  assert.ok(E.canMove("refund_waiting", "refund_pending"));
  assert.ok(!E.canMove("refund_waiting", "refunded"));
  assert.ok(E.BLOCKING.includes("refund_waiting"));
  assert.ok(!E.canMove("received", "completed"), "received → QC first");
});
