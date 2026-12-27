/**
 * Webhooks to the customer app. Each event is written to AppWebhookDelivery and sent by a worker every 20 s,
 * signed: header X-OrdexaGo-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" with the
 * webhook's secret>. Retries after 1 m, 5 m, 15 m, 1 h, 3 h, 6 h, 12 h, 24 h, then marked failed.
 */
const crypto = require("crypto");
const dns = require("dns").promises;
const net = require("net");
const { AppWebhook, AppWebhookDelivery } = require("../../models/Integration_App");
const secrets = require("../secrets");

const ORDER_EVENTS = ["order.created", "order.updated", "order.shipped", "order.out_for_delivery", "order.delivered", "order.cancelled", "order.rto"];
const RETURN_EVENTS = ["return.requested", "return.approved", "return.rejected", "return.pickup_booked", "return.picked_up", "return.closed", "return.cancelled"];
const REVIEW_EVENTS = ["review.created", "review.approved", "review.rejected"];
// v8.4 (app team request F): push and journey results. Sent only to webhooks that list them by name ("*" doesn't
// include them), so existing subscribers see nothing new.
const MARKETING_EVENTS = ["push.sent", "push.delivered", "push.failed", "push.opened", "journey.step_sent"];
const EVENTS = [...ORDER_EVENTS, ...RETURN_EVENTS, ...REVIEW_EVENTS, ...MARKETING_EVENTS, "ping"];
const RETRY_MIN = [1, 5, 15, 60, 180, 360, 720, 1440];

/* ---------- where webhooks may go: public HTTPS only ---------- */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const x = ip.toLowerCase();
  return x === "::1" || x === "::" || x.startsWith("fc") || x.startsWith("fd") || x.startsWith("fe80") || x.startsWith("::ffff:") && privateIp(x.slice(7));
}
async function checkUrl(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    throw Object.assign(new Error("Not a valid URL"), { status: 400, code: "invalid_url" });
  }
  if (u.protocol !== "https:") throw Object.assign(new Error("Webhook URLs must be https://"), { status: 400, code: "invalid_url" });
  if (u.username || u.password) throw Object.assign(new Error("No user name or password in the URL"), { status: 400, code: "invalid_url" });
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true }).catch(() => []);
  if (!addrs.length) throw Object.assign(new Error(`Can't find ${u.hostname}`), { status: 400, code: "invalid_url" });
  // Test copy only: its own address (the self-test's webhook receiver) may resolve to this machine.
  const own = require("../../config/sandbox").on && u.hostname === new URL(require("../../config/env").APP_URL).hostname;
  if (!own && addrs.some((a) => privateIp(a.address))) throw Object.assign(new Error("Webhook URLs must be on the public internet"), { status: 400, code: "invalid_url" });
  return u.toString();
}

/* ---------- queue ---------- */
async function enqueue(org, event, data) {
  const hooks = await AppWebhook.find({ organization: org, active: true }).lean();
  const named = MARKETING_EVENTS.includes(event);
  const to = hooks.filter((h) => h.events?.includes(event) || (!named && (!h.events?.length || h.events.includes("*"))));
  if (!to.length) return 0;
  const eventId = `evt_${crypto.randomBytes(12).toString("hex")}`;
  const payload = { id: eventId, event, created_at: new Date().toISOString(), data };
  await AppWebhookDelivery.insertMany(to.map((h) => ({ organization: org, webhook: h._id, eventId, event, payload })));
  setImmediate(() => tick().catch(() => {}));
  return to.length;
}

function sign(secret, body, t = Math.floor(Date.now() / 1000)) {
  return `t=${t},v1=${crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
}

let running = false;
async function tick() {
  if (running) return;
  running = true;
  try {
    const due = await AppWebhookDelivery.find({ state: "pending", nextAt: { $lte: new Date() } }).sort({ nextAt: 1 }).limit(50);
    for (const d of due) await deliver(d);
  } finally {
    running = false;
  }
}

async function deliver(d) {
  const hook = await AppWebhook.findById(d.webhook);
  if (!hook || !hook.active) {
    d.state = "failed";
    d.lastError = "webhook switched off";
    await d.save();
    return d;
  }
  const body = JSON.stringify(d.payload);
  const secret = secrets.decrypt(hook.secret);
  let ok = false;
  let status = 0;
  let err = "";
  try {
    await checkUrl(hook.url);
    const r = await fetch(hook.url, {
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "OrdexaGo-Webhooks/1", "x-ordexago-event": d.event, "x-ordexago-delivery": String(d._id), "x-ordexago-event-id": d.eventId, "x-ordexago-signature": sign(secret, body) },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
      oxWebhook: true,
    });
    status = r.status;
    ok = r.status >= 200 && r.status < 300;
    if (!ok) err = `HTTP ${r.status}`;
  } catch (e) {
    err = String(e.cause?.message || e.message).slice(0, 200);
  }
  d.attempts++;
  d.lastStatus = status;
  d.lastError = err;
  if (ok) d.state = "ok";
  else if (d.attempts > RETRY_MIN.length) d.state = "failed";
  else d.nextAt = new Date(Date.now() + RETRY_MIN[d.attempts - 1] * 60000);
  await d.save();
  await AppWebhook.updateOne({ _id: hook._id }, ok ? { $set: { failures: 0, lastOkAt: new Date(), lastError: "" } } : { $inc: { failures: 1 }, $set: { lastError: err } });
  return d;
}

let started = false;
function start() {
  if (started || process.env.NODE_ENV === "test") return;
  started = true;
  setInterval(() => tick().catch((e) => console.error(`[app-webhooks] ${e.message}`)), 20000).unref();
  setInterval(() => {
    require("./core").purgeIdem();
    require("./media").expireSessions().catch((e) => console.error(`[app-media] ${e.message}`));
  }, 3600000).unref();
  require("./events").listen();
}

module.exports = { MARKETING_EVENTS, EVENTS, ORDER_EVENTS, RETURN_EVENTS, REVIEW_EVENTS, checkUrl, enqueue, sign, tick, deliver, start, privateIp };
