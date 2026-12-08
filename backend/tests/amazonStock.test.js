// Stock to Amazon: self-ship listings matched by SKU get the company's available stock; others are left alone.
const test = require("node:test");
const assert = require("node:assert");
const http = require("http");
const { Types } = require("mongoose");

const SV = require("../src/utils/stockview");
SV.stockView = async () => ({
  rows: [
    { _id: new Types.ObjectId(), name: "Mango board", sku: "R4269", active: true, trackInventory: true, available: 7 },
    { _id: new Types.ObjectId(), name: "Iron table", sku: "AFR7342", active: true, trackInventory: true, available: 0.5 },
    { _id: new Types.ObjectId(), name: "Service", sku: "SVC1", active: true, trackInventory: false, shopifySync: false, available: 0 },
  ],
});
const INV = require("../src/utils/amazon/inventory");

const patches = [];
const srv = http.createServer((req, res) => {
  let b = "";
  req.on("data", (c) => (b += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    const send = (code, obj) => (res.writeHead(code, { "content-type": "application/json" }), res.end(JSON.stringify(obj)));
    if (u.pathname === "/auth/o2/token") return send(200, { access_token: "Atza|tok", expires_in: 3600 });
    if (req.method === "GET" && u.pathname === "/listings/2021-08-01/items/SELLER1") {
      assert.equal(u.searchParams.get("marketplaceIds"), "A21TJRUUN4KGV");
      if (!u.searchParams.get("pageToken"))
        return send(200, {
          items: [
            { sku: "R4269", summaries: [{ productType: "HOME", itemName: "Mango board" }], fulfillmentAvailability: [{ fulfillmentChannelCode: "DEFAULT", quantity: 3 }] },
            { sku: "FBA-R4269", summaries: [{ productType: "HOME" }], fulfillmentAvailability: [{ fulfillmentChannelCode: "AMAZON_IN", quantity: 9 }] },
          ],
          pagination: { nextToken: "P2" },
        });
      return send(200, {
        items: [
          { sku: "AFR7342", summaries: [{ productType: "TABLE" }], fulfillmentAvailability: [{ fulfillmentChannelCode: "DEFAULT", quantity: 0 }] },
          { sku: "SVC1", summaries: [{ productType: "X" }], fulfillmentAvailability: [{ fulfillmentChannelCode: "DEFAULT", quantity: 1 }] },
          { sku: "UNKNOWN", summaries: [{ productType: "X" }], fulfillmentAvailability: [{ fulfillmentChannelCode: "DEFAULT", quantity: 4 }] },
        ],
      });
    }
    if (req.method === "PATCH") {
      patches.push({ p: u.pathname, body: JSON.parse(b) });
      return send(200, { sku: "x", status: "ACCEPTED", issues: [] });
    }
    send(404, { errors: [{ message: "no route " + u.pathname }] });
  });
});

const acct = () => ({ _id: new Types.ObjectId(), organization: new Types.ObjectId(), clientId: "c", clientSecret: "s", refreshToken: "r", sellerId: "SELLER1", marketplaceId: "A21TJRUUN4KGV", stockSync: { on: true, buffer: 1 }, async save() {}, markModified() {} });

test.before(async () => {
  await new Promise((r) => srv.listen(0, r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  process.env.AMAZON_SPAPI_BASE = base;
  process.env.AMAZON_LWA_URL = `${base}/auth/o2/token`;
});
test.after(() => srv.close());

test("preview: only self-ship listings with a stock-tracked item get a quantity (minus the buffer)", async () => {
  const { rows, items } = await INV.preview(acct());
  assert.equal(items.length, 3, "every active item can be linked");
  const by = Object.fromEntries(rows.map((r) => [r.sku, r]));
  assert.equal(by.R4269.send, 6);
  assert.equal(by.AFR7342.send, 0);
  assert.ok(by["FBA-R4269"].skip);
  assert.ok(by.SVC1.skip);
  assert.ok(by.UNKNOWN.skip);
  assert.equal(patches.length, 0, "the preview sends nothing");
});

test("sync: sends only changed quantities, then nothing on the next run", async () => {
  const a = acct();
  const r = await INV.syncStock(a);
  assert.equal(r.updated, 1);
  assert.equal(patches.length, 1);
  assert.match(patches[0].p, /\/SELLER1\/R4269$/);
  assert.deepEqual(patches[0].body.patches[0].value, [{ fulfillment_channel_code: "DEFAULT", quantity: 6 }]);
  assert.equal(patches[0].body.productType, "HOME");
  const r2 = await INV.syncStock(a);
  assert.equal(r2.updated, 0);
  assert.equal(patches.length, 1);
});

test("an Amazon SKU linked by hand to an item gets that item's stock", async () => {
  const orig = SV.stockView;
  SV.stockView = async () => ({ rows: [{ _id: new Types.ObjectId(), name: "Sofa", sku: "SOFA-1", amazonSkus: ["unknown"], active: true, trackInventory: true, available: 4 }] });
  const { rows } = await INV.preview(acct());
  const r = rows.find((x) => x.sku === "UNKNOWN");
  assert.equal(r.send, 3);
  assert.equal(r.item, "Sofa");
  assert.ok(r.linked);
  SV.stockView = orig;
});

test("an item that syncs to Shopify gets what Shopify gets, tracked or not (made-to-order: its virtual stock)", async () => {
  const orig = SV.stockView;
  SV.stockView = async () => ({ rows: [{ _id: new Types.ObjectId(), name: "Couch", sku: "AFR3896", active: true, trackInventory: false, shopifySync: true, shopify: 7, available: 0 }, { _id: new Types.ObjectId(), name: "Board", sku: "R4269", active: true, trackInventory: true, shopifySync: true, shopify: 9, available: 4 }] });
  const a = acct();
  a.stockSync.buffer = 0;
  const { rows } = await INV.preview(a);
  const by = Object.fromEntries(rows.map((r) => [r.sku, r]));
  assert.equal(by.R4269.send, 9);
  assert.equal(by.R4269.from, "shopify");
  SV.stockView = orig;
});
