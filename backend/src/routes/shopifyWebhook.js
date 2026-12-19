// Shopify webhooks (orders/create, orders/updated, returns/*). No login: verified with the app's client secret.
const crypto = require("crypto");
const router = require("express").Router();
const ShopifyStore = require("../models/ShopifyStore");
const { syncSoon } = require("../utils/shopify/sync");

router.post("/:storeId", async (req, res) => {
  try {
    const store = await ShopifyStore.findById(req.params.storeId).catch(() => null);
    const hmac = req.get("X-Shopify-Hmac-Sha256") || "";
    if (!store?.clientSecret || !Buffer.isBuffer(req.body)) return res.status(401).end();
    const digest = crypto.createHmac("sha256", store.clientSecret).update(req.body).digest("base64");
    const a = Buffer.from(digest);
    const b = Buffer.from(hmac);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).end();
    const topic = String(req.get("X-Shopify-Topic") || "");
    res.status(200).send("ok");
    // R5: returns/* → the return list; orders → a quick sync
    if (topic.startsWith("returns/")) {
      let body = null;
      try {
        body = JSON.parse(req.body.toString("utf8"));
      } catch {}
      if (body)
        require("../utils/returns/shopifySync")
          .onWebhook(store, topic, body)
          .catch((e) => console.error(`[shopify returns webhook] ${topic}: ${e.message}`));
    } else syncSoon(store);
  } catch {
    res.status(200).send("ok");
  }
});

module.exports = router;
