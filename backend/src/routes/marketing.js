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
// Archived templates only with ?all=1 (Marketing → Templates); every picker gets the current ones.
router.get("/templates", ah(async (req, res) => res.send((await WaTemplate.find({ organization: req.org }).lean()).filter((t) => req.query.all === "1" || !t.archived).sort((a, b) => a.name.localeCompare(b.name)))));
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
        if (doc.status === "REMOVED") doc.archived = false; // back on Meta
        Object.assign(doc, t, { syncedAt: new Date() });
        doc.markModified("components");
        doc.markModified("buttons");
        await doc.save();
      } catch (e) {
        console.error("Template sync failed:", t.name, t.language, e.message);
        failed.push(`${t.name} (${t.language}): ${e.message}`);
      }
    }
    // Gone from Meta: kept, archived (never deleted). OrdexaGo drafts that never reached Meta stay as they are.
    for (const t of await WaTemplate.find({ organization: req.org }, { name: 1, language: 1, status: 1, externalId: 1 }).lean())
      if (!seen.has(`${t.name}|${t.language}`) && t.externalId && t.status !== "REMOVED") await WaTemplate.updateOne({ _id: t._id }, { $set: { status: "REMOVED", archived: true, archivedAt: new Date() } });
    const rows = (await WaTemplate.find({ organization: req.org, archived: { $ne: true } }).lean()).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    if (failed.length) res.set("X-Sync-Failed", encodeURIComponent(failed.slice(0, 5).join(" | ").slice(0, 900)));
    res.send(rows);
  })
);

/* ---------- templates made in OrdexaGo (M1) ---------- */
const TPL = require("../utils/marketing/templates");
const tplJoi = Joi.object({
  name: Joi.string().trim().allow("").max(512).required(), // an empty name is reported by the rule check
  language: Joi.string().trim().max(10).default("en"),
  category: Joi.string().valid("MARKETING", "UTILITY").required(),
  header: Joi.object({ format: Joi.string().valid(...TPL.FORMATS).default("NONE"), text: Joi.string().allow("").max(200), sample: Joi.string().allow("").max(200), mediaUrl: Joi.string().allow("").max(1000) }).default({ format: "NONE" }),
  body: Joi.string().allow("").max(2000).required(),
  samples: Joi.array().items(Joi.string().allow("").max(500)).max(20).default([]),
  footer: Joi.string().allow("").max(200).default(""),
  buttons: Joi.array().items(Joi.object({ type: Joi.string().required(), text: Joi.string().allow("").max(100), url: Joi.string().allow("").max(2000), sample: Joi.string().allow("").max(500), phone: Joi.string().allow("").max(20), example: Joi.string().allow("").max(50) })).max(12).default([]),
});
const tplFail = (e) => {
  throw new HttpError(e.status && e.status < 500 ? 400 : 502, e.message);
};
// Check a template against Meta's rules without sending it.
router.post(
  "/templates/check",
  ah(async (req, res) => {
    const f = validate(tplJoi, req.body);
    res.send({ problems: TPL.problems(f), components: TPL.components(f, "<sample upload>") });
  })
);
router.post(
  "/templates",
  ah(async (req, res) => {
    const f = validate(tplJoi, req.body);
    const bad = TPL.problems(f);
    if (bad.length) throw new HttpError(400, bad.join(" · "));
    if (await WaTemplate.exists({ organization: req.org, name: f.name, language: f.language })) throw new HttpError(409, `A template “${f.name}” in ${f.language} already exists — pick another name or edit that one`);
    const i = await integrationOf(req.org);
    const out = await TPL.submit(i, f).catch(tplFail);
    const doc = await WaTemplate.create({ organization: req.org, name: f.name, language: f.language, category: f.category, ...out, submittedAt: new Date(), submittedBy: req.user?.name || "", syncedAt: new Date() });
    await audit.log(req, "wa_template_created", { target: `marketing/templates/${doc._id}`, meta: { name: f.name, language: f.language, category: f.category, status: doc.status } });
    res.status(201).send(doc);
  })
);
router.put(
  "/templates/:id",
  ah(async (req, res) => {
    const doc = await WaTemplate.findOne({ _id: idOk(req.params.id), organization: req.org });
    if (!doc) throw new HttpError(404, "Template not found");
    const f = validate(tplJoi, { ...req.body, name: doc.name, language: doc.language });
    const bad = TPL.problems(f);
    if (bad.length) throw new HttpError(400, bad.join(" · "));
    if (doc.status === "PENDING") throw new HttpError(409, "Meta is still reviewing this template — wait for approved / rejected before editing");
    if (doc.status === "APPROVED" && f.category !== doc.category) throw new HttpError(400, "An approved template's category can't be changed — make a new template instead");
    const i = await integrationOf(req.org);
    const out = await TPL.submit(i, f, doc).catch(tplFail);
    Object.assign(doc, out, { category: doc.status === "APPROVED" ? doc.category : f.category, submittedAt: new Date(), submittedBy: req.user?.name || "" });
    for (const k of ["components", "buttons", "draft"]) doc.markModified(k);
    await doc.save();
    await audit.log(req, "wa_template_edited", { target: `marketing/templates/${doc._id}`, meta: { name: doc.name, language: doc.language, status: doc.status } });
    res.send(doc);
  })
);
// Archive / bring back (OrdexaGo only — nothing is deleted on Meta).
router.patch(
  "/templates/:id/archive",
  ah(async (req, res) => {
    const d = validate(Joi.object({ archived: Joi.boolean().required() }), req.body);
    const doc = await WaTemplate.findOneAndUpdate({ _id: idOk(req.params.id), organization: req.org }, { $set: { archived: d.archived, archivedAt: d.archived ? new Date() : null } }, { returnDocument: "after" });
    if (!doc) throw new HttpError(404, "Template not found");
    await audit.log(req, d.archived ? "wa_template_archived" : "wa_template_restored", { target: `marketing/templates/${doc._id}`, meta: { name: doc.name } });
    res.send(doc);
  })
);
// Send an approved template to a staff phone with sample values.
router.post(
  "/templates/:id/test",
  ah(async (req, res) => {
    const d = validate(Joi.object({ to: Joi.string().trim().required(), body: Joi.array().items(Joi.string().allow("").max(500)).max(20).default([]), header: Joi.string().allow("").max(1000), urlButton: Joi.string().allow("").max(500) }), req.body);
    const doc = await WaTemplate.findOne({ _id: idOk(req.params.id), organization: req.org }).lean();
    if (!doc) throw new HttpError(404, "Template not found");
    if (doc.status !== "APPROVED") throw new HttpError(400, `Only approved templates can be sent (this one is ${String(doc.status || "not synced").toLowerCase()})`);
    const { toWa } = require("../utils/marketing/phone");
    const to = toWa(d.to);
    if (!to) throw new HttpError(400, "Enter a valid WhatsApp number");
    if (require("../config/sandbox").on) throw new HttpError(400, "Test copy: WhatsApp messages are never sent from here");
    const i = await integrationOf(req.org);
    if (!canWhatsApp(i)) throw new HttpError(400, "Connect WhatsApp in Marketing → Integrations first");
    const W = require("../utils/marketing/whatsapp");
    const header = doc.headerFormat && doc.headerFormat !== "TEXT" ? W.mediaHeader(doc.headerFormat, d.header) : d.header || undefined;
    const urlIdx = (doc.buttons || []).findIndex((b) => b.type === "URL");
    try {
      const id = await W.sendTemplate(i, to, { name: doc.name, language: doc.language, body: d.body.slice(0, doc.bodyParams || 0), header, ...(d.urlButton ? { urlButton: d.urlButton, urlButtonIndex: Math.max(0, urlIdx) } : {}) });
      await audit.log(req, "wa_template_test", { target: `marketing/templates/${doc._id}`, meta: { name: doc.name } });
      res.send({ ok: true, messageId: id });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);

/* ---------- contacts, consent and events (M1) ---------- */
router.get(
  "/contacts",
  ah(async (req, res) => {
    const { storeOrgFor } = require("../utils/marketing/match");
    const org = await storeOrgFor(req.org);
    const MarketingContact = require("../models/MarketingContact");
    const q = String(req.query.q || "").trim().toLowerCase();
    const src = String(req.query.source || "");
    const cons = String(req.query.consent || ""); // e.g. whatsapp:granted
    const page = Math.max(1, Number(req.query.page) || 1);
    const all = await MarketingContact.find({ organization: org }).sort({ updatedAt: -1 }).limit(50000).lean();
    const digits = q.replace(/\D/g, "");
    const rows = all.filter((c) => {
      if (q && !(String(c.name || "").toLowerCase().includes(q) || String(c.email || "").includes(q) || (digits.length >= 4 && c.phone.includes(digits)))) return false;
      if (src && !(c.sources || (c.orders ? ["order"] : [])).includes(src)) return false;
      if (cons) {
        const [ch, st] = cons.split(":");
        if ((c.consent?.[ch]?.state || "none") !== st) return false;
      }
      return true;
    });
    res.send({ total: rows.length, page, items: rows.slice((page - 1) * 50, page * 50) });
  })
);
router.get(
  "/contacts/:phone",
  ah(async (req, res) => {
    const { storeOrgFor } = require("../utils/marketing/match");
    const org = await storeOrgFor(req.org);
    const { last10 } = require("../utils/marketing/phone");
    const p = last10(req.params.phone);
    if (!p) throw new HttpError(404, "Contact not found");
    const MarketingContact = require("../models/MarketingContact");
    const c = await MarketingContact.findOne({ organization: org, phone: p }).lean();
    if (!c) throw new HttpError(404, "Contact not found");
    const ConsentLog = require("../models/ConsentLog");
    const MarketingEvent = require("../models/MarketingEvent");
    const PushDevice = require("../models/PushDevice");
    const values = [p, c.email].filter(Boolean);
    const [consent, events, devices] = await Promise.all([
      ConsentLog.find({ organization: { $in: [org, req.org] }, value: { $in: values } }).sort({ at: -1 }).limit(200).lean(),
      MarketingEvent.find({ organization: org, phone: p }).sort({ at: -1 }).limit(200).lean(),
      PushDevice.find({ organization: org, phone: p }, { token: 0, tokenHash: 0 }).sort({ createdAt: -1 }).lean(),
    ]);
    res.send({ contact: c, consent, events, devices });
  })
);
// Staff record a customer's yes / no on a channel (e.g. asked on the phone).
router.post(
  "/contacts/:phone/consent",
  ah(async (req, res) => {
    const d = validate(Joi.object({ channel: Joi.string().valid("whatsapp", "email", "sms").required(), state: Joi.string().valid("granted", "revoked").required(), note: Joi.string().allow("").max(300).default("") }), req.body);
    const { storeOrgFor } = require("../utils/marketing/match");
    const org = await storeOrgFor(req.org);
    const MarketingContact = require("../models/MarketingContact");
    const { last10 } = require("../utils/marketing/phone");
    const c = await MarketingContact.findOne({ organization: org, phone: last10(req.params.phone) }).lean();
    if (!c) throw new HttpError(404, "Contact not found");
    const value = d.channel === "email" ? c.email : c.phone;
    if (!value) throw new HttpError(400, "This contact has no email address");
    const C = require("../utils/marketing/contacts");
    // Opt-outs live with the company that sends; for Shiraz that's the store company itself.
    await C.setConsent(req.org, { channel: d.channel, value, state: d.state, source: "staff", note: d.note, by: req.user?.name || "" });
    if (String(org) !== String(req.org)) await MarketingContact.updateOne({ _id: c._id }, { $set: { [`consent.${d.channel}`]: { state: d.state, source: "staff", at: new Date() } } });
    await audit.log(req, "consent_recorded", { target: "marketing/contacts", meta: { channel: d.channel, state: d.state } });
    res.send({ ok: true });
  })
);
router.get(
  "/events",
  ah(async (req, res) => {
    const { storeOrgFor } = require("../utils/marketing/match");
    const org = await storeOrgFor(req.org);
    const MarketingEvent = require("../models/MarketingEvent");
    const EVS = require("../utils/marketing/eventStore");
    const q = { organization: org, ...(req.query.kind ? { kind: String(req.query.kind) } : {}) };
    const M = req.query.archived === "1" ? MarketingEvent.Archive : MarketingEvent;
    if (req.query.phone) q.phone = String(req.query.phone).replace(/\D/g, "").slice(-10);
    const items = await M.find(q).sort({ at: -1 }).limit(Math.min(500, Number(req.query.limit) || 200)).lean();
    res.send({ kinds: EVS.ALL_KINDS, items, archived: req.query.archived === "1", keepYears: EVS.KEEP_YEARS });
  })
);
// Customer-app push: settings and a test send to one phone's devices.
router.post(
  "/push/test",
  ah(async (req, res) => {
    const d = validate(Joi.object({ phone: Joi.string().trim().required(), title: Joi.string().trim().min(1).max(120).required(), body: Joi.string().trim().min(1).max(500).required() }), req.body);
    const { storeOrgFor } = require("../utils/marketing/match");
    const org = await storeOrgFor(req.org);
    const r = await require("../utils/marketing/push").sendToPhone(org, d.phone, { title: d.title, body: d.body, data: { kind: "test", screen: "home" }, source: "test" });
    if (!r.devices) throw new HttpError(400, "This phone has no app devices that can receive notifications");
    await audit.log(req, "push_test", { target: "marketing/push", meta: { devices: r.devices, sent: r.sent } });
    res.send(r);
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
  source: Joi.string().valid("orders", "customers", "both", "app").default("orders"),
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
  consent: Joi.string().valid("subscribed", "any").default("any"), // owner (23 Dec 2026): everyone not opted out
  rfm: Joi.array().items(Joi.string().valid(...Object.keys(require("../utils/marketing/audience").RFM_GROUPS))).max(8),
  segment: Joi.string().hex().length(24).allow(""),
  // E: app fields
  app: Joi.string().valid("", "installed", "push_on", "none"),
  language: Joi.string().valid("", "en", "hi"),
  cartSource: Joi.string().valid("", "app", "website"),
});

const mask = (s) => (/@/.test(s) ? s.replace(/^(.).*?(.)@/, "$1•••$2@") : String(s).replace(/^(\d+)(\d{4})$/, (m, a, b) => `${a.slice(0, 2)}${"•".repeat(Math.max(0, a.length - 2))}${b}`));
router.post(
  "/audience/preview",
  ah(async (req, res) => {
    const d = validate(Joi.object({ channel: Joi.string().valid("whatsapp", "email", "whatsapp_email", "push").required(), audience: audienceJoi.default({}) }), req.body);
    if (!d.audience.segment) delete d.audience.segment;
    if (d.channel === "push") {
      const list = await require("../utils/marketing/campaigns").pushAudience({ organization: req.org, audience: d.audience });
      return res.send({ count: list.length, excluded: { consent: 0, optedOut: 0 }, consentRecords: 1, matchedBeforeConsent: list.length, sample: list.slice(0, 8).map((c) => ({ name: c.name, to: String(c.to).startsWith("device:") ? "app user (no phone)" : mask(c.to), orders: c.vars.orders, spend: c.vars.spend })) });
    }
    if (d.channel === "whatsapp_email") {
      const list = await require("../utils/marketing/campaigns").audienceOf({ organization: req.org, channel: d.channel, audience: d.audience });
      const wa = list.filter((x) => x.channel === "whatsapp").length;
      return res.send({ count: list.length, whatsapp: wa, email: list.length - wa, excluded: { consent: 0, optedOut: 0 }, consentRecords: 1, matchedBeforeConsent: list.length, sample: list.slice(0, 8).map((c) => ({ name: c.name, to: mask(c.to), orders: c.vars.orders, spend: c.vars.spend })) });
    }
    const a = await require("../utils/marketing/audience").build(req.org, d.channel, d.audience);
    res.send({ count: a.count, excluded: a.excluded, consentRecords: a.consentRecords, matchedBeforeConsent: a.matchedBeforeConsent, sample: a.contacts.slice(0, 8).map((c) => ({ name: c.name, to: mask(c.to), orders: c.vars.orders, spend: c.vars.spend })) });
  })
);

const campaignJoi = Joi.object({
  name: Joi.string().trim().max(120).required(),
  channel: Joi.string().valid("whatsapp", "email", "whatsapp_email", "push").required(),
  window: Joi.boolean().default(true),
  push: Joi.object({ title: Joi.string().allow("").max(120), body: Joi.string().allow("").max(1000), titleHi: Joi.string().allow("").max(120), bodyHi: Joi.string().allow("").max(1000), screen: Joi.string().allow("").valid("", "home", "order", "orders", "bag", "product", "collection", "return"), handle: Joi.string().allow("").max(255), url: Joi.string().allow("").uri({ scheme: ["https"] }).max(1000), image: Joi.string().allow("").uri({ scheme: ["https"] }).max(1000) }),
  audience: audienceJoi.default({}),
  whatsapp: Joi.object({ template: Joi.string().allow(""), language: Joi.string().allow(""), params: Joi.array().items(Joi.string().allow("")).max(10), headerParam: Joi.string().allow(""), headerMediaUrl: Joi.string().allow("").uri({ scheme: ["https"] }), headerFormat: Joi.string().allow("").valid("", "TEXT", "IMAGE", "VIDEO", "DOCUMENT") }),
  email: Joi.object({ subject: Joi.string().allow("").max(200), body: Joi.string().allow("").max(20000), template: Joi.string().hex().length(24).allow("", null) }),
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
    if (d.email && !d.email.template) delete d.email.template;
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
    if (d.email && !d.email.template) d.email.template = undefined;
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
  if (c.channel === "push") {
    if (!c.push?.title || !c.push?.body) throw new HttpError(400, "Write the push title and text");
    return;
  }
  if (c.channel !== "email" && !c.whatsapp?.template) throw new HttpError(400, "Choose a WhatsApp template");
  if (c.channel !== "whatsapp" && !c.email?.template && (!c.email?.subject || !c.email?.body)) throw new HttpError(400, "Pick an email design, or write the email subject and message");
}
async function checkTemplate(c) {
  if (["email", "push"].includes(c.channel)) return;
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
    if (c.channel !== "whatsapp" && !require("../utils/mailer").canEmail(await require("../models/Organization").findById(req.org))) throw new HttpError(400, "Email isn't set up (Settings → Email)");
    if (c.channel !== "email" && !canWhatsApp(await integrationOf(req.org))) throw new HttpError(400, "WhatsApp isn't connected (Marketing → Integrations)");
    const people = await require("../utils/marketing/campaigns").audienceOf(c);
    const a = { count: people.length };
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
// M4: everyone the campaign went to, as a CSV file (masked numbers / emails, as on screen; full ones for admins).
router.get(
  "/campaigns/:id/recipients.csv",
  ah(async (req, res) => {
    const c = await campaignOf(req);
    const full = !!(req.user?.superadmin || req.role === "admin" || req.membership?.role === "admin");
    const rs = await CampaignRecipient.find({ campaign: c._id }).lean();
    const q = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [["Name", "To", "Channel", "Status", "Sent at", "Attempts", "Error"], ...rs.map((r) => [r.name, full ? r.to : mask(r.to), r.channel || c.channel, r.status, r.sentAt ? new Date(r.sentAt).toISOString() : "", r.attempts || 0, r.error || ""])];
    await audit.log(req, "campaign_exported", { target: `campaign:${c._id}`, meta: { rows: rs.length, full } });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="campaign-${String(c.name).replace(/[^\w-]+/g, "-").slice(0, 40)}.csv"`);
    res.send(rows.map((r) => r.map(q).join(",")).join("\n"));
  })
);
// M4: send again to the people it failed for (not opted out / skipped ones).
router.post(
  "/campaigns/:id/retry-failed",
  ah(async (req, res) => {
    const c = await campaignOf(req);
    if (!["done", "paused", "running"].includes(c.status)) throw new HttpError(400, "Only a sent campaign can retry its failed messages");
    const failed = await CampaignRecipient.find({ campaign: c._id, status: "failed" }, { _id: 1 }).lean();
    if (!failed.length) throw new HttpError(400, "Nothing failed");
    for (const r of failed) await CampaignRecipient.updateOne({ _id: r._id, status: "failed" }, { $set: { status: "queued", attempts: 0, nextTryAt: null, error: "" } });
    c.status = "running";
    c.finishedAt = undefined;
    await c.save();
    await require("../utils/marketing/campaigns").bumpTotals(c._id);
    await audit.log(req, "campaign_retry_failed", { target: `campaign:${c._id}`, meta: { count: failed.length } });
    res.send({ retried: failed.length });
  })
);

/* ---------- M4: segments (saved audiences) and lists ---------- */
const Segment = require("../models/Segment");
const segOf = async (req) => {
  const s = await Segment.findOne({ _id: idOk(req.params.id), organization: req.org });
  if (!s) throw new HttpError(404, "Segment not found");
  return s;
};
const memberJoi = Joi.object({ phone: Joi.string().allow("").max(20), email: Joi.string().allow("").max(200), name: Joi.string().allow("").max(120) });
const cleanMembers = (list) => {
  const { last10, cleanEmail } = require("../utils/marketing/phone");
  const seen = new Set();
  const out = [];
  for (const m of list || []) {
    const phone = last10(m.phone) || "";
    const email = cleanEmail(m.email) || "";
    const k = phone || email;
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push({ phone, email, name: String(m.name || "").slice(0, 120) });
  }
  return out;
};
router.get(
  "/segments",
  ah(async (req, res) => {
    const list = await Segment.find({ organization: req.org, ...(req.query.archived === "1" ? {} : { archived: { $ne: true } }) }).sort({ createdAt: -1 }).lean();
    res.send({ list: list.map((s) => ({ ...s, members: undefined, memberCount: (s.members || []).length })), rfmGroups: require("../utils/marketing/audience").RFM_GROUPS });
  })
);
router.get("/segments/:id", ah(async (req, res) => res.send(await segOf(req))));
router.post(
  "/segments",
  ah(async (req, res) => {
    const d = validate(Joi.object({ name: Joi.string().trim().min(1).max(100).required(), kind: Joi.string().valid("rules", "list").required(), rules: audienceJoi.default({}), members: Joi.array().items(memberJoi).max(50000).default([]), note: Joi.string().allow("").max(500).default(""), fromCampaignAudience: Joi.object({ channel: Joi.string().valid("whatsapp", "email").required(), audience: audienceJoi.required() }) }), req.body);
    delete d.rules.segment;
    let members = cleanMembers(d.members);
    // "save these people as a list": a snapshot of who matches now
    if (d.kind === "list" && d.fromCampaignAudience) {
      const a = await require("../utils/marketing/audience").build(req.org, d.fromCampaignAudience.channel, d.fromCampaignAudience.audience);
      members = cleanMembers(a.contacts.map((c) => ({ phone: c.phone10, email: c.email, name: c.name })));
    }
    const s = await Segment.create({ organization: req.org, name: d.name, kind: d.kind, rules: d.kind === "rules" ? d.rules : {}, members: d.kind === "list" ? members : [], note: d.note, createdByName: req.user?.name || "" });
    await audit.log(req, "segment_created", { target: s.name, meta: { kind: s.kind, members: members.length } });
    res.status(201).send({ ...s.toObject(), members: undefined, memberCount: s.members.length });
  })
);
router.put(
  "/segments/:id",
  ah(async (req, res) => {
    const s = await segOf(req);
    const d = validate(Joi.object({ name: Joi.string().trim().min(1).max(100), rules: audienceJoi, members: Joi.array().items(memberJoi).max(50000), addMembers: Joi.array().items(memberJoi).max(50000), note: Joi.string().allow("").max(500), archived: Joi.boolean() }), req.body);
    if (d.name) s.name = d.name;
    if (d.note !== undefined) s.note = d.note;
    if (d.archived !== undefined) s.archived = d.archived;
    if (s.kind === "rules" && d.rules) {
      delete d.rules.segment;
      s.rules = d.rules;
      s.markModified("rules");
    }
    if (s.kind === "list" && d.members) s.members = cleanMembers(d.members);
    if (s.kind === "list" && d.addMembers) s.members = cleanMembers([...s.members, ...d.addMembers]);
    await s.save();
    await audit.log(req, "segment_changed", { target: s.name, meta: { fields: Object.keys(d), members: s.members.length } });
    res.send({ ...s.toObject(), members: undefined, memberCount: s.members.length });
  })
);
// How many people a segment reaches on each channel now (after consent and opt-outs), and its RFM spread.
router.get(
  "/segments/:id/count",
  ah(async (req, res) => {
    const s = await segOf(req);
    const A = require("../utils/marketing/audience");
    const [wa, em] = await Promise.all([A.build(req.org, "whatsapp", { segment: String(s._id) }), A.build(req.org, "email", { segment: String(s._id) })]);
    const rfm = {};
    for (const c of wa.contacts) if (c.rfm) rfm[c.rfm] = (rfm[c.rfm] || 0) + 1;
    res.send({ whatsapp: wa.count, email: em.count, matchedWhatsapp: wa.matchedBeforeConsent, matchedEmail: em.matchedBeforeConsent, rfm });
  })
);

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
    const r = await require("../utils/marketing/optout").optOut(req.org, d.channel, d.value, "staff", d.note || "", { by: req.user?.name || "" });
    if (!r) throw new HttpError(400, d.channel === "whatsapp" ? "Enter a valid phone number" : "Enter a valid email address");
    await audit.log(req, "optout_added", { target: "marketing/optouts", meta: { channel: d.channel } });
    res.status(201).send(r);
  })
);
router.delete(
  "/optouts/:id",
  ah(async (req, res) => {
    const row = await OptOut.findOne({ _id: idOk(req.params.id), organization: req.org }).lean();
    if (row) await require("../utils/marketing/optout").optIn(req.org, row.channel, row.value, { source: "staff", by: req.user?.name || "" });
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
