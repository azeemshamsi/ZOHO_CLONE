/**
 * Marketplace / manual-order buyers → Shopify customers (owner, 23 Dec 2026): every order that isn't a Shopify order
 * and has a mobile number (Amazon buyers only once they gave WhatsApp consent themselves — Amazon doesn't allow it
 * otherwise) gets its buyer as a Shopify customer — found by
 * phone first, else created with name, phone, address and a channel tag. No marketing consent is set (only the buyer
 * can give that); they can get store credit and sign in on the website with their number.
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const ShopifyStore = require("../../models/ShopifyStore");
const { last10 } = require("../marketing/phone");

const eligible = (o) => o && (o.channel || "shopify") !== "shopify" && o.status !== "cancelled" && !o.shopifyCustomerId;
async function amazonOk(o) {
  if (o.channel !== "amazon") return true;
  const p = phoneOf(o);
  return !!p && (await require("../marketing/contacts").consentOf(o.organization, "whatsapp", p))?.state === "granted";
}
const phoneOf = (o) => [o.customer?.phone, o.shippingAddress?.phone, o.billingAddress?.phone].map(last10).find(Boolean) || "";
const channelTag = (o) => (o.channel === "flipkart" ? (o.flipkart?.label || "Flipkart") : o.channel === "other" ? o.marketplace || "Other" : o.channel);
// Flipkart and some marketplaces hand out relay addresses, not the buyer's own email.
const realEmail = (e) => (e && /@/.test(e) && !/flipkart|amazon|marketplace|relay|cashfree|noreply|example/i.test(e) ? String(e).trim().toLowerCase() : "");

async function ensureCustomer(store, order) {
  const { gql } = require("./client");
  const p10 = phoneOf(order);
  if (!p10) return { skipped: "no phone" };
  const phone = `+91${p10}`;
  const found = await gql(store, `query($q: String) { customers(first: 1, query: $q) { nodes { id } } }`, { q: `phone:${phone}` });
  let id = found.customers?.nodes?.[0]?.id || "";
  let created = false;
  if (!id) {
    const a = order.shippingAddress || {};
    const full = String(order.customer?.name || a.name || "").trim();
    const [firstName, ...rest] = full.split(/\s+/);
    const email = realEmail(order.customer?.email);
    const input = {
      firstName: firstName || "Customer",
      lastName: rest.join(" ") || "",
      phone,
      ...(email ? { email } : {}),
      tags: ["OrdexaGo", channelTag(order)].filter(Boolean),
      note: `From ${channelTag(order)} order ${order.name} (OrdexaGo)`,
      ...(a.address1 ? { addresses: [{ address1: a.address1, address2: a.address2 || "", city: a.city || "", zip: a.zip || "", countryCode: "IN", firstName: firstName || "", lastName: rest.join(" "), phone }] } : {}),
    };
    const r = await gql(store, `mutation($input: CustomerInput!) { customerCreate(input: $input) { customer { id } userErrors { field message } } }`, { input });
    const errs = r.customerCreate?.userErrors || [];
    if (errs.length) {
      // the phone or email is already on another customer: look it up by email once more, else report
      if (email && /taken|already/i.test(errs.map((e) => e.message).join(" "))) {
        const byEmail = await gql(store, `query($q: String) { customers(first: 1, query: $q) { nodes { id } } }`, { q: `email:${email}` });
        id = byEmail.customers?.nodes?.[0]?.id || "";
      }
      if (!id) throw new Error(errs.map((e) => e.message).join("; "));
    } else {
      id = r.customerCreate?.customer?.id || "";
      created = true;
    }
  }
  if (id) await ShopifyOrder.updateOne({ _id: order._id }, { $set: { shopifyCustomerId: id } });
  return { id, created };
}

// After an order comes in or is created (switch on): best effort, never blocks the order.
async function onOrder(order) {
  if (!eligible(order) || !(await amazonOk(order))) return null;
  const store = await ShopifyStore.findOne({ organization: order.organization, connected: true });
  if (!store?.marketplaceCustomers) return null;
  return ensureCustomer(store, order).catch((e) => console.error(`[shopify] customer for ${order.name}: ${e.message}`));
}

// Every past marketplace / manual order (switch on): { commit:false } only counts. One buyer (phone) once.
async function backfill(org, { commit = false, limit = 5000 } = {}) {
  const store = await ShopifyStore.findOne({ organization: org, connected: true });
  if (!store) throw new Error("Connect the Shopify store first");
  // (filtered here, not in the query: Oracle's Mongo API doesn't match a missing field with $in [null])
  const list = (await ShopifyOrder.find({ organization: org, channel: { $in: ["flipkart", "other", "amazon"] } }, { name: 1, channel: 1, marketplace: 1, status: 1, customer: 1, shippingAddress: 1, billingAddress: 1, flipkart: 1, organization: 1, shopifyCustomerId: 1, orderDate: 1 }).lean())
    .filter((o) => o.status !== "cancelled" && !o.shopifyCustomerId && phoneOf(o))
    .sort((a, b) => new Date(b.orderDate || 0) - new Date(a.orderDate || 0))
    .slice(0, limit);
  const okAmazon = await require("../marketing/audience").amazonConsented(org);
  const usable = list.filter((o) => o.channel !== "amazon" || okAmazon.has(phoneOf(o)));
  list.length = 0;
  list.push(...usable);
  const seen = new Map();
  for (const o of list) if (!seen.has(phoneOf(o))) seen.set(phoneOf(o), o);
  const out = { orders: list.length, buyers: seen.size, created: 0, found: 0, failed: 0, errors: [] };
  if (!commit) return out;
  for (const [p, o] of seen) {
    try {
      const r = await ensureCustomer(store, o);
      if (r.created) out.created++;
      else if (r.id) out.found++;
      // the buyer's other orders point to the same customer
      if (r.id) await ShopifyOrder.updateMany({ organization: org, _id: { $in: list.filter((x) => phoneOf(x) === p).map((x) => x._id) } }, { $set: { shopifyCustomerId: r.id } });
    } catch (e) {
      out.failed++;
      if (out.errors.length < 5) out.errors.push(`${o.name}: ${e.message}`);
      if (/scope|access denied/i.test(e.message)) break; // the app can't write customers: stop and say so
    }
  }
  return out;
}

module.exports = { onOrder, backfill, eligible };
