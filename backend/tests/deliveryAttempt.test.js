// WhatsApp "delivery attempted" update: failed-delivery scans counted from the courier's events.
const test = require("node:test");
const assert = require("node:assert");
const ShopifyOrder = require("../src/models/ShopifyOrder");
const OU = require("../src/utils/marketing/orderUpdates");

const ev = (status, at) => ({ status, at: new Date(at) });

test("failed-delivery scans are counted; delivered, out-for-delivery and pickup scans are not", () => {
  const o = { shipment: { events: [ev("Picked up", "2026-12-01"), ev("Out for delivery", "2026-12-03"), ev("Undelivered - Customer not available", "2026-12-03T15:00:00Z"), ev("Pickup rescheduled", "2026-12-01"), ev("Consignee refused", "2026-12-04"), ev("Delivered", "2026-12-05")] } };
  assert.equal(ShopifyOrder.ndrCount(o), 2);
  assert.equal(OU.varsOf(o).attempt_reason, "Consignee refused");
  assert.equal(OU.varsOf({ shipment: { events: [] } }).attempt_reason, "Delivery attempted");
});

test("a new failed attempt on a shipped order triggers the update; not when RTO or delivered", () => {
  const o = { status: "shipped", orderDate: new Date() };
  const ch = { prevStatus: "shipped", status: "shipped", prevTrack: "in_transit", track: "in_transit", prevNdr: 0, ndr: 1 };
  assert.deepEqual(OU.eventsFor(ch, o), ["delivery_attempted"]);
  assert.deepEqual(OU.eventsFor({ ...ch, prevNdr: 1 }, o), []);
  assert.ok(!OU.eventsFor({ ...ch, prevStatus: "shipped", status: "rto" }, { ...o, status: "rto" }).includes("delivery_attempted"));
  assert.ok(OU.EVENTS.delivery_attempted);
  assert.ok(require("../src/models/MarketingConfig").EVENTS.includes("delivery_attempted"));
});
