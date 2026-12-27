/**
 * Customer-app push notifications through Expo's push service (https://docs.expo.dev/push-notifications/sending-notifications/).
 *   register — POST /api/integration/v1/push-devices: one row per Expo push token (encrypted), tied to the app
 *              user's phone; a token sent again with another phone moves to that phone (the last user signed in).
 *   send     — up to 100 messages per request to https://exp.host/--/api/v2/push/send; each device gets a ticket.
 *   receipts — about 15 minutes later, /getReceipts says whether Apple / Google took it. "DeviceNotRegistered"
 *              (app removed, or notifications off) switches the device off — it is never deleted.
 * The test copy (SANDBOX=1) never calls Expo: messages are recorded with status "sandbox".
 * An Expo access token is only needed if "enhanced push security" is on in the Expo project (Marketing →
 * Integrations → App push).
 */
const crypto = require("crypto");
const sandbox = require("../../config/sandbox");
const PushDevice = require("../../models/PushDevice");
const PushMessage = require("../../models/PushMessage");
const { last10 } = require("./phone");

const SEND_URL = () => process.env.EXPO_PUSH_URL || "https://exp.host/--/api/v2/push/send";
const RECEIPT_URL = () => process.env.EXPO_RECEIPT_URL || "https://exp.host/--/api/v2/push/getReceipts";
const TOKEN_RE = /^Expo(nent)?PushToken\[[A-Za-z0-9_\-]{10,200}\]$/;
const isExpoToken = (t) => TOKEN_RE.test(String(t || "").trim());
const hashOf = (t) => crypto.createHash("sha256").update(String(t).trim()).digest("hex");
const MIN = 60000;

async function accessToken(org) {
  const { integrationOf } = require("./integration");
  const i = await integrationOf(org).catch(() => null);
  return i?.expo?.accessToken || "";
}

async function refreshCount(org, phone) {
  const MarketingContact = require("../../models/MarketingContact");
  const n = await PushDevice.countDocuments({ organization: org, phone, active: true });
  // E: the contact's app fields from its devices (the latest-seen device gives version and language)
  const devs = await PushDevice.find({ organization: org, phone }, { active: 1, offReason: 1, lastSeenAt: 1, appVersion: 1, language: 1 }).lean().catch(() => []);
  const latest = [...devs].sort((a, b) => new Date(b.lastSeenAt || 0) - new Date(a.lastSeenAt || 0))[0];
  const app = { installed: devs.some((d) => d.active || d.offReason === "app_disabled"), pushOn: n > 0, ...(latest?.lastSeenAt ? { lastOpenAt: latest.lastSeenAt } : {}), version: latest?.appVersion || "", language: latest?.language || "" };
  await MarketingContact.updateOne({ organization: org, phone }, { $set: { pushDevices: n, app } }).catch(() => {});
  return n;
}

/**
 * Register (or switch off) a device. Returns { device, created, moved }.
 * enabled: false → the app says notifications are off for this device.
 */
/**
 * A: an app install whose user has no phone yet (device_id only) gets the phone later — the same device_id
 * registering with a phone, or an event with both. Its devices, events and waiting journeys get the phone, so the
 * earlier cart isn't lost and WhatsApp / email steps can follow.
 */
async function attachPhone(org, deviceId, phone) {
  const d = String(deviceId || "").trim();
  const p = last10(phone);
  if (!d || !p) return 0;
  await PushDevice.updateMany({ organization: org, deviceId: d, phone: "" }, { $set: { phone: p } });
  await require("../../models/MarketingEvent").updateMany({ organization: org, deviceId: d, phone: "" }, { $set: { phone: p } });
  const r = await require("../../models/JourneyRun").updateMany({ organization: org, deviceId: d, phone: "", state: "active" }, { $set: { phone: p } });
  return r.modifiedCount || 0;
}

async function register(org, { phone, token, platform, device_id, app_version, language, enabled = true }, keyId) {
  let p = last10(phone);
  const t = String(token || "").trim();
  const h = hashOf(t);
  let dev = await PushDevice.findOne({ organization: org, tokenHash: h });
  const created = !dev;
  let moved = "";
  // No phone this time (device_id only): a device already known by phone keeps it.
  if (!p && dev?.phone) p = dev.phone;
  if (!dev) dev = new PushDevice({ organization: org, tokenHash: h, token: t, phone: p, createdByKey: keyId });
  else if (dev.phone !== p) {
    moved = dev.phone;
    dev.phone = p;
  }
  // Fields not sent this time keep their earlier value.
  if (platform !== undefined) dev.platform = platform;
  if (device_id !== undefined) dev.deviceId = String(device_id || "").slice(0, 200);
  if (app_version !== undefined) dev.appVersion = String(app_version || "").slice(0, 40);
  if (language !== undefined) dev.language = language === "hi" ? "hi" : "en";
  dev.lastSeenAt = new Date();
  if (enabled) Object.assign(dev, { active: true, offReason: "", offAt: undefined });
  else if (dev.active || created) Object.assign(dev, { active: false, offReason: "app_disabled", offAt: new Date() });
  await dev.save();
  if (dev.deviceId && p) await attachPhone(org, dev.deviceId, p);
  if (!p) return { device: dev, created, moved };
  const C = require("./contacts");
  await C.upsertContact(org, { phone: p, source: "app" }).catch(() => {});
  const n = await refreshCount(org, p);
  if (moved && !(await refreshCount(org, moved))) await C.setConsent(org, { channel: "push", value: moved, state: "revoked", source: "app", note: "device now used by another phone" }).catch(() => {});
  // Push consent follows whether the phone has any device that can receive.
  await C.setConsent(org, { channel: "push", value: p, state: n > 0 ? "granted" : "revoked", source: "app" }).catch(() => {});
  return { device: dev, created, moved };
}

async function switchOff(dev, reason) {
  await PushDevice.updateOne({ _id: dev._id }, { $set: { active: false, offReason: reason, offAt: new Date() } });
  if (!dev.phone) return;
  const n = await refreshCount(dev.organization, dev.phone);
  if (!n) await require("./contacts").setConsent(dev.organization, { channel: "push", value: dev.phone, state: "revoked", source: "expo", note: reason }).catch(() => {});
}

async function post(url, body, token) {
  const headers = { accept: "application/json", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) };
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const text = await res.text();
  let j = {};
  try {
    j = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Expo answered HTTP ${res.status} (not JSON)`);
  }
  if (!res.ok) throw new Error(`Expo HTTP ${res.status}: ${j.errors?.[0]?.message || text.slice(0, 200)}`);
  return j;
}

/**
 * What a tap opens (owner, 19 Dec 2026). Every push carries data.screen and the id that screen needs:
 *   order (order_id) · return (return_id) · cart · product (sku) · collection (url) · home
 * A screen without its id, or an unknown screen, opens home, so a push never points at nothing.
 */
// The app's screen names (app team, app version 51): order (order_number, else order_id) · orders · bag (cart / checkout
// say the same) · product / collection (handle; sku / url as before) · return (return_id) · a plain url · home.
const SCREENS = { order: ["order_number", "order_id"], orders: [], bag: [], product: ["handle", "sku"], collection: ["handle", "url"], return: ["return_id"], home: [] };
const ALIAS = { cart: "bag", checkout: "bag" };
function tapData(data = {}) {
  const d = { ...(data || {}) };
  let screen = String(d.screen || "").toLowerCase();
  screen = ALIAS[screen] || screen;
  if (!(screen in SCREENS)) screen = d.url ? "url" : "home";
  const need = SCREENS[screen] || [];
  if (need.length && !need.some((k) => String(d[k] ?? "").trim())) screen = d.url ? "url" : "home";
  if (screen === "url") delete d.screen;
  return screen === "url" ? d : { ...d, screen };
}

/**
 * Send one notification to every active device of a phone. Returns { devices, sent, failed, sandbox, messages }.
 * data: small JSON the app reads when the notification is tapped (e.g. { screen: "order", order_id }).
 */
async function sendToPhone(org, phone, msg) {
  return sendTo(org, { phone }, msg);
}
// A: an app install with no phone yet
async function sendToDevice(org, deviceId, msg) {
  return sendTo(org, { deviceId }, msg);
}
// F: push results as webhooks to the app (push.sent / delivered / failed / opened). Never blocks sending.
function hook(org, event, m, extra = {}) {
  const d = m.data || {};
  const data = { push_id: String(m._id), phone: m.phone ? `+91${m.phone}` : null, device_id: m.deviceId || null, title: m.title || "", kind: d.kind || "", screen: d.screen || "", journey_id: d.journey_id || null, campaign_id: d.campaign_id || null, order_number: d.order_number || null, source: m.source || "", at: new Date().toISOString(), ...extra };
  setImmediate(() => require("../integration/webhooks").enqueue(org, event, data).catch(() => {}));
}

async function sendTo(org, { phone, deviceId }, { title, body, hi = null, data = {}, source = "" }) {
  data = tapData(data);
  const p = last10(phone);
  const devId = String(deviceId || "").trim();
  const devices = p ? await PushDevice.find({ organization: org, phone: p, active: true }) : devId ? await PushDevice.find({ organization: org, deviceId: devId, active: true }) : [];
  const out = { devices: devices.length, sent: 0, failed: 0, sandbox: sandbox.on, messages: [] };
  if (!devices.length) return out;
  const docs = [];
  // A phone whose app is in Hindi gets the Hindi words when there are any
  const words = (d) => (hi && d.language === "hi" ? { title: hi.title || title, body: hi.body || body } : { title, body });
  for (const d of devices) docs.push(await PushMessage.create({ organization: org, device: d._id, phone: p, title: String(words(d).title || "").slice(0, 120), body: String(words(d).body || "").slice(0, 1000), data, source, status: sandbox.on ? "sandbox" : "queued" }));
  out.messages = docs.map((m) => String(m._id));
  if (sandbox.on) {
    for (let k = 0; k < docs.length; k++) hook(org, "push.sent", { ...docs[k].toObject?.() ?? docs[k], deviceId: devices[k].deviceId }, { sandbox: true });
    return out;
  }
  const token = await accessToken(org);
  for (let i = 0; i < devices.length; i += 100) {
    const batch = devices.slice(i, i + 100);
    // push_id: this message, so the app's push_opened event can say which one was tapped
    const msgs = batch.map((d, k) => ({ to: d.token, title: docs[i + k].title, body: docs[i + k].body, data: { ...data, push_id: String(docs[i + k]._id) }, sound: "default", ...(data.image ? { richContent: { image: data.image } } : {}) }));
    let tickets = [];
    let err = "";
    try {
      tickets = (await post(SEND_URL(), msgs, token)).data || [];
    } catch (e) {
      err = e.message;
    }
    for (let k = 0; k < batch.length; k++) {
      const m = docs[i + k];
      const tk = tickets[k];
      if (tk?.status === "ok") {
        out.sent++;
        await PushMessage.updateOne({ _id: m._id }, { $set: { status: "sent", ticketId: tk.id || "", sentAt: new Date() } });
        await PushDevice.updateOne({ _id: batch[k]._id }, { $set: { lastSentAt: new Date() } });
        hook(org, "push.sent", { ...(m.toObject?.() ?? m), deviceId: batch[k].deviceId });
      } else {
        out.failed++;
        const code = tk?.details?.error || "";
        await PushMessage.updateOne({ _id: m._id }, { $set: { status: "failed", error: (err || [code, tk?.message].filter(Boolean).join(": ") || "No ticket from Expo").slice(0, 300), sentAt: new Date() } });
        if (code === "DeviceNotRegistered") await switchOff(batch[k], "DeviceNotRegistered");
        hook(org, "push.failed", { ...(m.toObject?.() ?? m), deviceId: batch[k].deviceId }, { error: code || "not_accepted" });
      }
    }
  }
  return out;
}

// Receipts for tickets sent 15 minutes to 24 hours ago (Expo keeps them about a day). With ids: just those
// messages, whatever their age (a journey's "only if not reached" step asks before it sends).
async function checkReceipts(now = Date.now(), { ids } = {}) {
  if (sandbox.on) return 0;
  const due = ids ? await PushMessage.find({ _id: { $in: ids }, status: "sent", ticketId: { $ne: "" } }).lean() : await PushMessage.find({ status: "sent", ticketId: { $ne: "" }, sentAt: { $lt: new Date(now - 15 * MIN), $gt: new Date(now - 24 * 60 * MIN) } }).limit(1000).lean();
  if (!due.length) return 0;
  const byOrg = new Map();
  for (const m of due) byOrg.set(String(m.organization), [...(byOrg.get(String(m.organization)) || []), m]);
  let n = 0;
  for (const [org, list] of byOrg) {
    let receipts = {};
    try {
      receipts = (await post(RECEIPT_URL(), { ids: list.map((m) => m.ticketId) }, await accessToken(org))).data || {};
    } catch (e) {
      console.error(`[push] receipts: ${e.message}`);
      continue;
    }
    for (const m of list) {
      const r = receipts[m.ticketId];
      if (!r) continue;
      n++;
      if (r.status === "ok") {
        await PushMessage.updateOne({ _id: m._id }, { $set: { status: "delivered", receiptAt: new Date() } });
        // the journey step that sent it shows "delivered"
        await require("../../models/JourneySend").updateOne({ pushIds: m._id, status: "sent" }, { $set: { status: "delivered" } }).catch(() => {});
        hook(m.organization, "push.delivered", m);
        // I: a broadcast's recipient shows delivered
        if (String(m.source || "").startsWith("campaign:")) await require("../../models/CampaignRecipient").updateOne({ pushIds: m._id, status: "sent" }, { $set: { status: "delivered" } }).catch(() => {});
      } else {
        const code = r.details?.error || "";
        await PushMessage.updateOne({ _id: m._id }, { $set: { status: "failed", receiptAt: new Date(), error: [code, r.message].filter(Boolean).join(": ").slice(0, 300) } });
        hook(m.organization, "push.failed", m, { error: code || "receipt_error" });
        if (code === "DeviceNotRegistered" && m.device) {
          const dev = await PushDevice.findById(m.device);
          if (dev?.active) await switchOff(dev, "DeviceNotRegistered");
        }
      }
    }
  }
  return n;
}

module.exports = { hook, attachPhone, sendToDevice, sendTo, SCREENS, tapData, isExpoToken, hashOf, register, sendToPhone, checkReceipts, switchOff, refreshCount };
