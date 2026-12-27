// M2 journeys engine: start / entry rules, steps, quiet hours, frequency cap, exits, restart safety, branch, tag,
// app-event switch. Test copy mode (SANDBOX=1): sends are recorded, nothing leaves.
process.env.SANDBOX = "1";
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const journeys = install(require("../src/models/Journey"));
const runs = install(require("../src/models/JourneyRun"));
const sends = install(require("../src/models/JourneySend"), { unique: ["organization", "key"] });
const events = install(require("../src/models/MarketingEvent"));
const cfgs = install(require("../src/models/MarketingConfig"));
const orders = install(require("../src/models/ShopifyOrder"));
install(require("../src/models/Organization")).push();
install(require("../src/models/OptOut"));
install(require("../src/models/ConsentLog"));
const pdevs = install(require("../src/models/PushDevice"));
const policies = install(require("../src/models/Integration_App").AppPolicy);
const F = require("../src/utils/marketing/flows");
const S = require("../src/utils/marketing/flowStarters");

const id = () => new mongoose.Types.ObjectId();
const org = id();
const IST = (h, m = 0, day = 19) => Date.UTC(2026, 11, day, h, m) - 330 * 60000;
const ev = (kind, extra = {}) => {
  const e = { _id: id(), organization: org, kind, state: "accepted", source: "shopify", phone: "9876543210", name: "Ravi Kumar", at: new Date(IST(12)), props: {}, ...extra };
  events.push(e);
  return e;
};
const flow = (key, patch = {}) => {
  const d = S.draftOf(key);
  d.steps.forEach((s) => s.type === "whatsapp" && (s.template = "tpl"));
  const j = { _id: id(), organization: org, status: "active", ...d, ...patch };
  journeys.push(j);
  F.forget(org);
  return j;
};
const start = (e) => F.onEvent(e, new Date(e.at).getTime());
const reset = () => {
  for (const a of [journeys, runs, sends, events, orders, cfgs, policies, pdevs]) a.length = 0;
  F.forget(org);
};
const runOf = (j) => runs.filter((r) => String(r.flow) === String(j._id));

test("order confirmation: starts once per order, sends at once (transactional, any hour), then done", async () => {
  reset();
  const j = flow("order_confirmation");
  const o = { _id: id(), organization: org, name: "#1", paymentMode: "prepaid", status: "new", tags: [] };
  orders.push(o);
  const e = ev("order_placed", { order: o._id, orderName: "#1" });
  assert.equal((await start(e)).started, 1);
  assert.equal((await start({ ...e, _id: id() })).started, 0, "once per order");
  await F.tick(IST(23, 30)); // night: transactional isn't held
  const r = runOf(j)[0];
  assert.equal(r.state, "done");
  assert.equal(sends.length, 1);
  assert.equal(sends[0].status, "sandbox");
});

test("quiet hours hold a marketing message to 09:00 India time", async () => {
  reset();
  const j = flow("winback", { steps: [{ type: "whatsapp", template: "tpl", params: [] }] });
  await start(ev("order_placed", { order: id() }));
  await F.tick(IST(22));
  const r = runOf(j)[0];
  assert.equal(r.state, "active");
  assert.equal(new Date(r.nextAt).getTime(), IST(9, 0, 20));
  assert.equal(sends.length, 0);
  await F.tick(IST(9, 1, 20));
  assert.equal(runOf(j)[0].state, "done");
  assert.equal(sends.length, 1);
});

test("frequency cap: one marketing message a day; held, then skipped after 3 holds; transactional not counted", async () => {
  reset();
  cfgs.push({ organization: org, frequencyCap: { perDay: 1, perWeek: 3 } });
  const a = flow("winback", { name: "A", steps: [{ type: "whatsapp", template: "a", params: [] }] });
  const b = flow("winback", { name: "B", steps: [{ type: "whatsapp", template: "b", params: [] }] });
  await start(ev("order_placed", { order: id() }));
  await F.tick(IST(12, 5));
  const states = [runOf(a)[0], runOf(b)[0]].map((r) => r.state).sort();
  assert.deepEqual(states, ["active", "done"], "one sent, one held");
  const held = [runOf(a)[0], runOf(b)[0]].find((r) => r.state === "active");
  assert.equal(held.held, 1);
  held.held = 3;
  held.nextAt = new Date(IST(12, 6));
  await F.tick(IST(12, 7));
  assert.equal(held.state, "done");
  assert.equal(held.sent.at(-1).error, "frequency cap");
});

test("exits: ordering again ends a winback; an event of another order doesn't end an order's journey", async () => {
  reset();
  const w = flow("winback");
  const first = id();
  await start(ev("order_placed", { order: first }));
  assert.equal(runOf(w).length, 1);
  const p = flow("post_purchase");
  await start(ev("order_delivered", { order: first }));
  await start(ev("order_rto", { order: id(), at: new Date(IST(13)) }));
  assert.equal(runOf(p)[0].state, "active", "another order's RTO");
  await start(ev("order_placed", { order: id(), at: new Date(IST(14)) }));
  assert.equal(runOf(w)[0].state, "stopped");
  assert.equal(runOf(w)[0].reason, "exit: order_placed");
  assert.equal(runOf(w).length, 2, "the new order starts a new winback");
});

test("restart-safe: a step claimed before a crash is never sent again; an expired claim is picked up", async () => {
  reset();
  const j = flow("order_confirmation");
  await start(ev("order_placed", { order: id() }));
  const r = runOf(j)[0];
  sends.push({ _id: id(), organization: org, key: `${r._id}:0`, status: "sending", flow: j._id, run: r._id, step: 0 });
  r.lockUntil = new Date(IST(11, 59)); // claim left by a crash, expired
  await F.tick(IST(12, 10));
  assert.equal(runOf(j)[0].state, "done");
  assert.equal(sends.length, 1, "not sent twice");
  assert.equal(runOf(j)[0].sent[0].status, "already");
  const k = flow("order_confirmation", { name: "K", replaces: "" });
  await start(ev("order_placed", { order: id() }));
  const r2 = runOf(k)[0];
  r2.lockUntil = new Date(IST(12, 30)); // another worker holds it
  await F.tick(IST(12, 10));
  assert.equal(runOf(k)[0].state, "active", "claimed elsewhere: left alone");
});

test("branch + tag: post-purchase ends if returned; COD order gets its tag", async () => {
  reset();
  const p = flow("post_purchase");
  const back = { _id: id(), organization: org, name: "#2", status: "rto", tags: [] };
  const fine = { _id: id(), organization: org, name: "#3", status: "delivered", tags: [] };
  orders.push(back, fine);
  await start(ev("order_delivered", { order: back._id }));
  await start(ev("order_delivered", { order: fine._id }));
  for (const t of [IST(12, 1), IST(12, 2, 22), IST(12, 3, 22), IST(12, 4, 22)]) await F.tick(t);
  const [rb, rf] = [runOf(p).find((r) => String(r.order) === String(back._id)), runOf(p).find((r) => String(r.order) === String(fine._id))];
  assert.equal(rb.state, "done");
  assert.ok(!sends.some((s) => String(s.run) === String(rb._id)), "returned: nothing sent");
  assert.equal(rf.state, "done");
  assert.ok(sends.some((s) => String(s.run) === String(rf._id)), "delivered: review asked");
  const c = flow("cod_confirmation");
  const cod = { _id: id(), organization: org, name: "#4", paymentMode: "cod", status: "new", tags: [] };
  orders.push(cod);
  assert.equal((await start(ev("order_placed", { order: cod._id, props: { payment: "prepaid" } }))).started, 0, "prepaid: no");
  await start(ev("order_placed", { order: cod._id, props: { payment: "cod" } }));
  await F.tick(IST(12, 30));
  assert.deepEqual(orders.find((o) => o.name === "#4").tags, ["COD-Pending"]);
  assert.equal(runOf(c)[0].state, "done");
});

test("app events start journeys only with the owner's switch on", async () => {
  reset();
  require("../src/utils/integration/switches").forget(org);
  policies.push({ organization: org, switches: { eventMarketing: false } });
  const j = flow("app_welcome");
  const r = await start(ev("signed_up", { source: "app" }));
  assert.equal(r.started, 0);
  assert.equal(r.held, "eventMarketing off");
  policies[0].switches.eventMarketing = true;
  require("../src/utils/integration/switches").forget(org);
  assert.equal((await start(ev("signed_up", { source: "app", _id: id() }))).started, 1);
  assert.equal(runOf(j).length, 1);
});

test("checks before switching on; order updates replaced by an active journey", async () => {
  reset();
  const d = S.draftOf("shipped");
  assert.ok(F.problems(d).some((p) => /WhatsApp template/.test(p)));
  flow("shipped");
  assert.ok((await F.replacedUpdates(org)).has("shipped"));
  assert.ok(!(await F.replacedUpdates(org)).has("delivered"));
});

test("M3 app cart reminder: push after 10 minutes, ends when they order", async () => {
  reset();
  require("../src/utils/integration/switches").forget(org);
  const j = flow("app_cart");
  const e = ev("cart_abandoned", { source: "app", at: new Date(IST(12)) });
  assert.equal((await start(e)).started, 1);
  await F.tick(IST(12, 1)); // the wait
  const r = runOf(j)[0];
  assert.equal(new Date(r.nextAt).getTime(), IST(12, 11));
  await F.tick(IST(12, 12)); // push: no device → skipped, moves on
  assert.equal(r.next, 2);
  await start(ev("order_placed", { order: id(), at: new Date(IST(12, 30)) }));
  assert.equal(r.state, "stopped");
});

test("app team (B): checkout stops the cart reminder, payment failed stops checkout, emptied cart stops all — even an old journey without those exits", async () => {
  reset();
  require("../src/utils/integration/switches").forget(org);
  const cart = flow("app_cart", { exits: ["order_placed"] }); // made before the change: only "order placed"
  const chk = flow("app_checkout");
  const pay = flow("app_payment_failed");
  await start(ev("cart_abandoned", { source: "app", at: new Date(IST(12)) }));
  assert.equal(runOf(cart)[0].state, "active");
  await start(ev("checkout_abandoned", { source: "app", at: new Date(IST(12, 5)) }));
  assert.equal(runOf(cart)[0].state, "stopped", "checkout takes over");
  assert.equal(runOf(chk)[0].state, "active");
  await start(ev("payment_failed", { source: "app", at: new Date(IST(12, 10)) }));
  assert.equal(runOf(chk)[0].state, "stopped");
  assert.equal(runOf(pay)[0].state, "active");
  await start(ev("cart_cleared", { source: "app", at: new Date(IST(12, 15)) }));
  assert.equal(runOf(pay)[0].state, "stopped");
});

test("app team (D): a step marked 'only if not reached' is skipped when an earlier message reached them, sent when it didn't", async () => {
  reset();
  const steps = [{ type: "push", title: "Hi", body: "x", screen: "home" }, { type: "whatsapp", template: "tpl", params: [], onlyIfNotReached: true }];
  const j = flow("winback", { name: "Fallback", transactional: true, trigger: { kind: "order_placed", entry: "every_time" }, exits: [], steps });
  // no app → push skipped → WhatsApp goes
  await start(ev("order_placed", { order: id() }));
  await F.tick(IST(12, 1));
  await F.tick(IST(12, 2));
  let r = runOf(j)[0];
  assert.equal(r.state, "done");
  assert.deepEqual(sends.filter((s) => String(s.run) === String(r._id)).map((s) => s.status), ["skipped", "sandbox"]);
  // with the app → push "reached" → WhatsApp skipped
  pdevs.push({ _id: id(), organization: org, phone: "9876543211", active: true, token: "ExponentPushToken[cccccccccccc]" });
  await start(ev("order_placed", { order: id(), phone: "9876543211" }));
  await F.tick(IST(12, 3));
  await F.tick(IST(12, 4));
  r = runs.filter((x) => x.phone === "9876543211")[0];
  const rows = sends.filter((s) => String(s.run) === String(r._id));
  assert.deepEqual(rows.map((s) => s.status), ["sandbox", "skipped"]);
  assert.match(rows[1].error, /already reached/);
});
