// Return requests made in Shopify reach OrdexaGo even though Shopify doesn't mark the order updated.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const client = require("../src/utils/shopify/client");
let answer = null;
client.gql = async () => answer;
const { install } = require("./helpers/fakeModel");
const ShopifyOrder = require("../src/models/ShopifyOrder");
const orders = install(ShopifyOrder);
const SW = require("../src/utils/integration/switches");
SW.isOn = async () => false;
const S = require("../src/utils/shopify/sync");

test("a requested Shopify return moves a delivered order to Returns", async () => {
  const org = new mongoose.Types.ObjectId();
  orders.push({ _id: new mongoose.Types.ObjectId(), organization: org, shopifyId: "gid://shopify/Order/1", name: "#202476", status: "delivered", returnStatus: "NO_RETURN" });
  orders.push({ _id: new mongoose.Types.ObjectId(), organization: org, shopifyId: "gid://shopify/Order/2", name: "#100", status: "returned", returnStatus: "NO_RETURN" });
  answer = { orders: { nodes: [
    { id: "gid://shopify/Order/1", returnStatus: "RETURN_REQUESTED", returns: { nodes: [{ id: "gid://shopify/Return/9", status: "REQUESTED", createdAt: new Date().toISOString() }] } },
    { id: "gid://shopify/Order/2", returnStatus: "IN_PROGRESS", returns: { nodes: [] } },
  ], pageInfo: { hasNextPage: false } } };
  const r = await S.sweepReturnRequests({ organization: org });
  assert.equal(r.orders, 1);
  assert.equal(orders[0].status, "return_created");
  assert.equal(orders[0].returnFrom, "delivered");
  assert.equal(orders[1].status, "returned"); // already closed here: left alone
});
