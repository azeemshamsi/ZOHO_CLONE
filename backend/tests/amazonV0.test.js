// Orders API v0 fallback: when Amazon refuses Orders API 2026-01-01 (403), orders come through getOrders.
const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const { Types } = require("mongoose");

const AO = require("../src/utils/amazon/orders");

const calls = [];
let rdtAllowed = true;
const V0_ORDERS = [
  {
    AmazonOrderId: "171-1111111-1111111", PurchaseDate: "2026-12-06T10:00:00Z", LastUpdateDate: "2026-12-06T11:00:00Z", OrderStatus: "Unshipped", FulfillmentChannel: "MFN",
    MarketplaceId: "A21TJRUUN4KGV", OrderTotal: { CurrencyCode: "INR", Amount: "1180.00" }, PaymentMethod: "COD", IsPrime: false, IsBusinessOrder: true,
    EasyShipShipmentStatus: "PendingSchedule", ShipmentServiceLevelCategory: "Standard", LatestShipDate: "2026-12-08T18:29:59Z",
    BuyerInfo: { BuyerName: "Asha", BuyerEmail: "a@marketplace.amazon.in", BuyerTaxInfo: { CompanyLegalName: "Asha Traders", TaxClassifications: [{ Name: "GSTIN", Value: "19AAACA1234A1Z5" }] } },
    ShippingAddress: { Name: "Asha", AddressLine1: "5 Park St", City: "Kolkata", StateOrRegion: "West Bengal", PostalCode: "700016", CountryCode: "IN", Phone: "9830000000" },
  },
  { AmazonOrderId: "171-2222222-2222222", PurchaseDate: "2026-12-06T12:00:00Z", OrderStatus: "Pending", FulfillmentChannel: "MFN", MarketplaceId: "A21TJRUUN4KGV" },
];
const ITEMS = {
  "171-1111111-1111111": [{ OrderItemId: "OI-1", ASIN: "B0X", SellerSKU: "AFR7342", Title: "Iron table", QuantityOrdered: 2, ItemPrice: { CurrencyCode: "INR", Amount: "1100.00" }, ShippingPrice: { CurrencyCode: "INR", Amount: "100.00" }, PromotionDiscount: { CurrencyCode: "INR", Amount: "20.00" } }],
  "171-2222222-2222222": [{ OrderItemId: "OI-2", SellerSKU: "R4269", QuantityOrdered: 1 }],
};

const srv = http.createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    calls.push({ p: u.pathname, q: Object.fromEntries(u.searchParams), tok: req.headers["x-amz-access-token"] });
    const send = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj));
    };
    const denied = { errors: [{ code: "Unauthorized", message: "Access to requested resource is denied." }] };
    if (u.pathname === "/auth/o2/token") return send(200, { access_token: "Atza|tok", expires_in: 3600 });
    if (u.pathname === "/tokens/2021-03-01/restrictedDataToken") return rdtAllowed ? send(200, { restrictedDataToken: "Atz.sprdt|rdt" }) : send(403, denied);
    if (u.pathname === "/orders/2026-01-01/orders") return send(403, denied);
    if (u.pathname === "/orders/v0/orders") {
      if (!u.searchParams.get("NextToken")) return send(200, { payload: { Orders: [V0_ORDERS[0]], NextToken: "N2" } });
      return send(200, { payload: { Orders: [V0_ORDERS[1]] } });
    }
    const m = u.pathname.match(/^\/orders\/v0\/orders\/(.+)\/orderItems$/);
    if (m) return send(200, { payload: { OrderItems: ITEMS[decodeURIComponent(m[1])] || [] } });
    send(404, { errors: [{ message: "no route " + u.pathname }] });
  });
});

const acct = () => ({ _id: new Types.ObjectId(), organization: new Types.ObjectId(), clientId: "c", clientSecret: "s", refreshToken: "r", marketplaceId: "A21TJRUUN4KGV", pii: {}, ordersApi: {}, async save() {}, markModified() {} });

test.before(async () => {
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  process.env.AMAZON_SPAPI_BASE = base;
  process.env.AMAZON_LWA_URL = `${base}/auth/o2/token`;
  process.env.AMAZON_RETRY_MS = "5";
});
test.after(() => srv.close());

test("connection check falls back to Orders API v0 when 2026-01-01 is refused", async () => {
  const a = acct();
  await AO.probe(a);
  assert.equal(a.ordersApi.version, "v0");
  const v0 = calls.filter((c) => c.p === "/orders/v0/orders").pop();
  assert.equal(v0.q.MarketplaceIds, "A21TJRUUN4KGV");
  assert.ok(!calls.some((c) => /orderItems/.test(c.p)), "the check doesn't read items");
});

test("search: v0 orders and items in the 2026-01-01 shape, buyer details with an RDT, pages followed", async () => {
  calls.length = 0;
  const a = acct();
  const q = { marketplaceIds: ["A21TJRUUN4KGV"], fulfilledBy: ["MERCHANT"], includedData: ["BUYER"], createdAfter: "2026-12-01T00:00:00Z", maxResultsPerPage: 100 };
  const r = await AO.search(a, q);
  assert.equal(a.ordersApi.version, "v0");
  assert.equal(r.pagination.nextToken, "N2");
  const first = calls.find((c) => c.p === "/orders/v0/orders");
  assert.equal(first.q.FulfillmentChannels, "MFN");
  assert.equal(first.tok, "Atz.sprdt|rdt");
  const n = AO.normalise(r.orders[0], a);
  assert.equal(n.name, "171-1111111-1111111");
  assert.equal(n.paymentMode, "cod");
  assert.equal(n.total, 1180);
  assert.ok(n.amazon.easyShip);
  assert.equal(n.amazon.gstin, "19AAACA1234A1Z5");
  assert.equal(n.shippingAddress.city, "Kolkata");
  assert.equal(n.shippingAddress.state, "19");
  assert.equal(n.customer.name, "Asha");
  assert.equal(n.lines[0].sku, "AFR7342");
  assert.equal(n.lines[0].quantity, 2);
  assert.equal(n.lines[0].unitPrice, 550);
  assert.equal(n.lines[0].discount, 20);
  assert.equal(n.shippingTotal, 100);
  assert.equal(n.amazon.fulfillmentStatus, "UNSHIPPED");
  // next page goes to v0 straight away
  calls.length = 0;
  const r2 = await AO.search(a, { ...q, paginationToken: "N2" });
  assert.ok(!calls.some((c) => c.p === "/orders/2026-01-01/orders"));
  assert.equal(calls.find((c) => c.p === "/orders/v0/orders").q.NextToken, "N2");
  assert.equal(AO.normalise(r2.orders[0], a).amazon.fulfillmentStatus, "PENDING");
});

test("v0 without the restricted role: the search still runs without buyer details", async () => {
  rdtAllowed = false;
  calls.length = 0;
  const a = acct();
  a.ordersApi = { version: "v0", checkedAt: new Date() };
  const r = await AO.search(a, { marketplaceIds: ["A21TJRUUN4KGV"], fulfilledBy: ["MERCHANT"], createdAfter: "2026-12-01T00:00:00Z" });
  assert.equal(r.orders.length, 1);
  assert.equal(a.pii.ok, false);
  assert.ok(!calls.some((c) => c.p === "/orders/2026-01-01/orders"), "stays on v0 within a day");
  assert.equal(calls.find((c) => c.p === "/orders/v0/orders").tok, "Atza|tok");
  rdtAllowed = true;
});

test("Amazon.in v0: ItemPrice is before GST — the line is what the buyer paid (GST added), matched to the order total", () => {
  const V0 = require("../src/utils/amazon/ordersV0");
  const it = [{ OrderItemId: "1", SellerSKU: "AFR7069", QuantityOrdered: 2, ItemPrice: { Amount: "3998.10", CurrencyCode: "INR" }, ItemTax: { Amount: "199.90", CurrencyCode: "INR" } }];
  const a = V0.toV2026({ AmazonOrderId: "405-1", OrderTotal: { Amount: "4198.00" }, OrderStatus: "Unshipped", FulfillmentChannel: "MFN" }, it);
  assert.equal(a.orderItems[0].proceeds.proceedsTotal.amount, "4198");
  assert.equal(a.orderItems[0].product.price.unitPrice.amount, "2099");
  const b = V0.toV2026({ AmazonOrderId: "405-2", OrderTotal: { Amount: "3998.10" }, OrderStatus: "Unshipped", FulfillmentChannel: "MFN" }, it);
  assert.equal(b.orderItems[0].proceeds.proceedsTotal.amount, "3998.1", "a total without GST keeps the price as given");
});
