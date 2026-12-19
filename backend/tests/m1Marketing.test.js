// M1 — contacts, per-channel consent, the event store (incl. the app's POST /events rules), WhatsApp template
// checks, and app push (Expo) with invalid-token switch-off. In-memory models, no database, no network.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");

const MarketingContact = require("../src/models/MarketingContact");
const ConsentLog = require("../src/models/ConsentLog");
const OptOut = require("../src/models/OptOut");
const MarketingEvent = require("../src/models/MarketingEvent");
const PushDevice = require("../src/models/PushDevice");
const PushMessage = require("../src/models/PushMessage");
const contacts = install(MarketingContact);
const consentRows = install(ConsentLog);
const optouts = install(OptOut);
const events = install(MarketingEvent);
const devices = install(PushDevice);
const pushes = install(PushMessage);
PushDevice.prototype.save = async function () {
  const o = this.toObject({ getters: true });
  const i = devices.findIndex((r) => String(r._id) === String(o._id));
  if (i >= 0) devices[i] = { ...devices[i], ...o };
  else devices.push(o);
  return this;
};

const C = require("../src/utils/marketing/contacts");
const EV = require("../src/utils/marketing/eventStore");
const T = require("../src/utils/marketing/templates");
const P = require("../src/utils/marketing/push");
const optout = require("../src/utils/marketing/optout");
const org = new mongoose.Types.ObjectId();

/* ---------- contacts and consent ---------- */

test("one contact per phone: sources add up, name / email only filled when missing", async () => {
  await C.upsertContact(org, { phone: "+91 98765 43210", name: "Asha", source: "order" });
  await C.upsertContact(org, { phone: "09876543210", name: "Someone else", email: "Asha@Mail.com", source: "app" });
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].phone, "9876543210");
  assert.equal(contacts[0].name, "Asha");
  assert.equal(contacts[0].email, "asha@mail.com");
  assert.deepEqual(contacts[0].sources, ["order", "app"]);
  assert.equal(await C.upsertContact(org, { phone: "123" }), null);
});

test("consent: revoked opts out; Shopify 'subscribed' never lifts it; the shopper (app) or staff can", async () => {
  await C.setConsent(org, { channel: "whatsapp", value: "9876543210", state: "revoked", source: "stop_keyword" });
  assert.equal(optouts.filter((o) => o.channel === "whatsapp").length, 1);
  assert.equal(contacts[0].consent.whatsapp.state, "revoked");
  await C.setConsent(org, { channel: "email", value: "asha@mail.com", state: "revoked", source: "unsubscribe_link" });
  await C.fromShopifyCustomer(org, { shopifyCustomerId: "gid://1", phone10: "9876543210", email: "asha@mail.com", emailState: "SUBSCRIBED", smsState: "SUBSCRIBED" });
  assert.equal(optouts.filter((o) => o.channel === "email").length, 1, "Shopify's yes doesn't undo an unsubscribe");
  assert.equal(contacts[0].consent.sms.state, "granted");
  await C.setConsent(org, { channel: "whatsapp", value: "9876543210", state: "granted", source: "app" });
  assert.equal(optouts.filter((o) => o.channel === "whatsapp").length, 0);
  assert.equal(contacts[0].consent.whatsapp.source, "app");
  // The same state from the same source again isn't logged twice.
  const n = consentRows.length;
  assert.equal(await C.setConsent(org, { channel: "whatsapp", value: "9876543210", state: "granted", source: "app" }), null);
  assert.equal(consentRows.length, n);
  assert.deepEqual(await C.consentOf(org, "whatsapp", "+919876543210"), { state: "granted", source: "app", at: consentRows.filter((r) => r.channel === "whatsapp").pop().at });
});

test("the opt-out list writes the consent history too (STOP / START, bounces)", async () => {
  await optout.optOut(org, "whatsapp", "919000000001", "stop_keyword");
  await optout.optOut(org, "email", "x@y.com", "hard_bounce");
  const last = (v) => consentRows.filter((r) => r.value === v).pop();
  assert.equal(last("9000000001").state, "revoked");
  assert.equal(last("x@y.com").state, "bounced");
  await optout.optIn(org, "whatsapp", "9000000001");
  assert.equal(last("9000000001").state, "granted");
  assert.equal(last("9000000001").source, "start_keyword");
  assert.equal(optouts.some((o) => o.value === "9000000001"), false);
});

/* ---------- event store ---------- */

const now = Date.now();
const appEv = (o) => ({ id: "evt_000001", kind: "cart_abandoned", phone: "+919811111111", occurred_at: new Date(now - 3600000).toISOString(), data: { value: 1999, items: [{ sku: "AFR1", quantity: 1, price: 1999 }] }, ...o });

test("app events: accepted once; same id → duplicate; > 3 days → too_old; same kind + phone within 48 h → suppressed", async () => {
  const a = await EV.fromApp(org, appEv(), now);
  assert.equal(a.status, "accepted");
  assert.equal(a.event.value, 1999);
  assert.equal(a.event.phone, "9811111111");
  assert.equal((await EV.fromApp(org, appEv(), now)).status, "duplicate");
  assert.equal((await EV.fromApp(org, appEv({ id: "evt_old_0001", occurred_at: new Date(now - 4 * 86400000).toISOString() }), now)).status, "too_old");
  const s = await EV.fromApp(org, appEv({ id: "evt_000002", occurred_at: new Date(now - 1800000).toISOString() }), now);
  assert.equal(s.status, "suppressed");
  assert.equal(s.event.state, "suppressed");
  assert.equal(s.event.reason, "one_per_48h");
  // Its id is now known: sending it again is a duplicate.
  assert.equal((await EV.fromApp(org, appEv({ id: "evt_000002" }), now)).status, "duplicate");
  // Another kind for the same phone is fine.
  assert.equal((await EV.fromApp(org, appEv({ id: "evt_000003", kind: "back_in_stock_request", data: { product: { sku: "AFR9" } } }), now)).status, "accepted");
  assert.ok(contacts.find((c) => c.phone === "9811111111").sources.includes("app"));
});

test("app sign-up: contact with sign-up time, and its consent answers in the history", async () => {
  const r = await EV.fromApp(org, { id: "signup_0001", kind: "signed_up", phone: "9822222222", email: "new@shop.in", name: "Ravi", occurred_at: new Date(now - 60000).toISOString(), consent: { whatsapp: true, email: false } }, now);
  assert.equal(r.status, "accepted");
  const c = contacts.find((x) => x.phone === "9822222222");
  assert.ok(c.appSignedUpAt);
  assert.equal(c.consent.whatsapp.state, "granted");
  assert.equal((await C.consentOf(org, "email", "new@shop.in")).state, "revoked");
});

test("order changes become events, each once", async () => {
  const o = { _id: new mongoose.Types.ObjectId(), organization: org, name: "#9001", status: "new", orderDate: new Date(), total: 5000, paymentMode: "cod", customer: { phone: "9833333333", name: "Meera" }, shippingAddress: {} };
  await EV.onOrder(o, { isNew: true });
  await EV.onOrder(o, { isNew: true }); // the same change twice (e.g. a re-sync)
  o.status = "ready_to_ship";
  o.shipment = { awb: "AWB1", courierName: "Blue Dart" };
  await EV.onOrder(o, { prevStatus: "new", status: "ready_to_ship" });
  o.status = "shipped";
  await EV.onOrder(o, { prevStatus: "ready_to_ship", status: "shipped", prevTrack: "", track: "out_for_delivery", ndr: 1, prevNdr: 0 });
  const kinds = events.filter((e) => e.orderName === "#9001").map((e) => e.kind);
  assert.deepEqual(kinds, ["order_placed", "order_booked", "order_shipped", "out_for_delivery", "delivery_attempted"]);
  assert.equal(events.find((e) => e.kind === "order_booked").props.awb, "AWB1");
});

test("event details are kept flat (no arrays inside arrays — the database refuses them)", () => {
  assert.deepEqual(EV.flat({ a: [[1, 2], { b: [3] }, { sku: "A", tags: ["x"] }], "x.y": 1 }), { a: [{ sku: "A" }], x_y: 1 });
});

/* ---------- WhatsApp templates ---------- */

const good = { name: "order_shipped_v2", language: "en", category: "UTILITY", header: { format: "TEXT", text: "Order {{1}}", sample: "#1001" }, body: "Hi {{1}}, your order {{2}} is on its way.", samples: ["Asha", "#1001"], footer: "Wooden Twist", buttons: [{ type: "URL", text: "Track", url: "https://ordexago.com/t/{{1}}", sample: "abc123" }, { type: "QUICK_REPLY", text: "Talk to us" }] };

test("template checks: a good one passes; Meta's rules are caught before sending", () => {
  assert.deepEqual(T.problems(good), []);
  const p = (x) => T.problems({ ...good, ...x }).join(" | ");
  assert.match(p({ name: "Order Shipped" }), /lower-case/);
  assert.match(p({ body: "{{1}} your order {{2}} is on its way.", samples: ["a", "b"] }), /start or end/);
  assert.match(p({ body: "Hi {{1}}, order {{3}} shipped.", samples: ["a", "b"] }), /without gaps/);
  assert.match(p({ samples: ["Asha"] }), /sample value/);
  assert.match(p({ header: { format: "IMAGE" } }), /sample file link/);
  assert.match(p({ footer: "Hi {{1}}" }), /Footer can't have variables/);
  assert.match(p({ buttons: [{ type: "QUICK_REPLY", text: "A" }, { type: "URL", text: "B", url: "https://x.in" }, { type: "QUICK_REPLY", text: "C" }] }), /together/);
  assert.match(p({ buttons: [{ type: "URL", text: "Go", url: "https://x.in/{{1}}" }] }), /sample for the link/);
  assert.match(p({ buttons: [{ type: "PHONE_NUMBER", text: "Call", phone: "98765" }] }), /country code/);
});

test("template components for Meta: samples as examples; what's stored has no nested arrays", () => {
  const c = T.components(good);
  assert.deepEqual(c[0], { type: "HEADER", format: "TEXT", text: "Order {{1}}", example: { header_text: ["#1001"] } });
  assert.deepEqual(c[1].example, { body_text: [["Asha", "#1001"]] });
  assert.deepEqual(c[3].buttons[0], { type: "URL", text: "Track", url: "https://ordexago.com/t/{{1}}", example: ["abc123"] });
  const s = T.slim(good);
  assert.equal(s.bodyParams, 2);
  assert.equal(s.headerParams, 1);
  assert.ok(!JSON.stringify(s).includes("[["));
  assert.deepEqual(s.buttons.map((b) => b.type), ["URL", "QUICK_REPLY"]);
});

test("Meta's template status webhook updates the template", async () => {
  const WaTemplate = require("../src/models/WaTemplate");
  const tpls = install(WaTemplate);
  tpls.push({ _id: 1, organization: org, externalId: "555", name: "order_shipped_v2", language: "en", status: "PENDING" });
  await T.onStatus(org, { templateId: "555", status: "REJECTED", reason: "INVALID_FORMAT" });
  assert.equal(tpls[0].status, "REJECTED");
  assert.equal(tpls[0].rejectedReason, "INVALID_FORMAT");
  await T.onStatus(org, { templateId: "555", status: "APPROVED", reason: "NONE" });
  assert.equal(tpls[0].rejectedReason, "");
});

test("the webhook parser reads template status changes", () => {
  const { parsePayload } = require("../src/utils/marketing/webhook");
  const ev = parsePayload({ object: "whatsapp_business_account", entry: [{ id: "WABA1", changes: [{ field: "message_template_status_update", value: { event: "APPROVED", message_template_id: 555, message_template_name: "x", message_template_language: "en", reason: "NONE" } }] }] });
  assert.equal(ev.length, 1);
  assert.equal(ev[0].type, "template_status");
  assert.equal(ev[0].templateId, "555");
  assert.equal(ev[0].wabaId, "WABA1");
});

/* ---------- app push (Expo) ---------- */

const TOKEN = "ExponentPushToken[abcdefghij0123456789]";
test("push tokens: only Expo tokens", () => {
  assert.ok(P.isExpoToken(TOKEN));
  assert.ok(P.isExpoToken("ExpoPushToken[xxxxxxxxxxxx]"));
  assert.ok(!P.isExpoToken("fcm:abc"));
});

test("register: token stored encrypted, push consent follows; the same token with another phone moves", async () => {
  const r = await P.register(org, { phone: "+919844444444", token: TOKEN, platform: "android" }, null);
  assert.equal(r.created, true);
  const raw = devices[0];
  assert.equal(raw.phone, "9844444444");
  assert.equal(raw.tokenHash, P.hashOf(TOKEN));
  assert.equal((await C.consentOf(org, "push", "9844444444")).state, "granted");
  const m = await P.register(org, { phone: "9855555555", token: TOKEN, platform: "android" }, null);
  assert.equal(m.created, false);
  assert.equal(m.moved, "9844444444");
  assert.equal(devices.length, 1);
  assert.equal((await C.consentOf(org, "push", "9844444444")).state, "revoked");
  const off = await P.register(org, { phone: "9855555555", token: TOKEN, platform: "android", enabled: false }, null);
  assert.equal(off.device.active, false);
  assert.equal(off.device.offReason, "app_disabled");
  await P.register(org, { phone: "9855555555", token: TOKEN, platform: "android" }, null); // back on
});

test("send: Expo tickets; DeviceNotRegistered switches the device off (never deleted); receipts later", async () => {
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, opts) => {
    calls.push({ url: String(url), body: JSON.parse(opts.body) });
    if (/getReceipts/.test(url)) return new Response(JSON.stringify({ data: { "tk-1": { status: "error", message: "gone", details: { error: "DeviceNotRegistered" } } } }), { status: 200 });
    return new Response(JSON.stringify({ data: [{ status: "ok", id: "tk-1" }] }), { status: 200 });
  };
  const Integration = require("../src/models/Integration");
  Integration.findOne = async () => null;
  try {
    const r = await P.sendToPhone(org, "9855555555", { title: "Hello", body: "Your order is out for delivery", data: { order_id: "x" }, source: "test" });
    assert.deepEqual([r.devices, r.sent, r.failed], [1, 1, 0]);
    assert.equal(calls[0].body[0].to, TOKEN);
    assert.equal(pushes[0].status, "sent");
    pushes[0].sentAt = new Date(Date.now() - 20 * 60000);
    assert.equal(await P.checkReceipts(), 1);
    assert.equal(pushes[0].status, "failed");
    assert.equal(devices[0].active, false);
    assert.equal(devices[0].offReason, "DeviceNotRegistered");
    assert.equal(devices.length, 1);
  } finally {
    global.fetch = realFetch;
  }
});

/* ---------- the app API endpoints over HTTP (key check, validation, answers) ---------- */

test("POST /events and /push-devices: validation, statuses and codes", async () => {
  const express = require("express");
  const Core = require("../src/utils/integration/core");
  const { AppKey } = require("../src/models/Integration_App");
  const key = "oxk_live_" + "a".repeat(40);
  const SWm = require("../src/utils/integration/switches");
  SWm.isOn = async () => true; // the owner's switches: on for this test
  AppKey.findOne = async () => ({ _id: new mongoose.Types.ObjectId(), organization: org, active: true, scopes: ["read", "write"], prefix: "oxk_live_aaaaaa", name: "t", lastUsedAt: new Date() });
  require("../src/utils/audit").log = async () => {};
  const app = express();
  app.use(express.json());
  app.use("/v1", require("../src/routes/integrationApi"));
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}/v1`;
  const call = async (path, body, method = "POST") => {
    const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  try {
    const at = new Date(Date.now() - 60000).toISOString();
    let r = await call("/events", { id: "evt_http_0001", kind: "checkout_abandoned", phone: "9866666666", occurred_at: at, data: { value: 2500, url: "https://woodentwist.com/cart" } });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.status, "accepted");
    r = await call("/events", { id: "evt_http_0001", kind: "checkout_abandoned", phone: "9866666666", occurred_at: at });
    assert.equal(r.status, 200);
    assert.equal(r.body.data.status, "duplicate");
    r = await call("/events", { id: "evt_http_0002", kind: "bought_a_sofa", phone: "9866666666", occurred_at: at });
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, "invalid_request");
    r = await call("/events", { id: "evt_http_0003", kind: "cart_abandoned", phone: "12345", occurred_at: at });
    assert.equal(r.body.error.code, "invalid_phone");
    r = await call("/events", { id: "evt_http_0004", kind: "cart_abandoned", phone: "9866666666", occurred_at: at, consent: { whatsapp: true } });
    assert.match(r.body.error.message, /signed_up/);
    r = await call("/push-devices", { phone: "+91 98666 66666", token: "nope", platform: "ios" });
    assert.equal(r.body.error.code, "invalid_push_token");
    r = await call("/push-devices", { phone: "9866666666", token: "ExponentPushToken[zzzzzzzzzzzz1234]", platform: "ios", app_version: "2.4.0" });
    assert.equal(r.status, 201);
    assert.equal(r.body.data.phone, "+919866666666");
    assert.equal(r.body.data.active, true);
    assert.equal(r.body.data.token, undefined, "the token is never sent back");
    r = await call("/push-devices?phone=9866666666", null, "GET");
    assert.equal(r.body.data.length, 1);
  } finally {
    srv.close();
  }
});
