/**
 * Daily marketplace stock (utils/marketStock.js) for Amazon (daily MTR report) and Flipkart (Orders report):
 * /api/daily-stock/:source/preview · /apply · GET / · /:id/received. Permission: that marketplace's sales page.
 */
const router = require("express").Router({ mergeParams: true });
const Joi = require("joi");
const { ah, validate, HttpError } = require("../utils/http");
const MS = require("../utils/marketStock");

const MAX = 25 * 1024 * 1024;
const filesJoi = Joi.array().items(Joi.object({ name: Joi.string().max(300).required(), data: Joi.string().max(Math.ceil(MAX * 1.4)).required() })).min(1).max(20).required();
const decode = (files) => files.map((f) => ({ name: f.name, data: Buffer.from(f.data, "base64") }));
const fail = (e) => (e instanceof HttpError ? e : new HttpError(e.status || 400, e.message));
const src = (req) => {
  const s = String(req.params.source || "");
  if (!MS.LABEL[s]) throw new HttpError(404, "Unknown marketplace");
  return s;
};

router.post(
  "/:source/preview",
  ah(async (req, res) => {
    const source = src(req);
    const d = validate(Joi.object({ files: filesJoi, ownWarehouses: Joi.string().trim().allow("").max(200).default("KNSF") }), req.body);
    try {
      res.send(await MS.preview(req.org, decode(d.files), { ownWarehouses: d.ownWarehouses, source }));
    } catch (e) {
      throw fail(e);
    }
  })
);
router.post(
  "/:source/apply",
  ah(async (req, res) => {
    const source = src(req);
    const d = validate(Joi.object({ planId: Joi.string().required() }), req.body);
    try {
      res.send(await MS.apply({ org: req.org, user: req.user }, d.planId, source));
    } catch (e) {
      throw fail(e);
    }
  })
);
router.get(
  "/:source",
  ah(async (req, res) => res.send(await MS.list(req.org, { source: src(req), state: String(req.query.state || "awaiting_scan"), q: String(req.query.q || "") })))
);
router.post(
  "/:source/:id/received",
  ah(async (req, res) => {
    const source = src(req);
    try {
      res.send({ done: await MS.receive(req.org, req.params.id, req.user, source) });
    } catch (e) {
      throw fail(e);
    }
  })
);

module.exports = router;
