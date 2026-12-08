/**
 * Test copy only (mounted when SANDBOX=1): create made-up orders through the real Shopify intake code and move
 * them through courier statuses, so the app can test every screen and webhook. Never available on live.
 */
const router = require("express").Router();
const Joi = require("joi");
const sandbox = require("../config/sandbox");
const ShopifyOrder = require("../models/ShopifyOrder");
const { ApiError } = require("../utils/integration/core");
const S = require("../utils/integration/serialize");
const { fakeOrder } = require("../utils/integration/fakeShopify");

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
router.use((req, res, next) => (sandbox.on ? next() : res.status(404).json({ error: { code: "not_found", message: "Sandbox only" } })));
const check = (schema, data) => {
  const { error, value } = schema.validate(data, { abortEarly: true, stripUnknown: true });
  if (error) throw new ApiError(400, "invalid_request", error.details[0].message.replace(/"/g, ""));
  return value;
};

router.post(
  "/orders",
  ah(async (req, res) => {
    const d = check(
      Joi.object({
        phone: Joi.string().trim().max(20).required(),
        name: Joi.string().trim().max(100).default("Test Customer"),
        email: Joi.string().trim().email().allow("").default(""),
        payment: Joi.string().valid("cod", "cod_tagged", "prepaid_cashfree", "store_credit_cod", "store_credit_online").default("cod_tagged"),
        tags: Joi.array().items(Joi.string().max(40)).max(10).default([]),
        minutes_ago: Joi.number().min(0).max(60 * 24 * 60).default(0),
        lines: Joi.array().items(Joi.object({ sku: Joi.string().max(60).required(), title: Joi.string().max(200), quantity: Joi.number().integer().min(1).max(20).default(1), price: Joi.number().min(1).max(1000000).required(), variantId: Joi.number().integer().min(1).max(1e12), discount: Joi.number().min(0).default(0), tags: Joi.array().items(Joi.string().max(40)).default([]) })).min(1).max(10).required(),
        address: Joi.object({ address1: Joi.string().max(200), city: Joi.string().max(80), province: Joi.string().max(80), zip: Joi.string().pattern(/^[1-9]\d{5}$/) }).default({}),
      }),
      req.body
    );
    const { normalise, upsert } = require("../utils/shopify/sync");
    const last = await ShopifyOrder.findOne({ organization: req.org }).sort({ orderNumber: -1 }).lean();
    const number = Math.max(900000, (last?.orderNumber || 0) + 1);
    const raw = fakeOrder({ number, phone: d.phone, name: d.name, email: d.email, lines: d.lines, pay: d.payment, tags: d.tags, createdAt: new Date(Date.now() - d.minutes_ago * 60000), address: d.address });
    await upsert(req.org, normalise(raw));
    const o = await ShopifyOrder.findOne({ organization: req.org, shopifyId: raw.id });
    res.locals.changed = { sandboxOrder: o.name };
    res.status(201).json({ data: S.orderOut(o.toObject()) });
  })
);

// Move an order along as a courier would: packed → ready_to_ship (fake AWB) → shipped → out_for_delivery →
// delivered, or rto. Also: cod_paid (cash collected and marked paid, as Shopify would show it).
router.post(
  "/orders/:ref/advance",
  ah(async (req, res) => {
    const d = check(Joi.object({ to: Joi.string().valid("packed", "ready_to_ship", "shipped", "out_for_delivery", "delivered", "rto", "cod_paid", "cancelled").required(), days_ago: Joi.number().min(0).max(60).default(0) }), req.body);
    const o = await require("./integrationApi").findOrder(req.org, req.params.ref);
    await require("../utils/integration/sandboxOps").advance(o, d.to, { daysAgo: d.days_ago });
    res.locals.changed = { sandboxOrder: o.name, to: d.to };
    res.json({ data: S.orderOut(o.toObject()) });
  })
);

module.exports = router;
