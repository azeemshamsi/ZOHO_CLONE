/**
 * Marketing (module "marketing"): WhatsApp order-update automations and templates, broadcast campaigns,
 * audiences, auto-reply rules, quick replies, the opt-out list. The order screen reads an order's WhatsApp log
 * here too (store order roles may read it).
 */
const router = require("express").Router();
const Joi = require("joi");
const mongoose = require("mongoose");
const { ah, validate, HttpError } = require("../utils/http");
const { integrationOf, configOf, canWhatsApp } = require("../utils/marketing/integration");
const MarketingConfig = require("../models/MarketingConfig");
const WaTemplate = require("../models/WaTemplate");
const Campaign = require("../models/Campaign");
const CampaignRecipient = require("../models/CampaignRecipient");
const AutoReplyRule = require("../models/AutoReplyRule");
const QuickReply = require("../models/QuickReply");
const OptOut = require("../models/OptOut");
const OrderMessage = require("../models/OrderMessage");
const ShopifyOrder = require("../models/ShopifyOrder");
const audit = require("../utils/audit");
const orderUpdates = require("../utils/marketing/orderUpdates");

// Which permission a request needs.
const moduleOf = (req) => {
  if (req.method === "GET" && /^\/order-log\//.test(req.path)) return ["marketing", "store_orders", "store_shipping", "inbox"];
  if (/^\/order-log\/[^/]+\/resend$/.test(req.path)) return ["marketing", "store_orders"];
  if (req.method === "GET" && /^\/(quick-replies|templates)$/.test(req.path)) return ["marketing", "inbox"];
  if (req.method === "POST" && req.path === "/ai/knowledge") return ["marketing", "inbox"]; // "Save as answer" in the Inbox
  return "marketing";
};

const idOk = (id) => {
  if (!mongoose.isValidObjectId(id)) throw new HttpError(404, "Not found");
  return id;
};

/* ---------- settings ---------- */
router.get(
  "/config",
  ah(async (req, res) => {
    const cfg = await configOf(req.org);
    res.send({ ...cfg.toObject(), events: orderUpdates.EVENTS, vars: orderUpdates.VARS });
  })
);

const evJoi = Joi.object({ enabled: Joi.boolean(), template: Joi.string().allow("").max(512), language: Joi.string().allow("").max(20), params: Joi.array().items(Joi.string().valid(...Object.keys(orderUpdates.VARS))).max(10), headerParam: Joi.string().allow("").valid("", ...Object.keys(orderUpdates.VARS)), urlButtonParam: Joi.string().allow("").valid("", ...Object.keys(orderUpdates.VARS)), headerMediaUrl: Joi.string().allow("").uri({ scheme: ["https"] }).max(1000) });
router.put(
  "/config",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        orderUpdates: Joi.object(Object.fromEntries(Object.keys(orderUpdates.EVENTS).map((e) => [e, evJoi]))),
        shippedOn: Joi.string().valid("booked", "picked"),
        businessHours: Joi.object({ enabled: Joi.boolean(), days: Joi.array().items(Joi.object({ day: Joi.number().integer().min(0).max(6).required(), open: Joi.string().pattern(/^\d{2}:\d{2}$/).required(), close: Joi.string().pattern(/^\d{2}:\d{2}$/).required() })).max(14) }),
        away: Joi.object({ enabled: Joi.boolean(), text: Joi.string().allow("").max(1000), channels: Joi.array().items(Joi.string()) }),
        orderStatusReply: Joi.object({ enabled: Joi.boolean(), channels: Joi.array().items(Joi.string()) }),
        commentDm: Joi.object({ ig: Joi.boolean(), fb: Joi.boolean(), text: Joi.string().trim().min(1).max(300) }),
        ai: Joi.object({ enabled: Joi.boolean(), autoDraft: Joi.boolean(), autoSend: Joi.array().items(Joi.string().valid("whatsapp", "messenger", "instagram", "fb_comment", "ig_comment", "email")), instructions: Joi.string().allow("").max(2000) }),
        stopKeywords: Joi.array().items(Joi.string().trim().max(30)).max(10),
        retention: Joi.object({ messagesDays: Joi.number().integer().min(30).max(3650), mediaDays: Joi.number().integer().min(7).max(3650) }),
        campaignRatePerMinute: Joi.number().integer().min(1).max(1000),
      }),
      req.body
    );
    const cfg = await configOf(req.org);
    for (const [k, v] of Object.entries(d)) {
      if (k === "orderUpdates") for (const [e, x] of Object.entries(v)) cfg.orderUpdates[e] = { ...(cfg.orderUpdates[e]?.toObject?.() || cfg.orderUpdates[e] || {}), ...x };
      else cfg[k] = typeof v === "object" && !Array.isArray(v) ? { ...(cfg[k]?.toObject?.() || cfg[k] || {}), ...v } : v;
    }
    cfg.markModified("orderUpdates");
    await cfg.save();
    await audit.log(req, "marketing_settings_changed", { target: "marketing/config", meta: { fields: Object.keys(d), orderUpdates: Object.entries(cfg.orderUpdates.toObject?.() || cfg.orderUpdates).filter(([, x]) => x?.enabled).map(([e]) => e) } });
    res.send({ ...cfg.toObject(), events: orderUpdates.EVENTS, vars: orderUpdates.VARS });
  })
);

/* ---------- abandoned carts (Cashfree) ---------- */
const AB = () => require("../utils/marketing/abandoned");
const AbandonedCart = require("../models/AbandonedCart");
async function abandonedView(req) {
  const cfg = await configOf(req.org);
  const i = await integrationOf(req.org, { create: true });
  const key = await AB().keyOf(req.org);
  const base = (process.env.PUBLIC_URL || process.env.APP_URL || "https://ordexago.com").replace(/\/+$/, "");
  const a = cfg.abandoned || {};
  return {
    settings: { enabled: !!a.enabled, quiet: a.quiet !== false, steps: [0, 1, 2].map((n) => ({ enabled: false, afterMin: [60, 1440, 2880][n], template: "", language: "en", params: [], headerParam: "", urlButtonParam: "", ...((a.steps || [])[n] || {}) })) },
    webhookUrl: `${base}/api/webhooks/cashfree/${key}`,
    cashfree: { hasSecret: !!i.cashfree?.secret, lastAt: i.cashfree?.lastAt || null, lastError: i.cashfree?.lastError || "" },
    whatsapp: canWhatsApp(i),
    vars: AB().VARS,
  };
}
router.get("/abandoned", ah(async (req, res) => res.send(await abandonedView(req))));
const abVar = Joi.alternatives().try(Joi.string().allow("").valid("", ...Object.keys(require("../utils/marketing/abandoned").VARS)), Joi.string().pattern(/^text:[^\n]{1,60}$/));
router.put(
  "/abandoned",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        enabled: Joi.boolean(),
        quiet: Joi.boolean(),
        steps: Joi.array().items(Joi.object({ enabled: Joi.boolean(), afterMin: Joi.number().integer().min(15).max(4320), template: Joi.string().allow("").max(512), language: Joi.string().allow("").max(20), params: Joi.array().items(abVar).max(10), headerParam: abVar, urlButtonParam: abVar, headerMediaUrl: Joi.string().allow("").uri({ scheme: ["https"] }).max(1000) })).max(3),
        secret: Joi.string().allow("").max(500),
      }),
      req.body
    );
    if (d.secret) {
      const i = await integrationOf(req.org, { create: true });
      i.cashfree = { ...(i.cashfree?.toObject ? i.cashfree.toObject() : i.cashfree || {}), secret: d.secret.trim(), lastError: "" };
      await i.save();
    }
    const cfg = await configOf(req.org);
    const cur = cfg.abandoned || {};
    if (d.enabled) {
      const steps = (d.steps || cur.steps || []).filter((s) => s.enabled && s.template);
      if (!steps.length) throw new HttpError(400, "Choose a template for at least one reminder before switching this on");
      const i = await integrationOf(req.org);
      if (!canWhatsApp(i)) throw new HttpError(400, "Connect WhatsApp in Marketing → Integrations first");
      if (!i.cashfree?.secret) throw new HttpError(400, "Paste the secret key from Cashfree first");
    }
    cfg.abandoned = { ...cur, ...(d.enabled !== undefined ? { enabled: d.enabled } : {}), ...(d.quiet !== undefined ? { quiet: d.quiet } : {}), ...(d.steps ? { steps: d.steps } : {}) };
    cfg.markModified("abandoned");
    await cfg.save();
    await audit.log(req, "abandoned_cart_settings", { target: "marketing/abandoned", meta: { enabled: cfg.abandoned.enabled, steps: (cfg.abandoned.steps || []).filter((s) => s.enabled).map((s) => `${s.template}@${s.afterMin}m`), secretChanged: !!d.secret } });
    res.send(await abandonedView(req));
  })
);
router.get(
  "/abandoned/carts",
  ah(async (req, res) => {
    const q = { organization: req.org };
    if (["waiting", "recovered", "stopped", "done"].includes(req.query.state)) q.state = req.query.state;
    const rows = await AbandonedCart.find(q).sort({ at: -1 }).limit(200).lean();
    const since = new Date(Date.now() - 30 * 86400000);
    const month = await AbandonedCart.find({ organization: req.org, at: { $gte: since } }, { state: 1, sent: 1, total: 1, recoveredTotal: 1 }).lean();
    const reminded = month.filter((c) => (c.sent || []).some((s) => s.status === "sent"));
    const rec = reminded.filter((c) => c.state === "recovered");
    res.send({
      rows: rows.map((c) => ({ ...c, phone: c.phone ? `•••••${c.phone.slice(-5)}` : "" })),
      stats: { carts: month.length, reminded: reminded.length, recovered: rec.length, recoveredValue: rec.reduce((t, c) => t + (Number(c.recoveredTotal) || 0), 0) },
    });
  })
);
router.post(
  "/abandoned/test",
  ah(async (req, res) => {
    const d = validate(Joi.object({ step: Joi.number().integer().min(0).max(2).required(), to: Joi.string().required() }), req.body);
    const cfg = await configOf(req.org);
    const step = (cfg.abandoned?.steps || [])[d.step];
    if (!step?.template) throw new HttpError(400, "Choose a template for this reminder and save first");
    const i = await integrationOf(req.org);
    if (!canWhatsApp(i)) throw new HttpError(400, "Connect WhatsApp first");
    const { toWa } = require("../utils/marketing/phone");
    const to = toWa(d.to);
    if (!to) throw new HttpError(400, "Enter a valid WhatsApp number");
    const latest = (await AbandonedCart.find({ organization: req.org }).sort({ at: -1 }).limit(20).lean()).find((c) => (c.items || []).length);
    const cart = latest || { name: "Asha Rao", items: [{ name: "Sheesham wood coffee table", quantity: 1 }], total: 4999, url: "https://woodentwist.com/cart", coupon: "" };
    try {
      const r = await AB().sendStep(req.org, i, cart, { ...step, idx: d.step }, to, await AB().storeNameOf(req.org));
      res.send({ preview: r.preview, sample: !latest });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);

/* ---------- journeys (welcome, winback) ---------- */
const JR = () => require("../utils/marketing/journeys");
const JourneyRun = require("../models/JourneyRun");
const jVar = Joi.alternatives().try(Joi.string().allow("").valid("", ...Object.keys(require("../utils/marketing/journeys").VARS)), Joi.string().pattern(/^text:[^\n]{1,60}$/));
const KIND = (k) => {
  if (!JR().KINDS[k]) throw new HttpError(404, "Not found");
  return k;
};
async function journeyView(req, kind) {
  const cfg = await configOf(req.org);
  const j = (cfg.journeys || {})[kind] || {};
  const since = new Date(Date.now() - 30 * 86400000);
  const runs = await JourneyRun.find({ organization: req.org, journey: kind }).sort({ createdAt: -1 }).limit(100).lean();
  const month = await JourneyRun.find({ organization: req.org, journey: kind, createdAt: { $gte: since } }, { state: 1, reason: 1, sent: 1 }).lean();
  return {
    kind,
    ...JR().KINDS[kind],
    settings: { enabled: !!j.enabled, quiet: j.quiet !== false, steps: (j.steps || []).map((s) => ({ language: "en", params: [], headerParam: "", urlButtonParam: "", ...s })), ...(kind === "delivered" ? { credit: { enabled: false, type: "fixed", value: 100, max: 0, expiryDays: 30, ...(j.credit || {}) } } : {}) },
    vars: JR().VARS,
    runs: runs.map((r) => ({ ...r, phone: `•••••${String(r.phone).slice(-5)}` })),
    credits: kind === "delivered" ? (await JourneyRun.find({ organization: req.org, journey: kind, createdAt: { $gte: since } }, { credit: 1 }).lean()).reduce((t, r) => (r.credit?.status === "added" ? { n: t.n + 1, amount: t.amount + (Number(r.credit.amount) || 0) } : r.credit?.status === "failed" ? { ...t, failed: t.failed + 1 } : t), { n: 0, amount: 0, failed: 0 }) : undefined,
    stats: { started: month.length, active: month.filter((r) => r.state === "active").length, messaged: month.filter((r) => (r.sent || []).some((s) => s.status === "sent")).length, cameBack: month.filter((r) => r.reason === "Ordered again" && (r.sent || []).some((s) => s.status === "sent")).length },
  };
}
router.get("/journeys/:kind", ah(async (req, res) => res.send(await journeyView(req, KIND(req.params.kind)))));
router.put(
  "/journeys/:kind",
  ah(async (req, res) => {
    const kind = KIND(req.params.kind);
    const d = validate(
      Joi.object({
        enabled: Joi.boolean(),
        quiet: Joi.boolean(),
        steps: Joi.array().items(Joi.object({ afterMin: Joi.number().integer().min(15).max(180 * 1440).required(), template: Joi.string().allow("").max(512), language: Joi.string().allow("").max(20), params: Joi.array().items(jVar).max(10), headerParam: jVar, urlButtonParam: jVar, headerMediaUrl: Joi.string().allow("").uri({ scheme: ["https"] }).max(1000) })).max(8),
        includeDays: Joi.number().integer().min(0).max(120),
        credit: Joi.object({ enabled: Joi.boolean(), type: Joi.string().valid("fixed", "percent"), value: Joi.number().min(0).max(100000), max: Joi.number().min(0).max(100000), expiryDays: Joi.number().integer().min(0).max(3650) }),
      }),
      req.body
    );
    const cfg = await configOf(req.org);
    const all = { ...(cfg.journeys || {}) };
    const cur = all[kind] || {};
    const next = { ...cur, ...(d.enabled !== undefined ? { enabled: d.enabled } : {}), ...(d.quiet !== undefined ? { quiet: d.quiet } : {}), ...(d.steps ? { steps: d.steps } : {}), ...(kind === "delivered" && d.credit ? { credit: { ...(cur.credit || {}), ...d.credit } } : {}) };
    if (next.enabled) {
      if (!JR().stepsOf(next).length && !(kind === "delivered" && next.credit?.enabled)) throw new HttpError(400, "Add at least one step with a template before switching this on");
      if (kind === "delivered" && next.credit?.enabled && !(Number(next.credit.value) > 0)) throw new HttpError(400, "Enter the store credit amount");
      if (!canWhatsApp(await integrationOf(req.org))) throw new HttpError(400, "Connect WhatsApp in Marketing → Integrations first");
    }
    all[kind] = next;
    cfg.journeys = all;
    cfg.markModified("journeys");
    await cfg.save();
    // Buyer list (built once) and recent buyers are added in the background: a big store takes a few minutes.
    const including = !!(next.enabled && !cur.enabled && d.includeDays);
    if (including) JR().includeRecent(req.org, kind, d.includeDays).then((n) => console.log(`[journeys] ${kind}: ${n} recent buyers included`)).catch((e) => console.error(`[journeys] include: ${e.message}`));
    else if (next.enabled) JR().prepare(req.org).catch((e) => console.error(`[journeys] contacts: ${e.message}`));
    await audit.log(req, "journey_settings", { target: `marketing/journeys/${kind}`, meta: { enabled: !!next.enabled, credit: kind === "delivered" ? next.credit : undefined, steps: JR().stepsOf(next).map((s) => `${s.template}+${s.afterMin}m`), includeDays: including ? d.includeDays : 0 } });
    res.send({ ...(await journeyView(req, kind)), including });
  })
);
router.post(
  "/journeys/:kind/test",
  ah(async (req, res) => {
    const kind = KIND(req.params.kind);
    const d = validate(Joi.object({ step: Joi.number().integer().min(0).max(7).required(), to: Joi.string().required(), order: Joi.string().allow("").max(40) }), req.body);
    const cfg = await configOf(req.org);
    const step = JR().stepsOf((cfg.journeys || {})[kind])[d.step];
    if (!step) throw new HttpError(400, "Choose a template for this step and save first");
    const i = await integrationOf(req.org);
    if (!canWhatsApp(i)) throw new HttpError(400, "Connect WhatsApp first");
    const { toWa } = require("../utils/marketing/phone");
    const to = toWa(d.to);
    if (!to) throw new HttpError(400, "Enter a valid WhatsApp number");
    const { storeOrgFor } = require("../utils/marketing/match");
    const storeOrg = await storeOrgFor(req.org);
    const name = String(d.order || "").trim();
    const o = name
      ? await ShopifyOrder.findOne({ organization: storeOrg, name: name.startsWith("#") ? name : `#${name}` }).lean()
      : await ShopifyOrder.findOne({ organization: storeOrg, channel: { $in: ["shopify", "other"] } }).sort({ orderDate: -1 }).lean();
    if (name && !o) throw new HttpError(404, "Order not found");
    const run = { journey: kind, name: o?.customer?.name || "", orderName: o?.name || "", anchorAt: o?.orderDate || new Date() };
    const cr = (cfg.journeys || {}).delivered?.credit;
    if (kind === "delivered" && cr?.enabled) run.credit = { amount: JR().creditAmountOf(cr, o || {}), expiresAt: Number(cr.expiryDays) > 0 ? new Date(Date.now() + cr.expiryDays * 86400000) : null }; // preview only: no credit is added by a test
    try {
      const r = await JR().sendStep(req.org, i, run, step, to, await require("../utils/marketing/abandoned").storeNameOf(req.org), o);
      res.send({ preview: r.preview, order: o?.name || "" });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);

/* ---------- templates ---------- */
router.get("/templates", ah(async (req, res) => res.send((await WaTemplate.find({ organization: req.org }).lean()).sort((a, b) => a.name.localeCompare(b.name)))));
router.post(
  "/templates/sync",
  ah(async (req, res) => {
    const i = await integrationOf(req.org);
    if (!i?.meta?.token || !i.meta.wabaId) throw new HttpError(400, "Add the System User token and WABA ID in Marketing → Integrations first");
    const list = await require("../utils/marketing/whatsapp").listTemplates(i);
    const seen = new Set();
    const failed = [];
    for (const t of list) {
      seen.add(`${t.name}|${t.language}`);
      try {
        const doc = (await WaTemplate.findOne({ organization: req.org, name: t.name, language: t.language })) || new WaTemplate({ organization: req.org, name: t.name, language: t.language });
        Object.assign(doc, t, { syncedAt: new Date() });
        doc.markModified("components");
        doc.markModified("buttons");
        await doc.save();
      } catch (e) {
        console.error("Template sync failed:", t.name, t.language, e.message);
        failed.push(`${t.name} (${t.language}): ${e.message}`);
      }
    }
    for (const t of await WaTemplate.find({ organization: req.org }, { name: 1, language: 1 }).lean()) if (!seen.has(`${t.name}|${t.language}`)) await WaTemplate.deleteOne({ _id: t._id });
    const rows = (await WaTemplate.find({ organization: req.org }).lean()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (failed.length) res.set("X-Sync-Failed", encodeURIComponent(failed.slice(0, 5).join(" | ").slice(0, 900)));
    res.send(rows);
  })
);

/* ---------- order updates: test + per-order log ---------- */
router.post(
  "/automations/test",
  ah(async (req, res) => {
    const d = validate(Joi.object({ event: Joi.string().valid(...Object.keys(orderUpdates.EVENTS)).required(), order: Joi.string().required(), to: Joi.string().required() }), req.body);
    const { storeOrgFor } = require("../utils/marketing/match");
    const storeOrg = await storeOrgFor(req.org);
    const n = Number(String(d.order).replace(/\D/g, ""));
    const o = (n && (await ShopifyOrder.findOne({ organization: storeOrg, orderNumber: n }))) || (await ShopifyOrder.findOne({ organization: storeOrg, name: `#${String(d.order).replace(/^#/, "")}` }));
    if (!o) throw new HttpError(404, "Order not found");
    const cfg = await configOf(req.org);
    const ev = cfg.orderUpdates?.[d.event];
    if (!ev?.template) throw new HttpError(400, "Choose a template for this event first");
    const i = await integrationOf(req.org);
    if (!canWhatsApp(i)) throw new HttpError(400, "WhatsApp isn't connected (Marketing → Integrations)");
    const to = require("../utils/marketing/phone").toWa(d.to);
    if (!to) throw new HttpError(400, "Enter a WhatsApp number");
    await require("../utils/marketing/trackPage").codeOf(o).catch(() => {});
    const v = orderUpdates.varsOf(o, (await require("../models/Organization").findById(req.org, { name: 1 }).lean())?.name || "");
    const waU = require("../utils/marketing/whatsapp");
    const meta = await waU.templateMeta(req.org, ev.template, ev.language || "en");
    if (["IMAGE", "VIDEO", "DOCUMENT"].includes(meta.headerFormat) && !/^https:\/\//.test(ev.headerMediaUrl || "")) throw new HttpError(400, `This template has a ${meta.headerFormat.toLowerCase()} at the top — paste its https link in “Header ${meta.headerFormat.toLowerCase()} link” and save`);
    const tpl = { name: ev.template, language: ev.language || "en", body: (ev.params || []).map((k) => v[k] ?? ""), header: waU.mediaHeader(meta.headerFormat, ev.headerMediaUrl) || (ev.headerParam ? v[ev.headerParam] : undefined) };
    if (d.event === "cod_confirmation") tpl.quickReplies = [`COD_CONFIRM:${o._id}`, `COD_CANCEL:${o._id}`];
    if (ev.urlButtonParam && v[ev.urlButtonParam]) {
      tpl.urlButton = v[ev.urlButtonParam];
      tpl.urlButtonIndex = meta.urlIdx;
    }
    try {
      const id = await require("../utils/marketing/whatsapp").sendTemplate(i, to, tpl);
      await audit.log(req, "order_update_test_sent", { target: `order:${o.name}`, meta: { event: d.event, template: ev.template } });
      res.send({ ok: true, id, preview: tpl.body });
    } catch (e) {
      throw new HttpError(502, e.message);
    }
  })
);

async function orderInScope(req, id) {
  idOk(id);
  const { storeOrgFor } = require("../utils/marketing/match");
  const o = await ShopifyOrder.findOne({ _id: id, organization: await storeOrgFor(req.org) });
  if (!o) throw new HttpError(404, "Order not found");
  return o;
}
router.get(
  "/order-log/:orderId",
  ah(async (req, res) => {
    const o = await orderInScope(req, req.params.orderId);
    const rows = (await OrderMessage.find({ order: o._id }).lean()).sort((a, b) => new Date(b.at) - new Date(a.at));
    res.send({ rows, codConfirm: o.codConfirm || null, events: orderUpdates.EVENTS });
  })
);
router.post(
  "/order-log/:orderId/resend",
  ah(async (req, res) => {
    const d = validate(Joi.object({ event: Joi.string().valid(...Object.keys(orderUpdates.EVENTS)).required() }), req.body);
    const o = await orderInScope(req, req.params.orderId);
    const r = await orderUpdates.dispatch(o, d.event, { force: true });
    await audit.log(req, "order_update_resent", { target: `order:${o.name}`, meta: { event: d.event, result: r.sent ? "sent" : r.failed ? "failed" : r.skipped } });
    if (r.failed) throw new HttpError(502, r.failed);
    if (r.skipped) throw new HttpError(400, `Not sent: ${r.skipped}`);
    res.send(r);
  })
);

/* ---------- audiences + campaigns ---------- */
const audienceJoi = Joi.object({
  source: Joi.string().valid("orders", "customers", "both").default("orders"),
  lastDays: Joi.number().integer().min(0).allow(null),
  notSinceDays: Joi.number().integer().min(0).allow(null),
  states: Joi.array().items(Joi.string()).max(40),
  cities: Joi.array().items(Joi.string()).max(100),
  skus: Joi.array().items(Joi.string()).max(200),
  products: Joi.array().items(Joi.string()).max(50),
  payment: Joi.string().valid("", "cod", "prepaid"),
  minOrders: Joi.number().min(0).allow(null),
  maxOrders: Joi.number().min(0).allow(null),
  minSpend: Joi.number().min(0).allow(null),
  maxSpend: Joi.number().min(0).allow(null),
  tags: Joi.array().items(Joi.string()).max(30),
  consent: Joi.string().valid("subscribed", "any").default("subscribed"),
});

const mask = (s) => (/@/.test(s) ? s.replace(/^(.).*?(.)@/, "$1•••$2@") : String(s).replace(/^(\d+)(\d{4})$/, (m, a, b) => `${a.slice(0, 2)}${"•".repeat(Math.max(0, a.length - 2))}${b}`));
router.post(
  "/audience/preview",
  ah(async (req, res) => {
    const d = validate(Joi.object({ channel: Joi.string().valid("whatsapp", "email").required(), audience: audienceJoi.default({}) }), req.body);
    const a = await require("../utils/marketing/audience").build(req.org, d.channel, d.audience);
    res.send({ count: a.count, excluded: a.excluded, consentRecords: a.consentRecords, matchedBeforeConsent: a.matchedBeforeConsent, sample: a.contacts.slice(0, 8).map((c) => ({ name: c.name, to: mask(c.to), orders: c.vars.orders, spend: c.vars.spend })) });
  })
);

const campaignJoi = Joi.object({
  name: Joi.string().trim().max(120).required(),
  channel: Joi.string().valid("whatsapp", "email").required(),
  audience: audienceJoi.default({}),
  whatsapp: Joi.object({ template: Joi.string().allow(""), language: Joi.string().allow(""), params: Joi.array().items(Joi.string().allow("")).max(10), headerParam: Joi.string().allow(""), headerMediaUrl: Joi.string().allow("").uri({ scheme: ["https"] }), headerFormat: Joi.string().allow("").valid("", "TEXT", "IMAGE", "VIDEO", "DOCUMENT") }),
  email: Joi.object({ subject: Joi.string().allow("").max(200), body: Joi.string().allow("").max(20000) }),
  ratePerMinute: Joi.number().integer().min(1).max(1000),
});

router.get(
  "/campaigns",
  ah(async (req, res) => res.send((await Campaign.find({ organization: req.org }).lean()).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))))
);
router.post(
  "/campaigns",
  ah(async (req, res) => {
    const d = validate(campaignJoi, req.body);
    const cfg = await configOf(req.org);
    const c = await Campaign.create({ ...d, organization: req.org, ratePerMinute: d.ratePerMinute || cfg.campaignRatePerMinute || 60, createdBy: req.user._id, createdByName: req.user.name });
    res.status(201).send(c);
  })
);
const campaignOf = async (req) => {
  const c = await Campaign.findOne({ _id: idOk(req.params.id), organization: req.org });
  if (!c) throw new HttpError(404, "Campaign not found");
  return c;
};
router.get(
  "/campaigns/:id",
  ah(async (req, res) => {
    const c = await campaignOf(req);
    const rs = await CampaignRecipient.find({ campaign: c._id }).lean();
    const status = String(req.query.status || "");
    const rows = rs.filter((r) => !status || r.status === status).sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt)).slice(0, 500).map((r) => ({ _id: r._id, to: mask(r.to), name: r.name, status: r.status, error: r.error, sentAt: r.sentAt, attempts: r.attempts }));
    res.send({ campaign: c, recipients: rows });
  })
);
router.put(
  "/campaigns/:id",
  ah(async (req, res) => {
    const c = await campaignOf(req);
    if (!["draft", "scheduled"].includes(c.status)) throw new HttpError(400, "Only drafts and scheduled campaigns can be changed");
    const d = validate(campaignJoi, req.body);
    Object.assign(c, d);
    await c.save();
    res.send(c);
  })
);
router.delete(
  "/campaigns/:id",
  ah(async (req, res) => {
    const c = await campaignOf(req);
    if (["running"].includes(c.status)) throw new HttpError(400, "Pause or cancel the campaign first");
    await CampaignRecipient.deleteMany({ campaign: c._id });
    await Campaign.deleteOne({ _id: c._id });
    res.send({ ok: true });
  })
);

function checkReady(c) {
  if (c.channel === "whatsapp" && !c.whatsapp?.template) throw new HttpError(400, "Choose a WhatsApp template");
  if (c.channel === "email" && (!c.email?.subject || !c.email?.body)) throw new HttpError(400, "Write the subject and the message");
}
async function checkTemplate(c) {
  if (c.channel !== "whatsapp") return;
  const t = await WaTemplate.findOne({ organization: c.organization, name: c.whatsapp.template, language: c.whatsapp.language || "en" }).lean();
  if (!t) throw new HttpError(400, "That template isn't synced — press “Sync templates” on Marketing → Automations");
  if (t.status !== "APPROVED") throw new HttpError(400, `The template is ${t.status}, not approved`);
  if (t.category !== "MARKETING") throw new HttpError(400, "Broadcasts need a template of the MARKETING category (WhatsApp's rules)");
}

router.post(
  "/campaigns/:id/test",
  ah(async (req, res) => {
    const d = validate(Joi.object({ to: Joi.string().required() }), req.body);
    const c = await campaignOf(req);
    checkReady(c);
    await checkTemplate(c);
    try {
      await require("../utils/marketing/campaigns").testSend(c, d.to, req.user);
    } catch (e) {
      throw new HttpError(e.status && e.status < 500 ? e.status : 502, e.message);
    }
    await audit.log(req, "campaign_test_sent", { target: `campaign:${c._id}`, meta: { channel: c.channel, name: c.name } });
    res.send({ ok: true });
  })
);

router.post(
  "/campaigns/:id/launch",
  ah(async (req, res) => {
    const d = validate(Joi.object({ at: Joi.date().allow(null, "") }), req.body);
    const c = await campaignOf(req);
    if (!["draft", "scheduled"].includes(c.status)) throw new HttpError(400, "This campaign was already sent");
    checkReady(c);
    await checkTemplate(c);
    if (c.channel === "email" && !require("../utils/mailer").canEmail(await require("../models/Organization").findById(req.org))) throw new HttpError(400, "Email isn't set up (Settings → Email)");
    if (c.channel === "whatsapp" && !canWhatsApp(await integrationOf(req.org))) throw new HttpError(400, "WhatsApp isn't connected (Marketing → Integrations)");
    const { build } = require("../utils/marketing/audience");
    const a = await build(req.org, c.channel, c.audience || {});
    if (!a.count) throw new HttpError(400, "Nobody matches this audience (after consent and opt-outs)");
    c.status = "scheduled";
    c.scheduledAt = d.at ? new Date(d.at) : new Date();
    c.error = "";
    await c.save();
    await audit.log(req, "campaign_launched", { target: `campaign:${c._id}`, meta: { name: c.name, channel: c.channel, recipients: a.count, scheduledAt: c.scheduledAt, template: c.whatsapp?.template || "" } });
    res.send(c);
  })
);
for (const [action, from, to] of [["pause", ["running", "scheduled"], "paused"], ["resume", ["paused"], "running"], ["cancel", ["running", "scheduled", "paused"], "cancelled"]]) {
  router.post(
    `/campaigns/:id/${action}`,
    ah(async (req, res) => {
      const c = await campaignOf(req);
      if (!from.includes(c.status)) throw new HttpError(400, `Can't ${action} a ${c.status} campaign`);
      c.status = action === "resume" && !(await CampaignRecipient.exists({ campaign: c._id })) ? "scheduled" : to;
      if (action === "cancel") {
        c.finishedAt = new Date();
        const q = await CampaignRecipient.find({ campaign: c._id, status: "queued" }, { _id: 1 }).lean();
        for (const r of q) await CampaignRecipient.updateOne({ _id: r._id }, { $set: { status: "skipped", error: "Campaign cancelled" } });
        await require("../utils/marketing/campaigns").bumpTotals(c._id);
      }
      await c.save();
      await audit.log(req, `campaign_${action}`, { target: `campaign:${c._id}`, meta: { name: c.name } });
      res.send(c);
    })
  );
}
router.post(
  "/campaigns/:id/duplicate",
  ah(async (req, res) => {
    const c = await campaignOf(req);
    const x = await Campaign.create({ organization: req.org, name: `${c.name} (copy)`, channel: c.channel, audience: c.audience, whatsapp: c.whatsapp, email: c.email, ratePerMinute: c.ratePerMinute, createdBy: req.user._id, createdByName: req.user.name });
    res.status(201).send(x);
  })
);

/* ---------- auto-reply rules ---------- */
const ruleJoi = Joi.object({ name: Joi.string().trim().max(120).required(), active: Joi.boolean().default(true), channels: Joi.array().items(Joi.string().valid("whatsapp", "messenger", "instagram", "fb_comment", "ig_comment")).default([]), match: Joi.string().valid("contains", "exact").default("contains"), keywords: Joi.array().items(Joi.string().trim().max(80)).min(1).max(50).required(), hours: Joi.string().valid("any", "open", "closed").default("any"), reply: Joi.object({ kind: Joi.string().valid("text", "template").default("text"), text: Joi.string().allow("").max(2000), template: Joi.string().allow(""), language: Joi.string().allow("") }).required(), position: Joi.number().integer().default(0) });
router.get("/rules", ah(async (req, res) => res.send((await AutoReplyRule.find({ organization: req.org }).lean()).sort((a, b) => (a.position || 0) - (b.position || 0)))));
router.post("/rules", ah(async (req, res) => res.status(201).send(await AutoReplyRule.create({ ...validate(ruleJoi, req.body), organization: req.org }))));
router.put(
  "/rules/:id",
  ah(async (req, res) => {
    const r = await AutoReplyRule.findOne({ _id: idOk(req.params.id), organization: req.org });
    if (!r) throw new HttpError(404, "Rule not found");
    Object.assign(r, validate(ruleJoi, req.body));
    await r.save();
    res.send(r);
  })
);
router.delete(
  "/rules/:id",
  ah(async (req, res) => {
    await AutoReplyRule.deleteOne({ _id: idOk(req.params.id), organization: req.org });
    res.send({ ok: true });
  })
);

/* ---------- quick replies ---------- */
const qrJoi = Joi.object({ title: Joi.string().trim().max(80).required(), shortcut: Joi.string().allow("").trim().max(30), text: Joi.string().max(4000).required() });
router.get("/quick-replies", ah(async (req, res) => res.send((await QuickReply.find({ organization: req.org }).lean()).sort((a, b) => a.title.localeCompare(b.title)))));
router.post("/quick-replies", ah(async (req, res) => res.status(201).send(await QuickReply.create({ ...validate(qrJoi, req.body), organization: req.org }))));
router.put(
  "/quick-replies/:id",
  ah(async (req, res) => {
    const q = await QuickReply.findOne({ _id: idOk(req.params.id), organization: req.org });
    if (!q) throw new HttpError(404, "Not found");
    Object.assign(q, validate(qrJoi, req.body));
    await q.save();
    res.send(q);
  })
);
router.delete(
  "/quick-replies/:id",
  ah(async (req, res) => {
    await QuickReply.deleteOne({ _id: idOk(req.params.id), organization: req.org });
    res.send({ ok: true });
  })
);

/* ---------- opt-outs ---------- */
router.get(
  "/optouts",
  ah(async (req, res) => {
    const q = String(req.query.q || "").toLowerCase().replace(/\s/g, "");
    const all = (await OptOut.find({ organization: req.org }).lean()).filter((x) => !q || x.value.includes(q.replace(/^\+/, "").slice(-10))).sort((a, b) => new Date(b.at) - new Date(a.at));
    res.send({ items: all.slice(0, 500), total: all.length });
  })
);
router.post(
  "/optouts",
  ah(async (req, res) => {
    const d = validate(Joi.object({ channel: Joi.string().valid("whatsapp", "email").required(), value: Joi.string().required(), note: Joi.string().allow("").max(200) }), req.body);
    const r = await require("../utils/marketing/optout").optOut(req.org, d.channel, d.value, "staff", d.note || "");
    if (!r) throw new HttpError(400, d.channel === "whatsapp" ? "Enter a valid phone number" : "Enter a valid email address");
    await audit.log(req, "optout_added", { target: "marketing/optouts", meta: { channel: d.channel } });
    res.status(201).send(r);
  })
);
router.delete(
  "/optouts/:id",
  ah(async (req, res) => {
    await OptOut.deleteOne({ _id: idOk(req.params.id), organization: req.org });
    await audit.log(req, "optout_removed", { target: "marketing/optouts" });
    res.send({ ok: true });
  })
);

router.post(
  "/consent/sync",
  ah(async (req, res) => {
    const ShopifyStore = require("../models/ShopifyStore");
    const { storeOrgFor } = require("../utils/marketing/match");
    const s = await ShopifyStore.findOne({ organization: await storeOrgFor(req.org), connected: true });
    if (!s) throw new HttpError(400, "Connect the Shopify store first");
    try {
      res.send({ synced: await require("../utils/marketing/audience").syncConsent(s) });
    } catch (e) {
      throw new HttpError(502, `Shopify: ${e.message}. The app needs the read_customers scope.`);
    }
  })
);

/* ---------- AI training: knowledge base, suggestions, learning ---------- */
const AiKnowledge = require("../models/AiKnowledge");
const AiExample = require("../models/AiExample");
const LEARN = () => require("../utils/marketing/aiLearn");
const kbJoi = Joi.object({ question: Joi.string().trim().min(2).max(500).required(), answer: Joi.string().trim().min(1).max(2000).required(), keywords: Joi.array().items(Joi.string().trim().max(40)).max(20).default([]), conversation: Joi.string().allow("") });
const kbOf = async (req) => {
  const k = await AiKnowledge.findOne({ _id: idOk(req.params.id), organization: req.org });
  if (!k) throw new HttpError(404, "Answer not found");
  return k;
};

router.get(
  "/ai/summary",
  ah(async (req, res) => {
    const cfg = await configOf(req.org);
    const org = await require("../models/Organization").findById(req.org);
    const ai = require("../utils/marketing/ai");
    const count = async (status) => (await AiKnowledge.find({ organization: req.org, status }, { _id: 1 }).lean()).length;
    res.send({
      settings: { handover: cfg.ai?.handover !== false, handoverWords: cfg.ai?.handoverWords?.length ? cfg.ai.handoverWords : LEARN().HANDOVER_WORDS, handoverTo: cfg.ai?.handoverTo || "", learn: cfg.ai?.learn || "suggest", useProducts: cfg.ai?.useProducts !== false, lastMinedAt: cfg.ai?.lastMinedAt || null, backfillAt: cfg.ai?.backfillAt || null },
      counts: { active: await count("active"), suggested: await count("suggested"), archived: await count("archived"), examples: (await AiExample.find({ organization: req.org }, { _id: 1 }).lean()).length },
      providers: ai.providersOf(org).map(([p]) => p),
    });
  })
);

router.put(
  "/ai/settings",
  ah(async (req, res) => {
    const d = validate(Joi.object({ handover: Joi.boolean(), handoverWords: Joi.array().items(Joi.string().trim().max(40)).max(60), handoverTo: Joi.string().allow(""), learn: Joi.string().valid("off", "suggest", "auto"), useProducts: Joi.boolean() }), req.body);
    if (d.handoverTo && !mongoose.isValidObjectId(d.handoverTo)) throw new HttpError(400, "Pick a user");
    const cfg = await configOf(req.org);
    const ai = { ...(cfg.ai?.toObject?.() || cfg.ai || {}), ...d };
    if (d.handoverTo === "") delete ai.handoverTo;
    cfg.ai = ai;
    await cfg.save();
    await audit.log(req, "ai_settings_changed", { target: "marketing/ai", meta: { fields: Object.keys(d) } });
    res.send({ ok: true });
  })
);

router.get(
  "/ai/knowledge",
  ah(async (req, res) => {
    const status = ["active", "suggested", "archived"].includes(req.query.status) ? req.query.status : "active";
    res.send(await AiKnowledge.find({ organization: req.org, status }).sort({ updatedAt: -1 }).limit(1000).lean());
  })
);

router.post(
  "/ai/knowledge",
  ah(async (req, res) => {
    const d = validate(kbJoi, req.body);
    const k = await AiKnowledge.create({ organization: req.org, question: d.question, answer: d.answer, keywords: d.keywords, source: d.conversation ? "saved" : "manual", status: "active", conversation: d.conversation && mongoose.isValidObjectId(d.conversation) ? d.conversation : undefined, createdBy: req.user._id, createdByName: req.user.name || "" });
    LEARN().forget(req.org);
    await audit.log(req, "ai_answer_added", { target: `ai_knowledge:${k._id}` });
    res.status(201).send(k);
  })
);

router.put(
  "/ai/knowledge/:id",
  ah(async (req, res) => {
    const d = validate(kbJoi.keys({ conversation: Joi.any().strip() }), req.body);
    const k = await kbOf(req);
    Object.assign(k, { question: d.question, answer: d.answer, keywords: d.keywords });
    await k.save();
    LEARN().forget(req.org);
    res.send(k);
  })
);

// approve (suggested → active), archive (never deleted), restore (archived → active)
router.post(
  "/ai/knowledge/:id/:action(approve|archive|restore)",
  ah(async (req, res) => {
    const k = await kbOf(req);
    k.status = req.params.action === "archive" ? "archived" : "active";
    await k.save();
    LEARN().forget(req.org);
    await audit.log(req, `ai_answer_${req.params.action}d`, { target: `ai_knowledge:${k._id}` });
    res.send(k);
  })
);

// Read past staff replies once (runs in the background; the page shows the count when it's done).
router.post(
  "/ai/learn-past",
  ah(async (req, res) => {
    const cfg = await configOf(req.org);
    if (cfg.ai?.backfillAt && Date.now() - new Date(cfg.ai.backfillAt).getTime() < 10 * 60000) throw new HttpError(409, "Already reading past chats — check back in a few minutes");
    await MarketingConfig.updateOne({ _id: cfg._id }, { $set: { "ai.backfillAt": new Date() } });
    const org = req.org;
    setImmediate(() => LEARN().backfill(org).then((n) => console.log(`[ai learn] ${org}: ${n} past replies added`)).catch((e) => console.error(`[ai learn] backfill ${org}: ${e.message}`)));
    res.send({ started: true });
  })
);

// Ask the AI to suggest answers from recent team replies now (instead of waiting for the daily run).
router.post(
  "/ai/learn-now",
  ah(async (req, res) => {
    try {
      res.send(await LEARN().mine(req.org, { force: true }));
    } catch (e) {
      throw new HttpError(502, e.message);
    }
  })
);

// Try a customer question: the reply the AI would give, and what it used.
router.post(
  "/ai/try",
  ah(async (req, res) => {
    const d = validate(Joi.object({ question: Joi.string().trim().min(1).max(1000).required() }), req.body);
    const Organization = require("../models/Organization");
    const ai = require("../utils/marketing/ai");
    const learn = LEARN();
    const orgDoc = await Organization.findById(req.org);
    if (!ai.hasAi(orgDoc)) throw new HttpError(400, "Add a Google Gemini or Groq API key in Settings → Integrations first");
    const cfg = await configOf(req.org);
    const word = cfg.ai?.handover !== false ? learn.needsHuman(d.question, cfg.ai?.handoverWords?.length ? cfg.ai.handoverWords : learn.HANDOVER_WORDS) : "";
    if (word) return res.send({ handover: `the customer wrote “${word}”`, text: "", knowledge: [], examples: [], products: [] });
    const [knowledge, examples, products] = await Promise.all([learn.findKnowledge(req.org, d.question), learn.findExamples(req.org, d.question), cfg.ai?.useProducts === false ? [] : learn.findProducts(req.org, d.question).catch(() => [])]);
    let raw;
    try {
      raw = await ai.generate(orgDoc, ai.buildPrompt({ orgName: orgDoc.name, channel: "whatsapp", contactName: "", messages: [{ direction: "in", text: d.question }], orders: [], instructions: cfg.ai?.instructions, knowledge, examples, products, handover: cfg.ai?.handover !== false }));
    } catch (e) {
      throw new HttpError(502, e.message);
    }
    res.send({ ...ai.parseReply(raw), knowledge: knowledge.map((k) => ({ _id: k._id, question: k.question })), examples: examples.map((e) => ({ question: e.question, answer: e.answer })), products: products.map((p) => p.title) });
  })
);

module.exports = router;
module.exports.moduleOf = moduleOf;
