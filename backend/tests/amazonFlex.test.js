// Amazon Seller Flex: shipments → orders, and the shared stock figure sent to the Flex location in batches of 10.
const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const { Types } = require("mongoose");

const SV = require("../src/utils/stockview");
const AO = require("../src/utils/amazon/orders");
const ShopifyOrder = require("../src/models/ShopifyOrder");
AO.storeOrgFor = async (o) => o;
ShopifyOrder.find = () => ({ lean: async () => [{ lines: [{ sku: "r1", quantity: 2 }] }] }); // one open Flex order: 2 × R1
const FX = require("../src/utils/amazon/flex");

const batches = [];
const srv = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const send = (code, obj) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(obj)));
    if (u.pathname === "/auth/o2/token") return send(200, { access_token: "Atza|tok", expires_in: 3600 });
    if (req.method === "POST" && u.pathname === "/externalFulfillment/inventory/2024-09-11/inventories") {
      const body = JSON.parse(b);
      batches.push(body.requests);
      return send(200, {
        responses: body.requests.map((r) => (/skuId=NOPE/.test(r.uri) ? { status: { statusCode: 404, reasonPhrase: "Not Found" }, body: {} } : { status: { statusCode: 200, reasonPhrase: "OK" }, body: {} })),
      });
    }
    send(404, { errors: [{ message: "no route " + u.pathname }] });
  });
});

const acct = () => ({ _id: new Types.ObjectId(), organization: new Types.ObjectId(), clientId: "c", clientSecret: "s", refreshToken: "r", sellerId: "SELLER1", marketplaceId: "A21TJRUUN4KGV", flex: { on: true, locationId: "KNSF", stock: true, buffer: 1 }, async save() {}, markModified() {} });

test.before(async () => {
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  process.env.AMAZON_SPAPI_BASE = base;
  process.env.AMAZON_LWA_URL = `${base}/auth/o2/token`;
});
test.after(() => srv.close());

const shipment = {
  id: "SHIP1",
  locationId: "KNSF",
  status: "ACCEPTED",
  creationDateTime: "2026-12-01T10:00:00Z",
  lastUpdatedDateTime: "2026-12-01T11:00:00Z",
  marketplaceAttributes: { marketplaceId: "A21TJRUUN4KGV" },
  shipmentInfo: { buyerOrderId: "408-1111111-2222222", paymentMethod: "CASH_ON_DELIVERY", orderPlacedTimestamp: "1764583200", shipmentType: "NEW" },
  shipmentRequirements: { invoice: { requirement: "REQUIRED" } },
  shippingInfo: { expectedShippingDateTimeInUTC: "2026-12-02T10:00:00Z", shipToAddress: { name: "Asha", addressLine1: "12 MG Road", city: "Pune", state: "Maharashtra", postalCode: "411001", phoneNumber: "9800000000" } },
  lineItems: [
    { shipmentLineItemId: "L1", merchantSku: "R1", numberOfUnits: 2, hsnCode: "4421.90", charges: [{ chargeType: "product", totalCharge: { netAmount: { value: "2100" }, discountAmount: { value: "100" } } }] },
  ],
  packages: [],
};

test("normalise: a Flex shipment becomes an Amazon order with GST-inclusive lines, COD and the Flex details", () => {
  const n = FX.normalise(shipment, acct());
  assert.equal(n.channel, "amazon");
  assert.equal(n.name, "408-1111111-2222222");
  assert.equal(n.lines[0].sku, "R1");
  assert.equal(n.lines[0].quantity, 2);
  assert.equal(n.lines[0].total, 2100);
  assert.equal(n.lines[0].unitPrice, 1100);
  assert.equal(n.lines[0].hsn, "442190");
  assert.equal(n.total, 2100);
  assert.equal(n.paymentMode, "cod");
  assert.equal(n.codAmount, 2100);
  assert.equal(n.shippingAddress.zip, "411001");
  assert.equal(n.orderDate.getUTCFullYear(), 2025);
  assert.equal(n.amazon.flex.shipmentId, "SHIP1");
  assert.equal(n.amazon.flex.invoiceRequired, true);
  assert.ok(n.tags.includes("Seller Flex"));
});

test("Amazon statuses map forward only", () => {
  assert.equal(FX.STATUS.ACCEPTED, "new");
  assert.equal(FX.STATUS.SHIPLABEL_GENERATED, "ready_to_ship");
  assert.equal(FX.STATUS.SHIPPED, "shipped");
  assert.equal(FX.STATUS.CANCELLED, "cancelled");
});

test("stock plan: same figure as Shopify (or stock), minus keep-back, plus units Amazon holds for open Flex orders", async () => {
  SV.stockView = async () => ({
    rows: [
      { name: "Board", sku: "R1", amazonSkus: ["AMZ-R1"], active: true, trackInventory: true, shopifySync: true, shopify: 5, available: 3 },
      { name: "Shelf", sku: "R2", active: true, trackInventory: true, shopifySync: false, available: 0 },
      { name: "Service", sku: "S1", active: true, trackInventory: false, shopifySync: false, available: 0 },
    ],
  });
  const rows = await FX.stockPlan(acct());
  const by = Object.fromEntries(rows.map((r) => [r.sku, r]));
  assert.equal(by.R1.send, 4 + 2);
  assert.equal(by.R1.from, "shopify");
  assert.equal(by["AMZ-R1"].send, 4, "linked Amazon SKU, no open orders under it");
  assert.equal(by.R2.send, 0);
  assert.ok(!by.S1);
});

test("stock sync: batches of 10, unknown SKUs skipped next time, unchanged figures not resent", async () => {
  SV.stockView = async () => ({
    rows: Array.from({ length: 12 }, (_, i) => ({ name: `Item ${i}`, sku: i === 11 ? "NOPE" : `X${i}`, active: true, trackInventory: true, available: 3 })),
  });
  const a = acct();
  const r = await FX.syncStock(a);
  assert.equal(batches.length, 2);
  assert.equal(batches[0].length, 10);
  assert.match(batches[0][0].uri, /locationId=KNSF&skuId=X0/);
  assert.equal(batches[0][0].body.quantity, 2);
  assert.equal(batches[0][0].body.marketplaceAttributes.channelName, "FBA");
  assert.equal(r.updated, 11);
  assert.equal(r.unknown, 1);
  assert.deepEqual(a.flex.unknown, ["NOPE"]);
  const again = await FX.syncStock(a);
  assert.equal(again.updated, 0);
  assert.equal(batches.length, 2, "nothing changed: nothing sent");
});

test("stock is not sent when Seller Flex stock is off", async () => {
  const a = acct();
  a.flex.stock = false;
  assert.deepEqual(await FX.syncStock(a), { skipped: true });
});
