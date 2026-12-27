/**
 * Campaign audiences from store orders (and/or Customers): one contact per WhatsApp number (last 10 digits) or
 * email, with their order history, filtered and checked against consent and the opt-out list.
 * Amazon orders only for buyers who gave WhatsApp consent themselves (Amazon doesn't allow marketing otherwise).
 *
 * a: { source: orders|customers|both, lastDays, notSinceDays, states[], cities[], skus[], products[], payment,
 *      minOrders, maxOrders, minSpend, maxSpend, tags[], consent: subscribed|any,
 *      app: installed|push_on|none, language: en|hi, cartSource: app|website }   (E: from the marketing contact)
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const Customer = require("../../models/Customer");
const MarketingConsent = require("../../models/MarketingConsent");
const { last10, toWa, cleanEmail } = require("./phone");
const { optOutSets } = require("./optout");
const { storeOrgFor } = require("./match");

const ORDER_FIELDS = { channel: 1, status: 1, orderDate: 1, total: 1, paymentMode: 1, tags: 1, customer: 1, "shippingAddress.phone": 1, "shippingAddress.state": 1, "shippingAddress.city": 1, "shippingAddress.name": 1, "lines.sku": 1, "lines.title": 1 };

// Orders → contacts keyed by "w:<10 digits>" (WhatsApp) or "e:<email>".
// Amazon buyers only when they agreed to WhatsApp offers themselves (consent recorded by staff or a START/HI reply):
// Amazon doesn't allow marketing to its buyers otherwise. amazonOk = phones (last 10) with WhatsApp consent granted.
function contactsFromOrders(orders, channel, amazonOk = new Set()) {
  const map = new Map();
  for (const o of orders) {
    if (o.status === "cancelled") continue;
    if (o.channel === "amazon" && (channel !== "whatsapp" || !amazonOk.has(last10(o.customer?.phone) || last10(o.shippingAddress?.phone)))) continue;
    const key = channel === "whatsapp" ? last10(o.customer?.phone) || last10(o.shippingAddress?.phone) : cleanEmail(o.customer?.email);
    if (!key) continue;
    let c = map.get(key);
    if (!c) {
      c = { key, to: channel === "whatsapp" ? toWa(o.customer?.phone) || toWa(o.shippingAddress?.phone) : key, name: o.customer?.name || o.shippingAddress?.name || "", phone10: channel === "whatsapp" ? key : last10(o.customer?.phone), email: channel === "email" ? key : cleanEmail(o.customer?.email), orders: 0, spend: 0, first: null, last: null, states: new Set(), cities: new Set(), skus: new Set(), titles: [], modes: new Set(), tags: new Set() };
      map.set(key, c);
    }
    c.orders++;
    c.spend += Number(o.total) || 0;
    const d = o.orderDate ? new Date(o.orderDate) : null;
    if (d && (!c.last || d > c.last)) c.last = d;
    if (d && (!c.first || d < c.first)) c.first = d;
    if (o.shippingAddress?.state) c.states.add(o.shippingAddress.state);
    if (o.shippingAddress?.city) c.cities.add(String(o.shippingAddress.city).trim().toLowerCase());
    for (const l of o.lines || []) {
      if (l.sku) c.skus.add(String(l.sku).toLowerCase());
      if (l.title) c.titles.push(String(l.title).toLowerCase());
    }
    c.modes.add(o.paymentMode === "cod" ? "cod" : "prepaid");
    for (const t of o.tags || []) c.tags.add(String(t).toLowerCase());
  }
  return [...map.values()];
}

/* ---------- RFM (recency, frequency, money) ---------- */
// Each buyer gets 1–5 for how recently, how often and how much they bought (5 = best, by fifths of all buyers),
// and a group from those scores.
const RFM_GROUPS = {
  champions: "Champions (recent, frequent, high spend)",
  loyal: "Loyal (buy often)",
  potential: "Potential loyalists (recent, 2–3 orders)",
  new: "New (first order recently)",
  need_attention: "Need attention (middling)",
  at_risk: "At risk (used to buy often, not lately)",
  hibernating: "Hibernating (few orders, long ago)",
  lost: "Lost (one order, long ago)",
};
function rfmGroup(r, f) {
  if (r >= 4 && f >= 4) return "champions";
  if (f >= 4) return r <= 2 ? "at_risk" : "loyal";
  if (r >= 4 && f >= 2) return "potential";
  if (r >= 4) return "new";
  if (r <= 2 && f >= 3) return "at_risk";
  if (r === 1 && f === 1) return "lost";
  if (r <= 2) return "hibernating";
  return "need_attention";
}
// Score each value by its fifth among all values (ties share a score). higherIsBetter false for days since.
function quintile(values, higherIsBetter = true) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return (v) => {
    if (!n) return 3;
    let lo = 0;
    while (lo < n && sorted[lo] < v) lo++;
    const q = Math.min(5, Math.floor((lo / n) * 5) + 1);
    return higherIsBetter ? q : 6 - q;
  };
}
function addRfm(contacts, now = Date.now()) {
  const buyers = contacts.filter((c) => c.orders > 0 && c.last);
  const days = (c) => Math.max(0, Math.round((now - c.last.getTime()) / 86400000));
  const rS = quintile(buyers.map(days), false);
  const fS = quintile(buyers.map((c) => c.orders));
  const mS = quintile(buyers.map((c) => c.spend));
  for (const c of buyers) {
    const r = rS(days(c));
    const f = fS(c.orders);
    const m = mS(c.spend);
    c.rfm = { r, f, m, group: rfmGroup(r, f) };
  }
  return contacts;
}

const list = (v) => (Array.isArray(v) ? v : String(v || "").split(",")).map((x) => String(x).trim().toLowerCase()).filter(Boolean);

function matches(c, a, now = Date.now()) {
  const day = 86400000;
  if (a.lastDays && (!c.last || c.last.getTime() < now - a.lastDays * day)) return false;
  if (a.notSinceDays && c.last && c.last.getTime() >= now - a.notSinceDays * day) return false;
  const states = list(a.states);
  if (states.length && ![...c.states].some((s) => states.includes(String(s).toLowerCase()))) return false;
  const cities = list(a.cities);
  if (cities.length && ![...c.cities].some((s) => cities.includes(s))) return false;
  const skus = list(a.skus);
  if (skus.length && !skus.some((s) => c.skus.has(s))) return false;
  const products = list(a.products);
  if (products.length && !products.some((p) => c.titles.some((t) => t.includes(p)))) return false;
  if (a.payment && !c.modes.has(a.payment)) return false;
  if (a.minOrders && c.orders < a.minOrders) return false;
  if (a.maxOrders && c.orders > a.maxOrders) return false;
  if (a.minSpend && c.spend < a.minSpend) return false;
  if (a.maxSpend && c.spend > a.maxSpend) return false;
  const tags = list(a.tags);
  if (tags.length && !tags.some((t) => [...c.tags].some((x) => x === t))) return false;
  const groups = list(a.rfm);
  if (groups.length && !groups.includes(c.rfm?.group)) return false;
  // E: the app on their phone
  const app = c.app || {};
  if (a.app === "installed" && !app.installed) return false;
  if (a.app === "push_on" && !app.pushOn) return false;
  if (a.app === "none" && app.installed) return false;
  if (a.language && app.language !== a.language) return false;
  if (a.cartSource && c.cartSource !== a.cartSource) return false;
  return true;
}

// E: app fields of the marketing contacts (the campaign's company and the store's), by phone
async function appFields(orgs) {
  const MarketingContact = require("../../models/MarketingContact");
  const rows = await MarketingContact.find({ organization: { $in: orgs }, $or: [{ "app.installed": true }, { cartSource: { $ne: "" } }] }, { phone: 1, app: 1, cartSource: 1 }).lean();
  const m = new Map();
  for (const r of rows) {
    const had = m.get(r.phone) || {};
    m.set(r.phone, { app: { ...(had.app || {}), ...Object.fromEntries(Object.entries(r.app || {}).filter(([, v]) => v !== "" && v != null)) }, cartSource: r.cartSource || had.cartSource || "" });
  }
  return m;
}

// Consent: "subscribed" = Shopify says SUBSCRIBED (email marketing for email, SMS marketing for WhatsApp);
// "any" = everyone except those who unsubscribed in Shopify. Opt-outs are always excluded.
function allowed(c, channel, { consent = "subscribed", consents, optOuts }) {
  if (channel === "whatsapp" ? optOuts.whatsapp.has(c.phone10 || last10(c.to)) : optOuts.email.has(c.email || c.to)) return { ok: false, why: "opted out" };
  const rec = channel === "whatsapp" ? consents.byPhone.get(c.phone10) : consents.byEmail.get(c.email);
  const st = channel === "whatsapp" ? rec?.smsState : rec?.emailState;
  if (st === "UNSUBSCRIBED" || st === "REDACTED" || st === "INVALID") return { ok: false, why: "unsubscribed in Shopify" };
  if (consent === "subscribed" && st !== "SUBSCRIBED") return { ok: false, why: "no marketing consent" };
  return { ok: true };
}

// Phones (last 10) whose WhatsApp consent is granted — the only Amazon buyers marketing may reach.
async function amazonConsented(storeOrg) {
  const MarketingContact = require("../../models/MarketingContact");
  return new Set((await MarketingContact.find({ organization: storeOrg, "consent.whatsapp.state": "granted" }, { phone: 1 }).lean()).map((c) => c.phone));
}

async function consentMaps(storeOrg) {
  const all = await MarketingConsent.find({ organization: storeOrg }, { email: 1, phone10: 1, emailState: 1, smsState: 1 }).lean();
  return { byEmail: new Map(all.filter((x) => x.email).map((x) => [x.email, x])), byPhone: new Map(all.filter((x) => x.phone10).map((x) => [x.phone10, x])), count: all.length };
}

async function build(org, channel, a0 = {}, { now = Date.now() } = {}) {
  const storeOrg = await storeOrgFor(org);
  // A saved segment: its rules (plus any extra filters given here), or a fixed list of people.
  let a = a0;
  let members = null;
  if (a0.segment) {
    const Segment = require("../../models/Segment");
    const seg = await Segment.findOne({ _id: a0.segment, organization: org }).lean();
    if (!seg) throw Object.assign(new Error("That segment wasn't found"), { status: 400 });
    const { segment, ...extra } = a0;
    if (seg.kind === "rules") a = { ...(seg.rules || {}), ...Object.fromEntries(Object.entries(extra).filter(([, v]) => v !== "" && v != null && !(Array.isArray(v) && !v.length))) };
    else {
      a = { ...extra, source: "both" };
      members = seg.members || [];
    }
  }
  let contacts = [];
  if ((a.source || "orders") !== "customers") {
    const orders = await ShopifyOrder.find({ organization: storeOrg }, ORDER_FIELDS).lean();
    contacts = contactsFromOrders(orders, channel, await amazonConsented(storeOrg));
  }
  if (a.source === "customers" || a.source === "both") {
    const have = new Set(contacts.map((c) => c.key));
    for (const cu of await Customer.find({ organization: org, active: { $ne: false } }, { displayName: 1, email: 1, phone: 1 }).lean()) {
      const key = channel === "whatsapp" ? last10(cu.phone) : cleanEmail(cu.email);
      if (!key || have.has(key)) continue;
      have.add(key);
      contacts.push({ key, to: channel === "whatsapp" ? toWa(cu.phone) : key, name: cu.displayName, phone10: last10(cu.phone), email: cleanEmail(cu.email), orders: 0, spend: 0, first: null, last: null, states: new Set(), cities: new Set(), skus: new Set(), titles: [], modes: new Set(), tags: new Set() });
    }
  }
  addRfm(contacts, now);
  if (a.app || a.language || a.cartSource) {
    const m = await appFields([...new Set([String(org), String(storeOrg)])]);
    for (const c of contacts) Object.assign(c, m.get(c.phone10 || "") || {});
  }
  if (members) {
    // only the list's people; anyone on the list without orders still gets the message
    const keyOf = (m) => (channel === "whatsapp" ? last10(m.phone) : cleanEmail(m.email));
    const want = new Map(members.map((m) => [keyOf(m), m]).filter(([k]) => k));
    const have = new Set(contacts.map((c) => c.key));
    contacts = contacts.filter((c) => want.has(c.key));
    for (const [k, m] of want) if (!have.has(k)) contacts.push({ key: k, to: channel === "whatsapp" ? toWa(m.phone) : k, name: m.name || "", phone10: last10(m.phone), email: cleanEmail(m.email), orders: 0, spend: 0, first: null, last: null, states: new Set(), cities: new Set(), skus: new Set(), titles: [], modes: new Set(), tags: new Set() });
  }
  const [consents, optOuts] = await Promise.all([consentMaps(storeOrg), optOutSets(org)]);
  const out = [];
  const excluded = { consent: 0, optedOut: 0 };
  for (const c of contacts) {
    if (!c.to || !matches(c, a, now)) continue;
    const ok = allowed(c, channel, { consent: a.consent || "any", consents, optOuts });
    if (!ok.ok) {
      if (ok.why === "opted out") excluded.optedOut++;
      else excluded.consent++;
      continue;
    }
    out.push({ to: c.to, name: c.name, phone10: c.phone10 || "", email: c.email || "", rfm: c.rfm?.group || "", vars: { name: (c.name || "").split(/\s+/)[0] || "there", full_name: c.name || "", orders: c.orders, spend: Math.round(c.spend), last_order: c.last ? c.last.toISOString().slice(0, 10) : "", city: [...c.cities][0] || "" } });
  }
  return { count: out.length, contacts: out, excluded, consentRecords: consents.count, matchedBeforeConsent: out.length + excluded.consent + excluded.optedOut };
}

/* ---------- Shopify marketing consent sync (hourly; best effort, never touches the order sync) ---------- */
async function syncConsent(store) {
  const { gql } = require("../shopify/client");
  const Q = `query($first:Int!,$after:String,$query:String){ customers(first:$first, after:$after, query:$query, sortKey: UPDATED_AT){ pageInfo{hasNextPage endCursor} nodes{ id email phone firstName lastName updatedAt emailMarketingConsent{ marketingState } smsMarketingConsent{ marketingState } } } }`;
  const since = store.consentSyncedAt ? new Date(new Date(store.consentSyncedAt).getTime() - 3600000) : null;
  let after = null;
  let n = 0;
  const started = new Date();
  for (let page = 0; page < 400; page++) {
    const d = await gql(store, Q, { first: 100, after, query: since ? `updated_at:>='${since.toISOString()}'` : null });
    for (const c of d.customers?.nodes || []) {
      const doc = { email: cleanEmail(c.email), phone10: last10(c.phone), emailState: c.emailMarketingConsent?.marketingState || "", smsState: c.smsMarketingConsent?.marketingState || "", updatedAt: new Date(c.updatedAt) };
      await MarketingConsent.updateOne({ organization: store.organization, shopifyCustomerId: c.id }, { $set: doc }, { upsert: true });
      // M1: the shopper as a marketing contact, with Shopify's email / SMS consent in the consent history.
      await require("./contacts")
        .fromShopifyCustomer(store.organization, { shopifyCustomerId: c.id, ...doc, name: [c.firstName, c.lastName].filter(Boolean).join(" ") })
        .catch((e) => console.error(`[contacts] Shopify customer: ${e.message}`));
      n++;
    }
    if (!d.customers?.pageInfo?.hasNextPage) break;
    after = d.customers.pageInfo.endCursor;
  }
  const ShopifyStore = require("../../models/ShopifyStore");
  await ShopifyStore.collection.updateOne({ _id: store._id }, { $set: { consentSyncedAt: started } });
  return n;
}

async function syncAllConsent() {
  const ShopifyStore = require("../../models/ShopifyStore");
  const Integration = require("../../models/Integration");
  const orgs = new Set((await Integration.find({}, { organization: 1 }).lean()).map((i) => String(i.organization)));
  for (const s of await ShopifyStore.find({ connected: true })) {
    // Only stores of companies (or companies it's shared with) that use marketing.
    if (![s.organization, ...(s.sharedWith || [])].some((o) => orgs.has(String(o)))) continue;
    const raw = await ShopifyStore.collection.findOne({ _id: s._id }, { projection: { consentSyncedAt: 1 } });
    s.consentSyncedAt = raw?.consentSyncedAt;
    await syncConsent(s).catch((e) => console.error(`[marketing] Shopify consent sync (${s.shop}) failed: ${e.message}`));
  }
}

module.exports = {
  amazonConsented, RFM_GROUPS, rfmGroup, quintile, addRfm, build, contactsFromOrders, matches, allowed, consentMaps, syncConsent, syncAllConsent };
