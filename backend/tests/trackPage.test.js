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

// ---- M8: tracking page extras ----
test("M8: delivered page shows rating form, review link for everyone, banner, products, video; no scripts", async () => {
  const MarketingConfig = require("../src/models/MarketingConfig");
  const { AppPolicy } = require("../src/models/Integration_App");
  const CreditAward = require("../src/models/CreditAward");
  const delivered = { ...order, status: "delivered", deliveredAt: new Date("2026-12-09T10:00:00Z"), trackCode: "deliveredABC" };
  const prevFind = ShopifyOrder.findOne;
  ShopifyOrder.findOne = (q) => lean(q.trackCode === "deliveredABC" ? delivered : null);
  ShopifyOrder.updateOne = async () => ({ modifiedCount: 1 });
  MarketingConfig.findOne = () => ({ lean: () => Promise.resolve({ trackPage: { accent: "#aa3300", logoUrl: "https://cdn.x/logo.png", reviewUrl: "https://g.page/r/abc/review", banner: { text: "10% off your next order", url: "https://woodentwist.com/sale" }, products: [{ title: "Tray", url: "https://woodentwist.com/p/tray", price: 999 }, { title: "Bad", url: "javascript:alert(1)" }], videoUrl: "https://youtu.be/dQw4w9WgXcQ" } }) });
  AppPolicy.findOne = () => ({ lean: () => Promise.resolve(null) });
  CreditAward.findOne = () => ({ lean: () => Promise.resolve({ amount: 150, status: "waiting" }) });
  const { status, html } = await TP.render("deliveredABC");
  assert.equal(status, 200);
  assert.match(html, /How was your delivery\?/);
  assert.match(html, /action="\/t\/deliveredABC\/rate"/);
  assert.match(html, /Review us on Google/);
  assert.match(html, /10% off your next order/);
  assert.match(html, /Tray/);
  assert.doesNotMatch(html, /javascript:/);
  assert.match(html, /youtube-nocookie\.com\/embed\/dQw4w9WgXcQ/);
  assert.match(html, /₹150/);
  assert.match(html, /logo\.png/);
  assert.doesNotMatch(html, /<script/);
  // already rated: thank-you instead of the form, review link still shown
  delivered.trackRating = { stars: 2, at: new Date() };
  const again = await TP.render("deliveredABC");
  assert.doesNotMatch(again.html, /<form/);
  assert.match(again.html, /Thank you for your rating/);
  assert.match(again.html, /Review us on Google/);
  ShopifyOrder.findOne = prevFind;
});

test("M8: expected delivery shown while on the way, hidden once delivered", async () => {
  const { AppPolicy } = require("../src/models/Integration_App");
  AppPolicy.findOne = () => ({ lean: () => Promise.resolve({ delivery: { minDays: 3, maxDays: 5 } }) });
  const now = Date.now();
  const e = await TP.expectedOf({ status: "shipped", organization: org, shipment: { shippedAt: new Date(now) } });
  assert.match(e, /–/);
  assert.equal(await TP.expectedOf({ status: "delivered", organization: org }), "");
  assert.equal(await TP.expectedOf({ status: "shipped", organization: org, shipment: { shippedAt: new Date(now - 30 * 86400000) } }), "");
});

test("M8: rating — 1 to 5 only, once, after delivery", async () => {
  const calls = [];
  ShopifyOrder.updateOne = async (q, u) => {
    calls.push([q, u]);
    return { modifiedCount: calls.length === 1 ? 1 : 0 };
  };
  assert.equal(await TP.rate("bad", { stars: 5 }), 404);
  assert.equal(await TP.rate("abcdefghijkl", { stars: 9 }), 400);
  assert.equal(await TP.rate("abcdefghijkl", { stars: "4", comment: "x".repeat(900) }), 200);
  assert.equal(calls[0][0].status, "delivered");
  assert.deepEqual(calls[0][0].trackRating, { $exists: false });
  assert.equal(calls[0][1].$set.trackRating.stars, 4);
  assert.equal(calls[0][1].$set.trackRating.comment.length, 500);
  assert.equal(await TP.rate("abcdefghijkl", { stars: 3 }), 409);
});
