/**
 * WhatsApp journeys (Marketing → Journeys): a series of approved templates, each sent a set time after the
 * previous one.
 *   welcome — starts with a buyer's FIRST store order (by phone number).
 *   winback — starts with every store order; a newer order from the same buyer restarts it (so it only reaches
 *             people who haven't ordered again), and stops the old run ("came back").
 * Rules for every step: the buyer has a phone number and hasn't sent STOP; 09:00–21:00 India time if "quiet hours"
 * is on (later steps wait for the morning); orders from the last 2 days only start a journey (so a Shopify re-sync
 * of old orders never does); never Amazon / Flipkart orders; a failed send isn't retried (the run moves on).
 * When a journey is switched on, buyers whose order falls in the last N days can be included: they join at the
 * next step not yet due (steps already due are skipped — the previous system may have sent them).
 */
const MarketingConfig = require("../../models/MarketingConfig");
const MarketingContact = require("../../models/MarketingContact");
const JourneyRun = require("../../models/JourneyRun");
const ShopifyOrder = require("../../models/ShopifyOrder");
const { integrationOf, canWhatsApp } = require("./integration");
const { last10, toWa } = require("./phone");

const MIN = 60000;
const DAY = 86400000;
const KINDS = {
  welcome: { label: "Welcome (first order)", trigger: "A buyer's first store order" },
  winback: { label: "Winback", trigger: "Every store order — a newer order from the same buyer restarts it" },
};
const VARS = {
  customer_name: "Customer first name",
  order_no: "Order number",
  order_total: "Order total (₹)",
  product_name: "Product name (first item, “and N more”)",
  store_name: "Store name",
  days_since: "Days since the order",
};

const inr = (n) => `₹${(Number(n) || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const valueOf = (k, v) => (String(k || "").startsWith("text:") ? String(k).slice(5) : v[k] ?? "");
const istHour = (now) => new Date(now + 330 * MIN).getUTCHours();
const quietOk = (j, now) => j?.quiet === false || (istHour(now) >= 9 && istHour(now) < 21);
const phoneOf = (o) => [o.customer?.phone, o.shippingAddress?.phone, o.billingAddress?.phone].map(last10).find(Boolean) || "";
const storeChannel = (o) => !["amazon", "flipkart"].includes(o.channel || "shopify");
const stepsOf = (j) => (j?.steps || []).filter((s) => s && s.template && Number(s.afterMin) > 0);

function varsOf(o, run, storeName, now = Date.now()) {
  const lines = (o?.lines || []).filter((l) => Number(l.quantity) > 0);
  const first = String(run?.name || o?.customer?.name || o?.shippingAddress?.name || "").trim().split(/\s+/)[0] || "there";
  return {
    customer_name: first,
    order_no: o?.name || run?.orderName || "",
    order_total: inr(o?.total),
    product_name: lines.length ? `${lines[0].title}${lines.length > 1 ? ` and ${lines.length - 1} more` : ""}` : "your order",
    store_name: storeName || "",
    days_since: String(Math.max(0, Math.round((now - new Date(run?.anchorAt || o?.orderDate || now).getTime()) / DAY))),
  };
}

function templateOf(step, v, urlButtonIndex = 0, headerFormat = "") {
  const media = require("./whatsapp").mediaHeader(headerFormat, step.headerMediaUrl);
  return {
    name: step.template,
    language: step.language || "en",
    body: (step.params || []).map((k) => valueOf(k, v)),
    header: media || (step.headerParam ? valueOf(step.headerParam, v) : undefined),
    ...(step.urlButtonParam && valueOf(step.urlButtonParam, v) ? { urlButton: valueOf(step.urlButtonParam, v), urlButtonIndex } : {}),
  };
}

/* ---------- contacts ---------- */

// Build the phone → orders list once from every store order (paged by _id).
async function buildContacts(storeOrg) {
  const map = new Map();
  let lastId = null;
  for (;;) {
    const q = { organization: storeOrg, ...(lastId ? { _id: { $gt: lastId } } : {}) };
    const page = await ShopifyOrder.find(q, { channel: 1, orderDate: 1, cancelledAt: 1, status: 1, "customer.phone": 1, "customer.name": 1, "customer.email": 1, "shippingAddress.phone": 1, "shippingAddress.name": 1, "billingAddress.phone": 1 }).sort({ _id: 1 }).limit(2000).lean();
    if (!page.length) break;
    lastId = page[page.length - 1]._id;
    for (const o of page) {
      if (!storeChannel(o)) continue;
      const p = phoneOf(o);
      if (!p) continue;
      const at = new Date(o.orderDate || 0);
      const c = map.get(p) || { phone: p, orders: 0, firstOrderAt: at, lastOrderAt: at, lastOrder: o._id, name: "", email: "" };
      c.orders += 1;
      if (at < c.firstOrderAt) c.firstOrderAt = at;
      if (at >= c.lastOrderAt) Object.assign(c, { lastOrderAt: at, lastOrder: o._id, name: o.customer?.name || o.shippingAddress?.name || c.name, email: o.customer?.email || c.email });
      map.set(p, c);
    }
    if (page.length < 2000) break;
  }
  const all = [...map.values()];
  for (let i = 0; i < all.length; i += 500) {
    const ops = all.slice(i, i + 500).map((c) => ({ updateOne: { filter: { organization: storeOrg, phone: c.phone }, update: { $set: { ...c, organization: storeOrg } }, upsert: true } }));
    try {
      await MarketingContact.bulkWrite(ops, { ordered: false });
    } catch {
      for (const op of ops) await MarketingContact.updateOne(op.updateOne.filter, op.updateOne.update, { upsert: true }).catch(() => {});
    }
  }
  return map.size;
}

const building = new Map(); // storeOrg → promise (one build at a time)
async function ensureContacts(cfg, storeOrg) {
  if (cfg.contactsBuiltAt) return;
  const k = String(storeOrg);
  if (!building.has(k))
    building.set(
      k,
      (async () => {
        await buildContacts(storeOrg);
        await MarketingConfig.updateOne({ _id: cfg._id }, { $set: { contactsBuiltAt: new Date() } });
      })().finally(() => building.delete(k))
    );
  await building.get(k);
  cfg.contactsBuiltAt = new Date();
}

// A new order: update the buyer's contact; returns { first, phone }.
async function noteOrder(storeOrg, o) {
  const p = phoneOf(o);
  if (!p) return { first: false, phone: "" };
  const at = new Date(o.orderDate || Date.now());
  const c = await MarketingContact.findOne({ organization: storeOrg, phone: p });
  if (!c) {
    await MarketingContact.create({ organization: storeOrg, phone: p, name: o.customer?.name || o.shippingAddress?.name || "", email: o.customer?.email || "", firstOrderAt: at, lastOrderAt: at, lastOrder: o._id, orders: 1 }).catch(() => {});
    return { first: true, phone: p };
  }
  if (String(c.lastOrder) === String(o._id)) return { first: c.orders === 1, phone: p };
  c.orders += 1;
  if (!c.firstOrderAt || at < c.firstOrderAt) c.firstOrderAt = at;
  if (!c.lastOrderAt || at >= c.lastOrderAt) Object.assign(c, { lastOrderAt: at, lastOrder: o._id, name: o.customer?.name || c.name });
  await c.save();
  return { first: false, phone: p };
}

/* ---------- starting runs ---------- */

// Where a run joins, counted from the anchor: the first step not more than `grace` overdue. Buyers included when a
// journey is switched on use no grace: a step already due may have been sent by the previous system.
function placeRun(steps, anchorAt, now, grace = 12 * 3600000) {
  let t = new Date(anchorAt).getTime();
  for (let i = 0; i < steps.length; i++) {
    t += steps[i].afterMin * MIN;
    if (t >= now - grace) return { next: i, nextAt: new Date(Math.max(t, now)) };
  }
  return null;
}

async function startRun(org, kind, j, { phone, name, order, orderName, anchorAt }, now = Date.now(), grace) {
  const steps = stepsOf(j);
  if (!steps.length || !phone) return null;
  if (kind === "winback") {
    for (const r of await JourneyRun.find({ organization: org, journey: "winback", phone, state: "active" }))
      if (new Date(r.anchorAt) < new Date(anchorAt)) {
        r.state = "stopped";
        r.reason = "Ordered again";
        r.cameBack = orderName || "";
        await r.save();
      }
  } else if (await JourneyRun.exists({ organization: org, journey: kind, phone })) return null; // welcome once per buyer
  const place = placeRun(steps, anchorAt, now, grace);
  if (!place) return null;
  return JourneyRun.create({ organization: org, journey: kind, phone, name: name || "", order, orderName: orderName || "", anchorAt, ...place });
}

// Configs with a journey on, whose store is `storeOrg`.
async function configsFor(storeOrg) {
  const { storeOrgFor } = require("./match");
  const out = [];
  for (const c of await MarketingConfig.find({ $or: [{ "journeys.welcome.enabled": true }, { "journeys.winback.enabled": true }] }).lean())
    if (String(await storeOrgFor(c.organization)) === String(storeOrg)) out.push(c);
  return out;
}

async function onOrder(doc, change) {
  if (!change?.isNew || !doc || !storeChannel(doc)) return;
  if (Date.now() - new Date(doc.orderDate || 0).getTime() > 2 * DAY) return; // an old order synced again
  const cfgs = await configsFor(doc.organization);
  if (!cfgs.length) {
    // Journeys off: keep a buyer list that was already built up to date.
    if (await MarketingContact.exists({ organization: doc.organization })) await noteOrder(doc.organization, doc);
    return;
  }
  for (const c of cfgs) await ensureContacts(c, doc.organization);
  const { first, phone } = await noteOrder(doc.organization, doc);
  if (!phone || doc.status === "cancelled") return;
  const who = { phone, name: doc.customer?.name || doc.shippingAddress?.name || "", order: doc._id, orderName: doc.name || "", anchorAt: new Date(doc.orderDate || Date.now()) };
  for (const c of cfgs) {
    const js = c.journeys || {};
    if (js.welcome?.enabled && first) await startRun(c.organization, "welcome", js.welcome, who).catch((e) => console.error(`[journeys] welcome: ${e.message}`));
    if (js.winback?.enabled) await startRun(c.organization, "winback", js.winback, who).catch((e) => console.error(`[journeys] winback: ${e.message}`));
  }
}

// When switched on: include buyers whose (first / last) order is within `days`.
async function includeRecent(org, kind, days, now = Date.now()) {
  const { storeOrgFor } = require("./match");
  const cfg = await MarketingConfig.findOne({ organization: org });
  const j = cfg?.journeys?.[kind];
  if (!j) return 0;
  const storeOrg = await storeOrgFor(org);
  await ensureContacts(cfg, storeOrg);
  const since = new Date(now - days * DAY);
  const field = kind === "welcome" ? "firstOrderAt" : "lastOrderAt";
  const list = await MarketingContact.find({ organization: storeOrg, [field]: { $gte: since } }).lean();
  let n = 0;
  for (const c of list) {
    if (kind === "welcome" && c.orders !== 1) continue;
    const r = await startRun(org, kind, j, { phone: c.phone, name: c.name, order: c.lastOrder, orderName: "", anchorAt: c[field] }, now, 0).catch(() => null);
    if (r) n++;
  }
  return n;
}

// Build the buyer list ahead of the first order (called when a journey is switched on).
async function prepare(org) {
  const { storeOrgFor } = require("./match");
  const cfg = await MarketingConfig.findOne({ organization: org });
  if (cfg) await ensureContacts(cfg, await storeOrgFor(org));
}

/* ---------- sending ---------- */

async function urlButtonIndex(org, name, language) {
  const WaTemplate = require("../../models/WaTemplate");
  const t = await WaTemplate.findOne({ organization: org, name, language }).lean();
  const i = (t?.buttons || []).findIndex((b) => b.type === "URL");
  return i >= 0 ? i : 0;
}

async function sendStep(org, i, run, step, to, storeName, order) {
  const wa = require("./whatsapp");
  const o = order || (run.order ? await ShopifyOrder.findById(run.order, { name: 1, total: 1, lines: 1, customer: 1, shippingAddress: 1, orderDate: 1 }).lean() : null);
  const meta = await wa.templateMeta(org, step.template, step.language || "en");
  if (["IMAGE", "VIDEO", "DOCUMENT"].includes(meta.headerFormat) && !/^https:\/\//.test(step.headerMediaUrl || "")) throw new Error(`This template has a ${meta.headerFormat.toLowerCase()} at the top — paste its https link in “Header ${meta.headerFormat.toLowerCase()} link”`);
  const tpl = templateOf(step, varsOf(o, run, storeName), meta.urlIdx, meta.headerFormat);
  const id = await wa.sendTemplate(i, to, tpl);
  await require("./inbox")
    .recordOutgoing(org, to, { name: run.name || "", text: `${KINDS[run.journey]?.label || run.journey} — ${tpl.name} (${tpl.body.join(" · ")})`, template: { name: tpl.name, language: tpl.language }, externalId: id, auto: "journey" })
    .catch(() => {});
  return { id, preview: tpl.body };
}

async function processRun(org, j, i, run, now, storeName, storeOrg) {
  const steps = stepsOf(j);
  const save = async (fields) => {
    Object.assign(run, fields);
    run.markModified("sent");
    await run.save();
  };
  if (run.next >= steps.length) return save({ state: "done", nextAt: null });
  if (run.journey === "winback") {
    const c = await MarketingContact.findOne({ organization: storeOrg, phone: run.phone }, { lastOrderAt: 1 }).lean();
    if (c?.lastOrderAt && new Date(c.lastOrderAt).getTime() > new Date(run.anchorAt).getTime() + MIN) return save({ state: "stopped", reason: "Ordered again", nextAt: null });
  }
  if (!quietOk(j, now)) return;
  const to = toWa(run.phone);
  if (!to) return save({ state: "stopped", reason: "No phone number", nextAt: null });
  const { isOptedOut } = require("./optout");
  if (await isOptedOut(org, "whatsapp", to)) return save({ state: "stopped", reason: "Opted out (STOP)", nextAt: null });
  const step = steps[run.next];
  const entry = { step: run.next, at: new Date(now), template: step.template };
  try {
    entry.externalId = (await sendStep(org, i, run, step, to, storeName)).id;
    entry.status = "sent";
  } catch (e) {
    entry.status = "failed";
    entry.error = String(e.message || e).slice(0, 300);
  }
  run.sent = [...(run.sent || []), entry];
  const next = run.next + 1;
  return save(next >= steps.length ? { next, state: "done", nextAt: null } : { next, nextAt: new Date(now + steps[next].afterMin * MIN) });
}

let running = false;
async function tick(now = Date.now()) {
  if (running) return;
  running = true;
  try {
    const { storeOrgFor } = require("./match");
    for (const c of await MarketingConfig.find({ $or: [{ "journeys.welcome.enabled": true }, { "journeys.winback.enabled": true }] }).lean()) {
      const org = c.organization;
      const i = await integrationOf(org);
      if (!canWhatsApp(i)) continue;
      const storeOrg = await storeOrgFor(org);
      const { storeNameOf } = require("./abandoned");
      const storeName = await storeNameOf(org);
      const due = await JourneyRun.find({ organization: org, state: "active", nextAt: { $lte: new Date(now) } }).sort({ nextAt: 1 }).limit(300);
      for (const run of due) {
        const j = c.journeys?.[run.journey];
        if (!j?.enabled) continue; // switched off: runs wait
        await processRun(org, j, i, run, now, storeName, storeOrg).catch((e) => console.error(`[journeys] ${run._id}: ${e.message}`));
      }
    }
  } finally {
    running = false;
  }
}

let started = false;
function start() {
  if (started) return;
  started = true;
  require("./orderEvents").bus.on("change", (doc, change) => onOrder(doc, change).catch((e) => console.error(`[journeys] order: ${e.message}`)));
}

module.exports = { prepare, KINDS, VARS, varsOf, templateOf, placeRun, startRun, onOrder, noteOrder, buildContacts, includeRecent, processRun, sendStep, tick, start, stepsOf, phoneOf };
