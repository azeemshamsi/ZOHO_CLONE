/**
 * M8 — Marketing → Tracking page: the look and extras of the buyer's tracking page (ordexago.com/t/…), its views and
 * the delivery ratings buyers left. Mounted at /api/marketing/track-page (marketing permission).
 * The Google review link is one link shown to every buyer after delivery — the page never asks only happy buyers.
 */
const router = require("express").Router();
const Joi = require("joi");
const { ah, validate } = require("../utils/http");
const MarketingConfig = require("../models/MarketingConfig");
const ShopifyOrder = require("../models/ShopifyOrder");
const audit = require("../utils/audit");
const TP = require("../utils/marketing/trackPage");

const url = Joi.string().trim().max(1000).uri({ scheme: ["https", "http"] }).allow("");
const schema = Joi.object({
  logoUrl: url,
  accent: Joi.string().trim().pattern(/^#[0-9a-fA-F]{6}$/).allow(""),
  banner: Joi.object({ text: Joi.string().trim().max(200).allow(""), image: url, url }),
  products: Joi.array().max(4).items(Joi.object({ title: Joi.string().trim().max(120).required(), url: url.required(), image: url, price: Joi.number().min(0).max(10000000).allow(null) })),
  productsTitle: Joi.string().trim().max(60).allow(""),
  videoUrl: url,
  videoTitle: Joi.string().trim().max(60).allow(""),
  reviewUrl: url,
  rating: Joi.boolean(),
});

router.get(
  "/",
  ah(async (req, res) => {
    const settings = await TP.settingsOf(req.org);
    const since = new Date(Date.now() - 90 * 86400000);
    const rated = await ShopifyOrder.find({ organization: req.org, trackRating: { $exists: true } }, { name: 1, trackRating: 1, customer: 1 }).sort({ "trackRating.at": -1 }).limit(500).lean();
    const recent = rated.filter((o) => new Date(o.trackRating?.at || 0) >= since);
    const views = await ShopifyOrder.find({ organization: req.org, trackViews: { $gt: 0 }, orderDate: { $gte: since } }, { trackViews: 1 }).lean();
    const sample = await ShopifyOrder.findOne({ organization: req.org, trackCode: { $exists: true } }, { trackCode: 1, name: 1, status: 1 }).sort({ orderDate: -1 }).lean();
    const dist = [1, 2, 3, 4, 5].map((n) => recent.filter((o) => o.trackRating.stars === n).length);
    res.json({
      settings,
      stats: {
        days: 90,
        pagesOpened: views.length,
        views: views.reduce((a, o) => a + (o.trackViews || 0), 0),
        ratings: recent.length,
        average: recent.length ? Math.round((recent.reduce((a, o) => a + o.trackRating.stars, 0) / recent.length) * 10) / 10 : null,
        dist,
      },
      ratings: rated.slice(0, 50).map((o) => ({ id: o._id, order: o.name, name: String(o.customer?.name || "").trim().split(/\s+/)[0] || "", ...o.trackRating })),
      sample: sample ? { order: sample.name, status: sample.status, link: TP.linkOf(sample.trackCode) } : null,
    });
  }),
);

router.put(
  "/",
  ah(async (req, res) => {
    const d = validate(schema, req.body || {});
    const before = await TP.settingsOf(req.org);
    const next = { ...before, ...d };
    await MarketingConfig.updateOne({ organization: req.org }, { $set: { trackPage: next } }, { upsert: true });
    await audit.log(req, "track_page_changed", { target: "Tracking page" });
    res.json({ settings: next });
  }),
);

module.exports = router;
