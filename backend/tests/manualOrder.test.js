// Orders for other channels (Pepperfry, Urban Ladder…): saved in OrdexaGo only, under their own order number.
const test = require("node:test");
const assert = require("node:assert");
const client = require("../src/utils/shopify/client");
client.gql = async (store, q, v) => ({ nodes: v.ids.map((id) => ({ id, sku: "AFR7216", title: "White", price: "20000.00", product: { id: "gid://shopify/Product/1", title: "Traditional Couch", vendor: "Wooden Twist", productType: "Sofa", tags: [] }, inventoryItem: { harmonizedSystemCode: "9403.60" } })) });
const ShopifyOrder = require("../src/models/ShopifyOrder");
const made = [];
ShopifyOrder.findOne = () => ({ lean: async () => (made.length ? made[0] : null) });
ShopifyOrder.create = async (d) => (made.push(d), { ...d, _id: "o1" });
const { createManual } = require("../src/utils/shopify/manualOrder");

const body = { marketplace: "pepperfry", orderNumber: " PF-778899 ", lines: [{ variantId: "gid://shopify/ProductVariant/9", quantity: 2, price: 18000 }], shipping: { amount: 500 }, discount: { type: "amount", value: 1000 }, payment: "cod", address: { name: "Ravi", address1: "12 MG Road", city: "Pune", state: "27", zip: "411001", phone: "9876543210" }, customer: { phone: "9876543210" } };

test("saved with its channel, its order number and no Shopify order; totals from the lines", async () => {
  const r = await createManual({ organization: "org1" }, body, { user: { name: "Asha" } });
  const d = made[0];
  assert.equal(r.order.name, "PF-778899");
  assert.equal(d.channel, "other");
  assert.equal(d.marketplace, "Pepperfry");
  assert.equal(d.shopifyId, "manual:pepperfry:PF-778899");
  assert.equal(d.lines[0].sku, "AFR7216");
  assert.equal(d.lines[0].hsn, "940360");
  assert.equal(d.lines[0].discount, 1000);
  assert.deepEqual([d.subtotal, d.shippingTotal, d.total, d.paymentMode, d.codAmount], [35000, 500, 35500, "cod", 35500]);
  assert.ok(d.tags.includes("Pepperfry"));
});

test("the same channel order number can't be entered twice", async () => {
  await assert.rejects(createManual({ organization: "org1" }, body, {}), /already in OrdexaGo/);
});

test("a company without a Shopify store orders from its own items (no Shopify call)", async () => {
  made.length = 0;
  const Item = require("../src/models/Item");
  Item.find = (q) => ({ lean: async () => (q.organization === "org2" ? [{ _id: "it1", name: "Wooden Stool", sku: "MG101", rate: 1000, taxRate: 18, hsnSac: "9403" }] : []) });
  const realGql = client.gql;
  client.gql = async () => assert.fail("Shopify isn't used for own items");
  const r = await createManual({ organization: "org2", invoice: {} }, { ...body, marketplace: "WhatsApp", orderNumber: "W-1", discount: {}, shipping: {}, lines: [{ variantId: "item:it1", quantity: 1 }] }, {});
  client.gql = realGql;
  const l = made[0].lines[0];
  assert.equal(r.order.name, "W-1");
  assert.equal(String(l.item), "it1");
  assert.equal(l.variantId, "");
  assert.equal(l.sku, "MG101");
  assert.equal(l.unitPrice, 1180); // price incl. GST
  assert.equal(made[0].total, 1180);
});
