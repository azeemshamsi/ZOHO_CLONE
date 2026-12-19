/**
 * M5 — Marketing → Store credit: rules (draft → on → paused / archived, never deleted) and the credit log
 * (approve, reject, try again, mark given, take back, keep). Mounted at /api/marketing/credits.
 */
const router = require("express").Router();
const Joi = require("joi");
const { ah, validate, HttpError } = require("../utils/http");
const CreditRule = require("../models/CreditRule");
const CreditAward = require("../models/CreditAward");
const MarketingConfig = require("../models/MarketingConfig");
const audit = require("../utils/audit");
const CR = require("../utils/marketing/credits");

const idOk = (id) => {
  if (!/^[a-f0-9]{24}$/i.test(String(id))) throw new HttpError(404, "Not found");
  return id;
};
const ruleOf = async (req) => {
  const r = await CreditRule.findOne({ _id: idOk(req.params.id), organization: req.org });
  if (!r) throw new HttpError(404, "Rule not found");
  return r;
};
const ruleJoi = Joi.object({
  name: Joi.string().trim().min(1).max(100),
  trigger: Joi.string().valid("order_delivered", "order_placed"),
  payment: Joi.string().valid("any", "prepaid", "cod"),
  firstOrderOnly: Joi.boolean(),
  minValue: Joi.number().min(0).max(10000000),
  reward: Joi.object({
    type: Joi.string().valid("fixed", "percent").required(),
    value: Joi.number().min(0).max(100000).default(0),
    max: Joi.number().min(0).max(100000).default(0),
    tiers: Joi.array().items(Joi.object({ minValue: Joi.number().min(0).required(), value: Joi.number().min(0).max(100000).required() })).max(10).default([]),
  }),
  delayDays: Joi.number().integer().min(0).max(365),
  expiryDays: Joi.number().integer().min(0).max(3650),
  approval: Joi.string().valid("auto", "manual"),
  note: Joi.string().allow("").max(500),
});

router.get(
  "/",
  ah(async (req, res) => {
    const rules = await CreditRule.find({ organization: req.org, ...(req.query.archived === "1" ? {} : { status: { $ne: "archived" } }) }).sort({ createdAt: -1 }).lean();
    const awards = await CreditAward.find({ organization: req.org }, { rule: 1, status: 1, amount: 1 }).lean();
    const stat = (id) => {
      const mine = awards.filter((a) => String(a.rule) === String(id));
      return { earned: mine.length, given: mine.filter((a) => a.status === "issued").length, givenAmount: Math.round(mine.filter((a) => a.status === "issued").reduce((s, a) => s + a.amount, 0)), waiting: mine.filter((a) => ["waiting", "awaiting_approval"].includes(a.status)).length };
    };
    const attention = awards.filter((a) => ["awaiting_approval", "needs_attention", "failed", "reverse_needed"].includes(a.status)).length;
    const cfg = await MarketingConfig.findOne({ organization: req.org }, { "journeys.delivered": 1 }).lean();
    res.send({
      rules: rules.map((r) => ({ ...r, stats: stat(r._id), problems: CR.problems(r) })),
      attention,
      switchOn: await require("../utils/integration/switches").isOn(req.org, "storeCredit"),
      classicCashback: !!(cfg?.journeys?.delivered?.enabled && cfg.journeys.delivered.credit?.enabled),
    });
  }),
);
router.post(
  "/",
  ah(async (req, res) => {
    const d = validate(ruleJoi.keys({ name: Joi.string().trim().min(1).max(100).required() }), req.body);
    const r = await CreditRule.create({ ...d, organization: req.org, status: "draft" });
    await audit.log(req, "credit_rule_created", { target: r.name });
    res.status(201).send(r);
  }),
);
router.put(
  "/:id",
  ah(async (req, res) => {
    const r = await ruleOf(req);
    if (r.status === "archived") throw new HttpError(400, "This rule is archived");
    if (r.status === "active") throw new HttpError(409, "Pause the rule before changing it");
    Object.assign(r, validate(ruleJoi, req.body));
    await r.save();
    await audit.log(req, "credit_rule_changed", { target: r.name });
    res.send({ ...r.toObject(), problems: CR.problems(r) });
  }),
);
router.post(
  "/:id/:action(activate|pause|archive)",
  ah(async (req, res) => {
    const r = await ruleOf(req);
    const action = req.params.action;
    if (r.status === "archived") throw new HttpError(400, "This rule is archived");
    if (action === "activate") {
      const p = CR.problems(r);
      if (p.length) throw new HttpError(400, `Not ready: ${p.join(" · ")}`);
      const cfg = await MarketingConfig.findOne({ organization: req.org }, { "journeys.delivered": 1 }).lean();
      if (r.trigger === "order_delivered" && cfg?.journeys?.delivered?.enabled && cfg.journeys.delivered.credit?.enabled) throw new HttpError(409, "The classic “Delivered & cashback” journey already gives store credit on delivery — switch its credit off first, so buyers don't get it twice");
      r.status = "active";
      r.activatedAt = new Date();
      r.activatedBy = req.user?.name || "";
    } else if (action === "pause") r.status = "paused";
    else {
      r.status = "archived";
      const open = await CreditAward.find({ rule: r._id, status: { $in: ["waiting", "awaiting_approval"] } }, { _id: 1 }).lean();
      for (const a of open) await CreditAward.updateOne({ _id: a._id, status: { $in: ["waiting", "awaiting_approval"] } }, { $set: { status: "cancelled" }, $push: { history: { status: "cancelled", at: new Date(), by: req.user?.name || "", note: "rule archived" } } });
    }
    await r.save();
    await audit.log(req, `credit_rule_${action}`, { target: r.name, meta: { approval: r.approval, reward: r.reward } });
    res.send(r);
  }),
);

// The credit log.
router.get(
  "/awards",
  ah(async (req, res) => {
    const q = { organization: req.org };
    const st = String(req.query.status || "");
    if (st === "attention") q.status = { $in: ["awaiting_approval", "needs_attention", "failed", "reverse_needed"] };
    else if (st) q.status = st;
    const list = await CreditAward.find(q).sort({ createdAt: -1 }).limit(500).lean();
    res.send(list);
  }),
);
router.post(
  "/awards/:id/:action(approve|reject|retry|mark_issued|reverse|keep)",
  ah(async (req, res) => {
    const a = await CreditAward.findOne({ _id: idOk(req.params.id), organization: req.org }).lean();
    if (!a) throw new HttpError(404, "Not found");
    const d = validate(Joi.object({ note: Joi.string().allow("").max(300).default("") }), req.body || {});
    let r;
    try {
      r = await CR.act(a, req.params.action, { by: req.user?.name || "staff", note: d.note });
    } catch (e) {
      throw new HttpError(e.status || 500, e.message);
    }
    await audit.log(req, `store_credit_${req.params.action}`, { target: a.orderName, meta: { amount: a.amount, rule: a.ruleName, result: r } });
    res.send({ ...r, award: await CreditAward.findById(a._id).lean() });
  }),
);

module.exports = router;
