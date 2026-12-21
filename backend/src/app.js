const path = require("path");
const fs = require("fs");
require("./config/branchScope"); // before any model is compiled
require("./config/baseCurrency");
require("mongoose").plugin(require("./utils/shopify/stockPlugin")); // Shopify inventory sync on stock changes
const express = require("express");
const cors = require("cors");
const auth = require("./middleware/auth");
const { permit, anyOf } = require("./utils/roles");
const errorHandler = require("./middleware/errorHandler");

const app = express();

app.disable("x-powered-by");
app.set("trust proxy", "loopback"); // nginx on the same server sets X-Forwarded-For
// The app and its API share one origin; other sites may not call the API from a browser.
const env = require("./config/env");
const origins = [env.APP_URL, env.APP_URL.replace("://", "://www.")];
// Seller registration form on the store's website (another origin): its own CORS answer, before the app's rule.
const { limits } = require("./utils/rateLimit");
app.use(
  "/api/public/seller-register",
  (req, res, next) => (req.method === "POST" ? limits.publicForm(req, res, next) : next()),
  express.json({ limit: "50kb" }),
  express.text({ type: "text/plain", limit: "50kb" }),
  require("./routes/publicSellers"),
);
app.use(
  cors({
    origin: (o, cb) => cb(null, !o || origins.includes(o) ? o || false : false),
    exposedHeaders: ["X-Session-Token", "X-Sync-Failed"],
  }),
);
// Security headers (OWASP ZAP baseline findings).
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https:",
  "connect-src 'self'",
  "media-src 'self' blob:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "frame-src 'self' blob:",
  "object-src 'self' blob:",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");
app.use((req, res, next) => {
  res.set({
    "Content-Security-Policy": CSP,
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy":
      "camera=(self), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
  });
  // API answers (orders, buyer data, labels) are never cached by browsers or proxies.
  if (req.path.startsWith("/api/")) res.set("Cache-Control", "no-store");
  next();
});
app.use(
  "/api/shopify-webhook",
  express.raw({ type: "*/*", limit: "5mb" }),
  require("./routes/shopifyWebhook"),
);
// Meta (WhatsApp / Messenger / Instagram / Page comments) webhooks: the raw body is needed for the signature check.
app.use(
  "/api/webhooks/meta",
  express.raw({ type: "*/*", limit: "5mb" }),
  require("./routes/metaWebhook"),
);
// Cashfree One Click Checkout abandoned-cart webhook (signed body; the key in the URL says which company).
app.post("/api/webhooks/cashfree/:key", express.raw({ type: "*/*", limit: "2mb" }), async (req, res) => {
  try {
    res.sendStatus(await require("./utils/marketing/abandoned").handleWebhook(req.params.key, req.body, req.headers));
  } catch (e) {
    console.error("Cashfree webhook failed:", e.message);
    res.sendStatus(500);
  }
});
// Cashfree payment link events (paid / expired / cancelled), signed with the Payment Gateway secret key.
app.post("/api/webhooks/cashfree-links/:key", express.raw({ type: "*/*", limit: "1mb" }), async (req, res) => {
  try {
    res.sendStatus(await require("./utils/marketing/payLinks").handleWebhook(req.params.key, req.body, req.headers));
  } catch (e) {
    console.error("Cashfree link webhook failed:", e.message);
    res.sendStatus(500);
  }
});
// Brevo email events (bounces, complaints, unsubscribes) → email consent; the key in the URL says which company.
app.post("/api/webhooks/brevo/:key", express.json({ limit: "2mb" }), async (req, res) => {
  try {
    res.sendStatus(await require("./utils/marketing/brevo").handleWebhook(req.params.key, req.body));
  } catch (e) {
    console.error("Brevo webhook failed:", e.message);
    res.sendStatus(500);
  }
});
app.use("/api/inbox/conversations", express.json({ limit: "25mb" }));
app.use("/api/import", express.json({ limit: "80mb" }));
app.use("/api/shopify/new-order", express.json({ limit: "40mb" }));
app.use("/api/shopify/cod/import", express.json({ limit: "30mb" }));
app.use(["/api/stock/import", "/api/stock/import/preview"], express.json({ limit: "20mb" }));
app.use(["/api/shopify/courier-charges/bill", "/api/shopify/courier-charges/charges-file"], express.json({ limit: "30mb" }));
app.use(
  [
    "/api/attachments",
    "/api/shopify/orders",
    "/api/bill-scan",
    "/api/gst/returns/2b",
    "/api/seller-portal",
    "/api/tickets",
  ],
  express.json({ limit: "15mb" }),
);
app.use("/api/amazon", express.json({ limit: "60mb" }));
app.use(
  ["/api/flipkart-sales", "/api/pepperfry-sales"],
  express.json({ limit: "60mb" }),
);
app.use(express.json({ limit: "1mb" }));
// No "$" operator keys in queries / bodies (NoSQL injection), then per-IP rate limits.
app.use("/api", require("./utils/noOperators").noOperators);
app.use("/api/auth/login", limits.login);
app.use(["/api/auth/forgot-password", "/api/auth/signup"], (req, res, next) => (req.method === "POST" ? limits.email(req, res, next) : next()));
app.use(["/api/auth/invite", "/api/auth/reset-password", "/api/auth/verify"], limits.links);
app.use("/api/unsubscribe", limits.publicForm);
app.use("/api", limits.api);
app.use("/api", require("./utils/systemHealth").timing);

app.get("/api/health", (req, res) => res.send({ ok: true }));
app.use("/api", require("./utils/audit").trail);
// Customer-app API (own API keys, own error format, OpenAPI at /api/integration/v1/openapi.json).
app.use("/api/integration/v1", require("./routes/integrationApi"));
app.use("/api/auth", require("./routes/auth"));
// Public: Amazon sends the browser here during "Connect with Amazon" (state checked, code swapped on the server).
app.use("/api/public/amazon", limits.publicForm, require("./routes/publicAmazon"));
// Public: signed, expiring links to one document's PDF (the invoice copy a courier downloads when booking).
app.get("/api/public/doc/:token", limits.publicForm, (req, res) => require("./utils/docLinks").serve(req, res));
// M6: marketing email opens and clicks (signed per message; clicks only to addresses that were in that email)
app.get("/api/public/m/o/:token", (req, res) => require("./utils/marketing/emailTrack").open(req, res).catch(() => {}));
app.get("/api/public/m/c/:token", limits.publicForm, (req, res, next) => require("./utils/marketing/emailTrack").click(req, res).catch(next));
// Public: Google OAuth redirect, email unsubscribe pages, signed media links for Meta.
app.use("/api/integrations", require("./routes/integrations").publicRouter);
// Google sends the browser back here after connecting Google Drive for backups (signed state, no session).
app.get("/api/backup-drive/callback", async (req, res) => {
  const back = (q) => res.redirect(`/superadmin?tab=backups&${q}`);
  if (req.query.error) return back(`drive=error&reason=${encodeURIComponent(String(req.query.error).slice(0, 100))}`);
  try {
    await require("./utils/backupDrive").callback(String(req.query.code || ""), String(req.query.state || ""));
    back("drive=connected");
  } catch (e) {
    back(`drive=error&reason=${encodeURIComponent(e.message.slice(0, 200))}`);
  }
});
app.use(
  "/api/unsubscribe",
  express.urlencoded({ extended: false, limit: "10kb" }),
);
app.use("/api", require("./routes/publicMarketing"));
// M7: the Shopify app proxy (woodentwist.com/apps/ordexago/* → here, signed by Shopify): website push files and sign-ups
app.all("/api/public/shopify-proxy/:file", express.json({ limit: "8kb" }), async (req, res, next) => {
  try {
    const WP = require("./utils/marketing/webPush");
    const raw = String(req.originalUrl || "").split("?").slice(1).join("?");
    const v = await WP.storeForProxy(raw);
    if (!v) return res.status(401).type("text").send("Unsigned");
    const { store, q } = v;
    const f = req.params.file;
    const js = (body) => res.set({ "Cache-Control": "public, max-age=3600" }).type("application/javascript").send(body);
    if (req.method === "GET" && f === "sw.js") return js(WP.SW_JS);
    if (req.method === "GET" && f === "push.js") return js(WP.PUSH_JS);
    if (req.method === "GET" && f === "config") return res.set("Cache-Control", "no-store").json(await WP.publicConfig(store.organization));
    if (req.method === "POST" && f === "subscribe") {
      const r = await WP.subscribe(store, q, req.body, req.get("user-agent"));
      return res.status(r.status).json(r.error ? { error: r.error } : { ok: true });
    }
    if (req.method === "POST" && f === "unsubscribe") return res.status((await WP.unsubscribe(store, req.body)).status).json({ ok: true });
    if (req.method === "POST" && f === "clicked") return res.status((await WP.clicked(store, req.body)).status).json({ ok: true });
    // R6: a fixed address for the store's "Returns & exchanges" link (woodentwist.com/apps/ordexago/returns) that opens
    // the return portal — a plain page that moves on to it (Shopify follows 30x redirects itself, so no redirect).
    if (req.method === "GET" && f === "returns") {
      const { AppPolicy } = require("./models/Integration_App");
      const p = await AppPolicy.findOne({ organization: store.organization }, { portal: 1 }).lean();
      const open = p?.portal?.enabled && /^[a-z0-9]{6,32}$/.test(p.portal.slug || "") && (await require("./utils/integration/switches").isOn(store.organization, "newReturns"));
      const base = (process.env.PUBLIC_URL || "https://ordexago.com").replace(/\/+$/, "");
      const to = open ? `${base}/r/${p.portal.slug}` : "";
      const html = to
        ? `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><meta http-equiv="refresh" content="0;url=${to}"><title>Returns &amp; exchanges</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px"><p>Opening returns &amp; exchanges…</p><p><a href="${to}">Continue</a></p></body></html>`
        : `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Returns &amp; exchanges</title></head><body style="font-family:system-ui,sans-serif;text-align:center;padding:40px"><h1 style="font-size:20px">Returns &amp; exchanges</h1><p>Online return requests aren't open yet. Please message us on WhatsApp or email and we'll help.</p></body></html>`;
      return res.set("Cache-Control", "no-store").type("html").send(html);
    }
    res.status(404).type("text").send("Not found");
  } catch (e) {
    next(e);
  }
});

// R6: the website return portal (ordexago.com/r/<slug>) — plain HTML forms, no scripts
{
  const RP = () => require("./utils/returns/portal");
  const pcsp = CSP.replace("script-src 'self'", "script-src 'none'");
  const send = (res, status, html) => res.status(status).set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Content-Security-Policy": pcsp, "Referrer-Policy": "no-referrer" }).type("html").send(html);
  const portal = async (req, res) => {
    const p = await RP().portalOf(req.params.slug);
    if (!p) send(res, 404, RP().page("Not found", `<div class="c"><h1>Page not found</h1><p>Check the link.</p></div>`));
    return p;
  };
  const form = [limits.publicForm, express.urlencoded({ extended: false, limit: "8kb" })];
  const w = (fn) => async (req, res, next) => {
    try {
      await fn(req, res);
    } catch (e) {
      next(e);
    }
  };
  app.get("/r/:slug", limits.links, w(async (req, res) => {
    const p = await portal(req, res);
    if (!p) return;
    if (p.open && (await RP().sessionOf(p, req))) return res.redirect(303, `/r/${p.slug}/order`);
    send(res, 200, RP().startPage(p));
  }));
  app.post("/r/:slug/start", ...form, w(async (req, res) => {
    const p = await portal(req, res);
    if (!p) return;
    if (!p.open) return send(res, 200, RP().startPage(p));
    if (!String(req.body?.order || "").trim() || !String(req.body?.contact || "").trim()) return send(res, 400, RP().startPage(p, { error: "Enter the order number and your phone or email", ...req.body }));
    const sid = await RP().start(p, req.body, req.ip);
    send(res, 200, RP().codePage(p, sid));
  }));
  app.post("/r/:slug/verify", ...form, w(async (req, res) => {
    const p = await portal(req, res);
    if (!p) return;
    const r = await RP().verify(p, req.body || {});
    if (r.error) return r.restart ? send(res, 400, RP().startPage(p, { error: r.error })) : send(res, 400, RP().codePage(p, String(req.body?.sid || ""), { error: r.error }));
    RP().setCookie(res, p, r.token, 30 * 60);
    res.redirect(303, `/r/${p.slug}/order`);
  }));
  const signedIn = async (req, res) => {
    const p = await portal(req, res);
    if (!p) return {};
    const s = p.open ? await RP().sessionOf(p, req) : null;
    if (!s) {
      res.redirect(303, `/r/${p.slug}`);
      return {};
    }
    return { p, s };
  };
  app.get("/r/:slug/order", limits.links, w(async (req, res) => {
    const { p, s } = await signedIn(req, res);
    if (p) send(res, 200, await RP().orderPage(p, s, { done: req.query.done ? String(req.query.done).slice(0, 120) : "" }));
  }));
  app.post("/r/:slug/request", limits.publicForm, w(async (req, res) => {
    const { p, s } = await signedIn(req, res);
    if (!p) return req.resume();
    if (!req.is("multipart/form-data")) return send(res, 400, await RP().orderPage(p, s, { error: "Send the form again" }));
    const r = await RP().submit(p, s, req);
    if (r.error) return send(res, 400, await RP().orderPage(p, s, { error: r.error }));
    res.redirect(303, `/r/${p.slug}/order?done=${encodeURIComponent(r.done)}`);
  }));
  app.post("/r/:slug/cancel/:id", ...form, w(async (req, res) => {
    const { p, s } = await signedIn(req, res);
    if (!p) return;
    const r = await RP().cancel(p, s, req.params.id);
    if (r.error) return send(res, 400, await RP().orderPage(p, s, { error: r.error }));
    res.redirect(303, `/r/${p.slug}/order?done=${encodeURIComponent(r.done)}`);
  }));
  app.get("/r/:slug/signout", limits.links, w(async (req, res) => {
    const p = await portal(req, res);
    if (!p) return;
    RP().setCookie(res, p, "x".repeat(24), 0);
    res.redirect(303, `/r/${p.slug}`);
  }));
}

// M9: Meta App Review callbacks (Deauthorize / Data Deletion) and the deletion status page
const metaForm = [limits.publicForm, express.urlencoded({ extended: false, limit: "8kb" })];
for (const [path, kind] of [["deauthorize", "deauthorize"], ["data-deletion", "deletion"]])
  app.post(`/api/public/meta/${path}`, ...metaForm, async (req, res, next) => {
    try {
      const r = await require("./utils/marketing/metaPrivacy").handle(kind, req.body?.signed_request);
      if (r.status !== 200) return res.status(r.status).json({ error: "Invalid signed_request" });
      res.json(r.body);
    } catch (e) {
      next(e);
    }
  });
app.get("/meta/deletion/:code", limits.links, async (req, res, next) => {
  try {
    const { status, html } = await require("./utils/marketing/metaPrivacy").statusPage(req.params.code);
    res.status(status).set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" }).type("html").send(html);
  } catch (e) {
    next(e);
  }
});
// M8: the buyer's delivery rating from the tracking page (form post; once per order, after delivery)
app.post("/t/:code/rate", limits.publicForm, express.urlencoded({ extended: false, limit: "4kb" }), async (req, res, next) => {
  try {
    const code = await require("./utils/marketing/trackPage").rate(req.params.code, req.body);
    if (code === 404) return res.status(404).send("Not found");
    res.redirect(303, `/t/${encodeURIComponent(req.params.code)}`);
  } catch (e) {
    next(e);
  }
});
// Public: the buyer's order-tracking page that WhatsApp updates link to (ordexago.com/t/<code>).
app.get("/t/:code", limits.links, async (req, res, next) => {
  try {
    const { status, html } = await require("./utils/marketing/trackPage").render(req.params.code);
    // the page's own policy: no scripts at all; YouTube (no-cookie) is the only frame it may show
    const csp = CSP.replace("frame-src 'self' blob:", "frame-src https://www.youtube-nocookie.com").replace("script-src 'self'", "script-src 'none'");
    res.status(status).set({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Content-Security-Policy": csp }).type("html").send(html);
  } catch (e) {
    next(e);
  }
});
app.use(
  "/api/integrations",
  auth,
  permit("marketing"),
  require("./routes/integrations"),
);
app.use("/api/inbox", auth, permit("inbox"), require("./routes/inbox"));
app.use("/api/payment-links", auth, permit("sales.payments"), require("./routes/paymentLinks"));
app.use("/api/marketing/flows", auth, permit("marketing"), require("./routes/journeysBuilder"));
app.use("/api/marketing/credits", auth, permit("marketing"), require("./routes/creditRules"));
app.use("/api/marketing/email", auth, permit("marketing"), require("./routes/emailDesign"));
app.use("/api/marketing/track-page", auth, permit("marketing"), require("./routes/trackPageSettings"));
app.use("/api/marketing/web-push", auth, permit("marketing"), require("./routes/webPushAdmin"));
app.use(
  "/api/marketing",
  auth,
  permit((req) => require("./routes/marketing").moduleOf(req)),
  require("./routes/marketing"),
);
app.use(
  "/api/organization",
  auth,
  permit("settings", { readAll: true }),
  require("./routes/organization"),
);
app.use(
  "/api/customers",
  auth,
  permit((req) => (req.method === "GET" ? anyOf("sales") : "sales.customers")),
  require("./routes/customers"),
);
app.use(
  "/api/items",
  auth,
  permit((req) => (req.method === "GET" ? anyOf("items") : "items.items"), {
    readAll: true,
  }),
  require("./routes/items"),
);
app.use(
  "/api/inventory-adjustments",
  auth,
  permit("items.adjustments"),
  require("./routes/inventoryAdjustments"),
);
app.use(
  "/api/recurring",
  auth,
  permit((req) => {
    const k = req.body?.kind || req.query.kind;
    return k === "invoice"
      ? "sales.recurring"
      : k
        ? "purchases.recurring"
        : ["sales.recurring", "purchases.recurring"];
  }),
  require("./routes/recurring"),
);
app.use(
  "/api/projects",
  auth,
  permit("sales.projects"),
  require("./routes/projects"),
);
app.use(
  "/api/time-entries",
  auth,
  permit("sales.projects"),
  require("./routes/timeEntries"),
);
app.use("/api/gst", auth, permit("gst"), require("./routes/gst"));
app.use(
  "/api/invoices",
  auth,
  permit((req) =>
    req.method === "GET"
      ? [
          "sales.invoices",
          "sales.payments",
          "sales.credit_notes",
          "sales.ledgers",
          "sales.recurring",
        ]
      : "sales.invoices",
  ),
  require("./routes/invoices"),
);
app.use(
  "/api/quotes",
  auth,
  permit((req) =>
    req.method === "GET"
      ? ["sales.quotes", "sales.sales_orders", "sales.invoices"]
      : "sales.quotes",
  ),
  require("./routes/quotes"),
);
app.use(
  "/api/sales-orders",
  auth,
  permit((req) =>
    req.method === "GET"
      ? ["sales.sales_orders", "sales.invoices"]
      : "sales.sales_orders",
  ),
  require("./routes/salesOrders"),
);
app.use(
  "/api/credit-notes",
  auth,
  permit((req) =>
    req.method === "GET"
      ? ["sales.credit_notes", "sales.payments"]
      : "sales.credit_notes",
  ),
  require("./routes/creditNotes"),
);
app.use(
  "/api/vendors",
  auth,
  permit((req) =>
    req.method === "GET" ? anyOf("purchases") : "purchases.vendors",
  ),
  require("./routes/vendors"),
);
app.use(
  "/api/bills",
  auth,
  permit((req) =>
    req.method === "GET"
      ? [
          "purchases.bills",
          "purchases.payments_made",
          "purchases.vendor_credits",
          "purchases.ledgers",
          "purchases.recurring",
        ]
      : "purchases.bills",
  ),
  require("./routes/bills"),
);
app.use(
  "/api/vendor-payments",
  auth,
  permit("purchases.payments_made"),
  require("./routes/vendorPayments"),
);
app.use(
  "/api/expenses",
  auth,
  permit((req) =>
    req.method === "GET"
      ? ["purchases.expenses", "purchases.ledgers", "purchases.recurring"]
      : "purchases.expenses",
  ),
  require("./routes/expenses"),
);
app.use(
  "/api/purchase-orders",
  auth,
  permit((req) =>
    req.method === "GET"
      ? ["purchases.purchase_orders", "purchases.bills"]
      : "purchases.purchase_orders",
  ),
  require("./routes/purchaseOrders"),
);
app.use(
  "/api/vendor-credits",
  auth,
  permit((req) =>
    req.method === "GET"
      ? ["purchases.vendor_credits", "purchases.payments_made"]
      : "purchases.vendor_credits",
  ),
  require("./routes/vendorCredits"),
);
app.use(
  "/api/bank-rules",
  auth,
  permit("banking"),
  require("./routes/bankRules"),
);
app.use(
  "/api/banking",
  auth,
  permit((req) =>
    req.method === "GET" && req.path === "/accounts"
      ? [
          ...anyOf("sales"),
          ...anyOf("purchases"),
          "banking",
          ...anyOf("accountant"),
          "store_orders",
          "settings",
        ]
      : "banking",
  ),
  require("./routes/banking"),
);
app.use(
  "/api/accounts",
  auth,
  permit(
    (req) =>
      req.method === "GET" ? anyOf("accountant") : "accountant.accounts",
    { readAll: true },
  ),
  require("./routes/accounts"),
);
app.use(
  "/api/journals",
  auth,
  permit("accountant.journals"),
  require("./routes/journals"),
);
app.use(
  "/api/budgets",
  auth,
  permit("accountant.budgets"),
  require("./config/baseCurrency").inBase,
  require("./config/branchScope").scopeByBranch,
  require("./routes/budgets"),
);
app.use(
  "/api/fixed-assets",
  auth,
  permit("accountant.fixed_assets"),
  require("./routes/fixedAssets"),
);
app.use(
  "/api/reports",
  auth,
  permit("reports"),
  require("./config/baseCurrency").inBase,
  require("./config/branchScope").scopeByBranch,
  require("./routes/reports"),
);
app.use(
  "/api/payments",
  auth,
  permit("sales.payments"),
  require("./routes/payments"),
);
app.use(
  "/api/documents",
  auth,
  permit((req) => require("./routes/documents").moduleOf(req)),
  require("./routes/documents"),
);
app.use(
  "/api/branches",
  auth,
  permit("settings", { readAll: true }),
  require("./routes/branches"),
);
app.use(
  "/api/warehouses",
  auth,
  permit((req) => (req.method === "GET" ? anyOf("items") : "items.items"), {
    readAll: true,
  }),
  require("./routes/warehouses"),
);
app.use(
  "/api/transfer-orders",
  auth,
  permit("items.transfer_orders"),
  require("./routes/transferOrders"),
);
app.use(
  "/api/currencies",
  auth,
  permit("settings", { readAll: true }),
  require("./routes/currencies"),
);
app.use(
  "/api/shopify",
  auth,
  permit((req) => require("./routes/shopify").moduleOf(req)),
  require("./routes/shopify"),
);
app.use("/api/stock", auth, permit("inventory"), require("./routes/stock"));
app.use("/api/stock-room", auth, permit("stock_room"), require("./routes/stockRoom"));
app.use("/api/zakat", auth, require("./routes/zakat"));
app.use("/api/attendance", auth, permit("attendance"), require("./routes/attendance"));
app.use(
  "/api/app-requests",
  auth,
  permit((req) => require("./routes/appRequests").moduleOf(req)),
  async (req, res, next) => {
    // A company that shares another company's Shopify store sees that store's app requests.
    const ShopifyStore = require("./models/ShopifyStore");
    const own = await ShopifyStore.exists({ organization: req.org }).catch(() => null);
    const shared = own ? null : await ShopifyStore.findOne({ sharedWith: req.org }, { organization: 1 }).lean().catch(() => null);
    req.storeOrg = shared ? shared.organization : req.org;
    next();
  },
  require("./routes/appRequests"),
);
app.use("/api/import", auth, permit("settings"), require("./routes/import"));
app.use("/api/users", auth, permit("settings"), require("./routes/users"));
app.use("/api/roles", auth, permit("settings"), require("./routes/roles"));
app.use("/api/companies", auth, require("./routes/companies"));
app.use("/api/security", auth, require("./routes/security"));
app.use("/api/superadmin", auth, require("./routes/superadmin"));
// Server / database health (Settings → System health): superadmin only.
app.get("/api/system/health", auth, async (req, res, next) => {
  try {
    if (!req.user?.superadmin) return res.status(403).send({ message: "Only the superadmin can see system health" });
    res.send(await require("./utils/systemHealth").report({ fresh: req.query.fresh === "1" }));
  } catch (e) {
    next(e);
  }
});
app.use(
  "/api/seller-listings",
  auth,
  permit("store_sellers"),
  require("./routes/sellerListings"),
);
app.use(
  "/api/sellers",
  auth,
  permit((req) =>
    req.method === "GET" && req.path === "/"
      ? ["store_sellers", "store_orders", "store_shipping"]
      : "store_sellers",
  ),
  require("./routes/sellers"),
);
app.use("/api/seller-portal", auth, require("./routes/sellerPortal"));
app.use("/api/tickets", auth, permit("tickets"), require("./routes/tickets"));
app.use(
  "/api/flipkart-orders",
  auth,
  permit((req) => require("./routes/flipkartOrders").moduleOf(req)),
  require("./routes/flipkartOrders"),
);
app.use(
  "/api/amazon-orders",
  auth,
  permit((req) => require("./routes/amazonOrders").moduleOf(req)),
  require("./routes/amazonOrders"),
);
app.use(
  "/api/pepperfry-sales",
  auth,
  permit((req) =>
    req.method === "GET" ? ["sales.pepperfry", "gst"] : "sales.pepperfry",
  ),
  require("./routes/flipkartSales").pepperfry,
);
app.use(
  "/api/flipkart-sales",
  auth,
  permit((req) =>
    req.method === "GET" ? ["sales.flipkart", "gst"] : "sales.flipkart",
  ),
  require("./routes/flipkartSales"),
);
app.use(
  "/api/daily-stock",
  auth,
  permit((req) => (String(req.path).split("/")[1] === "flipkart" ? "sales.flipkart" : "sales.amazon")),
  require("./routes/dailyStock"),
);
app.use(
  "/api/amazon",
  auth,
  permit((req) =>
    req.method === "GET" ? ["sales.amazon", "gst"] : "sales.amazon",
  ),
  require("./routes/amazon"),
);
app.use("/api/attachments", auth, require("./routes/attachments"));
app.use("/api/ai", auth, require("./routes/ai"));
app.use(
  "/api/bill-scan",
  auth,
  permit("purchases.bills"),
  require("./routes/billScan"),
);
app.use(
  "/api/dashboard",
  auth,
  permit(["sales", "purchases", "reports", "accountant", "banking"]),
  require("./config/baseCurrency").inBase,
  require("./routes/dashboard"),
);
app.use("/api", (req, res) => res.status(404).send({ message: "Not found" }));

// Serve the built React app (frontend/dist) in production.
const dist = path.join(__dirname, "..", "..", "frontend", "dist");
if (fs.existsSync(dist)) {
  // The service worker must always be fresh, or users would be stuck on an old version.
  app.get("/sw.js", (req, res) =>
    res.set("Cache-Control", "no-cache").sendFile(path.join(dist, "sw.js")),
  );
  // Built files have a content hash in their name: the browser keeps them a year (faster pages, less traffic).
  app.use("/assets", express.static(path.join(dist, "assets"), { index: false, maxAge: "365d", immutable: true, fallthrough: false }));
  app.use(express.static(dist, { index: false, maxAge: "1h" }));
  app.get("*", (req, res) => res.set("Cache-Control", "no-cache").sendFile(path.join(dist, "index.html")));
}

app.use(errorHandler);

module.exports = app;
