/**
 * Staff side of the customer app (Store → Customer App): return / replacement / exchange requests, app
 * cancellations to refund, reviews — and, for admins, API keys, webhooks and the policy.
 * Money never moves here: staff record the refund decision and issue it in Shopify / Cashfree themselves.
 */
const router = require("express").Router();
const Joi = require("joi");
const mongoose = require("mongoose");
const { ah, validate, HttpError } = require("../utils/http");
const { AppKey, AppWebhook, AppWebhookDelivery, AppPolicy, AppReturn, AppReview, AppCancel } = require("../models/Integration_App");
const R = require("../utils/integration/rules");
const M = require("../utils/integration/media");
const E = require("../utils/integration/events");
const C = require("../utils/integration/core");
const audit = require("../utils/audit");

const oid = (id) => (mongoose.isValidObjectId(id) ? id : null);
const who = (req) => req.user?.name || req.user?.email || "staff";
// Requests and reviews belong to the store's company (shared stores: the store owner).
const storeOrg = (req) => req.storeOrg || req.org;

/* ---------- requests ---------- */
router.get(
  "/returns",
  ah(async (req, res) => {
    const f = { organization: storeOrg(req) };
    if (req.query.status && req.query.status !== "all") f.status = String(req.query.status);
    const list = await AppReturn.find(f).sort({ createdAt: -1 }).limit(300).lean();
    res.send(list);
  })
);
router.get(
  "/returns/:id",
  ah(async (req, res) => {
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) }).lean();
    if (!r) throw new HttpError(404, "Request not found");
    const ShopifyOrder = require("../models/ShopifyOrder");
    const o = await ShopifyOrder.findById(r.order, { name: 1, status: 1, total: 1, paymentMode: 1, deliveredAt: 1, lines: 1, customer: 1, shippingAddress: 1 }).lean();
    res.send({ ...r, orderInfo: o });
  })
);
const NEXT = { approve: ["requested"], reject: ["requested"], pickup_booked: ["approved"], picked_up: ["approved", "pickup_booked"], closed: ["approved", "pickup_booked", "picked_up"] };
router.post(
  "/returns/:id/:action(approve|reject|pickup_booked|picked_up|closed)",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        note: Joi.string().allow("").max(1000).default(""),
        refundMethod: Joi.string().valid("store_credit", "bank", "none", "").default(""),
        refundAmount: Joi.number().min(0).max(10000000).allow(null),
        courier: Joi.string().allow("").max(80),
        awb: Joi.string().allow("").max(60),
        trackingUrl: Joi.string().uri().allow("").max(500),
      }),
      req.body
    );
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!r) throw new HttpError(404, "Request not found");
    const action = req.params.action;
    if (!NEXT[action].includes(r.status)) throw new HttpError(409, `The request is ${r.status.replace(/_/g, " ")}`);
    if (action === "reject" && !d.note.trim()) throw new HttpError(400, "Say why it is rejected — the customer sees this");
    const policy = await R.policyOf(storeOrg(req));
    if (action === "approve" || action === "closed") {
      if (d.refundMethod) {
        r.decision.refundMethod = d.refundMethod;
        const gross = r.items.reduce((a, i) => a + (i.unitPrice || 0) * i.quantity, 0);
        r.decision.deductionPct = d.refundMethod === "bank" ? policy.returns.bankDeductionPct : 0;
        r.decision.refundAmount = d.refundAmount ?? (d.refundMethod === "none" ? 0 : Math.round(gross * (1 - (r.decision.deductionPct || 0) / 100) * 100) / 100);
      }
    }
    if (action === "approve" || action === "reject") Object.assign(r.decision, { by: who(req), at: new Date(), note: d.note });
    if (action === "pickup_booked") r.pickup = { courier: d.courier || "", awb: d.awb || "", trackingUrl: d.trackingUrl || "" };
    r.status = { approve: "approved", reject: "rejected" }[action] || action;
    r.history.push({ status: r.status, at: new Date(), by: who(req), note: d.note });
    r.markModified("decision");
    await r.save();
    await E.returnEvent(r, `return.${r.status === "pickup_booked" ? "pickup_booked" : r.status}`);
    audit.log(req, "app_return_decision", { organization: storeOrg(req), target: r.number, meta: { action, refundMethod: r.decision.refundMethod || "", refundAmount: r.decision.refundAmount ?? null } });
    res.send(r);
  })
);
router.post(
  "/returns/:id/refund-issued",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ref: Joi.string().allow("").max(100).default(""), undo: Joi.boolean().default(false) }), req.body);
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!r) throw new HttpError(404, "Request not found");
    if (!r.decision?.refundMethod || r.decision.refundMethod === "none") throw new HttpError(409, "No refund was decided for this request");
    r.decision.refundIssued = !d.undo;
    r.decision.refundRef = d.undo ? "" : d.ref;
    r.history.push({ status: r.status, at: new Date(), by: who(req), note: d.undo ? "refund mark removed" : `refund issued${d.ref ? ` (${d.ref})` : ""}` });
    r.markModified("decision");
    await r.save();
    audit.log(req, "app_return_refund_issued", { organization: storeOrg(req), target: r.number, meta: { undo: d.undo, amount: r.decision.refundAmount } });
    res.send(r);
  })
);
// Staff view the customer's photos / video.
router.get(
  "/media/:id",
  ah(async (req, res) => {
    const m = await M.info(storeOrg(req), req.params.id);
    if (!m) throw new HttpError(404, "File not found");
    await M.stream(m.id, res, { req });
  })
);
// A 30-minute link to play / view the file in the browser without downloading it whole first (videos up to 300 MB).
router.get(
  "/media/:id/link",
  ah(async (req, res) => {
    const m = await M.info(storeOrg(req), req.params.id);
    if (!m) throw new HttpError(404, "File not found");
    const l = require("../utils/integration/core").signLink("media", m.id, 30);
    res.json({ url: new URL(l.url).pathname, kind: m.kind, size: m.size, expires_at: l.expires_at });
  })
);

/* ---------- cancellations from the app ---------- */
router.get(
  "/cancels",
  ah(async (req, res) => res.send(await AppCancel.find({ organization: storeOrg(req) }).sort({ createdAt: -1 }).limit(300).lean()))
);
router.post(
  "/cancels/:id/refunded",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ref: Joi.string().allow("").max(100).default(""), undo: Joi.boolean().default(false) }), req.body);
    const c = await AppCancel.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!c) throw new HttpError(404, "Not found");
    Object.assign(c, d.undo ? { refundDone: false, refundBy: "", refundAt: null, refundRef: "" } : { refundDone: true, refundBy: who(req), refundAt: new Date(), refundRef: d.ref });
    await c.save();
    audit.log(req, "app_cancel_refunded", { organization: storeOrg(req), target: c.orderName, meta: { undo: d.undo, amount: c.paidAmount } });
    res.send(c);
  })
);

/* ---------- reviews ---------- */
router.get(
  "/reviews",
  ah(async (req, res) => {
    const f = { organization: storeOrg(req) };
    if (req.query.status && req.query.status !== "all") f.status = String(req.query.status);
    res.send(await AppReview.find(f).sort({ createdAt: -1 }).limit(300).lean());
  })
);
router.post(
  "/reviews/:id/:action(approve|reject)",
  ah(async (req, res) => {
    const d = validate(Joi.object({ note: Joi.string().allow("").max(500).default("") }), req.body);
    const v = await AppReview.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!v) throw new HttpError(404, "Review not found");
    v.status = req.params.action === "approve" ? "approved" : "rejected";
    v.decision = { by: who(req), at: new Date(), note: d.note };
    await v.save();
    await E.reviewEvent(v, `review.${v.status}`);
    audit.log(req, "app_review_decision", { organization: storeOrg(req), target: v.orderName, meta: { status: v.status } });
    res.send(v);
  })
);

/* ---------- admin: API keys, webhooks, policy ---------- */
const adminOnly = (req, res, next) => (req.user?.superadmin || req.role === "admin" || req.membership?.role === "admin" ? next() : next(new HttpError(403, "Only admins manage API keys, webhooks and the policy")));
const keyOut = (k) => ({ _id: k._id, name: k.name, env: k.env, prefix: k.prefix, scopes: k.scopes, active: k.active, createdAt: k.createdAt, createdByName: k.createdByName, revokedAt: k.revokedAt, revokedByName: k.revokedByName, lastUsedAt: k.lastUsedAt });

router.get(
  "/keys",
  adminOnly,
  ah(async (req, res) => res.send({ env: C.ENV, keys: (await AppKey.find({ organization: storeOrg(req) }).sort({ createdAt: -1 }).lean()).map(keyOut) }))
);
// The key is in this response only — shown once on screen, never stored or logged.
router.post(
  "/keys",
  adminOnly,
  ah(async (req, res) => {
    const d = validate(Joi.object({ name: Joi.string().trim().min(2).max(80).required(), scopes: Joi.array().items(Joi.string().valid("read", "write")).min(1).default(["read", "write"]), replaces: Joi.string().hex().length(24) }), req.body);
    const { doc, key } = await C.createKey(storeOrg(req), req.user, d);
    if (d.replaces) {
      const old = await AppKey.findOneAndUpdate({ _id: d.replaces, organization: storeOrg(req), active: true }, { $set: { active: false, revokedAt: new Date(), revokedByName: who(req), replacedBy: doc._id } });
      if (old) audit.log(req, "app_key_revoked", { organization: storeOrg(req), target: old.prefix, meta: { replacedBy: doc.prefix } });
    }
    audit.log(req, "app_key_created", { organization: storeOrg(req), target: doc.prefix, meta: { name: doc.name, scopes: doc.scopes } });
    res.setHeader("Cache-Control", "no-store");
    res.status(201).send({ key, ...keyOut(doc.toObject()) });
  })
);
router.post(
  "/keys/:id/revoke",
  adminOnly,
  ah(async (req, res) => {
    const k = await AppKey.findOneAndUpdate({ _id: oid(req.params.id), organization: storeOrg(req), active: true }, { $set: { active: false, revokedAt: new Date(), revokedByName: who(req) } }, { new: true });
    if (!k) throw new HttpError(404, "Key not found or already off");
    audit.log(req, "app_key_revoked", { organization: storeOrg(req), target: k.prefix });
    res.send(keyOut(k.toObject()));
  })
);

router.get(
  "/webhooks",
  adminOnly,
  ah(async (req, res) => {
    const hooks = await AppWebhook.find({ organization: storeOrg(req) }, { secret: 0 }).sort({ createdAt: -1 }).lean();
    const recent = await AppWebhookDelivery.find({ organization: storeOrg(req) }, { payload: 0 }).sort({ at: -1 }).limit(100).lean();
    res.send({ hooks, recent });
  })
);
router.post(
  "/webhooks/:id/:action(disable|enable)",
  adminOnly,
  ah(async (req, res) => {
    const on = req.params.action === "enable";
    const h = await AppWebhook.findOneAndUpdate({ _id: oid(req.params.id), organization: storeOrg(req) }, { $set: on ? { active: true, failures: 0 } : { active: false, disabledAt: new Date(), disabledBy: who(req) } }, { new: true, projection: { secret: 0 } });
    if (!h) throw new HttpError(404, "Webhook not found");
    audit.log(req, on ? "app_webhook_enabled" : "app_webhook_disabled", { organization: storeOrg(req), target: h.url.slice(0, 200) });
    res.send(h);
  })
);

router.get(
  "/policy",
  ah(async (req, res) => res.send(await R.policyOf(storeOrg(req))))
);
router.put(
  "/policy",
  adminOnly,
  ah(async (req, res) => {
    const tags = Joi.array().items(Joi.string().trim().lowercase().max(60)).max(50);
    const d = validate(
      Joi.object({
        returns: Joi.object({
          windowDays: Joi.number().integer().min(0).max(365),
          saleNoReturn: Joi.boolean(),
          saleTags: tags,
          nonReturnableTags: tags,
          reasons: Joi.array().items(Joi.object({ code: Joi.string().trim().pattern(/^[a-z0-9_]{2,40}$/).required(), label: Joi.string().trim().max(80).required() })).min(1).max(20),
          videoRequired: Joi.boolean(),
          videoAllowed: Joi.boolean(),
          photoRequired: Joi.boolean(),
          minPhotos: Joi.number().integer().min(1).max(6),
          photosAllowed: Joi.boolean(),
          bankDeductionPct: Joi.number().min(0).max(100),
          policyText: Joi.string().allow("").max(5000),
        }),
        cancel: Joi.object({ windowMinutes: Joi.number().integer().min(0).max(60 * 24 * 30), beforeBookingOnly: Joi.boolean(), saleNoCancel: Joi.boolean() }),
        uploads: Joi.object({ imageMaxMb: Joi.number().min(1).max(20), videoMaxMb: Joi.number().min(1).max(300), maxFilesPerRequest: Joi.number().integer().min(1).max(20) }),
        reviews: Joi.object({ enabled: Joi.boolean(), maxPhotos: Joi.number().integer().min(0).max(10) }),
        delivery: Joi.object({ minDays: Joi.number().integer().min(0).max(60), maxDays: Joi.number().integer().min(0).max(90) }),
      }),
      req.body
    );
    await R.policyOf(storeOrg(req));
    const set = {};
    for (const [sec, v] of Object.entries(d)) for (const [k, x] of Object.entries(v || {})) set[`${sec}.${k}`] = x;
    const p = await AppPolicy.findOneAndUpdate({ organization: storeOrg(req) }, { $set: set }, { new: true });
    audit.log(req, "app_policy_changed", { organization: storeOrg(req), meta: { fields: Object.keys(set) } });
    res.send(p);
  })
);

module.exports = router;
