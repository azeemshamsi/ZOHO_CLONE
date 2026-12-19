// Racks in daily work: pick list by rack, picked-from rack recorded once, put-back rack for returns.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const orders = install(require("../src/models/ShopifyOrder"));
const items = install(require("../src/models/Item"));
const racks = install(require("../src/models/Rack"));
const moves = install(require("../src/models/RackMove"));
const SV = require("../src/utils/stockview");
const id = () => new mongoose.Types.ObjectId();
const org = id();
const A1 = { _id: id(), organization: org, code: "A1", warehouse: null, active: true };
const B2 = { _id: id(), organization: org, code: "B2", warehouse: null, active: true };
racks.push(A1, B2);
const table = { _id: id(), organization: org, name: "Coffee table", sku: "AFR1", trackInventory: true };
const stool = { _id: id(), organization: org, name: "Stool", sku: "AFR2", trackInventory: true };
const sellerSofa = { _id: id(), organization: org, name: "Sofa", sku: "S1", trackInventory: true, seller: id() };
items.push(table, stool, sellerSofa);
// Stock: table 2 on A1, 1 on B2; stool 1 not on a rack.
const view = { [table._id]: { racks: [{ rack: String(A1._id), code: "A1", qty: 2 }, { rack: String(B2._id), code: "B2", qty: 1 }], unassigned: [] }, [stool._id]: { racks: [], unassigned: [{ qty: 1 }] } };
SV.stockView = async (o, { itemIds }) => ({ rows: itemIds.map((i) => ({ _id: i, sku: items.find((x) => String(x._id) === String(i))?.sku, ...(view[i] || { racks: [], unassigned: [] }) })) });
delete require.cache[require.resolve("../src/utils/rackPick")];
const RP = require("../src/utils/rackPick");
const o1 = { _id: id(), organization: org, name: "#1", status: "new", lines: [{ item: table._id, quantity: 2 }, { item: sellerSofa._id, quantity: 1 }] };
const o2 = { _id: id(), organization: org, name: "#2", status: "new", lines: [{ item: table._id, quantity: 2 }, { item: stool._id, quantity: 1 }] };
orders.push(o1, o2);

test("pick list: racks in order, shared across orders, then not on a rack; seller items left out", async () => {
  const p = await RP.pickList(org, [o1, o2]);
  assert.deepEqual(p.racks.map((g) => g.rack), ["A1", "B2", ""]);
  assert.equal(p.racks[0].lines[0].qty, 2);
  assert.deepEqual(p.racks[0].lines[0].orders.map((x) => x.name), ["#1"]);
  assert.deepEqual(p.racks[1].lines[0].orders.map((x) => x.name), ["#2"]);
  const none = p.racks[2].lines.map((l) => [l.sku, l.qty]);
  assert.deepEqual(none, [["AFR1", 1], ["AFR2", 1]]);
  assert.ok(!JSON.stringify(p).includes("Sofa"));
});

test("confirm: a move off each rack, once per order; too much from a rack refused", async () => {
  await assert.rejects(RP.confirmPicks(org, [{ order: String(o1._id), item: String(table._id), rack: "B2", qty: 2 }], { name: "Ravi" }), /only 1 on rack B2/);
  const r = await RP.confirmPicks(org, [{ order: String(o1._id), item: String(table._id), rack: "a1", qty: 2 }], { name: "Ravi" });
  assert.deepEqual(r.picked, ["#1"]);
  assert.equal(moves.length, 1);
  assert.equal(String(moves[0].from), String(A1._id));
  assert.equal(moves[0].to, null);
  const again = await RP.confirmPicks(org, [{ order: String(o1._id), item: String(table._id), rack: "A1", qty: 2 }], {});
  assert.deepEqual(again.picked, []);
  assert.equal(moves.length, 1, "not twice");
  const p = await RP.pickList(org, orders.filter((o) => o.status === "new"));
  assert.deepEqual(p.skipped.map((x) => x.name), ["#1"]);
});

test("returns: suggested rack = picked from, else where it's kept; put back moves onto the rack", async () => {
  const picked = orders.find((o) => o.name === "#1");
  const plan = await RP.putAwayPlan(org, [{ item: table._id, qty: 1 }, { item: sellerSofa._id, qty: 1 }], { order: picked });
  assert.equal(plan.length, 1);
  assert.equal(plan[0].suggest, "A1");
  assert.equal(plan[0].why, "picked from");
  const plan2 = await RP.putAwayPlan(org, [{ item: table._id, qty: 1 }]);
  assert.equal(plan2[0].suggest, "A1");
  const r = await RP.putAway(org, [{ item: String(table._id), rack: "b2", qty: 1 }], { note: "Return #1", user: { name: "Ravi" } });
  assert.deepEqual(r.done, ["1 × Coffee table → B2"]);
  assert.equal(String(moves.at(-1).to), String(B2._id));
  await assert.rejects(RP.putAway(org, [{ item: String(table._id), rack: "Z9", qty: 1 }]), /No rack Z9/);
});
