// Public tracking page (ordexago.com/t/<code>) and the WhatsApp variables that link to it.
const test = require("node:test");
const assert = require("node:assert");
const { Types } = require("mongoose");

const ShopifyOrder = require("../src/models/ShopifyOrder");
const ShopifyStore = require("../src/models/ShopifyStore");
const Organization = require("../src/models/Organization");
const INT = require("../src/utils/marketing/integration");
const TP = require("../src/utils/marketing/trackPage");

const org = new Types.ObjectId();
const order = {
  _id: new Types.ObjectId(),
  organization: org,
  name: "#201500",
  orderDate: new Date("2026-12-05T10:00:00Z"),
  status: "shipped",
  paymentMode: "cod",
  codAmount: 2499,
  customer: { name: "Asha Rao", phone: "9800000000", email: "asha@example.com" },
  shippingAddress: { name: "Asha Rao", address1: "12 MG Road", zip: "411001", phone: "9800000000" },
  lines: [{ title: "Mango board <b>", variantTitle: "Default Title", quantity: 2, image: "https://cdn.shopify.com/x.jpg" }, { title: "Removed", quantity: 0 }],
  shipment: { courierName: "Delhivery", awb: "AWB123", trackingUrl: "https://www.delhivery.com/track/package/AWB123", trackStatus: "out_for_delivery", events: [{ at: new Date("2026-12-06T09:00:00Z"), status: "Picked up", location: "Jaipur" }, { at: new Date("2026-12-08T04:00:00Z"), status: "Out for delivery", location: "Pune" }] },
};
const lean = (v) => ({ lean: async () => v });
ShopifyOrder.findOne = (q) => lean(q.trackCode === "abcdefghijkl" ? order : null);
ShopifyStore.findOne = () => lean({ shopName: "Wooden Twist", sharedWith: [] });
Organization.findById = () => lean({ name: "Shiraz Handicrafts" });
INT.integrationOf = async () => ({ meta: { token: "t", phoneNumberId: "1", whatsapp: true, displayPhone: "+91 90843 02132" } });
INT.canWhatsApp = () => true;

test("stage: out for delivery, delivered, cancelled, RTO", () => {
  assert.equal(TP.stageOf(order).step, 3);
  assert.equal(TP.stageOf({ status: "delivered" }).step, 4);
  assert.equal(TP.stageOf({ status: "cancelled" }).step, null);
  assert.equal(TP.stageOf({ status: "rto" }).title, "Returning to us");
  assert.equal(TP.stageOf({ status: "ready_to_ship" }).step, 1);
});

test("page: brand, first name, items, COD due, scans newest first, courier link, WhatsApp — no address or phone", async () => {
  const { status, html } = await TP.render("abcdefghijkl");
  assert.equal(status, 200);
  assert.match(html, /Wooden Twist/);
  assert.match(html, /Hi Asha, order #201500/);
  assert.match(html, /Mango board &lt;b&gt;/, "escaped");
  assert.ok(!/Removed/.test(html), "removed lines hidden");
  assert.match(html, /₹2,499/);
  assert.ok(html.indexOf("Out for delivery</div><div class=\"muted\">") < html.indexOf("Picked up"), "newest scan first");
  assert.match(html, /delhivery\.com\/track/);
  assert.match(html, /wa\.me\/919084302132/);
  assert.ok(!/MG Road|411001|9800000000|asha@example/.test(html), "no address, phone or email");
  assert.match(html, /noindex/);
});

test("bad or unknown codes get a not-found page", async () => {
  assert.equal((await TP.render("short")).status, 404);
  assert.equal((await TP.render("<script>x</sc")).status, 404);
  assert.equal((await TP.render("zzzzzzzzzzzz")).status, 404);
});

test("WhatsApp variables: tracking page code and link", () => {
  const OU = require("../src/utils/marketing/orderUpdates");
  const v = OU.varsOf({ ...order, trackCode: "abcdefghijkl" }, "X");
  assert.equal(v.track_code, "abcdefghijkl");
  assert.match(v.track_page, /\/t\/abcdefghijkl$/);
  assert.ok(OU.VARS.track_code);
});

test("codes are 12 URL-safe characters and kept once made", async () => {
  const saved = [];
  const orig = ShopifyOrder.updateOne;
  ShopifyOrder.updateOne = async (q, u) => saved.push(u.$set.trackCode);
  const o = { _id: new Types.ObjectId() };
  const c = await TP.codeOf(o);
  assert.match(c, TP.CODE_RE);
  assert.equal(await TP.codeOf(o), c);
  assert.equal(saved.length, 1);
  ShopifyOrder.updateOne = orig;
});
