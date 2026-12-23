// Box slips: one delivery-challan page per box; values add up to the order total.
const test = require("node:test");
const assert = require("node:assert");
const ShopifyOrder = require("../src/models/ShopifyOrder");
const { boxSlipsPdf } = require("../src/utils/shopify/boxSlips");

test("an order in 3 boxes gives 3 slips", async () => {
  const part = (n, awb) => ({ awb, box: n, of: 3, lines: [{ lineId: "1", title: "Swing", sku: "AFR1", quantity: 1, part: n, of: 3 }] });
  const o = new ShopifyOrder({ organization: "656565656565656565656565", name: "#1", total: 20498, lines: [{ lineId: "1", title: "Swing", sku: "AFR1", quantity: 1, unitPrice: 20498, total: 20498 }], shipment: part(1, "A1"), extraShipments: [part(2, "A2"), part(3, "A3")] });
  const pdf = await boxSlipsPdf([o], async () => ({ name: "Shiraz", address: {} }));
  const pages = (pdf.toString("latin1").match(/\/Type \/Page\b/g) || []).length;
  assert.equal(pages, 3);
});

test("an order in one box: no slips", async () => {
  const o = new ShopifyOrder({ organization: "656565656565656565656565", name: "#2", total: 100, lines: [{ lineId: "1", title: "X", quantity: 1, total: 100 }], shipment: { awb: "B1" } });
  await assert.rejects(boxSlipsPdf([o], async () => ({ name: "Shiraz", address: {} })), /several boxes/);
});
