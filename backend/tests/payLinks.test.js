// Cashfree payment links from the Inbox: create, webhook (signed) → paid note + thank-you once.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const PaymentLink = require("../src/models/PaymentLink");
const Integration = require("../src/models/Integration");
const Conversation = require("../src/models/Conversation");
const Message = require("../src/models/Message");
const INTEG = require("../src/utils/marketing/integration");
const AB = require("../src/utils/marketing/abandoned");
const INBOX = require("../src/utils/marketing/inbox");
const PL = require("../src/utils/marketing/payLinks");

const cf = { key: "k1", pgAppId: "app", pgSecret: "sek", pgEnv: "production" };
INTEG.integrationOf = async () => ({ cashfree: cf });
AB.keyOf = async () => "k1";

test("create: Cashfree link with amount, purpose, customer phone and our webhook", async () => {
  const realFetch = global.fetch;
  let req;
  global.fetch = async (url, o) => ((req = { url, o, body: JSON.parse(o.body) }), { ok: true, status: 200, json: async () => ({ cf_link_id: 99, link_url: "https://payments.cashfree.com/links/abc", link_status: "ACTIVE" }) });
  PaymentLink.create = async (d) => d;
  try {
    const conv = { _id: "c1", channel: "whatsapp", externalId: "919876543210", contact: { name: "Asha Rao" } };
    const l = await PL.create("o1", conv, { amount: 2500, purpose: "Advance for custom sofa", days: 3, user: { _id: "u1", name: "Ajmal" } });
    assert.equal(req.url, "https://api.cashfree.com/pg/links");
    assert.equal(req.o.headers["x-client-id"], "app");
    assert.equal(req.o.headers["x-api-version"], "2025-01-01");
    assert.equal(req.body.link_amount, 2500);
    assert.equal(req.body.link_purpose, "Advance for custom sofa");
    assert.deepEqual(req.body.customer_details, { customer_phone: "9876543210", customer_name: "Asha Rao" });
    assert.deepEqual(req.body.link_notify, { send_sms: false, send_email: false });
    assert.match(req.body.link_meta.notify_url, /\/api\/webhooks\/cashfree-links\/k1$/);
    assert.equal(l.url, "https://payments.cashfree.com/links/abc");
    assert.equal(l.createdByName, "Ajmal");
    await assert.rejects(() => PL.create("o1", { _id: "c2", channel: "messenger", contact: {} }, { amount: 10, purpose: "x" }), /10-digit mobile/);
  } finally {
    global.fetch = realFetch;
  }
});

test("webhook: signed PAID event → one note in the chat and a thank-you; repeats ignored; bad signature refused", async () => {
  const link = { _id: "l1", organization: "o1", conversation: "c1", linkId: "og_1", amount: 2500, purpose: "Advance for custom sofa", name: "Asha Rao", status: "ACTIVE", paidAmount: 0 };
  let notified = false;
  Integration.findOne = async () => ({ organization: "o1", cashfree: cf });
  PaymentLink.findOne = async () => ({ ...link });
  PaymentLink.updateOne = async (q, u) => {
    if (q.notifiedPaid) {
      if (notified) return { modifiedCount: 0 };
      notified = true;
    }
    return { modifiedCount: 1 };
  };
  Conversation.findById = async () => ({ _id: "c1", channel: "whatsapp", contact: { name: "Asha Rao" }, windowEndsAt: new Date(Date.now() + 3600000) });
  Conversation.updateOne = async () => ({});
  const notes = [];
  Message.create = async (m) => notes.push(m);
  const replies = [];
  INBOX.sendReply = async (org, c, o) => replies.push(o);
  const raw = Buffer.from(JSON.stringify({ type: "PAYMENT_LINK_EVENT", data: { link_id: "og_1", link_status: "PAID", link_amount_paid: 2500, order: { transaction_id: 1021206, transaction_status: "SUCCESS" } } }));
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac("sha256", "sek").update(ts + raw.toString()).digest("base64");
  assert.equal(await PL.handleWebhook("k1", raw, { "x-webhook-signature": sig, "x-webhook-timestamp": ts }), 200);
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /Paid ₹2,500 via Cashfree payment link — Advance for custom sofa \(transaction 1021206\)/);
  assert.equal(replies.length, 1);
  assert.match(replies[0].text, /Thank you, Asha! We've received your payment of ₹2,500 for Advance for custom sofa/);
  assert.equal(await PL.handleWebhook("k1", raw, { "x-webhook-signature": sig, "x-webhook-timestamp": ts }), 200);
  assert.equal(notes.length, 1, "no second note");
  assert.equal(await PL.handleWebhook("k1", raw, { "x-webhook-signature": "bad", "x-webhook-timestamp": ts }), 401);
});

test("short link on the store's own domain (Shopify redirect); missing permission falls back with a reason", async () => {
  const ShopifyStore = require("../src/models/ShopifyStore");
  const MATCH = require("../src/utils/marketing/match");
  const CLIENT = require("../src/utils/shopify/client");
  ShopifyStore.findOne = async () => ({ shop: "woodentwist.myshopify.com" });
  MATCH.storeOrgFor = async () => "o1";
  const calls = [];
  CLIENT.gql = async (store, q, v) => {
    calls.push(v);
    if (/primaryDomain/.test(q)) return { shop: { primaryDomain: { url: "https://woodentwist.com" } } };
    return { urlRedirectCreate: { urlRedirect: { id: "gid://shopify/UrlRedirect/1", path: v.r.path }, userErrors: [] } };
  };
  const s = await PL.shortLink("o1", "https://payments.cashfree.com/links/abc");
  assert.match(s.url, /^https:\/\/woodentwist\.com\/pay\/[0-9a-f]{7}$/);
  assert.equal(calls[1].r.target, "https://payments.cashfree.com/links/abc");
  CLIENT.gql = async () => {
    throw new Error("Access denied for urlRedirectCreate field. Required access: write_online_store_navigation");
  };
  assert.match((await PL.shortLink("o1", "https://x")).error, /write_online_store_navigation/);
});
