/**
 * M1 — one marketing contact per shopper (per store company, keyed by the last 10 digits of the phone) and
 * per-channel consent with its source and time.
 *
 * Contacts come from orders (utils/marketing/journeys.js keeps the order counts), Shopify customers (the hourly
 * consent sync), checkouts / abandoned carts, the customer app (sign-up and events) and staff.
 *
 * Consent: every change is a ConsentLog row (never edited); the latest per channel is copied onto the contact.
 * WhatsApp and email stay in step with the opt-out list (OptOut) that every send already checks:
 *   revoked / bounced / complained → opted out;  granted → the opt-out is lifted only when the shopper said so
 *   themselves (app sign-up with consent, START keyword) or staff did — a Shopify "subscribed" flag never lifts a
 *   WhatsApp STOP (they're different channels: Shopify's is SMS).
 */
const MarketingContact = require("../../models/MarketingContact");
const ConsentLog = require("../../models/ConsentLog");
const { last10, cleanEmail } = require("./phone");

const CHANNELS = ["whatsapp", "email", "sms", "push"];
const STATES = ["granted", "revoked", "bounced", "complained"];
// Sources that may lift an existing WhatsApp / email opt-out when consent is granted.
const LIFTS_OPT_OUT = new Set(["app", "start_keyword", "staff", "resubscribe_link"]);

const valueFor = (channel, v) => (channel === "email" ? cleanEmail(v) : last10(v));

/**
 * Add or update a contact. Only fills what's missing (name, email) and adds the source; never overwrites order
 * counts. Returns the contact (lean) or null without a phone.
 */
async function upsertContact(org, { phone, email, name, source, shopifyCustomerId, appSignedUpAt, eventAt } = {}) {
  const p = last10(phone);
  if (!p) return null;
  const e = cleanEmail(email);
  let c = await MarketingContact.findOne({ organization: org, phone: p });
  if (!c) {
    try {
      c = await MarketingContact.create({ organization: org, phone: p, name: name || "", email: e || "", sources: source ? [source] : [], shopifyCustomerId: shopifyCustomerId || "", appSignedUpAt, lastEventAt: eventAt, consent: {} });
      return c.toObject();
    } catch {
      c = await MarketingContact.findOne({ organization: org, phone: p }); // made at the same moment by another call
      if (!c) return null;
    }
  }
  const set = {};
  if (!c.name && name) set.name = name;
  if (!c.email && e) set.email = e;
  if (shopifyCustomerId && !c.shopifyCustomerId) set.shopifyCustomerId = String(shopifyCustomerId);
  if (appSignedUpAt && !c.appSignedUpAt) set.appSignedUpAt = appSignedUpAt;
  if (eventAt && (!c.lastEventAt || eventAt > c.lastEventAt)) set.lastEventAt = eventAt;
  const sources = c.sources || [];
  if (source && !sources.includes(source)) set.sources = [...sources, source];
  if (Object.keys(set).length) await MarketingContact.updateOne({ _id: c._id }, { $set: set });
  return { ...c.toObject(), ...set };
}

/**
 * Record a consent change. `value` is a phone (whatsapp / sms / push) or an email. Writes the log, updates the
 * contact's latest consent, and keeps the opt-out list in step (unless `syncOptOut: false`, used by the opt-out
 * list itself so it doesn't loop). Returns the log row, or null when the value isn't usable or nothing changed.
 */
async function setConsent(org, { channel, value, state, source = "", note = "", by = "", at = new Date(), syncOptOut = true }) {
  if (!CHANNELS.includes(channel) || !STATES.includes(state)) throw new Error(`Unknown consent ${channel}/${state}`);
  const v = valueFor(channel, value);
  if (!v) return null;
  // The same state from the same source again is not a change.
  const last = await ConsentLog.findOne({ organization: org, channel, value: v }).sort({ at: -1, _id: -1 }).lean();
  if (last && last.state === state && last.source === source) return null;
  const row = await ConsentLog.create({ organization: org, channel, value: v, state, source, note: String(note || "").slice(0, 300), by: String(by || "").slice(0, 80), at });
  const summary = { state, source, at };
  const filter = channel === "email" ? { organization: org, email: v } : { organization: org, phone: v };
  await MarketingContact.updateMany(filter, { $set: { [`consent.${channel}`]: summary } }).catch(() => {});
  if (syncOptOut && (channel === "whatsapp" || channel === "email")) {
    const optout = require("./optout");
    if (state === "granted") {
      if (LIFTS_OPT_OUT.has(source)) await optout.optIn(org, channel, v, { log: false });
    } else await optout.optOut(org, channel, v, source || state, note, { log: false });
  }
  return row;
}

// The latest consent of one address on one channel: { state, source, at } or null (never asked).
async function consentOf(org, channel, value) {
  const v = valueFor(channel, value);
  if (!v) return null;
  const last = await ConsentLog.findOne({ organization: org, channel, value: v }).sort({ at: -1, _id: -1 }).lean();
  return last ? { state: last.state, source: last.source, at: last.at } : null;
}

// Shopify customers (hourly consent sync): contact + SMS / email consent as Shopify reports it.
const SHOPIFY_STATE = { SUBSCRIBED: "granted", UNSUBSCRIBED: "revoked", NOT_SUBSCRIBED: "revoked" };
async function fromShopifyCustomer(org, { shopifyCustomerId, phone10, email, emailState, smsState, name }) {
  if (phone10) await upsertContact(org, { phone: phone10, email, name, source: "shopify_customer", shopifyCustomerId });
  // Shopify's email consent: only a clear "unsubscribed" counts as a no; "not subscribed" just means never asked.
  if (email && emailState === "SUBSCRIBED") await setConsent(org, { channel: "email", value: email, state: "granted", source: "shopify" });
  if (email && emailState === "UNSUBSCRIBED") await setConsent(org, { channel: "email", value: email, state: "revoked", source: "shopify" });
  const sms = SHOPIFY_STATE[smsState];
  if (phone10 && sms && smsState !== "NOT_SUBSCRIBED") await setConsent(org, { channel: "sms", value: phone10, state: sms, source: "shopify" });
}

module.exports = { CHANNELS, STATES, LIFTS_OPT_OUT, upsertContact, setConsent, consentOf, fromShopifyCustomer, valueFor };
