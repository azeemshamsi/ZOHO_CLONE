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
/* ---------- R2: staff screens ---------- */
const ST = () => require("../utils/returns/staff");
const asHttp = (e) => (e.code && e.status ? new HttpError(e.status, e.message) : e);
const itemsSchema = Joi.array().items(Joi.object({ line_id: Joi.string().max(100).required(), quantity: Joi.number().integer().min(1).max(1000).required() })).min(1).max(50);
// List with stage tabs + counts, search (return no. / order no. / AWB / phone / customer name), type and source filters.
router.get(
  "/returns-board",
  ah(async (req, res) => {
    const q = req.query;
    res.send(await ST().list(storeOrg(req), { tab: String(q.tab || "requested"), q: String(q.q || "").slice(0, 80), type: ["return", "replacement", "exchange", "refund_only"].includes(q.type) ? q.type : "", source: String(q.source || "").slice(0, 20) }));
  })
);
// An order to make a return on: its lines and reasons (open or needing an exception note).
router.get(
  "/order-offer",
  ah(async (req, res) => {
    try {
      res.send(await ST().offer(storeOrg(req), String(req.query.ref || "").slice(0, 80), await R.policyOf(storeOrg(req))));
    } catch (e) {
      throw asHttp(e);
    }
  })
);
const staffBody = {
  type: Joi.string().valid("return", "replacement", "exchange", "refund_only"),
  reason: Joi.string().max(60),
  items: itemsSchema,
  note: Joi.string().allow("").max(1000),
  exchangeFor: Joi.string().allow("").max(200),
  exception: Joi.string().allow("").max(500),
  refundMethod: Joi.string().valid("store_credit", "bank", "none", ""),
  charges: Joi.number().min(0).max(10000000),
};
// A return made by staff (from the list or the order): accepted straight away. Outside the rules (after the window,
// a reason not allowed for the product) it needs an exception note, kept on the return.
router.post(
  "/returns",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ...staffBody, ref: Joi.string().max(80).required(), type: staffBody.type.required(), reason: staffBody.reason.required(), items: itemsSchema.required() }), req.body);
    let r;
    try {
      r = await ST().staffCreate(storeOrg(req), d, { by: who(req), policy: await R.policyOf(storeOrg(req)) });
    } catch (e) {
      throw asHttp(e);
    }
    audit.log(req, "app_return_staff_create", { organization: storeOrg(req), target: r.number, meta: { order: r.orderName, type: r.type, exception: r.exception?.note || "" } });
    res.status(201).send(r);
  })
);
// Edit an open return (before pickup): money worked out again; every change written in its history and the audit log.
router.put(
  "/returns/:id",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ...staffBody, why: Joi.string().allow("").max(500) }), req.body);
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!r) throw new HttpError(404, "Request not found");
    let out;
    try {
      out = await ST().edit(r, d, { by: who(req), policy: await R.policyOf(storeOrg(req)) });
    } catch (e) {
      throw asHttp(e);
    }
    if (out.changes.length) audit.log(req, "app_return_edit", { organization: storeOrg(req), target: r.number, meta: { changes: out.changes.join("; ").slice(0, 900) } });
    res.send({ ...out.r.toObject(), changes: out.changes });
  })
);
router.post(
  "/returns/:id/:act(reopen|cancel)",
  ah(async (req, res) => {
    const d = validate(Joi.object({ note: Joi.string().allow("").max(1000).default("") }), req.body);
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!r) throw new HttpError(404, "Request not found");
    try {
      await ST()[req.params.act](r, { by: who(req), note: d.note });
    } catch (e) {
      throw asHttp(e);
    }
    audit.log(req, `app_return_${req.params.act}`, { organization: storeOrg(req), target: r.number, meta: { note: d.note, stage: r.stage } });
    res.send(r);
  })
);
router.get(
  "/returns/:id/slip",
  ah(async (req, res) => {
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) }).lean();
    if (!r) throw new HttpError(404, "Request not found");
    const o = await require("../models/ShopifyOrder").findById(r.order, { customer: 1, shippingAddress: 1 }).lean();
    ST().slip(r, o, res);
  })
);
// The free replacement order (100 % discount, tag "replacement", never COD) + zero-value delivery challan.
router.post(
  "/returns/:id/replacement-order",
  ah(async (req, res) => {
    const d = validate(Joi.object({ lines: Joi.array().items(Joi.object({ sku: Joi.string().max(60).required(), title: Joi.string().allow("").max(200), quantity: Joi.number().integer().min(1).max(100).default(1) })).max(20) }), req.body);
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!r) throw new HttpError(404, "Request not found");
    let out;
    try {
      out = await ST().replacementOrder(r, { lines: d.lines, by: who(req), user: req.user, policy: await R.policyOf(storeOrg(req)) });
    } catch (e) {
      throw asHttp(e);
    }
    audit.log(req, "app_return_replacement_order", { organization: storeOrg(req), target: r.number, meta: { order: out.order.name, label: out.label, challan: out.challan?.number || "" } });
    res.status(201).send({ return: r, order: { id: out.order._id, name: out.order.name, label: out.label, total: out.order.total, paymentMode: out.order.paymentMode, tags: out.order.tags }, challan: out.challan });
  })
);
/* ---------- R3: the courier pickup on the return record ---------- */
const PK = () => require("../utils/returns/pickup");
const pctx = (req) => ({ org: req.org, storeOrg: storeOrg(req), user: req.user });
const pkgSchema = Joi.object({ packageType: Joi.string().allow(""), weight: Joi.number().min(0).max(1000), length: Joi.number().min(0).max(1000), breadth: Joi.number().min(0).max(1000), height: Joi.number().min(0).max(1000) }).unknown(true);
const findReturn = async (req) => {
  const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
  if (!r) throw new HttpError(404, "Request not found");
  return r;
};
// The couriers that can be chosen (API = books by API; the others: book on their portal, enter the AWB).
router.get(
  "/pickup-couriers",
  ah(async (req, res) => {
    const CourierAccount = require("../models/CourierAccount");
    const { CARRIERS } = require("../utils/couriers");
    const list = await CourierAccount.find({ organization: storeOrg(req), active: true }, { name: 1, carrier: 1 }).lean();
    res.send(list.map((a) => ({ id: a._id, name: a.name, carrier: a.carrier, api: !!CARRIERS[a.carrier]?.reverse && !PK().NO_API.includes(a.carrier) })));
  })
);
router.post(
  "/returns/:id/pickup/quotes",
  ah(async (req, res) => {
    const d = validate(Joi.object({ pkg: pkgSchema.default({}), returnTo: Joi.string().allow("").max(60) }), req.body);
    try {
      res.send(await PK().quotes(pctx(req), await findReturn(req), d));
    } catch (e) {
      throw asHttp(e);
    }
  })
);
router.post(
  "/returns/:id/pickup",
  ah(async (req, res) => {
    const d = validate(Joi.object({ accountId: Joi.string().required(), pkg: pkgSchema.default({}), returnTo: Joi.string().allow("").max(60), manual: Joi.object({ awb: Joi.string().trim().max(40).allow(""), courierName: Joi.string().trim().max(60).allow("") }).default({}) }), req.body);
    const r = await findReturn(req);
    let out;
    try {
      out = await PK().book(pctx(req), r, { ...d, by: who(req) });
    } catch (e) {
      throw asHttp(e);
    }
    audit.log(req, "app_return_pickup_book", { organization: storeOrg(req), target: r.number, meta: { courier: out.pickup.courier, awb: out.pickup.awb, manual: !!d.manual.awb } });
    res.status(201).send({ return: r, pickup: out.pickup, warning: out.warning });
  })
);
router.post(
  "/returns/:id/pickup/cancel",
  ah(async (req, res) => {
    const d = validate(Joi.object({ force: Joi.boolean().default(false) }), req.body);
    const r = await findReturn(req);
    const awb = r.pickup?.awb;
    let out;
    try {
      out = await PK().cancel(r, { by: who(req), force: d.force });
    } catch (e) {
      throw asHttp(e);
    }
    audit.log(req, "app_return_pickup_cancel", { organization: storeOrg(req), target: r.number, meta: { awb } });
    res.send({ return: r, note: out.note });
  })
);
router.post(
  "/returns/:id/pickup/track",
  ah(async (req, res) => {
    const r = await findReturn(req);
    let t;
    try {
      t = await PK().track(r);
    } catch (e) {
      throw new HttpError(502, e.message);
    }
    res.send({ return: r, tracking: t });
  })
);
router.get(
  "/returns/:id/pickup/slip",
  ah(async (req, res) => {
    const r = await findReturn(req);
    let out;
    try {
      out = await PK().slip(pctx(req), r);
    } catch (e) {
      throw asHttp(e);
    }
    if (out.url) return res.send({ url: out.url });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${r.number}-pickup.pdf"`);
    res.send(out.pdf);
  })
);
router.get(
  "/challans",
  ah(async (req, res) => {
    const { AppChallan } = require("../models/Integration_App");
    res.send(await AppChallan.find({ organization: storeOrg(req) }).sort({ createdAt: -1 }).limit(300).lean());
  })
);
router.get(
  "/returns/:id",
  ah(async (req, res) => {
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) }).lean();
    if (!r) throw new HttpError(404, "Request not found");
    const ShopifyOrder = require("../models/ShopifyOrder");
    const o = await ShopifyOrder.findById(r.order, { name: 1, status: 1, total: 1, paymentMode: 1, deliveredAt: 1, lines: 1, customer: 1, shippingAddress: 1 }).lean();
    const EN = require("../utils/returns/engine");
    const st = EN.stageOf(r);
    let challan = null;
    if (r.replacementOrder?.challan) challan = await require("../models/Integration_App").AppChallan.findById(r.replacementOrder.challan, { number: 1, status: 1, total: 1 }).lean();
    res.send({ ...r, orderInfo: o, stage: st, stageLabel: EN.STAGES[st]?.label, editable: ST().EDITABLE.includes(st), reopenTo: EN.REOPEN[st] || null, challan });
  })
);
// Staff actions → stages (R1). "closed" = parcel received / replacement sent: received, then (until QC screens
// arrive with R4) straight to completed.
const ACTION_STAGE = { approve: "accepted", reject: "rejected", pickup_booked: "pickup_scheduled", picked_up: "picked_up", closed: "received" };
router.post(
  "/returns/:id/:action(approve|reject|pickup_booked|picked_up|closed)",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        note: Joi.string().allow("").max(1000).default(""),
        refundMethod: Joi.string().valid("store_credit", "bank", "none", "").default(""),
        refundAmount: Joi.number().min(0).max(10000000).allow(null),
        charges: Joi.number().min(0).max(10000000).default(0), // other charges taken off the refund
        courier: Joi.string().allow("").max(80),
        awb: Joi.string().allow("").max(60),
        trackingUrl: Joi.string().uri().allow("").max(500),
      }),
      req.body
    );
    const RS = require("../utils/returns/service");
    const EN = require("../utils/returns/engine");
    const r = await AppReturn.findOne({ _id: oid(req.params.id), organization: storeOrg(req) });
    if (!r) throw new HttpError(404, "Request not found");
    const action = req.params.action;
    if (action === "reject" && !d.note.trim()) throw new HttpError(400, "Say why it is rejected — the customer sees this");
    const policy = await R.policyOf(storeOrg(req));
    const set = {};
    if ((action === "approve" || action === "closed") && d.refundMethod) {
      const order = await require("../models/ShopifyOrder").findById(r.order).lean();
      const rp = EN.reasonPolicy(policy, r.reason);
      if (rp && d.refundMethod !== "none" && !rp.refundMethods.includes(d.refundMethod) && !d.note.trim()) throw new HttpError(400, `"${rp.label}" refunds by ${rp.refundMethods.join(" / ")} — add a note to make an exception`);
      const money = EN.refundFor({ type: r.type, items: r.items, order, reason: r.reason, method: d.refundMethod, charges: d.charges, policy });
      r.money = money;
      r.decision.refundMethod = d.refundMethod;
      r.decision.deductionPct = d.refundMethod === "bank" ? policy.returns.bankDeductionPct : 0;
      // Staff may enter another amount (logged); otherwise the rules' figure.
      r.decision.refundAmount = d.refundAmount ?? money.refund;
      r.markModified("money");
    }
    if (action === "approve" || action === "reject") Object.assign(r.decision, { by: who(req), at: new Date(), note: d.note });
    if (action === "pickup_booked") set.pickup = { courier: d.courier || "", awb: d.awb || "", trackingUrl: d.trackingUrl || "" };
    r.markModified("decision");
    try {
      await RS.move(r, ACTION_STAGE[action], { by: who(req), note: d.note, set });
      if (action === "closed") {
        await RS.move(r, "qc_completed", { by: who(req), silent: true, note: "no separate QC yet" });
        await RS.move(r, "completed", { by: who(req), silent: true });
      }
    } catch (e) {
      throw new HttpError(e.status || 409, e.message);
    }
    audit.log(req, "app_return_decision", { organization: storeOrg(req), target: r.number, meta: { action, stage: r.stage, refundMethod: r.decision.refundMethod || "", refundAmount: r.decision.refundAmount ?? null } });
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
          replacementPosting: Joi.string().valid("challan", "none"),
          policyText: Joi.string().allow("").max(5000),
          // R1: per-reason settings and product rules
          reasonPolicies: Joi.array()
            .items(
              Joi.object({
                code: Joi.string().trim().pattern(/^[a-z0-9_]{2,40}$/).required(),
                helpText: Joi.string().allow("").max(500),
                internalNote: Joi.string().allow("").max(500),
                windowDays: Joi.number().integer().min(0).max(365).allow(null),
                types: Joi.array().items(Joi.string().valid("return", "replacement", "exchange")).min(1),
                refundMethods: Joi.array().items(Joi.string().valid("store_credit", "bank")).min(1),
                refundShipping: Joi.boolean(),
                fee: Joi.object({ kind: Joi.string().valid("none", "percent", "fixed").required(), value: Joi.number().min(0).max(100000).default(0), tiers: Joi.array().items(Joi.object({ from: Joi.number().min(0).required(), value: Joi.number().min(0).required() })).max(10).default([]) }),
                storeCreditBonusPct: Joi.number().min(0).max(100),
                autoApprove: Joi.boolean().valid(false).messages({ "any.only": "Auto-approve stays off until the owner approves it" }),
                active: Joi.boolean(),
                sort: Joi.number().integer().min(0).max(100),
              })
            )
            .max(20),
          rules: Joi.array()
            .items(
              Joi.object({
                name: Joi.string().trim().min(1).max(80).required(),
                active: Joi.boolean().default(true),
                match: Joi.object({ kind: Joi.string().valid("sku", "tag", "sale", "collection", "default").required(), values: Joi.array().items(Joi.string().trim().max(120)).max(500).default([]) }).required(),
                action: Joi.string().valid("normal", "replacement_only", "exclude").required(),
                reasons: Joi.array().items(Joi.string().trim().max(40)).max(20).default([]),
                windowDays: Joi.number().integer().min(0).max(365).allow(null).default(null),
                message: Joi.string().allow("").max(300).default(""),
                sort: Joi.number().integer().min(0).max(1000).default(0),
              })
            )
            .max(100),
        }),
        cancel: Joi.object({ windowMinutes: Joi.number().integer().min(0).max(60 * 24 * 30), beforeBookingOnly: Joi.boolean(), saleNoCancel: Joi.boolean() }),
        uploads: Joi.object({ imageMaxMb: Joi.number().min(1).max(20), videoMaxMb: Joi.number().min(1).max(300), maxFilesPerRequest: Joi.number().integer().min(1).max(20) }),
        reviews: Joi.object({ enabled: Joi.boolean(), maxPhotos: Joi.number().integer().min(0).max(10) }),
        delivery: Joi.object({ minDays: Joi.number().integer().min(0).max(60), maxDays: Joi.number().integer().min(0).max(90) }),
      }),
      req.body
    );
    const cur = await R.policyOf(storeOrg(req));
    const rr = d.returns || {};
    if (rr.rules) {
      const names = rr.rules.map((x) => x.name.toLowerCase());
      const dup = names.find((n, i) => names.indexOf(n) !== i);
      if (dup) throw new HttpError(400, `Two rules are called "${dup}" — give each rule its own name`);
      for (const x of rr.rules) if (x.match.kind !== "default" && x.match.kind !== "sale" && !x.match.values.length) throw new HttpError(400, `Rule "${x.name}": add at least one ${x.match.kind}`);
    }
    const codes = new Set((rr.reasons || cur.returns.reasons).map((x) => x.code));
    for (const x of rr.reasonPolicies || []) if (!codes.has(x.code)) throw new HttpError(400, `Unknown reason "${x.code}"`);
    for (const x of rr.rules || []) for (const c of x.reasons) if (!codes.has(c)) throw new HttpError(400, `Rule "${x.name}": unknown reason "${c}"`);
    const set = {};
    for (const [sec, v] of Object.entries(d)) for (const [k, x] of Object.entries(v || {})) set[`${sec}.${k}`] = x;
    const p = await AppPolicy.findOneAndUpdate({ organization: storeOrg(req) }, { $set: set }, { new: true });
    audit.log(req, "app_policy_changed", { organization: storeOrg(req), meta: { fields: Object.keys(set) } });
    res.send(p);
  })
);

module.exports = router;
