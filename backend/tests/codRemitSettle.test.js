// Owner (29 Dec 2026): a COD remittance file marks the orders paid in Shopify and delivered (here and in Shopify).
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const XLSX = require("xlsx");
const { install } = require("./helpers/fakeModel");
const ShopifyOrder = require("../src/models/ShopifyOrder");
const orders = install(ShopifyOrder);
install(require("../src/models/CourierAccount"));
install(require("../src/models/ShopifyStore")).push({ organization: null, connected: true });
const client = require("../src/utils/shopify/client");
const ship = require("../src/utils/shopify/ship");
const gqlCalls = [];
client.gql = async (store, q, v) => (gqlCalls.push(v), { orderMarkAsPaid: { order: { displayFinancialStatus: "PAID" }, userErrors: [] } });
const pushed = [];
ship.pushManualStatus = async (o, st) => (pushed.push([o.name, st]), "Shopify: marked delivered");
ShopifyOrder.findById = async (id) => {
  const o = orders.find((x) => String(x._id) === String(id));
  return o && Object.assign(o, { save: async () => o });
};
const CP = require("../src/utils/shopify/codPending");

const org = new mongoose.Types.ObjectId();
const order = (name, awb, status, extra = {}) => ({ _id: new mongoose.Types.ObjectId(), organization: org, name, shopifyId: `gid://shopify/Order/${name.slice(1)}`, orderDate: new Date("2026-12-01"), paymentMode: "cod", codAmount: 999, financialStatus: "PENDING", status, shipment: { awb, carrier: "dtdc" }, ...extra });

test("remittance: marks received, paid in Shopify, and delivered when it still showed shipped; re-import fixes old ones", async () => {
  require("../src/models/ShopifyStore"); // store lookup by organization
  orders.push(order("#1001", "D111", "shipped"), order("#1002", "D222", "delivered"), order("#1003", "D333", "delivered", { codRemit: { at: new Date(), via: "import" } }));
  const ws = XLSX.utils.aoa_to_sheet([["AWB", "COD Amount", "Remittance Date"], ["D111", 999, "2026-12-28"], ["D222", 999, "2026-12-28"], ["D333", 999, "2026-12-28"]]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "R");
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
  const stores = require("../src/models/ShopifyStore");
  stores.findOne = async () => ({ connected: true });
  const r = await CP.importRemittance(org, { name: "A" }, buf, "dtdc.xlsx");
  assert.equal(r.marked, 2);
  assert.equal(r.already, 1);
  assert.equal(r.paidInShopify, 3, "the one received before is marked paid now too");
  assert.equal(r.delivered, 1);
  assert.equal(orders[0].status, "delivered");
  assert.deepEqual(pushed, [["#1001", "delivered"]]);
  assert.equal(orders[1].financialStatus, "PAID");
});
