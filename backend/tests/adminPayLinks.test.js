// Sales → Payment links: a Cashfree link without an Inbox chat (client name / phone / email from the form).
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const PaymentLink = require("../src/models/PaymentLink");
const links = install(PaymentLink);
require("../src/utils/marketing/integration").integrationOf = async () => ({ cashfree: { pgAppId: "a", pgSecret: "b", pgEnv: "sandbox" } });
require("../src/utils/marketing/abandoned").keyOf = async () => "k1";
const ShopifyStore = require("../src/models/ShopifyStore");
ShopifyStore.findOne = async () => null;
const sent = [];
global.fetch = async (url, o) => {
  sent.push({ url, body: JSON.parse(o.body || "{}") });
  return { ok: true, json: async () => ({ link_url: "https://payments.cashfree.com/links/x1", cf_link_id: 9, link_status: "ACTIVE" }) };
};
const pl = require("../src/utils/marketing/payLinks");

test("admin link: no chat, email passed to Cashfree, source admin", async () => {
  const org = new mongoose.Types.ObjectId();
  const l = await pl.create(org, null, { amount: 1500, purpose: "Advance for sofa", name: "Ravi Kumar", phone: "+91 98765 43210", email: "ravi@example.com", days: 7, user: { name: "Azeem" }, source: "admin" });
  assert.equal(l.source, "admin");
  assert.equal(l.phone, "9876543210");
  assert.equal(l.url, "https://payments.cashfree.com/links/x1");
  assert.equal(links.length, 1);
  const b = sent[0].body;
  assert.equal(b.link_amount, 1500);
  assert.deepEqual(b.customer_details, { customer_phone: "9876543210", customer_name: "Ravi Kumar", customer_email: "ravi@example.com" });
  assert.ok(b.link_meta.notify_url.endsWith("/api/webhooks/cashfree-links/k1"));
  assert.equal(await pl.notifyPaid(l), false, "no chat to note in");
});
