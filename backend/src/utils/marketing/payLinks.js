/**
 * Cashfree payment links from the Inbox: staff enter an amount and purpose in a chat, OrdexaGo makes a Cashfree
 * link (Payment Gateway API keys in Marketing → Integrations) and sends it in that chat. When the customer pays,
 * Cashfree calls /api/webhooks/cashfree-links/<key> (signed with the secret key); OrdexaGo puts a note in the chat
 * and thanks the customer if the 24-hour window is open. "Check status" asks Cashfree directly, in case a webhook
 * was missed.
 */
const crypto = require("crypto");
const Integration = require("../../models/Integration");
const PaymentLink = require("../../models/PaymentLink");
const Conversation = require("../../models/Conversation");
const Message = require("../../models/Message");

const API_VERSION = "2025-01-01";
const baseOf = (env) => (process.env.CASHFREE_PG_BASE || (env === "sandbox" ? "https://sandbox.cashfree.com/pg" : "https://api.cashfree.com/pg")).replace(/\/$/, "");
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);

async function call(cf, method, path, body) {
  const res = await fetch(`${baseOf(cf.pgEnv)}${path}`, {
    method,
    headers: { "content-type": "application/json", "x-api-version": API_VERSION, "x-client-id": cf.pgAppId, "x-client-secret": cf.pgSecret },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = new Error(res.status === 401 || /authentication/i.test(j.message || "") ? "Cashfree rejected the App ID or Secret key (check they're the Payment Gateway keys for Production)" : `Cashfree: ${j.message || `HTTP ${res.status}`}`);
    e.status = res.status;
    throw e;
  }
  return j;
}

// Valid keys get "not found" for a link that doesn't exist; wrong keys get 401.
async function test(cf) {
  try {
    await call(cf, "GET", `/links/og_check_${Date.now()}`);
  } catch (e) {
    if (e.status === 404 || e.status === 400) return true;
    throw e;
  }
  return true;
}

const cfOf = (i) => {
  const c = i?.cashfree || {};
  if (!c.pgAppId || !c.pgSecret) throw new Error("Connect Cashfree payment links in Marketing → Integrations first");
  return c;
};

async function create(org, conv, { amount, purpose, phone, name, email, days = 3, user, source = "" }) {
  conv = conv || { contact: {} };
  const { integrationOf } = require("./integration");
  const i = await integrationOf(org);
  const cf = cfOf(i);
  const key = await require("./abandoned").keyOf(org);
  const base = (process.env.PUBLIC_URL || process.env.APP_URL || "https://ordexago.com").replace(/\/$/, "");
  const ph = last10(phone || conv.contact?.phone || (conv.channel === "whatsapp" ? conv.externalId : ""));
  if (ph.length !== 10) throw new Error("Enter the customer's 10-digit mobile number — Cashfree needs it for the payment page");
  const linkId = `og_${Date.now().toString(36)}${crypto.randomBytes(3).toString("hex")}`;
  const expiresAt = new Date(Date.now() + Math.min(Math.max(Number(days) || 3, 1), 30) * 86400000);
  const r = await call(cf, "POST", "/links", {
    link_id: linkId,
    link_amount: Math.round(Number(amount) * 100) / 100,
    link_currency: "INR",
    link_purpose: String(purpose || "Payment").slice(0, 500),
    customer_details: { customer_phone: ph, ...(name || conv.contact?.name ? { customer_name: String(name || conv.contact?.name).slice(0, 100) } : {}), ...(email || conv.contact?.email ? { customer_email: String(email || conv.contact.email).slice(0, 100) } : {}) },
    link_notify: { send_sms: false, send_email: false },
    link_auto_reminders: false,
    link_expiry_time: expiresAt.toISOString().replace(/\.\d{3}Z$/, "+00:00"),
    link_meta: { notify_url: `${base}/api/webhooks/cashfree-links/${key}` },
  });
  const short = r.link_url ? await shortLink(org, r.link_url) : {};
  const doc = await PaymentLink.create({
    organization: org,
    conversation: conv._id,
    source,
    email: email || conv.contact?.email || "",
    linkId,
    cfLinkId: String(r.cf_link_id || ""),
    url: r.link_url || "",
    shortUrl: short.url || "",
    amount: Number(amount),
    purpose: String(purpose || ""),
    phone: ph,
    name: name || conv.contact?.name || "",
    status: r.link_status || "ACTIVE",
    expiresAt,
    createdBy: user?._id,
    createdByName: user?.name || "",
  });
  if (short.error) doc.shortError = short.error; // not saved; shown once to staff
  return doc;
}

// A short link on the store's own domain (Shopify URL redirect /pay/<code> → the Cashfree page), so customers
// see woodentwist.com rather than cashfree.com. Needs write_online_store_navigation on the Shopify app; without
// it the Cashfree address is used and the reason returned.
async function shortLink(org, target) {
  try {
    const ShopifyStore = require("../../models/ShopifyStore");
    const { storeOrgFor } = require("./match");
    const store = await ShopifyStore.findOne({ organization: await storeOrgFor(org), connected: true });
    if (!store) return { error: "No Shopify store connected" };
    const { gql } = require("../shopify/client");
    const shop = await gql(store, "{ shop { primaryDomain { url } } }");
    const domain = String(shop?.shop?.primaryDomain?.url || "").replace(/\/$/, "");
    if (!domain) return { error: "Store domain not found" };
    for (let n = 0; n < 3; n++) {
      const path = `/pay/${crypto.randomBytes(4).toString("hex").slice(0, 7)}`;
      const r = await gql(store, "mutation($r: UrlRedirectInput!) { urlRedirectCreate(urlRedirect: $r) { urlRedirect { id path } userErrors { field message } } }", { r: { path, target } });
      const out = r?.urlRedirectCreate;
      if (out?.urlRedirect?.path) return { url: `${domain}${out.urlRedirect.path}` };
      const msg = (out?.userErrors || []).map((e) => e.message).join("; ");
      if (!/taken|exists|already/i.test(msg)) return { error: msg || "Shopify didn't create the redirect" };
    }
    return { error: "Couldn't find a free /pay/ address" };
  } catch (e) {
    return { error: /access|scope|denied|permission|refused/i.test(e.message) ? "Add the write_online_store_navigation permission to OrdexaGo's Shopify app to send woodentwist.com links" : e.message };
  }
}

// Note in the chat (and a thank-you to the customer when allowed) — once per link.
async function notifyPaid(link) {
  const claimed = await PaymentLink.updateOne({ _id: link._id, notifiedPaid: { $ne: true } }, { $set: { notifiedPaid: true } });
  if (!claimed.modifiedCount && !claimed.nModified) return false;
  const conv = link.conversation && (await Conversation.findById(link.conversation));
  if (!conv) return false;
  await Message.create({ organization: link.organization, conversation: conv._id, direction: "out", kind: "note", text: `✅ Paid ${inr(link.paidAmount || link.amount)} via Cashfree payment link${link.purpose ? ` — ${link.purpose}` : ""}${link.transactionId ? ` (transaction ${link.transactionId})` : ""}.`, status: "sent", byName: "Cashfree", auto: "payment", at: new Date() });
  await Conversation.updateOne({ _id: conv._id }, { $set: { lastMessageAt: new Date(), lastMessagePreview: `Paid ${inr(link.paidAmount || link.amount)} via Cashfree` } });
  const inbox = require("./inbox");
  if (inbox.inWindow(conv)) {
    const first = String(link.name || conv.contact?.name || "").trim().split(/\s+/)[0];
    await inbox.sendReply(link.organization, conv, { text: `Thank you${first ? `, ${first}` : ""}! We've received your payment of ${inr(link.paidAmount || link.amount)}${link.purpose ? ` for ${link.purpose}` : ""}. 🙏`, auto: "payment", byName: "Auto-reply" }).catch(() => {});
  }
  return true;
}

// Apply Cashfree's view of a link (webhook data or fetch result).
async function apply(link, d) {
  const status = String(d.link_status || link.status || "").toUpperCase();
  const paid = Number(d.link_amount_paid ?? link.paidAmount ?? 0);
  const set = { status, paidAmount: paid };
  if (d.order?.transaction_id) set.transactionId = String(d.order.transaction_id);
  if ((status === "PAID" || status === "PARTIALLY_PAID") && !link.paidAt) set.paidAt = new Date();
  await PaymentLink.updateOne({ _id: link._id }, { $set: set });
  Object.assign(link, set);
  if (status === "PAID") await notifyPaid(link);
  return link;
}

async function refresh(org, link) {
  const { integrationOf } = require("./integration");
  const cf = cfOf(await integrationOf(org));
  return apply(link, await call(cf, "GET", `/links/${encodeURIComponent(link.linkId)}`));
}

async function cancel(org, link) {
  const { integrationOf } = require("./integration");
  const cf = cfOf(await integrationOf(org));
  const r = await call(cf, "POST", `/links/${encodeURIComponent(link.linkId)}/cancel`);
  return apply(link, r);
}

// POST /api/webhooks/cashfree-links/:key — body signed with the Payment Gateway secret key.
async function handleWebhook(key, raw, headers) {
  if (!key) return 404;
  const i = await Integration.findOne({ "cashfree.key": key });
  if (!i?.cashfree?.pgSecret) return 404;
  if (!require("./abandoned").verify(i.cashfree.pgSecret, raw, headers)) return 401;
  let body;
  try {
    body = JSON.parse(raw.toString("utf8"));
  } catch {
    return 400;
  }
  const d = body.data || {};
  if (body.type !== "PAYMENT_LINK_EVENT" || !d.link_id) return 200;
  const link = await PaymentLink.findOne({ organization: i.organization, linkId: String(d.link_id) });
  if (link) await apply(link, d);
  return 200;
}

module.exports = { shortLink, test, create, refresh, cancel, handleWebhook, apply, notifyPaid, API_VERSION };
