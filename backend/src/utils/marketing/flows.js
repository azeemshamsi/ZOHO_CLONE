/**
 * M2 — the journeys engine for builder journeys (models/Journey). Restart-safe:
 *   start   — every accepted event from the event store (eventStore.record) is offered to the active journeys whose
 *             trigger matches it (kind + filters). Entry rule: once per order / once per contact / every time (with a
 *             "not again within N days"). Events from the customer app only start journeys when the owner's switch
 *             "App events can start messages" is on.
 *   exit    — an event whose kind is in a journey's exits ends that contact's active runs (same order when the run has
 *             one): e.g. "ordered again" ends a winback, "returned" ends a review request.
 *   tick    — every minute: due runs are claimed (lockUntil) one at a time, one step done, the claim released. A
 *             crash leaves the claim to expire and the run is picked up again. A send step writes its JourneySend row
 *             (unique run+step) before sending, so a step is sent at most once even across restarts.
 *   rules   — consent / STOP checked before every send; quiet hours 09:00–21:00 India time (held to 09:00); the
 *             frequency cap per phone (marketing messages per day / week; held to the next day, skipped after 3
 *             holds); transactional journeys (order updates) skip the cap and quiet hours.
 *   test copy (SANDBOX=1) — nothing leaves: sends are recorded with status "sandbox".
 */
const Journey = require("../../models/Journey");
const JourneyRun = require("../../models/JourneyRun");
const JourneySend = require("../../models/JourneySend");
const sandbox = require("../../config/sandbox");
const { last10 } = require("./phone");

const MIN = 60000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const LOCK = 5 * MIN;
const MAX_HOLDS = 3;
// Shopping reminders stop each other (app team, 27 Dec 2026), whatever the journey's own exit list says: a later
// stage takes over, and an order or an emptied cart ends them all — even in the middle of a wait.
const SHOP_STOPS = {
  cart_abandoned: ["checkout_abandoned", "payment_failed", "cart_cleared", "order_placed"],
  checkout_abandoned: ["payment_failed", "cart_cleared", "order_placed"],
  checkout_abandoned_web: ["cart_cleared", "order_placed"],
  payment_failed: ["cart_cleared", "order_placed"],
};
const ORDER_SCOPED = new Set(["order_placed", "order_cancelled", "order_booked", "order_shipped", "out_for_delivery", "delivery_attempted", "order_delivered", "order_rto", "return_event"]);
const TESTS = {
  cod: "Order is cash on delivery",
  prepaid: "Order is prepaid",
  ordered_again: "Ordered again since the journey started",
  delivered: "Order delivered",
  returned: "Order returned / RTO",
  has_app: "Has the app or website push",
  push_on: "App notifications on",
  app_hindi: "App language is Hindi",
  cart_from_app: "Last cart was left in the app (not the website)",
};

const istHour = (t) => new Date(t + 330 * MIN).getUTCHours();
// Next 09:00 India time at or after t.
function nextMorning(t) {
  const ist = new Date(t + 330 * MIN);
  const d = Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate(), 9, 0) - 330 * MIN;
  return d > t ? d : d + DAY;
}
const quietOk = (t) => istHour(t) >= 9 && istHour(t) < 21;

/* ---------- active journeys (cached 30 s per company) ---------- */
const cache = new Map();
async function activeOf(org) {
  const k = String(org);
  const c = cache.get(k);
  if (c && Date.now() - c.at < 30000) return c.list;
  // No database (unit tests of other modules): no journeys.
  const connected = require("mongoose").connection.readyState === 1 || Object.prototype.hasOwnProperty.call(Journey, "find");
  const list = connected ? await Journey.find({ organization: org, status: "active" }).lean() : [];
  cache.set(k, { at: Date.now(), list });
  return list;
}
const forget = (org) => cache.delete(String(org));

/* ---------- start and exit ---------- */
async function isFirstOrder(ev) {
  if (!ev.phone) return false;
  const MarketingEvent = require("../../models/MarketingEvent");
  const n = await MarketingEvent.countDocuments({ organization: ev.organization, kind: "order_placed", phone: ev.phone, state: "accepted" });
  return n <= 1;
}

async function matches(j, ev) {
  const t = j.trigger || {};
  if (t.kind !== ev.kind) return false;
  const pay = String(ev.props?.payment || "");
  if (t.payment === "cod" && pay !== "cod") return false;
  if (t.payment === "prepaid" && pay === "cod") return false;
  if (t.minValue && !(Number(ev.value) >= t.minValue)) return false;
  if (t.firstOrder && !(await isFirstOrder(ev))) return false;
  return true;
}

// J (app team, 27 Dec 2026): one cart reminder across the website and the app. A person reminded about a cart on
// one side in the last 48 hours isn't reminded again from the other side.
const APP_SHOP = ["cart_abandoned", "checkout_abandoned", "payment_failed"];
const WEB_SHOP = ["checkout_abandoned_web"];
async function remindedElsewhere(j, ev, now = Date.now()) {
  const kind = j.trigger?.kind;
  if (!ev.phone || ![...APP_SHOP, ...WEB_SHOP].includes(kind)) return "";
  const since = new Date(now - 2 * DAY);
  const orgs = [...new Set([String(ev.organization), String(await require("./match").storeOrgFor(ev.organization).catch(() => ev.organization))])];
  const other = APP_SHOP.includes(kind) ? WEB_SHOP : APP_SHOP;
  const recent = await JourneyRun.find({ organization: { $in: orgs }, phone: ev.phone, flow: { $exists: true }, createdAt: { $gt: since } }, { flow: 1 }).lean();
  if (recent.length) {
    const kinds = (await Journey.find({ _id: { $in: recent.map((r) => r.flow) } }, { "trigger.kind": 1 }).lean()).map((x) => x.trigger?.kind);
    if (kinds.some((k) => other.includes(k))) return APP_SHOP.includes(kind) ? "reminded on the website" : "reminded in the app";
  }
  // The website's Cashfree reminders (Marketing → Abandoned carts)
  if (APP_SHOP.includes(kind)) {
    const carts = await require("../../models/AbandonedCart").find({ organization: { $in: orgs }, phone: ev.phone, at: { $gt: since } }, { sent: 1 }).lean().catch(() => []);
    if (carts.some((c) => (c.sent || []).some((x) => x.status === "sent"))) return "reminded on the website";
  }
  return "";
}

async function allowedToEnter(j, ev) {
  const t = j.trigger || {};
  if (await remindedElsewhere(j, ev)) return false;
  if (t.entry === "once_per_order" && ev.order) return !(await JourneyRun.exists({ flow: j._id, order: ev.order }));
  const who = ev.phone ? { phone: ev.phone } : ev.deviceId ? { deviceId: ev.deviceId } : { email: ev.email };
  if (t.entry === "once_per_contact" || (t.entry === "once_per_order" && !ev.order)) return !(await JourneyRun.exists({ flow: j._id, ...who }));
  if (t.reentryDays) return !(await JourneyRun.exists({ flow: j._id, ...who, createdAt: { $gt: new Date(Date.now() - t.reentryDays * DAY) } }));
  return true;
}

// Called for every accepted event (eventStore.record). Events older than 2 days (a re-sync of old orders, a late
// courier update) can end journeys but never start one.
const START_MAX_AGE = 2 * DAY;
async function onEvent(ev, now = Date.now()) {
  if (!ev || ev.state !== "accepted") return { started: 0, stopped: 0 };
  if (!(require("mongoose").connection.readyState === 1 || Object.prototype.hasOwnProperty.call(JourneyRun, "find"))) return { started: 0, stopped: 0 };
  const org = ev.organization;
  let stopped = 0;
  // Exits first: an event that ends journeys never also counts as their start.
  // The person's waiting runs: by phone, and (A) by the app install for runs started before the phone was known
  const whoOr = [...(ev.phone ? [{ phone: ev.phone }] : []), ...(ev.deviceId ? [{ deviceId: ev.deviceId }] : [])];
  const runs = whoOr.length ? await JourneyRun.find({ organization: org, $or: whoOr, state: "active", flow: { $exists: true } }).lean() : [];
  if (runs.length) {
    const flows = new Map((await Journey.find({ _id: { $in: [...new Set(runs.map((r) => String(r.flow)))] } }, { exits: 1, "trigger.kind": 1 }).lean()).map((j) => [String(j._id), j]));
    for (const r of runs) {
      const j = flows.get(String(r.flow));
      if (!j?.exits?.includes(ev.kind) && !(SHOP_STOPS[j?.trigger?.kind] || []).includes(ev.kind)) continue;
      if (new Date(ev.at) <= new Date(r.anchorAt)) continue;
      // An order event only ends a run of the same order — except "order placed", which means "ordered again".
      if (ORDER_SCOPED.has(ev.kind) && ev.kind !== "order_placed" && r.order && ev.order && String(r.order) !== String(ev.order)) continue;
      if (ev.kind === "order_placed" && r.order && ev.order && String(r.order) === String(ev.order)) continue;
      const u = await JourneyRun.updateOne({ _id: r._id, state: "active" }, { $set: { state: "stopped", reason: `exit: ${ev.kind}`, nextAt: null } });
      if (u.modifiedCount) stopped++;
    }
  }
  if (!ev.phone && !ev.email && !ev.deviceId) return { started: 0, stopped };
  if (now - new Date(ev.at).getTime() > START_MAX_AGE) return { started: 0, stopped, held: "too old to start" };
  const list = await activeOf(org);
  if (!list.length) return { started: 0, stopped };
  // Customer-app events start messages only with the owner's switch on.
  if (["app", "stock"].includes(ev.source) && !(await require("../integration/switches").isOn(org, "eventMarketing"))) return { started: 0, stopped, held: "eventMarketing off" };
  let started = 0;
  for (const j of list) {
    if (!(await matches(j, ev))) continue;
    if (!(await allowedToEnter(j, ev))) continue;
    await JourneyRun.create({
      organization: org,
      journey: `flow:${j._id}`,
      flow: j._id,
      event: ev._id,
      phone: ev.phone || "",
      deviceId: ev.deviceId || "",
      email: ev.email || "",
      name: ev.name || "",
      ...(ev.order ? { order: ev.order } : {}),
      orderName: ev.orderName || "",
      anchorAt: new Date(ev.at),
      next: 0,
      nextAt: new Date(now),
      state: "active",
    });
    started++;
  }
  return { started, stopped };
}

/* ---------- the steps ---------- */
async function orderOf(run) {
  if (!run.order) return null;
  return require("../../models/ShopifyOrder").findById(run.order).lean();
}

async function branch(step, run) {
  const o = await orderOf(run);
  switch (step.test) {
    case "cod":
      return o?.paymentMode === "cod";
    case "prepaid":
      return !!o && o.paymentMode !== "cod";
    case "delivered":
      return o?.status === "delivered";
    case "returned":
      return ["rto", "returned", "return_created"].includes(o?.status);
    case "ordered_again": {
      const MarketingEvent = require("../../models/MarketingEvent");
      return !!(await MarketingEvent.exists({ organization: run.organization, kind: "order_placed", phone: run.phone, at: { $gt: new Date(run.anchorAt) }, ...(run.order ? { order: { $ne: run.order } } : {}) }));
    }
    case "push_on": {
      const PushDevice = require("../../models/PushDevice");
      return !!(await PushDevice.exists({ organization: run.organization, ...(run.phone ? { phone: run.phone } : { deviceId: run.deviceId }), active: true }));
    }
    case "app_hindi": {
      const PushDevice = require("../../models/PushDevice");
      const d = await PushDevice.findOne({ organization: run.organization, ...(run.phone ? { phone: run.phone } : { deviceId: run.deviceId }) }, { language: 1, lastSeenAt: 1 }).sort({ lastSeenAt: -1 }).lean();
      return d?.language === "hi";
    }
    case "cart_from_app": {
      if (!run.phone) return true; // known only by the app install
      const c = await require("../../models/MarketingContact").findOne({ organization: run.organization, phone: run.phone }, { cartSource: 1 }).lean();
      return c?.cartSource === "app";
    }
    case "has_app": {
      const PushDevice = require("../../models/PushDevice");
      if (!run.phone) return !!(run.deviceId && (await PushDevice.exists({ organization: run.organization, deviceId: run.deviceId, active: true })));
      if (await PushDevice.exists({ organization: run.organization, phone: run.phone, active: true })) return true;
      const { WebPushSub } = require("../../models/WebPush");
      return !!(await WebPushSub.exists({ organization: run.organization, phone: run.phone, active: true }));
    }
    default:
      return false;
  }
}

// The frequency cap counts per phone, or per app install for an app user with no phone yet (A)
const capKey = (run) => run.phone || (run.deviceId ? `device:${run.deviceId}` : "");
async function capOk(org, phone, now) {
  const MarketingConfig = require("../../models/MarketingConfig");
  const cfg = await MarketingConfig.findOne({ organization: org }, { frequencyCap: 1 }).lean();
  const perDay = cfg?.frequencyCap?.perDay ?? 1;
  const perWeek = cfg?.frequencyCap?.perWeek ?? 3;
  const js = await JourneySend.find({ organization: org, phone, transactional: false, status: { $in: ["sent", "delivered", "sending", "sandbox"] }, at: { $gt: new Date(now - 7 * DAY) } }, { at: 1 }).lean();
  // J: one limit across journeys and broadcasts (WhatsApp, email-less: by number; app push campaigns)
  const p10 = String(phone).startsWith("device:") ? null : String(phone);
  const cs = await require("../../models/CampaignRecipient").find({ organization: org, to: { $in: p10 ? [p10, `91${p10}`] : [phone] }, sentAt: { $gt: new Date(now - 7 * DAY) } }, { sentAt: 1 }).lean().catch(() => []);
  const sent = [...js, ...cs.map((c) => ({ at: c.sentAt }))];
  const today = sent.filter((s) => new Date(s.at).getTime() > now - DAY).length;
  return (perDay <= 0 || today < perDay) && (perWeek <= 0 || sent.length < perWeek);
}

// Consent: a STOP / revoked answer blocks; WhatsApp and push also need a phone, email an address.
async function consentBlock(org, channel, run) {
  const C = require("./contacts");
  const { isOptedOut } = require("./optout");
  if (channel === "whatsapp") {
    if (!run.phone) return "no phone";
    if (await isOptedOut(org, "whatsapp", run.phone)) return "opted out (STOP)";
    if ((await C.consentOf(org, "whatsapp", run.phone))?.state === "revoked") return "no WhatsApp consent";
  }
  if (channel === "email") {
    if (!run.email) return "no email";
    if (await isOptedOut(org, "email", run.email)) return "unsubscribed";
    if ((await C.consentOf(org, "email", run.email))?.state === "revoked") return "no email consent";
  }
  if (channel === "push") {
    if (!run.phone && !run.deviceId) return "no phone";
    if (run.phone && (await C.consentOf(org, "push", run.phone))?.state === "revoked") return "push turned off";
  }
  return "";
}

async function varsFor(run, o) {
  const Organization = require("../../models/Organization");
  const orgName = (await Organization.findById(run.organization, { name: 1 }).lean())?.name || "";
  const base = o ? require("./orderUpdates").varsOf(o, orgName) : { customer_name: String(run.name || "").split(/\s+/)[0] || "there", order_no: run.orderName || "", store_name: orgName };
  return { ...base, first_name: base.customer_name, days_since: String(Math.max(0, Math.round((Date.now() - new Date(run.anchorAt).getTime()) / DAY))) };
}
const fill = (text, v) => String(text || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => v[k] ?? "");
const val = (k, v) => (String(k || "").startsWith("text:") ? String(k).slice(5) : v[k] ?? "");

async function send(j, step, idx, run, now) {
  const org = run.organization;
  const channel = step.type;
  const key = `${run._id}:${idx}`;
  // Claim the step: at most one attempt, ever.
  let row;
  try {
    row = await JourneySend.create({ organization: org, flow: j._id, run: run._id, step: idx, key, channel, phone: capKey(run), transactional: !!j.transactional, status: "sending", at: new Date(now) });
  } catch {
    return { already: true };
  }
  const done = async (status, extra = {}) => {
    await JourneySend.updateOne({ _id: row._id }, { $set: { status, ...extra } });
    // F: the app sees what each journey step did (sent / sandbox / skipped / failed)
    const data = { journey_id: String(j._id), journey_name: j.name, step: idx + 1, channel, status, error: extra.error || null, phone: run.phone ? `+91${run.phone}` : null, device_id: run.deviceId || null, order_number: run.orderName || null, push_ids: (extra.pushIds || []).map(String), at: new Date().toISOString() };
    setImmediate(() => require("../integration/webhooks").enqueue(org, "journey.step_sent", data).catch(() => {}));
  };
  const blocked = await consentBlock(org, channel, run);
  if (blocked) return (await done("skipped", { error: blocked }), { skipped: blocked });
  const o = await orderOf(run);
  const v = await varsFor(run, o);
  // Test copy: nothing leaves, but a phone with no app still counts as "not reached" (so fallbacks can be tried)
  if (sandbox.on && channel === "push" && !(await require("../../models/PushDevice").countDocuments({ organization: org, ...(run.phone ? { phone: run.phone } : { deviceId: run.deviceId }), active: true }))) return (await done("skipped", { error: "no app on this phone" }), { skipped: "no app" });
  if (sandbox.on) return (await done("sandbox"), { sandbox: true });
  try {
    if (channel === "whatsapp") {
      const { integrationOf, canWhatsApp } = require("./integration");
      const i = await integrationOf(org);
      if (!canWhatsApp(i)) throw new Error("WhatsApp isn't connected");
      const wa = require("./whatsapp");
      const { toWa } = require("./phone");
      if (o?.trackCode === undefined && o) await require("./trackPage").codeOf(o).catch(() => {});
      const { headerFormat } = await wa.templateMeta(org, step.template, step.language || "en");
      const tpl = { name: step.template, language: step.language || "en", body: (step.params || []).map((k) => val(k, v)), header: wa.mediaHeader(headerFormat, step.headerMediaUrl) || (step.headerParam ? val(step.headerParam, v) : undefined) };
      if (step.urlButtonParam && val(step.urlButtonParam, v)) Object.assign(tpl, { urlButton: val(step.urlButtonParam, v), urlButtonIndex: 0 });
      const id = await wa.sendTemplate(i, toWa(run.phone), tpl);
      await require("./inbox").recordOutgoing(org, toWa(run.phone), { name: run.name || "", text: `${j.name} — ${tpl.name} (${tpl.body.join(" · ")})`, template: { name: tpl.name, language: tpl.language }, externalId: id, auto: "journey" }).catch(() => {});
      await done("sent", { externalId: String(id || "") });
    } else if (channel === "push") {
      const data = { screen: step.screen || (run.order ? "order" : "home"), ...(run.order ? { order_id: String(run.order), order_number: run.orderName || o?.name || "" } : {}), ...(step.url ? { url: step.url } : {}), ...(step.handle ? { handle: step.handle } : {}), kind: "journey", journey_id: String(j._id) };
      // The product the shopper asked about (back in stock) or the cart they left, from the event that started the run
      if (!data.handle && run.event && ["product", "collection"].includes(data.screen)) {
        const ev = await require("../../models/MarketingEvent").findById(run.event, { props: 1 }).lean().catch(() => null);
        const p = ev?.props?.product || ev?.props?.items?.[0] || {};
        if (p.handle) data.handle = p.handle;
        if (p.sku) data.sku = p.sku;
        if (!data.url && p.url) data.url = p.url;
      }
      const hi = step.titleHi || step.bodyHi ? { title: fill(step.titleHi || step.title, v), body: fill(step.bodyHi || step.body, v) } : null;
      const r = await require("./push").sendTo(org, run.phone ? { phone: run.phone } : { deviceId: run.deviceId }, { title: fill(step.title, v), body: fill(step.body, v), hi, data, source: `journey:${j._id}` });
      // M7: also the browsers that signed up on the website with this phone (only when website push is on)
      const w = !run.phone ? { subs: 0, sent: 0 } : await require("./webPush")
        .sendToPhone(org, run.phone, { title: fill(step.title, v), body: fill(step.body, v), url: step.webUrl ? fill(step.webUrl, v) : "", source: `journey:${j._id}` })
        .catch(() => ({ subs: 0, sent: 0 }));
      if (!r.devices && !w.subs) return (await done("skipped", { error: "no app or website push on this phone" }), { skipped: "no app" });
      const ok = r.sent || w.sent;
      await done(ok ? "sent" : "failed", { ...(ok ? {} : { error: "push not accepted" }), ...(r.messages?.length ? { pushIds: r.messages } : {}) });
    } else if (channel === "email") {
      const Organization = require("../../models/Organization");
      const orgDoc = await Organization.findById(org).lean();
      const { unsubscribeUrl } = require("./optout");
      const unsub = (() => {
        try {
          return unsubscribeUrl(org, run.email);
        } catch {
          return "";
        }
      })();
      if (step.emailTemplate) {
        // M6: a designed email, with the order / tracking blocks filled from this run's order, tracked
        const t = await require("../../models/EmailTemplate").findById(step.emailTemplate).lean();
        if (!t) throw new Error("The email design was not found");
        const built = require("./emailTrack").build(t, { org: orgDoc, vars: v, data: { order: o }, unsubscribe: unsub, track: { kind: "j", id: row._id } });
        await JourneySend.updateOne({ _id: row._id }, { $set: { links: built.links } });
        await require("../mailer").sendOrgMail(orgDoc, { to: run.email, subject: built.subject, text: built.text, html: built.html, ...(unsub ? { headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } } : {}) });
      } else {
        const html = `${fill(step.html, v)}${unsub ? `<p style="font-size:12px;color:#888">Don't want these emails? <a href="${unsub}">Unsubscribe</a></p>` : ""}`;
        await require("../mailer").sendOrgMail(orgDoc, { to: run.email, subject: fill(step.subject, v), html });
      }
      await done("sent");
    }
    return { sent: true };
  } catch (e) {
    await done("failed", { error: String(e.message || e).slice(0, 300) });
    return { failed: e.message };
  }
}

async function tagOrder(step, run) {
  const o = await orderOf(run);
  if (!o || !step.tag) return "no order";
  const ShopifyOrder = require("../../models/ShopifyOrder");
  if ((o.tags || []).includes(step.tag)) return "";
  await ShopifyOrder.updateOne({ _id: o._id }, { $addToSet: { tags: step.tag } });
  if (sandbox.on || !o.shopifyId) return "";
  const ShopifyStore = require("../../models/ShopifyStore");
  const store = await ShopifyStore.findOne({ organization: o.organization });
  if (!store?.connected) return "";
  const { gql } = require("../shopify/client");
  const r = await gql(store, `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`, { id: o.shopifyId, tags: [step.tag] });
  return (r.tagsAdd?.userErrors || []).map((x) => x.message).join("; ");
}

/**
 * D (app team, 27 Dec 2026): did an earlier message of this run reach the person? Returns the reason, or "".
 *   WhatsApp / email: sent. Website push: sent. App push: Expo took it AND its receipt didn't come back failed
 *   (DeviceNotRegistered etc.); receipts not read yet are read now. Skipped and failed steps never count.
 */
async function reachedBefore(run, idx) {
  const prior = await JourneySend.find({ run: run._id, step: { $lt: idx }, status: { $in: ["sent", "delivered", "sandbox"] } }).lean();
  for (const s of prior) {
    if (s.channel !== "push" || !(s.pushIds || []).length) return `${s.channel} ${s.status === "sandbox" ? "(test copy)" : "sent"}`;
    const PUSH = require("./push");
    await PUSH.checkReceipts(Date.now(), { ids: s.pushIds }).catch(() => 0);
    const msgs = await require("../../models/PushMessage").find({ _id: { $in: s.pushIds } }, { status: 1 }).lean();
    if (msgs.some((m) => ["sent", "delivered", "sandbox"].includes(m.status))) return msgs.some((m) => m.status === "delivered") ? "app push delivered" : "app push sent";
  }
  return "";
}

/**
 * Do the run's current step. Returns what happened (for tests and the log). The caller holds the claim.
 */
async function step(run, j, now = Date.now()) {
  const steps = j.steps || [];
  const set = (fields) => JourneyRun.updateOne({ _id: run._id }, { $set: { ...fields, lockUntil: null } });
  if (j.status === "archived") return (await set({ state: "stopped", reason: "journey archived", nextAt: null }), "archived");
  if (j.status !== "active") return (await set({ nextAt: new Date(now + 15 * MIN) }), "paused");
  const idx = run.next || 0;
  if (idx >= steps.length) return (await set({ state: "done", nextAt: null }), "done");
  const s = steps[idx];
  const advance = (to = idx + 1, at = now) => set(to >= steps.length ? { state: "done", next: to, nextAt: null, held: 0 } : { next: to, nextAt: new Date(at), held: 0 });
  const log = (entry) => JourneyRun.updateOne({ _id: run._id }, { $push: { sent: { step: idx, at: new Date(now), ...entry } } });
  if (s.type === "wait") return (await advance(idx + 1, now + Math.max(1, Number(s.minutes) || 0) * MIN), "waited");
  if (s.type === "branch") {
    const yes = await branch(s, run);
    const to = (yes ? s.yes : s.no) || 0; // 1-based; 0 = end
    await log({ type: "branch", test: s.test, result: yes });
    return (await advance(to ? to - 1 : steps.length), yes ? "branch yes" : "branch no");
  }
  if (s.type === "tag") {
    const err = await tagOrder(s, run).catch((e) => e.message);
    await log({ type: "tag", tag: s.tag, ...(err ? { error: err } : {}) });
    return (await advance(), "tagged");
  }
  // send steps: "only if not reached", quiet hours, then the frequency cap
  if (s.onlyIfNotReached) {
    const why = await reachedBefore(run, idx);
    if (why) {
      await JourneySend.create({ organization: run.organization, flow: j._id, run: run._id, step: idx, key: `${run._id}:${idx}`, channel: s.type, phone: run.phone || "", transactional: !!j.transactional, status: "skipped", error: `already reached (${why})`, at: new Date(now) }).catch(() => {});
      await log({ type: s.type, status: "skipped", error: `already reached (${why})` });
      return (await advance(), "reached-skip");
    }
  }
  if (!j.transactional && j.quietHours !== false && !quietOk(now)) return (await set({ nextAt: new Date(nextMorning(now)) }), "quiet");
  if (!j.transactional && capKey(run) && !(await capOk(run.organization, capKey(run), now))) {
    if ((run.held || 0) >= MAX_HOLDS) {
      await log({ type: s.type, status: "skipped", error: "frequency cap" });
      return (await advance(), "capped-skip");
    }
    return (await JourneyRun.updateOne({ _id: run._id }, { $set: { nextAt: new Date(nextMorning(now + 12 * HOUR)), lockUntil: null }, $inc: { held: 1 } }), "capped");
  }
  const r = await send(j, s, idx, run, now);
  await log({ type: s.type, template: s.template || s.title || s.subject || "", status: r.already ? "already" : r.sandbox ? "sandbox" : r.skipped ? "skipped" : r.failed ? "failed" : "sent", ...(r.skipped || r.failed ? { error: r.skipped || r.failed } : {}) });
  return (await advance(), r.sandbox ? "sandbox" : r.skipped ? "skipped" : r.failed ? "failed" : r.already ? "already" : "sent");
}

// Every minute: due runs, one claim each.
async function tick(now = Date.now(), { limit = 200 } = {}) {
  const due = await JourneyRun.find({ state: "active", flow: { $exists: true }, nextAt: { $lte: new Date(now) } }).sort({ nextAt: 1 }).limit(limit).lean();
  const flows = new Map();
  let n = 0;
  for (const r of due) {
    if (r.lockUntil && new Date(r.lockUntil).getTime() > now) continue;
    const c = await JourneyRun.updateOne({ _id: r._id, state: "active", next: r.next || 0, $or: [{ lockUntil: null }, { lockUntil: { $exists: false } }, { lockUntil: { $lte: new Date(now) } }] }, { $set: { lockUntil: new Date(now + LOCK) } });
    if (!c.modifiedCount) continue;
    const k = String(r.flow);
    if (!flows.has(k)) flows.set(k, await Journey.findById(r.flow).lean());
    const j = flows.get(k);
    try {
      if (!j) await JourneyRun.updateOne({ _id: r._id }, { $set: { state: "stopped", reason: "journey missing", lockUntil: null } });
      else await step(r, j, now);
      n++;
    } catch (e) {
      console.error(`[journeys] run ${r._id}: ${e.message}`);
      await JourneyRun.updateOne({ _id: r._id }, { $set: { lockUntil: null, nextAt: new Date(now + 10 * MIN) } }).catch(() => {});
    }
  }
  return n;
}

/* ---------- checks before switching a journey on ---------- */
function problems(j) {
  const out = [];
  const EVS = require("./eventStore");
  if (!EVS.ALL_KINDS[j.trigger?.kind]) out.push("Pick what starts the journey");
  if (!(j.steps || []).length) out.push("Add at least one step");
  (j.steps || []).forEach((s, i) => {
    const n = `Step ${i + 1}`;
    if (s.type === "wait" && !(Number(s.minutes) > 0)) out.push(`${n}: how long to wait`);
    if (s.type === "whatsapp" && !s.template) out.push(`${n}: pick an approved WhatsApp template`);
    if (s.type === "push" && !(s.title && s.body)) out.push(`${n}: the notification needs a title and text`);
    if (s.type === "email" && !s.emailTemplate && !(s.subject && s.html)) out.push(`${n}: pick an email design, or write a subject and text`);
    if (s.type === "tag" && !s.tag) out.push(`${n}: the tag to add`);
    if (s.type === "branch") {
      if (!TESTS[s.test]) out.push(`${n}: what to check`);
      for (const to of [s.yes, s.no]) if (to && (to < 1 || to > j.steps.length || to === i + 1)) out.push(`${n}: "go to step" must be another step (1–${j.steps.length}) or 0 to end`);
    }
  });
  return out;
}

// Which Automations order updates are replaced by an active journey (orderUpdates skips them).
async function replacedUpdates(org) {
  return new Set((await activeOf(org)).map((j) => j.replaces).filter(Boolean));
}

module.exports = { APP_SHOP, remindedElsewhere, reachedBefore, SHOP_STOPS, TESTS, ORDER_SCOPED, onEvent, tick, step, problems, activeOf, forget, replacedUpdates, nextMorning, quietOk, capOk };
