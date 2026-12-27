/**
 * M2 — Marketing → Journeys (builder). Make a journey from a starter or from nothing, edit its trigger, exits and
 * steps, switch it on / pause / archive (never deleted), and see who is in it. Mounted at /api/marketing/flows.
 */
const router = require("express").Router();
const Joi = require("joi");
const { ah, validate, HttpError } = require("../utils/http");
const Journey = require("../models/Journey");
const JourneyRun = require("../models/JourneyRun");
const JourneySend = require("../models/JourneySend");
const MarketingConfig = require("../models/MarketingConfig");
const audit = require("../utils/audit");
const F = require("../utils/marketing/flows");
const S = require("../utils/marketing/flowStarters");
const EVS = require("../utils/marketing/eventStore");

const idOk = (id) => {
  if (!/^[a-f0-9]{24}$/i.test(String(id))) throw new HttpError(404, "Journey not found");
  return id;
};
const one = async (req) => {
  const j = await Journey.findOne({ _id: idOk(req.params.id), organization: req.org });
  if (!j) throw new HttpError(404, "Journey not found");
  return j;
};

const stepSchema = Joi.object({
  type: Joi.string().valid("wait", "whatsapp", "push", "email", "tag", "branch").required(),
  label: Joi.string().allow("").max(80).default(""),
  minutes: Joi.number().min(1).max(365 * 24 * 60),
  template: Joi.string().allow("").max(200),
  language: Joi.string().allow("").max(20),
  params: Joi.array().items(Joi.string().allow("").max(300)).max(20),
  headerParam: Joi.string().allow("").max(300),
  headerMediaUrl: Joi.string().allow("").max(1000),
  urlButtonParam: Joi.string().allow("").max(300),
  title: Joi.string().allow("").max(120),
  body: Joi.string().allow("").max(1000),
  screen: Joi.string().allow("").valid("", "order", "orders", "bag", "return", "cart", "product", "collection", "home"),
  handle: Joi.string().trim().allow("").max(255),
  titleHi: Joi.string().allow("").max(120),
  bodyHi: Joi.string().allow("").max(1000),
  onlyIfNotReached: Joi.boolean(), // D: skip when an earlier message of this run reached the person
  webUrl: Joi.string().trim().max(500).allow("").pattern(/^(https:\/\/\S+|\{\{[a-z_]+\}\}\S*)$/), // M7: where a website push opens
  url: Joi.string().allow("").max(1000),
  subject: Joi.string().allow("").max(200),
  html: Joi.string().allow("").max(50000),
  emailTemplate: Joi.string().allow("").max(24),
  tag: Joi.string().allow("").max(40),
  test: Joi.string().allow("").valid("", ...Object.keys(F.TESTS)),
  yes: Joi.number().integer().min(0).max(50),
  no: Joi.number().integer().min(0).max(50),
});
const bodySchema = Joi.object({
  name: Joi.string().trim().min(1).max(100),
  trigger: Joi.object({
    kind: Joi.string().valid(...Object.keys(EVS.ALL_KINDS)).required(),
    payment: Joi.string().valid("any", "cod", "prepaid").default("any"),
    firstOrder: Joi.boolean().default(false),
    minValue: Joi.number().min(0).default(0),
    entry: Joi.string().valid("once_per_order", "once_per_contact", "every_time").default("once_per_order"),
    reentryDays: Joi.number().integer().min(0).max(365).default(0),
  }),
  exits: Joi.array().items(Joi.string().valid(...Object.keys(EVS.ALL_KINDS))).max(20),
  steps: Joi.array().items(stepSchema).max(30),
  quietHours: Joi.boolean(),
  transactional: Joi.boolean(),
  replaces: Joi.string().allow("").valid("", ...Object.keys(require("../utils/marketing/orderUpdates").EVENTS)),
});

// Everything the builder screen needs to draw its menus.
router.get(
  "/meta",
  ah(async (req, res) => {
    const cfg = await MarketingConfig.findOne({ organization: req.org }, { frequencyCap: 1, journeys: 1 }).lean();
    res.send({
      kinds: EVS.ALL_KINDS,
      appKinds: Object.keys(EVS.APP_KINDS),
      tests: F.TESTS,
      updates: require("../utils/marketing/orderUpdates").EVENTS,
      vars: { ...require("../utils/marketing/orderUpdates").VARS, first_name: "Customer first name", days_since: "Days since the journey started" },
      starters: Object.entries(S.STARTERS).map(([key, s]) => ({ key, name: s.name, about: s.about, launch: !!s.launch })),
      cap: { perDay: cfg?.frequencyCap?.perDay ?? 1, perWeek: cfg?.frequencyCap?.perWeek ?? 3 },
      classic: Object.fromEntries(["welcome", "winback", "delivered"].map((k) => [k, !!cfg?.journeys?.[k]?.enabled])),
      shopStops: F.SHOP_STOPS,
      eventMarketing: await require("../utils/integration/switches").isOn(req.org, "eventMarketing"),
    });
  }),
);

router.put(
  "/cap",
  ah(async (req, res) => {
    const d = validate(Joi.object({ perDay: Joi.number().integer().min(0).max(10).required(), perWeek: Joi.number().integer().min(0).max(50).required() }), req.body);
    await MarketingConfig.updateOne({ organization: req.org }, { $set: { frequencyCap: d } }, { upsert: true });
    await audit.log(req, "journey_frequency_cap", { target: "marketing/flows", meta: d });
    res.send(d);
  }),
);

router.get(
  "/",
  ah(async (req, res) => {
    const list = await Journey.find({ organization: req.org, ...(req.query.archived === "1" ? {} : { status: { $ne: "archived" } }) }).sort({ createdAt: -1 }).lean();
    const ids = list.map((j) => j._id);
    const runs = ids.length ? await JourneyRun.find({ flow: { $in: ids } }, { flow: 1, state: 1 }).lean() : [];
    const sends = ids.length ? await JourneySend.find({ flow: { $in: ids } }, { flow: 1, status: 1 }).lean() : [];
    const count = (arr, j, f) => arr.filter((x) => String(x.flow) === String(j._id) && f(x)).length;
    res.send(
      list.map((j) => ({
        ...j,
        stats: { active: count(runs, j, (r) => r.state === "active"), done: count(runs, j, (r) => r.state === "done"), stopped: count(runs, j, (r) => r.state === "stopped"), sent: count(sends, j, (s) => ["sent", "delivered", "sandbox"].includes(s.status)), failed: count(sends, j, (s) => s.status === "failed"), skipped: count(sends, j, (s) => s.status === "skipped") },
      })),
    );
  }),
);

router.post(
  "/",
  ah(async (req, res) => {
    const d = validate(Joi.object({ starter: Joi.string().allow("").default(""), name: Joi.string().trim().allow("").max(100).default("") }), req.body);
    const base = d.starter ? S.draftOf(d.starter) : { name: "New journey", trigger: { kind: "order_placed" }, exits: [], steps: [] };
    if (!base) throw new HttpError(400, "Unknown starter");
    const j = await Journey.create({ ...base, ...(d.name ? { name: d.name } : {}), organization: req.org, status: "draft" });
    await audit.log(req, "journey_created", { target: j.name, meta: { starter: d.starter } });
    res.status(201).send(j);
  }),
);

router.get(
  "/:id",
  ah(async (req, res) => {
    const j = (await one(req)).toObject();
    const sends = await JourneySend.find({ flow: j._id }, { step: 1, status: 1, error: 1, pushIds: 1 }).lean();
    // Push taps (the app's push_opened) per step
    const pushIds = sends.flatMap((s) => s.pushIds || []);
    const opened = new Set(pushIds.length ? (await require("../models/PushMessage").find({ _id: { $in: pushIds }, openedAt: { $ne: null } }, { _id: 1 }).lean()).map((m) => String(m._id)) : []);
    const perStep = (j.steps || []).map((_, i) => {
      const s = sends.filter((x) => x.step === i);
      const why = {};
      for (const x of s.filter((y) => y.status === "skipped")) why[x.error || "skipped"] = (why[x.error || "skipped"] || 0) + 1;
      return { sent: s.filter((x) => ["sent", "delivered", "sandbox"].includes(x.status)).length, delivered: s.filter((x) => x.status === "delivered").length, opened: s.filter((x) => (x.pushIds || []).some((p) => opened.has(String(p)))).length, failed: s.filter((x) => x.status === "failed").length, skipped: s.filter((x) => x.status === "skipped").length, why };
    });
    const runs = await JourneyRun.find({ flow: j._id }).sort({ createdAt: -1 }).limit(100).lean();
    res.send({ ...j, perStep, runs, problems: F.problems(j) });
  }),
);

router.put(
  "/:id",
  ah(async (req, res) => {
    const j = await one(req);
    if (j.status === "archived") throw new HttpError(400, "This journey is archived");
    const d = validate(bodySchema, req.body);
    // A journey people are in keeps its steps: pause it first (runs then continue with the new steps).
    if (j.status === "active" && (d.steps || d.trigger)) throw new HttpError(409, "Pause the journey before changing its trigger or steps");
    Object.assign(j, d);
    j.version = (j.version || 1) + 1;
    await j.save();
    F.forget(req.org);
    await audit.log(req, "journey_changed", { target: j.name, meta: { fields: Object.keys(d) } });
    res.send({ ...j.toObject(), problems: F.problems(j.toObject()) });
  }),
);

router.post(
  "/:id/:action(activate|pause|archive)",
  ah(async (req, res) => {
    const j = await one(req);
    const action = req.params.action;
    if (action === "activate") {
      const p = F.problems(j.toObject());
      if (p.length) throw new HttpError(400, `Not ready: ${p.join(" · ")}`);
      // Never two journeys sending the same order update, nor beside the classic journey of the same kind.
      if (j.replaces) {
        const other = await Journey.findOne({ organization: req.org, status: "active", replaces: j.replaces, _id: { $ne: j._id } }, { name: 1 }).lean();
        if (other) throw new HttpError(409, `"${other.name}" already sends this order update — pause it first`);
      }
      const cfg = await MarketingConfig.findOne({ organization: req.org }, { journeys: 1 }).lean();
      for (const k of ["welcome", "winback"]) if (j.starter === k && cfg?.journeys?.[k]?.enabled) throw new HttpError(409, `Switch off the classic "${k}" journey (Marketing → Journeys, classic) first, so buyers don't get both`);
      j.status = "active";
      j.activatedAt = new Date();
      j.activatedBy = req.user?.name || "";
    } else if (action === "pause") j.status = "paused";
    else {
      j.status = "archived";
      await JourneyRun.updateMany({ flow: j._id, state: "active" }, { $set: { state: "stopped", reason: "journey archived", nextAt: null } });
    }
    await j.save();
    F.forget(req.org);
    await audit.log(req, `journey_${action}`, { target: j.name, meta: { replaces: j.replaces || "", transactional: j.transactional } });
    res.send(j);
  }),
);

// Take one person out of a journey (staff).
router.post(
  "/:id/runs/:run/stop",
  ah(async (req, res) => {
    const j = await one(req);
    const u = await JourneyRun.updateOne({ _id: idOk(req.params.run), flow: j._id, state: "active" }, { $set: { state: "stopped", reason: `stopped by ${req.user?.name || "staff"}`, nextAt: null } });
    if (!u.modifiedCount) throw new HttpError(404, "Not in this journey any more");
    res.send({ ok: true });
  }),
);

module.exports = router;
