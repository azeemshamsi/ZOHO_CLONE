/**
 * Amazon order processing (Selling Partner API): the connection, order sync into Store → Orders, confirming
 * self-ship tracking to Amazon, and Easy Ship pickups and labels. Mounted at /api/amazon-orders.
 * Orders themselves are listed, invoiced and booked through /api/shopify/orders like Shopify orders.
 */
const router = require("express").Router();
const Joi = require("joi");
const { ah, validate, HttpError } = require("../utils/http");
const AmazonAccount = require("../models/AmazonAccount");
const ShopifyOrder = require("../models/ShopifyOrder");
const Item = require("../models/Item");
const { tokenFor, call } = require("../utils/amazon/client");
const AO = require("../utils/amazon/orders");
const AS = require("../utils/amazon/ship");
const { resolvePackage } = require("../utils/shopify/package");

const audit = require("../utils/audit");
const devices = require("../utils/devices");
const fail = (e) => (e instanceof HttpError ? e : new HttpError(400, e.message));

router.get(
  "/account",
  ah(async (req, res) => {
    const a = await AmazonAccount.findOne({ organization: req.org });
    res.send(a ? a.toJSON() : null);
  })
);

router.put(
  "/account",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        name: Joi.string().trim().max(80).allow(""),
        sellerId: Joi.string().trim().max(40).allow(""),
        clientId: Joi.string().trim().max(200).allow(""),
        clientSecret: Joi.string().trim().max(300).allow(""), // blank = keep
        refreshToken: Joi.string().trim().max(1000).allow(""), // blank = keep
        syncFrom: Joi.date().allow(null, ""),
        autoSync: Joi.boolean(),
        invoiceBy: Joi.string().valid("ordexago", "amazon"),
        invoiceStatus: Joi.string().valid("draft", "sent"),
        invoiceWhen: Joi.string().valid("staff", "auto"),
        ledger: Joi.string().allow(""),
        shippingSac: Joi.string().trim().max(10).allow(""),
        appId: Joi.string().trim().max(120).allow("").pattern(/^(amzn1\.(sp\.solution|sellerapps\.app)\.[A-Za-z0-9-]+)?$/).messages({ "string.pattern.base": "The app ID starts with amzn1.sp.solution… (Solution Provider Portal → your app)" }),
      }),
      req.body
    );
    let a = await AmazonAccount.findOne({ organization: req.org });
    if (!a) a = new AmazonAccount({ organization: req.org });
    const credsChanged = ["clientId", "clientSecret", "refreshToken"].some((k) => d[k] && d[k] !== a[k]);
    for (const k of ["name", "sellerId", "clientId", "appId", "autoSync", "invoiceBy", "invoiceWhen", "invoiceStatus", "ledger", "shippingSac"]) if (d[k] !== undefined) a[k] = d[k];
    if (d.clientSecret) a.clientSecret = d.clientSecret;
    if (d.refreshToken) a.refreshToken = d.refreshToken;
    if (d.syncFrom !== undefined) a.syncFrom = d.syncFrom || undefined;
    if (credsChanged) {
      a.accessToken = "";
      a.tokenExpires = undefined;
    }
    // Check the keys: a token, then a one-order search.
    let firstConnect = false;
    if (a.clientId && a.clientSecret && a.refreshToken && (credsChanged || !a.connected)) {
      try {
        await tokenFor(a);
        await AO.probe(a);
        firstConnect = !a.connected;
        a.connected = true;
        a.sync = { ...(a.sync?.toObject ? a.sync.toObject() : a.sync), error: "" };
      } catch (e) {
        a.connected = false;
        await a.save();
        throw new HttpError(400, e.message);
      }
    }
    if (!a.syncFrom) a.syncFrom = new Date(Date.now() - 7 * 86400000);
    // Orders placed from today are invoiced by OrdexaGo; earlier ones come in through the monthly MTR import.
    if (!a.invoiceFrom) a.invoiceFrom = new Date();
    await a.save();
    if (firstConnect) AO.syncAccount(a).catch((e) => console.error("Amazon sync failed:", e.message));
    res.send(a.toJSON());
  })
);

router.delete(
  "/account",
  ah(async (req, res) => {
    await AmazonAccount.deleteOne({ organization: req.org });
    res.send({ ok: true });
  })
);

router.post(
  "/sync",
  ah(async (req, res) => {
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a?.connected) throw new HttpError(400, "Connect Amazon first (Store → Amazon)");
    if (a.sync?.running && a.sync.startedAt > new Date(Date.now() - 30 * 60000)) return res.send({ running: true });
    AO.syncAccount(a, { full: !!req.body?.full }).catch((e) => console.error("Amazon sync failed:", e.message));
    res.send({ running: true });
  })
);

/* ---------------- stock to Amazon ---------------- */
// What would be sent (reads Amazon's listings now; sends nothing).
router.post(
  "/stock/preview",
  ah(async (req, res) => {
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a?.connected) throw new HttpError(400, "Connect Amazon first");
    try {
      res.send(await require("../utils/amazon/inventory").preview(a));
    } catch (e) {
      throw fail(e);
    }
  })
);
// Link an Amazon SKU to an OrdexaGo item (or unlink it: itemId blank). One item per Amazon SKU.
router.post(
  "/stock/link",
  ah(async (req, res) => {
    const d = validate(Joi.object({ amazonSku: Joi.string().trim().max(80).required(), itemId: Joi.string().hex().length(24).allow("") }), req.body);
    const Item = require("../models/Item");
    // matched in JS: the database here doesn't run regular expressions
    const holders = (await Item.find({ organization: req.org, amazonSkus: { $exists: true, $ne: [] } }, { amazonSkus: 1 }).lean()).filter((i) => (i.amazonSkus || []).some((x) => x.toLowerCase() === d.amazonSku.toLowerCase()));
    for (const h of holders) await Item.updateOne({ _id: h._id, organization: req.org }, { $set: { amazonSkus: h.amazonSkus.filter((x) => x.toLowerCase() !== d.amazonSku.toLowerCase()) } });
    let item = null;
    if (d.itemId) {
      item = await Item.findOne({ _id: d.itemId, organization: req.org });
      if (!item) throw new HttpError(404, "Item not found");
      item.amazonSkus = [...new Set([...(item.amazonSkus || []).filter((x) => x.toLowerCase() !== d.amazonSku.toLowerCase()), d.amazonSku])];
      await item.save();
    }
    await audit.log(req, "amazon_sku_link", { target: d.amazonSku, meta: { item: item ? item.name : "(unlinked)" } }).catch?.(() => {});
    const a = await AmazonAccount.findOne({ organization: req.org });
    // the same Amazon list (read in the last day), matched again
    res.send(a?.connected ? await require("../utils/amazon/inventory").preview(a, { fresh: false }) : { rows: [], items: [] });
  })
);

// Amazon SKUs with no OrdexaGo item that are on Shopify: create the items from Shopify (no stock — stock comes
// from purchases / the stock import). Only items; nothing is sent to Amazon.
router.post(
  "/stock/from-shopify",
  ah(async (req, res) => {
    const d = validate(Joi.object({ skus: Joi.array().items(Joi.string().trim().max(80)).min(1).max(1000).required() }), req.body);
    const SI = require("../utils/stockImport");
    const shop = await SI.shopifyStoreOf(req.org);
    if (!shop) throw new HttpError(400, "Shopify isn't connected for this company");
    const found = await SI.findOnShopify(shop, d.skus).catch((e) => {
      throw new HttpError(400, `Couldn't read Shopify: ${e.message}`);
    });
    const { itemFor } = require("../utils/shopify/catalog");
    const Item = require("../models/Item");
    let created = 0;
    const cache = new Map();
    for (const line of found.values()) {
      const { item, created: made } = await itemFor(req.org, line, shop, cache);
      if (line.inventoryItemId && item.shopifyVariantId === line.variantId && !item.shopifyInventoryItemId) await Item.updateOne({ _id: item._id }, { shopifyInventoryItemId: line.inventoryItemId });
      if (made) created++;
    }
    await audit.log(req, "amazon_items_from_shopify", { target: `${created} items`, meta: { asked: d.skus.length, found: found.size } }).catch?.(() => {});
    const a = await AmazonAccount.findOne({ organization: req.org });
    const r = a?.connected ? await require("../utils/amazon/inventory").preview(a, { fresh: false }) : { rows: [], items: [] };
    res.send({ ...r, created, found: found.size, notOnShopify: d.skus.length - found.size });
  })
);

router.put(
  "/stock",
  ah(async (req, res) => {
    const d = validate(Joi.object({ on: Joi.boolean(), buffer: Joi.number().integer().min(0).max(1000) }), req.body);
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a?.connected) throw new HttpError(400, "Connect Amazon first");
    const was = a.stockSync?.on === true;
    a.stockSync = { ...(a.stockSync || {}), ...d };
    a.markModified("stockSync");
    await a.save();
    await audit.log(req, "amazon_stock_sync", { target: a.name, meta: d }).catch?.(() => {});
    if (a.stockSync.on && !was) require("../utils/amazon/inventory").syncStock(a).catch((e) => console.error("Amazon stock sync failed:", e.message));
    res.send(a.toJSON());
  })
);
router.post(
  "/stock/sync",
  ah(async (req, res) => {
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a?.stockSync?.on) throw new HttpError(400, "Turn on stock to Amazon first");
    if (a.stockSync.running && new Date(a.stockSync.startedAt) > new Date(Date.now() - 60 * 60000)) return res.send({ running: true });
    require("../utils/amazon/inventory").syncStock(a).catch((e) => console.error("Amazon stock sync failed:", e.message));
    res.send({ running: true });
  })
);

/* ---------------- order actions ---------------- */
async function orderOf(req) {
  const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: await AO.storeOrgFor(req.org), channel: "amazon" });
  if (!o) throw new HttpError(404, "Amazon order not found");
  await devices.amazonData(req, "amazon_order_action", o.name, { action: req.path.split("/").slice(3).join("/"), orderId: String(o._id) });
  return o;
}
const pkgJoi = Joi.object({ packageType: Joi.string().allow("", null), weight: Joi.number().min(0).allow(null, ""), length: Joi.number().min(0).allow(null, ""), breadth: Joi.number().min(0).allow(null, ""), height: Joi.number().min(0).allow(null, "") }).default({});

async function pkgOf(o, input) {
  const items = new Map((await Item.find({ _id: { $in: o.lines.map((l) => l.item).filter(Boolean) } }).lean()).map((i) => [String(i._id), i]));
  const p = await resolvePackage(o, input, o.organization, items);
  if (!p) throw new HttpError(400, "Its products have no package type — choose a package or enter the weight and size");
  return p;
}

// Address typed in from Seller Central, while Amazon doesn't give it to the app (restricted role).
router.put(
  "/orders/:id/address",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        name: Joi.string().trim().max(120).required(),
        phone: Joi.string().trim().pattern(/^[0-9+ -]{8,16}$/).required().messages({ "string.pattern.base": "Enter a valid phone number" }),
        address1: Joi.string().trim().max(200).required(),
        address2: Joi.string().trim().max(200).allow(""),
        city: Joi.string().trim().max(80).required(),
        state: Joi.string().trim().max(60).required(),
        zip: Joi.string().trim().pattern(/^\d{6}$/).required().messages({ "string.pattern.base": "PIN code is 6 digits" }),
      }),
      req.body
    );
    const o = await orderOf(req);
    if (o.shipment?.awb) throw new HttpError(409, "The shipment is already booked — cancel it first to change the address");
    const { stateCode } = require("../utils/import/common");
    const addr = { ...(o.shippingAddress?.toObject ? o.shippingAddress.toObject() : o.shippingAddress || {}), name: d.name, phone: d.phone, address1: d.address1, address2: d.address2 || "", city: d.city, province: d.state, state: stateCode(d.state) || "", zip: d.zip, country: "India" };
    if (!addr.state) throw new HttpError(400, "Choose the state");
    o.shippingAddress = addr;
    o.billingAddress = addr;
    o.customer = { ...(o.customer?.toObject ? o.customer.toObject() : o.customer || {}), name: d.name, phone: d.phone };
    o.amazon = { ...(o.amazon || {}), addressManual: { at: new Date(), by: req.user?.name || req.user?.email || "" } };
    o.markModified("amazon");
    await o.save();
    res.send({ ok: true, shippingAddress: o.shippingAddress, customer: o.customer });
  })
);

// Tell Amazon the courier and AWB again (when it failed at booking).
router.post(
  "/orders/:id/confirm",
  ah(async (req, res) => {
    const o = await orderOf(req);
    try {
      await AS.confirmShipment(o);
    } catch (e) {
      o.amazon = { ...o.amazon, confirmError: e.message };
      o.markModified("amazon");
      await o.save();
      throw fail(e);
    }
    res.send({ ok: true, confirmedAt: o.amazon.confirmedAt });
  })
);

/* ---------------- Seller Flex ---------------- */
const FX = () => require("../utils/amazon/flex");
router.put(
  "/flex",
  ah(async (req, res) => {
    const d = validate(Joi.object({ on: Joi.boolean(), locationId: Joi.string().trim().allow("").max(80), orders: Joi.boolean(), stock: Joi.boolean(), buffer: Joi.number().integer().min(0).max(1000) }), req.body);
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a?.connected) throw new HttpError(400, "Connect Amazon first");
    if (d.on && !(d.locationId ?? a.flex?.locationId)) throw new HttpError(400, "Enter the Seller Flex location (warehouse) ID");
    const was = { ...(a.flex || {}) };
    a.flex = { ...(a.flex || {}), ...d };
    if (d.locationId !== undefined && d.locationId !== was.locationId) a.flex = { ...a.flex, pushed: {}, unknown: [], ordersAt: null };
    a.markModified("flex");
    await a.save();
    await audit.log(req, "amazon_flex_settings", { target: a.name, meta: d }).catch?.(() => {});
    res.send(a.toJSON());
  })
);
// Run now (orders, then stock).
router.post(
  "/flex/sync",
  ah(async (req, res) => {
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a?.flex?.on) throw new HttpError(400, "Turn Seller Flex on first");
    try {
      const orders = a.flex.orders === false ? { skipped: true } : await FX().syncOrders(a);
      const stock = a.flex.stock ? await FX().syncStock(a) : { skipped: true };
      res.send({ orders, stock });
    } catch (e) {
      throw fail(e);
    }
  })
);
// What would go to the Flex location (nothing is sent).
router.get(
  "/flex/stock-preview",
  ah(async (req, res) => {
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a) throw new HttpError(400, "Connect Amazon first");
    const rows = await FX().stockPlan(a);
    res.send({ count: rows.length, rows: rows.slice(0, 500) });
  })
);
router.post(
  "/orders/:id/flex/pack",
  ah(async (req, res) => {
    const d = validate(Joi.object({ pkg: pkgJoi }), req.body);
    const o = await orderOf(req);
    try {
      const p = await pkgOf(o, d.pkg);
      res.send(await FX().pack(o, { length: p.length, breadth: p.breadth, height: p.height, weight: p.weight }));
    } catch (e) {
      throw fail(e);
    }
  })
);
router.get(
  "/orders/:id/flex/invoice",
  ah(async (req, res) => {
    const o = await orderOf(req);
    try {
      const pdf = await FX().amazonInvoice(o);
      res.set("Content-Type", "application/pdf").set("Content-Disposition", `inline; filename="amazon-invoice-${o.name}.pdf"`).send(pdf);
    } catch (e) {
      throw fail(e);
    }
  })
);

router.post(
  "/orders/:id/easyship/slots",
  ah(async (req, res) => {
    const d = validate(Joi.object({ pkg: pkgJoi }), req.body);
    const o = await orderOf(req);
    try {
      const pkg = await pkgOf(o, d.pkg);
      res.send({ pkg, slots: await AS.handoverSlots(o, pkg) });
    } catch (e) {
      throw fail(e);
    }
  })
);

router.post(
  "/orders/:id/easyship/schedule",
  ah(async (req, res) => {
    const d = validate(Joi.object({ slotId: Joi.string().required(), pkg: pkgJoi }), req.body);
    const o = await orderOf(req);
    try {
      const pkg = await pkgOf(o, d.pkg);
      res.send(await AS.schedule(o, { slotId: d.slotId, pkg }));
    } catch (e) {
      throw fail(e);
    }
  })
);

// Fetch Amazon's label (once it's ready the order's label link serves the PDF).
router.post(
  "/orders/:id/easyship/label",
  ah(async (req, res) => {
    const o = await orderOf(req);
    try {
      res.send(await AS.fetchLabel(o));
    } catch (e) {
      throw fail(e);
    }
  })
);

// Read-only check of what the saved keys can reach: the token, the account's marketplaces, then an orders
// search in both Orders API versions. Shows which step Amazon refuses, so a 403 can be traced to its cause.
router.post(
  "/check",
  ah(async (req, res) => {
    const a = await AmazonAccount.findOne({ organization: req.org });
    if (!a?.clientId || !a.clientSecret || !a.refreshToken) throw new HttpError(400, "Save the client ID, client secret and refresh token first");
    const steps = [];
    const step = async (name, fn) => {
      try {
        steps.push({ name, ok: true, detail: (await fn()) || "" });
      } catch (e) {
        steps.push({ name, ok: false, detail: e.message });
      }
      return steps[steps.length - 1].ok;
    };
    const mp = a.marketplaceId || "A21TJRUUN4KGV";
    const since = new Date(Date.now() - 7 * 86400000).toISOString();
    a.accessToken = "";
    a.tokenExpires = undefined;
    if (await step("Login with Amazon (client ID, secret, refresh token)", async () => (await tokenFor(a), "Token issued"))) {
      await step("Selling accounts this token can reach", async () => {
        const r = await call(a, "GET", "/sellers/v1/marketplaceParticipations");
        const list = (r.payload || []).map((p) => `${p.marketplace?.name || "?"} (${p.marketplace?.id || "?"})${p.marketplace?.id === mp ? " ✓" : ""}`);
        if (!(r.payload || []).some((p) => p.marketplace?.id === mp || p.marketplace?.name === "Amazon.in")) throw new Error(`Amazon.in isn't among them: ${list.join(", ") || "none"}`);
        return list.join(", ");
      });
      await step("Account this token belongs to", async () => {
        const r = await call(a, "GET", "/sellers/v1/account");
        const p = r.payload || r;
        const stores = (p.marketplaceLevelAttributes || []).map((m) => `${m.storeName || "?"} (${m.marketplace?.name || m.marketplace?.id || "?"})`);
        return [p.businessInfo?.businessName || p.businessInfo?.legalName, stores.join(", ")].filter(Boolean).join(" — ") || "Amazon gave no name";
      });
      await step("Orders (Orders API v0), last 30 days, all channels", async () => {
        const r = await call(a, "GET", "/orders/v0/orders", { query: { MarketplaceIds: mp, CreatedAfter: new Date(Date.now() - 30 * 86400000).toISOString(), MaxResultsPerPage: 20 } });
        const os = r.payload?.Orders || [];
        if (!os.length) return "OK — Amazon returned no orders for this account";
        return `OK — ${os.length}${r.payload?.NextToken ? "+" : ""} orders, e.g. ${os.slice(0, 5).map((o) => `${o.AmazonOrderId} (${o.FulfillmentChannel}, ${o.OrderStatus})`).join(", ")}`;
      });
      const oid = String(req.body?.orderId || "").trim();
      if (/^\d{3}-\d{7}-\d{7}$/.test(oid))
        await step(`Look up order ${oid}`, async () => {
          const r = await call(a, "GET", `/orders/v0/orders/${oid}`);
          return `Found — ${r.payload?.OrderStatus || ""}, ${r.payload?.FulfillmentChannel || ""}, placed ${r.payload?.PurchaseDate || ""}`;
        });
      await step("Orders (Orders API 2026-01-01)", async () => {
        const r = await call(a, "GET", AO.SEARCH, { query: { marketplaceIds: mp, createdAfter: since, maxResultsPerPage: 1 } });
        return `OK — ${(r.orders || []).length ? "orders found" : "no orders in the last 7 days"}`;
      });
    }
    await a.save().catch(() => {});
    res.send({ steps, at: new Date() });
  })
);

// "Connect with Amazon": the two addresses to paste in the app (Solution Provider Portal → Edit App), and the start.
router.get(
  "/oauth/uris",
  ah(async (req, res) => {
    const O = require("../utils/amazon/oauth");
    res.send({ loginUri: O.loginUri(), redirectUri: O.redirectUri() });
  })
);
router.post(
  "/oauth/start",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        draft: Joi.boolean().default(true),
        // saved on the way, so the button works straight after typing them
        appId: Joi.string().trim().max(120).allow("").pattern(/^(amzn1\.(sp\.solution|sellerapps\.app)\.[A-Za-z0-9-]+)?$/).messages({ "string.pattern.base": "The app ID starts with amzn1.sp.solution… (Solution Provider Portal → your app)" }),
        clientId: Joi.string().trim().max(200).allow(""),
        clientSecret: Joi.string().trim().max(300).allow(""),
      }),
      req.body || {}
    );
    let a = await AmazonAccount.findOne({ organization: req.org });
    if (!a) a = new AmazonAccount({ organization: req.org });
    if (d.appId) a.appId = d.appId;
    if (d.clientId && d.clientId !== a.clientId) {
      a.clientId = d.clientId;
      a.accessToken = "";
    }
    if (d.clientSecret) a.clientSecret = d.clientSecret;
    const O = require("../utils/amazon/oauth");
    let out;
    try {
      out = O.start(a, { by: req.user?.name || "", draft: d.draft });
    } catch (e) {
      throw new HttpError(e.status || 400, e.message);
    }
    await a.save();
    // the login step may not pass our state back: a short-lived cookie carries it (only to /api/public/amazon)
    res.setHeader("Set-Cookie", `ox_amz_state=${out.state}; Path=/api/public/amazon; Max-Age=${O.STATE_MS / 1000}; HttpOnly; Secure; SameSite=Lax`);
    await audit.log(req, "amazon_oauth_start", { target: a.name });
    res.send({ url: out.url });
  })
);

router.moduleOf = function (req) {
  const p = req.path;
  if (p === "/account") return req.method === "GET" ? ["store_settings", "store_orders", "store_shipping"] : "store_settings";
  if (p === "/sync") return "store_orders";
  if (p === "/check" || p.startsWith("/stock") || (p.startsWith("/flex") && !(req.method === "POST" && p === "/flex/sync"))) return "store_settings";
  if (p.startsWith("/oauth/")) return "store_settings";
  return "store_shipping";
};
module.exports = router;
