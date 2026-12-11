// Stock push checks Shopify's real number, so a quantity changed on Shopify by something else is put right.
const test = require("node:test");
const assert = require("node:assert");
const ShopifyStore = require("../src/models/ShopifyStore");
const Item = require("../src/models/Item");
const CLIENT = require("../src/utils/shopify/client");
const SV = require("../src/utils/stockview");

const store = { _id: "s1", connected: true, inventorySync: true, locationId: "gid://shopify/Location/1" };
const item = { _id: "i1", name: "Chaise", shopifySync: true, shopifyVariantId: "gid://shopify/ProductVariant/9", shopifyInventoryItemId: "gid://shopify/InventoryItem/9", shopifyPushed: { "gid://shopify/ProductVariant/9": 50 }, shopifyLinks: [] };
ShopifyStore.findOne = async () => store;
ShopifyStore.updateOne = async () => ({});
Item.find = () => ({ select: () => Promise.resolve([{ ...item }]) });
Item.updateOne = async () => ({});
SV.stockView = async () => ({ rows: [{ _id: "i1", shopify: 50 }] });

let liveQty = 0;
let sets = [];
CLIENT.gql = async (st, q, v) => {
  if (/inventoryLevel/.test(q)) return { nodes: [{ id: "gid://shopify/InventoryItem/9", inventoryLevel: { quantities: [{ quantity: liveQty }] } }] };
  if (/inventorySetQuantities/.test(q)) return (sets.push(v.input.quantities), { inventorySetQuantities: { userErrors: [] } });
  return {};
};

test("full check: Shopify shows 0 though 50 was last sent → sends 50 again", async () => {
  liveQty = 0;
  sets = [];
  const inv = require("../src/utils/shopify/inventory");
  const r = await inv.pushOrg("org-a");
  assert.equal(r.pushed, 1);
  assert.equal(sets[0][0].quantity, 50);
});

test("full check: Shopify already shows 50 → nothing sent", async () => {
  liveQty = 50;
  sets = [];
  const r = await require("../src/utils/shopify/inventory").pushOrg("org-b");
  assert.equal(r.pushed, 0);
  assert.equal(sets.length, 0);
});
