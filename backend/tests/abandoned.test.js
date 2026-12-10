// Abandoned-cart reminders from Cashfree One Click Checkout webhooks.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");

const WA = require("../src/utils/marketing/whatsapp");
const INBOX = require("../src/utils/marketing/inbox");
const OPT = require("../src/utils/marketing/optout");
const WaTemplate = require("../src/models/WaTemplate");
const AB = require("../src/utils/marketing/abandoned");

const sent = [];
WA.sendTemplate = async (i, to, tpl) => (sent.push({ to, tpl }), `wamid.${sent.length}`);
INBOX.recordOutgoing = async () => ({});
WaTemplate.findOne = () => ({ lean: async () => ({ buttons: [{ type: "QUICK_REPLY" }, { type: "URL", url: "https://zecpe.com/c/{{1}}" }] }) });
let optedOut = false;
OPT.isOptedOut = async () => optedOut;

const payload = {
  type: "ABANDONED_CHECKOUT",
  event_time: "2026-12-09T10:00:00+05:30",
  data: {
    cart_id: "cart_1",
    cart_token: "tok",
    store_url: "woodentwist.myshopify.com",
    phone: 919876543210,
    abandoned_checkout_url: "zecpe.com/c/uT67W1wO",
    total_price: 5498,
    total_discount: 0,
    line_items: [
      { name: "Coffee table", sku_name: "CT-1", variant_id: 1, quantity: 1, discounted_unit_price: 3999, image_url: "https://cdn/x.jpg" },
      { name: "Stool", quantity: 1, discounted_unit_price: 1499 },
    ],
    customer: { first_name: "Asha", last_name: "Rao", email: "a@x.in", shipping_address: { city: "Pune", phone: "9876543210" } },
  },
};

test("signature: HMAC-SHA256 of timestamp + body (or body) with the endpoint secret", () => {
  const raw = Buffer.from(JSON.stringify(payload));
  const ts = "1765000000";
  const sig = crypto.createHmac("sha256", "s3cret").update(ts + raw.toString()).digest("base64");
  assert.ok(AB.verify("s3cret", raw, { "x-webhook-signature": sig, "x-webhook-timestamp": ts }));
  assert.ok(AB.verify("s3cret", raw, { "x-webhook-signature": crypto.createHmac("sha256", "s3cret").update(raw.toString()).digest("base64") }));
  assert.ok(!AB.verify("other", raw, { "x-webhook-signature": sig, "x-webhook-timestamp": ts }));
  assert.ok(!AB.verify("", raw, { "x-webhook-signature": sig }));
});

test("payload → cart: phone, first name, items, total, full resume link", () => {
  const c = AB.parse(payload);
  assert.equal(c.cartId, "cart_1");
  assert.equal(c.phone, "9876543210");
  assert.equal(c.name, "Asha Rao");
  assert.equal(c.items.length, 2);
  assert.equal(c.total, 5498);
  assert.equal(c.url, "https://zecpe.com/c/uT67W1wO");
  const v = AB.varsOf(c, "Wooden Twist");
  assert.equal(v.customer_name, "Asha");
  assert.equal(v.product_name, "Coffee table and 1 more");
  assert.equal(v.cart_total, "₹5,498");
  assert.equal(v.checkout_code, "uT67W1wO");
  assert.equal(AB.parse({ data: { ...payload.data, phone: undefined, customer: undefined } }).phone, "");
});

const cfg = { enabled: true, quiet: true, steps: [{ enabled: true, afterMin: 60, template: "abandon_1", params: ["customer_name", "product_name"], urlButtonParam: "checkout_code" }, { enabled: true, afterMin: 1440, template: "abandon_2", params: ["customer_name"] }, { enabled: false, afterMin: 2880, template: "abandon_3" }] };
const at = new Date("2026-12-09T05:00:00Z"); // 10:30 IST
const cartOf = (x = {}) => ({ ...AB.parse(payload), at, state: "waiting", sent: [], async save() {}, markModified() {}, ...x });
const noOrder = async () => null;
const AbandonedCart = require("../src/models/AbandonedCart");
let earlierCarts = [];
AbandonedCart.find = () => ({ lean: async () => earlierCarts });

test("reminders: not before the delay; then step 1 with variables and button; step 2 next day; done", async () => {
  sent.length = 0;
  const c = cartOf();
  await AB.processCart("org", cfg, {}, c, at.getTime() + 30 * 60000, "WT", noOrder);
  assert.equal(sent.length, 0);
  await AB.processCart("org", cfg, {}, c, at.getTime() + 61 * 60000, "WT", noOrder);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, "919876543210");
  assert.deepEqual(sent[0].tpl.body, ["Asha", "Coffee table and 1 more"]);
  assert.equal(sent[0].tpl.urlButton, "uT67W1wO");
  assert.equal(sent[0].tpl.urlButtonIndex, 1);
  await AB.processCart("org", cfg, {}, c, at.getTime() + 2 * 3600000, "WT", noOrder);
  assert.equal(sent.length, 1, "step 1 only once");
  await AB.processCart("org", cfg, {}, c, at.getTime() + 24 * 3600000 + 60000, "WT", noOrder);
  assert.equal(sent.length, 2);
  assert.equal(c.state, "done", "step 3 is off");
});

test("quiet hours: nothing between 9 pm and 9 am India time", async () => {
  sent.length = 0;
  const night = new Date("2026-12-09T17:00:00Z"); // 22:30 IST
  const c = cartOf({ at: night });
  await AB.processCart("org", cfg, {}, c, night.getTime() + 61 * 60000, "WT", noOrder);
  assert.equal(sent.length, 0);
  await AB.processCart("org", { ...cfg, quiet: false }, {}, c, night.getTime() + 61 * 60000, "WT", noOrder);
  assert.equal(sent.length, 1);
});

test("stops: buyer ordered (recovered), opted out, too old, no phone", async () => {
  sent.length = 0;
  const c = cartOf();
  await AB.processCart("org", cfg, {}, c, at.getTime() + 61 * 60000, "WT", async () => ({ name: "#201600", total: 5498, orderDate: new Date() }));
  assert.equal(c.state, "recovered");
  assert.equal(c.recoveredOrder, "#201600");
  optedOut = true;
  const c2 = cartOf();
  await AB.processCart("org", cfg, {}, c2, at.getTime() + 61 * 60000, "WT", noOrder);
  assert.equal(c2.state, "stopped");
  optedOut = false;
  const c3 = cartOf();
  await AB.processCart("org", cfg, {}, c3, at.getTime() + 4 * 86400000, "WT", noOrder);
  assert.equal(c3.reason, "Older than 3 days");
  const c4 = cartOf({ phone: "" });
  await AB.processCart("org", cfg, {}, c4, at.getTime() + 61 * 60000, "WT", noOrder);
  assert.equal(c4.state, "stopped");
  assert.equal(sent.length, 0);
});

test("a failed send isn't retried", async () => {
  sent.length = 0;
  const orig = WA.sendTemplate;
  WA.sendTemplate = async () => {
    throw new Error("Template paused");
  };
  const c = cartOf();
  await AB.processCart("org", cfg, {}, c, at.getTime() + 61 * 60000, "WT", noOrder);
  assert.equal(c.sent[0].status, "failed");
  WA.sendTemplate = orig;
  await AB.processCart("org", cfg, {}, c, at.getTime() + 2 * 3600000, "WT", noOrder);
  assert.equal(sent.length, 0, "step 2 waits for its own time; step 1 not resent");
});

test("fixed text values (discount, coupon code) go out as typed", () => {
  const t = AB.templateOf({ template: "abandon_2", params: ["text:10% off", "text:WT10", "checkout_link"] }, AB.varsOf(AB.parse(payload)));
  assert.deepEqual(t.body, ["10% off", "WT10", "https://zecpe.com/c/uT67W1wO"]);
});


test("second checkout from the same number: reminder 1 isn't sent again, reminder 2 follows", async () => {
  sent.length = 0;
  earlierCarts = [{ sent: [{ step: 0, status: "sent" }] }];
  const c = cartOf({ cartId: "cart_2" });
  await AB.processCart("org", cfg, {}, c, at.getTime() + 61 * 60000, "WT", noOrder);
  assert.equal(sent.length, 0);
  assert.equal(c.sent[0].status, "skipped");
  await AB.processCart("org", cfg, {}, c, at.getTime() + 24 * 3600000 + 60000, "WT", noOrder);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].tpl.name, "abandon_2");
  earlierCarts = [];
});
