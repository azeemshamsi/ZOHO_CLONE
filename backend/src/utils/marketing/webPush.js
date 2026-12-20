/**
 * M7 — web push from the store's website through the Shopify app proxy.
 *
 * The owner adds an App proxy to OrdexaGo's Shopify app (Dev Dashboard → app → Configuration → App proxy:
 * prefix "apps", subpath "ordexago", URL https://ordexago.com/api/public/shopify-proxy) and one line to the theme:
 *   <script src="/apps/ordexago/push.js" defer></script>
 * Shopify then forwards woodentwist.com/apps/ordexago/* here with a signature (checked on every request).
 *   push.js   — shows the sign-up prompt (after a delay; "Not now" waits 7 days), registers the service worker
 *   sw.js     — shows notifications and opens the link on a tap (scope: the proxy path; push needs no page control)
 *   config    — the public key and the prompt
 *   subscribe / unsubscribe / clicked
 * Subscriptions are only accepted for the browsers' own push services (no other host is ever called).
 * Test copy: nothing is sent (status "sandbox").
 */
const crypto = require("crypto");
const sandbox = require("../../config/sandbox");
const { WebPushSetting, WebPushSub } = require("../../models/WebPush");
const PushMessage = require("../../models/PushMessage");

const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/, /^web\.push\.apple\.com$/, /(^|\.)push\.apple\.com$/];
const hashOf = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);

/* ---------- Shopify app proxy signature (shopify.dev → Authenticate app proxies) ---------- */
const SHOPIFY_PARAMS = ["logged_in_customer_id", "path_prefix", "shop", "timestamp"];
const SHOP_RE = /^[a-zA-Z0-9][a-zA-Z0-9-]*\.myshopify\.com$/;
// Parse the raw query: split on "&", then at the first "=", decode once ("+" = space), keep repeats in order.
function parseRaw(raw) {
  const out = {};
  for (const pair of String(raw || "").split("&")) {
    if (!pair) continue;
    const i = pair.indexOf("=");
    const dec = (x) => decodeURIComponent(x.replace(/\+/g, " "));
    let k;
    let v;
    try {
      k = dec(i < 0 ? pair : pair.slice(0, i));
      v = i < 0 ? "" : dec(pair.slice(i + 1));
    } catch {
      return null;
    }
    (out[k] = out[k] || []).push(v);
  }
  return out;
}
/**
 * Returns the verified params { shop, logged_in_customer_id, path_prefix, timestamp } or null. Our proxy URLs carry
 * no parameters of their own, so any other parameter is refused — that also rules out the ambiguity Shopify warns of.
 */
function proxyVerify(raw, secret, now = Date.now()) {
  if (!secret) return null;
  const p = parseRaw(raw);
  if (!p) return null;
  if (Object.keys(p).some((k) => k !== "signature" && !SHOPIFY_PARAMS.includes(k))) return null;
  if (SHOPIFY_PARAMS.some((k) => (p[k] || []).length > 1)) return null;
  const ts = p.timestamp?.[0];
  if (!ts || !/^\d+$/.test(ts) || Math.abs(now / 1000 - Number(ts)) > 90) return null;
  if ((p.signature || []).length !== 1) return null;
  const sig = p.signature[0];
  delete p.signature;
  const msg = Object.entries(p)
    .map(([k, v]) => `${k}=${v.join(",")}`)
    .sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")))
    .join("");
  const want = crypto.createHmac("sha256", secret).update(msg).digest("hex");
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  const shop = p.shop?.[0] || "";
  const cid = p.logged_in_customer_id?.[0] || "";
  if (!SHOP_RE.test(shop) || !/^\d*$/.test(cid)) return null;
  return { shop: shop.toLowerCase(), logged_in_customer_id: cid, path_prefix: p.path_prefix?.[0] || "", timestamp: ts };
}
async function storeForProxy(raw) {
  const ShopifyStore = require("../../models/ShopifyStore");
  const p = parseRaw(raw);
  const shop = String(p?.shop?.[0] || "").toLowerCase();
  if (!SHOP_RE.test(shop)) return null;
  const store = await ShopifyStore.findOne({ shop });
  if (!store) return null;
  const q = proxyVerify(raw, store.clientSecret);
  return q ? { store, q } : null;
}

/* ---------- settings ---------- */
async function settingOf(org, { create = true } = {}) {
  let s = await WebPushSetting.findOne({ organization: org });
  if (s || !create) return s;
  const keys = require("web-push").generateVAPIDKeys();
  try {
    s = new WebPushSetting({ organization: org, publicKey: keys.publicKey, privateKey: keys.privateKey }); // private key encrypted by the model
    await s.save();
  } catch (e) {
    if (e.code !== 11000) throw e;
    s = await WebPushSetting.findOne({ organization: org }); // made at the same moment by another request
  }
  return s;
}

function validSub(x) {
  try {
    const u = new URL(String(x?.endpoint || ""));
    if (u.protocol !== "https:" || !PUSH_HOSTS.some((re) => re.test(u.hostname))) return null;
    const p256dh = String(x?.keys?.p256dh || "");
    const auth = String(x?.keys?.auth || "");
    if (!/^[A-Za-z0-9_-]{40,200}={0,2}$/.test(p256dh) || !/^[A-Za-z0-9_-]{10,60}={0,2}$/.test(auth)) return null;
    if (u.href.length > 1000) return null;
    return { endpoint: u.href, keys: { p256dh, auth }, host: u.hostname };
  } catch {
    return null;
  }
}

// The signed-in Shopify customer's phone and email (best effort).
async function customerContact(store, customerId) {
  if (!/^\d{1,20}$/.test(String(customerId || ""))) return {};
  if (sandbox.on) return {};
  try {
    const { gql } = require("../shopify/client");
    const d = await gql(store, `query($id: ID!) { customer(id: $id) { email phone defaultAddress { phone } } }`, { id: `gid://shopify/Customer/${customerId}` });
    const c = d?.customer || {};
    return { email: String(c.email || "").toLowerCase(), phone: last10(c.phone || c.defaultAddress?.phone || "") };
  } catch {
    return {};
  }
}

async function subscribe(store, query, body, ua = "") {
  const v = validSub(body?.subscription);
  if (!v) return { status: 400, error: "invalid subscription" };
  const org = store.organization;
  const s = await settingOf(org);
  if (!s.enabled) return { status: 409, error: "off" };
  const customerId = String(query.logged_in_customer_id || "");
  const contact = customerId ? await customerContact(store, customerId) : {};
  const set = { sub: JSON.stringify({ endpoint: v.endpoint, keys: v.keys }), host: v.host, active: true, offReason: "", lastSeenAt: new Date(), ua: String(ua).slice(0, 200) };
  if (customerId) set.customerId = customerId;
  if (contact.phone) set.phone = contact.phone;
  if (contact.email) set.email = contact.email;
  const ct = String(body?.cart_token || "").slice(0, 100);
  if (/^[A-Za-z0-9?=_-]+$/.test(ct)) set.cartToken = ct;
  await WebPushSub.findOneAndUpdate({ organization: org, endpointHash: hashOf(v.endpoint) }, { $set: set, $unset: { offAt: 1 } }, { upsert: true, setDefaultsOnInsert: true });
  if (contact.phone) await require("./contacts").setConsent(org, { channel: "push", value: contact.phone, state: "granted", source: "website push", syncOptOut: false }).catch(() => {});
  return { status: 200 };
}

async function unsubscribe(store, body) {
  const endpoint = String(body?.endpoint || "");
  if (!endpoint) return { status: 400 };
  await WebPushSub.updateOne({ organization: store.organization, endpointHash: hashOf(endpoint), active: true }, { $set: { active: false, offReason: "unsubscribed", offAt: new Date() } });
  return { status: 200 };
}

async function clicked(store, body) {
  const id = String(body?.m || "");
  if (!/^[a-f0-9]{24}$/.test(id)) return { status: 400 };
  await PushMessage.updateOne({ _id: id, organization: store.organization, web: { $exists: true }, clickedAt: { $exists: false } }, { $set: { clickedAt: new Date() } });
  return { status: 200 };
}

/* ---------- sending ---------- */
const clip = (s, n) => String(s || "").slice(0, n);
const safeLink = (u) => (/^https:\/\/[^\s"'<>]+$/i.test(String(u || "")) ? String(u) : "");

// One notification to a list of subscriptions. Returns { subs, sent, failed, sandbox }.
async function sendTo(org, subs, { title, body, url = "", image = "", source = "" }) {
  const out = { subs: subs.length, sent: 0, failed: 0, sandbox: sandbox.on };
  if (!subs.length) return out;
  const s = await settingOf(org);
  const wp = require("web-push");
  const Organization = require("../../models/Organization");
  const orgDoc = await Organization.findById(org, { email: 1 }).lean();
  const subject = s.subject || `mailto:${orgDoc?.email || "help@ordexago.com"}`;
  for (const sub of subs) {
    const m = await PushMessage.create({ organization: org, web: sub._id, phone: sub.phone || "", title: clip(title, 120), body: clip(body, 500), data: { url: safeLink(url), image: safeLink(image) }, source, status: sandbox.on ? "sandbox" : "queued" });
    if (sandbox.on) continue;
    const payload = JSON.stringify({ title: clip(title, 120), body: clip(body, 500), url: safeLink(url), image: safeLink(image), icon: safeLink(s.icon), m: String(m._id) });
    try {
      await wp.sendNotification(JSON.parse(sub.sub), payload, { vapidDetails: { subject, publicKey: s.publicKey, privateKey: s.privateKey }, TTL: 24 * 3600, timeout: 15000 });
      out.sent++;
      await PushMessage.updateOne({ _id: m._id }, { $set: { status: "sent", sentAt: new Date() } });
      await WebPushSub.updateOne({ _id: sub._id }, { $set: { lastSentAt: new Date() } });
    } catch (e) {
      out.failed++;
      const code = e.statusCode || 0;
      await PushMessage.updateOne({ _id: m._id }, { $set: { status: "failed", error: clip(`${code || ""} ${e.body || e.message}`.trim(), 300), sentAt: new Date() } });
      if (code === 404 || code === 410) await WebPushSub.updateOne({ _id: sub._id }, { $set: { active: false, offReason: "gone", offAt: new Date() } });
    }
  }
  return out;
}

// Journeys: every active browser of a phone (website sign-in linked it).
async function sendToPhone(org, phone, msg) {
  const p = last10(phone);
  const s = await WebPushSetting.findOne({ organization: org }, { enabled: 1 }).lean();
  if (!p || !s?.enabled) return { subs: 0, sent: 0, failed: 0 };
  const subs = await WebPushSub.find({ organization: org, phone: p, active: true });
  return sendTo(org, subs, msg);
}

// A broadcast to every active browser, in the background; one at a time per company.
const running = new Set();
async function broadcast(org, msg, by = "") {
  const k = String(org);
  if (running.has(k)) return { error: "A broadcast is already being sent" };
  const subs = await WebPushSub.find({ organization: org, active: true });
  running.add(k);
  const source = `broadcast:${Date.now()}:${clip(by, 40)}`;
  (async () => {
    try {
      for (let i = 0; i < subs.length; i += 20) await sendTo(org, subs.slice(i, i + 20), { ...msg, source });
    } catch (e) {
      console.error(`[web push] broadcast: ${e.message}`);
    } finally {
      running.delete(k);
    }
  })();
  return { queued: subs.length, source };
}

/* ---------- the files served on the store's domain ---------- */
const SW_JS = `/* OrdexaGo web push — shows notifications, opens the link on a tap */
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });
self.addEventListener("push", function (e) {
  var d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { title: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.title || "", { body: d.body || "", icon: d.icon || undefined, image: d.image || undefined, data: { url: d.url || "/", m: d.m || "" } }));
});
self.addEventListener("notificationclick", function (e) {
  e.notification.close();
  var d = e.notification.data || {};
  var base = self.registration.scope.replace(/\\/$/, "");
  var url = d.url || "/";
  e.waitUntil(Promise.all([
    d.m ? fetch(base + "/clicked", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ m: d.m }) }).catch(function () {}) : null,
    self.clients.openWindow(url)
  ]));
});
`;

const PUSH_JS = `/* OrdexaGo web push — the sign-up prompt. Loaded from the theme: <script src="/apps/ordexago/push.js" defer></script> */
(function () {
  if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return;
  var me = document.currentScript && document.currentScript.src;
  var base = me ? new URL(me).pathname.replace(/\\/push\\.js$/, "") : "/apps/ordexago";
  var LATER = "ox_push_later", SEEN = "ox_push_seen";
  function ls(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }
  function b64(s) { var p = "=".repeat((4 - (s.length % 4)) % 4); var r = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); var a = new Uint8Array(r.length); for (var i = 0; i < r.length; i++) a[i] = r.charCodeAt(i); return a; }
  function post(path, body) { return fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body) }); }
  function subscribe(cfg) {
    return navigator.serviceWorker.register(base + "/sw.js", { scope: base + "/" }).then(function (reg) {
      return reg.pushManager.getSubscription().then(function (s) {
        return s || reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(cfg.publicKey) });
      });
    }).then(function (s) {
      return fetch("/cart.js").then(function (r) { return r.json(); }).catch(function () { return {}; }).then(function (cart) {
        ls(SEEN, String(Date.now()));
        return post("/subscribe", { subscription: s.toJSON(), cart_token: (cart && cart.token) || "" });
      });
    }).catch(function () {});
  }
  function prompt(cfg) {
    var p = cfg.prompt || {};
    var box = document.createElement("div");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", p.title || "Notifications");
    box.style.cssText = "position:fixed;left:16px;right:16px;bottom:16px;max-width:420px;margin:0 auto;z-index:2147483000;background:#fff;color:#1f2328;border:1px solid #d0d7de;border-radius:14px;box-shadow:0 8px 28px rgba(0,0,0,.18);padding:14px 16px;font:14px/1.4 system-ui,-apple-system,Segoe UI,Roboto,sans-serif";
    var t = document.createElement("div"); t.style.cssText = "font-weight:700;margin-bottom:4px"; t.textContent = p.title || "";
    var x = document.createElement("div"); x.style.cssText = "color:#57606a;margin-bottom:12px"; x.textContent = p.text || "";
    var row = document.createElement("div"); row.style.cssText = "display:flex;gap:8px;justify-content:flex-end";
    var no = document.createElement("button"); no.type = "button"; no.textContent = p.later || "Not now"; no.style.cssText = "background:#fff;color:#1f2328;border:1px solid #d0d7de;border-radius:8px;padding:8px 14px;font:inherit;cursor:pointer";
    var yes = document.createElement("button"); yes.type = "button"; yes.textContent = p.allow || "Allow"; yes.style.cssText = "background:" + (/^#[0-9a-f]{6}$/i.test(p.color || "") ? p.color : "#1f6feb") + ";color:#fff;border:0;border-radius:8px;padding:8px 14px;font:inherit;font-weight:600;cursor:pointer";
    row.appendChild(no); row.appendChild(yes); box.appendChild(t); box.appendChild(x); box.appendChild(row);
    no.onclick = function () { ls(LATER, String(Date.now())); box.remove(); };
    yes.onclick = function () {
      box.remove();
      Notification.requestPermission().then(function (r) { if (r === "granted") subscribe(cfg); else ls(LATER, String(Date.now() + 23 * 864e5)); });
    };
    document.body.appendChild(box);
    yes.focus();
  }
  fetch(base + "/config").then(function (r) { return r.ok ? r.json() : null; }).then(function (cfg) {
    if (!cfg || !cfg.enabled || !cfg.publicKey) return;
    if (Notification.permission === "granted") { if (Date.now() - Number(ls(SEEN) || 0) > 864e5) subscribe(cfg); return; }
    if (Notification.permission === "denied") return;
    if (Date.now() - Number(ls(LATER) || 0) < 7 * 864e5) return;
    setTimeout(function () { prompt(cfg); }, Math.max(0, Math.min(120, Number((cfg.prompt || {}).delaySec) || 12)) * 1000);
  }).catch(function () {});
})();
`;

async function publicConfig(org) {
  const s = await settingOf(org);
  return { enabled: !!s.enabled, publicKey: s.publicKey, prompt: s.prompt };
}

module.exports = { proxyVerify, parseRaw, storeForProxy, settingOf, validSub, subscribe, unsubscribe, clicked, sendTo, sendToPhone, broadcast, publicConfig, SW_JS, PUSH_JS, hashOf, PUSH_HOSTS };
