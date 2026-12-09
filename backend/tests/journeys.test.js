// WhatsApp journeys: welcome (first order) and winback (restarted by each order).
const test = require("node:test");
const assert = require("node:assert");
const WA = require("../src/utils/marketing/whatsapp");
const INBOX = require("../src/utils/marketing/inbox");
const OPT = require("../src/utils/marketing/optout");
const WaTemplate = require("../src/models/WaTemplate");
const MarketingContact = require("../src/models/MarketingContact");
const JR = require("../src/utils/marketing/journeys");

const sent = [];
WA.sendTemplate = async (i, to, tpl) => (sent.push({ to, tpl }), `wamid.${sent.length}`);
INBOX.recordOutgoing = async () => ({});
WaTemplate.findOne = () => ({ lean: async () => ({ buttons: [] }) });
OPT.isOptedOut = async () => false;
let lastOrderAt = null;
MarketingContact.findOne = () => ({ lean: async () => ({ lastOrderAt }) });

const H = 3600000;
const D = 24 * H;
const winback = { enabled: true, quiet: true, steps: [{ afterMin: 30 * 1440, template: "winback_soft_touch", params: ["customer_name", "text:COMEBACK10"] }, { afterMin: 2 * 1440, template: "winback_discovery", params: ["customer_name"] }] };
const order = { name: "#201500", total: 2499, lines: [{ title: "Mango board", quantity: 1 }, { title: "Tray", quantity: 2 }], customer: { name: "Asha Rao" } };
const anchor = new Date("2026-11-01T05:00:00Z").getTime(); // 10:30 IST

test("joining point: first step not more than 12 h overdue; past the end → none", () => {
  assert.deepEqual(JR.placeRun(JR.stepsOf(winback), anchor, anchor).next, 0);
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 31 * D).next, 1, "step 1 a day overdue is skipped");
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 40 * D), null);
});

test("variables: first name, order, products, fixed text", () => {
  const v = JR.varsOf(order, { anchorAt: anchor }, "Wooden Twist", anchor + 30 * D);
  assert.equal(v.customer_name, "Asha");
  assert.equal(v.product_name, "Mango board and 1 more");
  assert.equal(v.order_total, "₹2,499");
  assert.equal(v.days_since, "30");
  assert.deepEqual(JR.templateOf(winback.steps[0], v).body, ["Asha", "COMEBACK10"]);
});

const runOf = (x = {}) => ({ journey: "winback", phone: "9876543210", name: "Asha Rao", anchorAt: new Date(anchor), next: 0, nextAt: new Date(anchor + 30 * D), state: "active", sent: [], async save() {}, markModified() {}, ...x });

test("winback: sends each step on time, then done", async () => {
  sent.length = 0;
  lastOrderAt = new Date(anchor);
  const r = runOf();
  await JR.processRun("org", winback, {}, r, anchor + 30 * D, "WT", "store");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].tpl.body.slice(1), ["COMEBACK10"]);
  assert.equal(r.next, 1);
  assert.equal(new Date(r.nextAt).getTime(), anchor + 32 * D);
  await JR.processRun("org", winback, {}, r, anchor + 32 * D, "WT", "store");
  assert.equal(sent.length, 2);
  assert.equal(r.state, "done");
});

test("winback stops when the buyer ordered again; quiet hours wait", async () => {
  sent.length = 0;
  lastOrderAt = new Date(anchor + 10 * D);
  const r = runOf();
  await JR.processRun("org", winback, {}, r, anchor + 30 * D, "WT", "store");
  assert.equal(r.state, "stopped");
  assert.equal(r.reason, "Ordered again");
  lastOrderAt = new Date(anchor);
  const r2 = runOf();
  await JR.processRun("org", winback, {}, r2, anchor + 30 * D + 12 * H, "WT", "store"); // 22:30 IST
  assert.equal(sent.length, 0);
  assert.equal(r2.state, "active");
});

test("included buyers skip steps already due (no grace)", () => {
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 30 * D + H, 0).next, 1);
  assert.equal(JR.placeRun(JR.stepsOf(winback), anchor, anchor + 20 * D, 0).next, 0);
});
