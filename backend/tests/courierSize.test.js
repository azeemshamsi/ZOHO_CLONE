const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

// Stub the models used by courierCharges so the size / volumetric logic can be tested without a database.
const stub = (rel, exp) => {
  const p = require.resolve(path.join("../src", rel));
  require.cache[p] = { id: p, filename: p, loaded: true, exports: exp };
};
const lean = (v) => ({ lean: async () => v, catch: () => ({ lean: async () => v }) });
const ITEMS = {
  BOX1: { weight: 2, packageType: "pt1" },
  NOPT: { weight: 3 },
};
const PTS = { pt1: { _id: "pt1", name: "Big carton", weight: 4, length: 60, breadth: 50, height: 40 } };
stub("models/Item.js", { findOne: (q) => lean(ITEMS[q.sku] || null) });
stub("models/PackageType.js", { findById: (id) => lean(PTS[id] || null), findOne: (q) => lean(PTS[q._id] || null) });
stub("models/ShopifyStore.js", { findOne: () => ({ lean: () => Promise.resolve({ sharedWith: ["org2"] }) }) });
let saved = 0;
const order = {
  _id: "o1",
  total: 1000,
  paymentMode: "prepaid",
  shippingAddress: { zip: "110001" },
  lines: [{ sku: "BOX1", quantity: 1 }],
  shipment: { awb: "D123", courierName: "DTDC", carrier: "dtdc", bill: { lines: [{ weight: 5, amount: 300 }] } },
  markModified() {},
  async save() {
    saved++;
  },
};
stub("models/ShopifyOrder.js", { findOne: async () => order, findById: () => lean(order) });
const rc = { rate_type: "slab", volumetric_divisor: 5000, default_zone: "A", zones: [{ zone: "A", slabs: [{ up_to_kg: 100, price: 100 }], additional_per_kg: 0 }] };
stub("models/CourierAccount.js", { find: () => Object.assign(Promise.resolve([{ _id: "a1", name: "DTDC", carrier: "dtdc", rateCard: rc }]), { lean: async () => [{ _id: "a1", name: "DTDC" }] }) });
stub("models/CourierPincode.js", { findOne: () => lean(null), exists: async () => false });
const rates = require("../src/utils/couriers/rates");
rates.rateCardOn = () => true;
rates.locatePincode = async () => ({ state: "DL", district: "" });

const CC = require("../src/utils/shopify/courierCharges");

test("package type size of the SKU is used for a single box", async () => {
  CC.clearItemCache();
  const r = await CC._itemsWeight("org1", [{ sku: "BOX1", quantity: 1 }]);
  assert.deepStrictEqual(r.dims, { length: 60, breadth: 50, height: 40 });
  assert.strictEqual(r.weight, 4);
  assert.strictEqual(r.packageName, "Big carton");
});

test("no size when a product has no package type and there are several units", async () => {
  CC.clearItemCache();
  const r = await CC._itemsWeight("org1", [{ sku: "BOX1", quantity: 1 }, { sku: "NOPT", quantity: 1 }]);
  assert.deepStrictEqual(r.dims, {});
  assert.strictEqual(r.weight, 7);
});

test("estimate uses volumetric weight from the package type even when the bill has a dead weight", async () => {
  CC.clearItemCache();
  const out = await CC.estimateCharges("org1", ["o1|shipment"]);
  assert.strictEqual(out.set, 1);
  const b = order.shipment.chargeBasis;
  assert.strictEqual(b.weight, 5); // dead weight from the bill
  assert.strictEqual(b.volumetric, 24); // 60×50×40 / 5000
  assert.strictEqual(b.cw, 24);
  assert.match(b.dimsFrom, /package type Big carton/);
});

test("a size typed in is saved and the estimate recalculated", async () => {
  const r = await CC.setPackage("org1", { awb: "D123", length: 30, breadth: 20, height: 10, weight: "" });
  assert.ok(r.recalculated);
  assert.strictEqual(order.shipment.sizeSource, "manual");
  const b = order.shipment.chargeBasis;
  assert.strictEqual(b.cw, 5); // 1.2 kg volumetric < 5 kg dead
  assert.match(b.dimsFrom, /entered/);
  await assert.rejects(CC.setPackage("org1", { awb: "D123" }), /length, breadth and height/);
});
