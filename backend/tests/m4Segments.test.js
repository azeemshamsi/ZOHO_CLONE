// M4: RFM scores and groups; broadcast sending window.
const test = require("node:test");
const assert = require("node:assert");
const A = require("../src/utils/marketing/audience");
const C = require("../src/utils/marketing/campaigns");

test("RFM: scores by fifths, groups from recency + frequency", () => {
  const q = A.quintile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.equal(q(1), 1);
  assert.equal(q(10), 5);
  const days = A.quintile([1, 10, 100, 1000, 2000], false);
  assert.equal(days(1), 5, "most recent is best");
  assert.equal(days(2000), 1);
  assert.equal(A.rfmGroup(5, 5), "champions");
  assert.equal(A.rfmGroup(1, 5), "at_risk");
  assert.equal(A.rfmGroup(3, 4), "loyal");
  assert.equal(A.rfmGroup(5, 1), "new");
  assert.equal(A.rfmGroup(4, 2), "potential");
  assert.equal(A.rfmGroup(1, 1), "lost");
  assert.equal(A.rfmGroup(2, 1), "hibernating");
  assert.equal(A.rfmGroup(3, 2), "need_attention");
  const now = Date.parse("2026-12-20T00:00:00Z");
  const mk = (orders, spend, daysAgo) => ({ orders, spend, last: new Date(now - daysAgo * 86400000), states: new Set(), cities: new Set(), skus: new Set(), titles: [], modes: new Set(), tags: new Set() });
  const cs = A.addRfm([mk(9, 50000, 3), mk(1, 900, 700), mk(2, 3000, 10), mk(5, 9000, 400), mk(1, 500, 5)], now);
  assert.equal(cs[0].rfm.group, "champions");
  assert.equal(cs[1].rfm.group, "lost");
  assert.ok(A.matches(cs[0], { rfm: ["champions"] }, now));
  assert.ok(!A.matches(cs[1], { rfm: ["champions"] }, now));
});

test("broadcast window: 9 am to 9 pm India time unless switched off", () => {
  const at = (h) => new Date(Date.UTC(2026, 11, 20, h, 0) - 330 * 60000);
  assert.equal(C.inWindow({}, at(10)), true);
  assert.equal(C.inWindow({}, at(22)), false);
  assert.equal(C.inWindow({}, at(8)), false);
  assert.equal(C.inWindow({ window: false }, at(23)), true);
});
