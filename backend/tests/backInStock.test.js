// H (app team, 27 Dec 2026): back in stock — OrdexaGo watches the stock and records back_in_stock once per request.
process.env.SANDBOX = "1";
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const alerts = install(require("../src/models/StockAlert"));
const events = install(require("../src/models/MarketingEvent"), { unique: ["organization", "uniqueId"] });
install(require("../src/models/MarketingContact"));
install(require("../src/models/Journey"));
install(require("../src/models/JourneyRun"));
install(require("../src/models/ConsentLog"));
install(require("../src/models/Integration_App").AppPolicy);
const B = require("../src/utils/marketing/backInStock");
const EV = require("../src/utils/marketing/eventStore");

const org = new mongoose.Types.ObjectId();
const now = Date.now();

test("a request is watched; when stock returns each asker gets one back_in_stock event; unknown SKU stops", async () => {
  const ask = (id, extra) => EV.fromApp(org, { id, kind: "back_in_stock_request", occurred_at: new Date(now - 60000).toISOString(), data: { product: { sku: "AFR101", handle: "tray", title: "Tray" } }, ...extra }, now);
  await ask("bis-00001", { phone: "9876543210" });
  await ask("bis-00002", { device_id: "install-9" });
  await EV.fromApp(org, { id: "bis-00003", kind: "back_in_stock_request", phone: "9876543211", occurred_at: new Date(now - 60000).toISOString(), data: { product: { sku: "NOPE" } } }, now);
  assert.equal(alerts.length, 3);
  let stock = { AFR101: 0, NOPE: null };
  const avail = async (o, skus) => Object.fromEntries(skus.map((s) => [s, stock[s]]));
  assert.equal(await B.tick(now, { availableOf: avail }), 0);
  assert.equal(alerts.find((a) => a.sku === "NOPE").state, "no_item");
  stock.AFR101 = 4;
  assert.equal(await B.tick(now + 1000, { availableOf: avail }), 2);
  const back = events.filter((e) => e.kind === "back_in_stock");
  assert.equal(back.length, 2);
  assert.equal(back[0].props.product.handle, "tray");
  assert.ok(back.some((e) => e.deviceId === "install-9"));
  assert.equal(await B.tick(now + 2000, { availableOf: avail }), 0, "once per request");
});
