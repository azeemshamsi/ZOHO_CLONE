/**
 * Brevo email events → email consent (M1). In Brevo: Transactional → Settings → Webhook, URL from Marketing →
 * Integrations (it carries the company's key), events: hard bounce, invalid email, blocked, spam (complaint),
 * unsubscribed. Each one opts the address out of marketing email and is kept in the consent history.
 */
const crypto = require("crypto");
const Integration = require("../../models/Integration");

const STATE = { hard_bounce: "bounced", invalid_email: "bounced", blocked: "bounced", spam: "complained", complaint: "complained", unsubscribed: "revoked", unsubscribe: "revoked" };

async function orgOfKey(key) {
  const k = String(key || "");
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(k)) return null;
  const i = await Integration.findOne({ "brevo.key": k }, { organization: 1, brevo: 1 }).lean();
  if (!i || !i.brevo?.key) return null;
  const a = Buffer.from(i.brevo.key);
  const b = Buffer.from(k);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? i.organization : null;
}

// Returns the HTTP status to answer.
async function handleWebhook(key, body) {
  const org = await orgOfKey(key);
  if (!org) return 404;
  const list = Array.isArray(body) ? body : [body];
  const C = require("./contacts");
  for (const e of list.slice(0, 500)) {
    const state = STATE[String(e?.event || "").toLowerCase()];
    if (!state || !e.email) continue;
    await C.setConsent(org, { channel: "email", value: e.email, state, source: "brevo", note: String(e.event || "") + (e.reason ? `: ${String(e.reason).slice(0, 150)}` : "") }).catch((x) => console.error(`[brevo] ${x.message}`));
  }
  await Integration.updateOne({ organization: org }, { $set: { "brevo.lastAt": new Date() } }).catch(() => {});
  return 200;
}

async function keyOf(org) {
  const { integrationOf } = require("./integration");
  const i = await integrationOf(org, { create: true });
  if (i.brevo?.key) return i.brevo.key;
  const key = crypto.randomBytes(24).toString("base64url");
  await Integration.updateOne({ _id: i._id }, { $set: { "brevo.key": key } });
  return key;
}

module.exports = { STATE, handleWebhook, keyOf, orgOfKey };
