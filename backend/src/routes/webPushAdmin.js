/**
 * M7 — Marketing → Web push: set-up (app proxy + theme line), the website prompt, subscribers, a test to one browser,
 * broadcasts and history. Mounted at /api/marketing/web-push (marketing permission; changes need full).
 */
const router = require("express").Router();
const Joi = require("joi");
const mongoose = require("mongoose");
const { ah, validate, HttpError } = require("../utils/http");
const audit = require("../utils/audit");
const WP = require("../utils/marketing/webPush");
const { WebPushSub } = require("../models/WebPush");
const PushMessage = require("../models/PushMessage");

const httpsUrl = Joi.string().trim().max(1000).uri({ scheme: ["https"] }).allow("");

router.get(
  "/",
  ah(async (req, res) => {
    const s = await WP.settingOf(req.org);
    const ShopifyStore = require("../models/ShopifyStore");
    const store = await ShopifyStore.findOne({ organization: req.org }, { shop: 1, connected: 1 }).lean();
    const [active, off, linked] = await Promise.all([
      WebPushSub.countDocuments({ organization: req.org, active: true }),
      WebPushSub.countDocuments({ organization: req.org, active: false }),
      WebPushSub.countDocuments({ organization: req.org, active: true, phone: { $ne: "" } }),
    ]);
    const since = new Date(Date.now() - 30 * 86400000);
    const msgs = await PushMessage.find({ organization: req.org, web: { $exists: true }, createdAt: { $gte: since } }, { source: 1, status: 1, clickedAt: 1, title: 1, createdAt: 1 }).sort({ createdAt: -1 }).limit(5000).lean();
    const groups = new Map();
    for (const m of msgs) {
      const k = m.source || "—";
      const g = groups.get(k) || { source: k, title: m.title, at: m.createdAt, total: 0, sent: 0, failed: 0, sandbox: 0, clicked: 0 };
      g.total++;
      if (m.status === "sent") g.sent++;
      if (m.status === "failed") g.failed++;
      if (m.status === "sandbox") g.sandbox++;
      if (m.clickedAt) g.clicked++;
      groups.set(k, g);
    }
    const recent = await WebPushSub.find({ organization: req.org }, { phone: 1, email: 1, host: 1, active: 1, offReason: 1, createdAt: 1, lastSentAt: 1, ua: 1 }).sort({ createdAt: -1 }).limit(30).lean();
    res.send({
      settings: { enabled: s.enabled, prompt: s.prompt, icon: s.icon, subject: s.subject, publicKey: s.publicKey },
      shop: store?.shop || "",
      proxyUrl: `${(process.env.PUBLIC_URL || "https://ordexago.com").replace(/\/+$/, "")}/api/public/shopify-proxy`,
      counts: { active, off, linked },
      history: [...groups.values()].slice(0, 30),
      subscribers: recent.map((x) => ({ id: x._id, phone: x.phone ? `••••${x.phone.slice(-4)}` : "", email: x.email ? x.email.replace(/^(.).*(@.*)$/, "$1•••$2") : "", browser: x.host, active: x.active, offReason: x.offReason, at: x.createdAt, lastSentAt: x.lastSentAt, ua: x.ua })),
    });
  })
);

router.put(
  "/",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        enabled: Joi.boolean(),
        icon: httpsUrl,
        subject: Joi.string().trim().max(200).pattern(/^(mailto:[^\s@]+@[^\s@]+|https:\/\/\S+)$/).allow(""),
        prompt: Joi.object({
          title: Joi.string().trim().max(80).required(),
          text: Joi.string().trim().max(200).allow(""),
          allow: Joi.string().trim().max(20).required(),
          later: Joi.string().trim().max(20).required(),
          delaySec: Joi.number().integer().min(0).max(120),
          color: Joi.string().pattern(/^#[0-9a-fA-F]{6}$/),
        }),
      }),
      req.body || {}
    );
    const s = await WP.settingOf(req.org);
    if (d.enabled !== undefined) s.enabled = d.enabled;
    if (d.icon !== undefined) s.icon = d.icon;
    if (d.subject !== undefined) s.subject = d.subject;
    if (d.prompt) s.prompt = { ...(s.prompt?.toObject?.() || s.prompt || {}), ...d.prompt };
    await s.save();
    await audit.log(req, "web_push_settings", { target: "Web push", meta: { enabled: s.enabled } });
    res.send({ ok: true });
  })
);

const msgSchema = Joi.object({
  title: Joi.string().trim().min(1).max(120).required(),
  body: Joi.string().trim().max(500).allow(""),
  url: httpsUrl,
  image: httpsUrl,
});

// A test to one subscriber.
router.post(
  "/test/:id",
  ah(async (req, res) => {
    const d = validate(msgSchema, req.body || {});
    if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, "Subscriber not found");
    const sub = await WebPushSub.findOne({ _id: req.params.id, organization: req.org, active: true });
    if (!sub) throw new HttpError(404, "Subscriber not found or switched off");
    res.send(await WP.sendTo(req.org, [sub], { ...d, source: `test:${req.user.name || "staff"}` }));
  })
);

// To every active subscriber (in the background). The screen asks for confirmation first.
router.post(
  "/broadcast",
  ah(async (req, res) => {
    const d = validate(msgSchema.keys({ confirm: Joi.number().integer().min(0).required() }), req.body || {});
    const s = await WP.settingOf(req.org);
    if (!s.enabled) throw new HttpError(409, "Turn website push on first");
    const n = await WebPushSub.countDocuments({ organization: req.org, active: true });
    if (d.confirm !== n) throw new HttpError(409, `The number of subscribers changed (now ${n}) — check and send again`);
    const { confirm, ...msg } = d;
    const r = await WP.broadcast(req.org, msg, req.user.name || "staff");
    if (r.error) throw new HttpError(409, r.error);
    await audit.log(req, "web_push_broadcast", { target: msg.title, meta: { to: r.queued } });
    res.send(r);
  })
);

module.exports = router;
