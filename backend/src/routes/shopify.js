/**
 * Shopify orders: connection, sync, order list with status tabs and filters, one-click invoices,
 * courier booking, labels and tracking. Mounted at /api/shopify.
 */
const router = require("express").Router();
const env = require("../config/env");
const Joi = require("joi");
const mongoose = require("mongoose");
const { ah, validate, HttpError } = require("../utils/http");
const ShopifyStore = require("../models/ShopifyStore");
const ShopifyOrder = require("../models/ShopifyOrder");
const CourierAccount = require("../models/CourierAccount");
const Organization = require("../models/Organization");
const Item = require("../models/Item");
const { gql, shopHost } = require("../utils/shopify/client");
const { syncStore } = require("../utils/shopify/sync");
const { invoiceOrder } = require("../utils/shopify/invoice");
const { DEFAULT_RULES, checkGst } = require("../utils/shopify/catalog");
const {
  bookOrder,
  trackOrder,
  cancelShipment,
} = require("../utils/shopify/ship");
const { CARRIERS } = require("../utils/couriers");
const { labelsPdf } = require("../utils/couriers/label");
const { shipmentFrom } = require("../utils/couriers");
const { quoteAccount, sortQuotes } = require("../utils/couriers/rates");
const CourierPincode = require("../models/CourierPincode");
const { resolvePackage } = require("../utils/shopify/package");
const PackageType = require("../models/PackageType");
const { orderIndex, filterEntries } = require("../utils/shopify/orderIndex");
const audit = require("../utils/audit");
const { stateCode } = require("../utils/import/common");
const devices = require("../utils/devices");

const STATUSES = [
  "new",
  "packed",
  "ready_to_ship",
  "shipped",
  "delivered",
  "rto",
  "return_created",
  "returned",
  "cancelled",
];
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ctxOf = (req) => ({
  org: req.org,
  user: req.user,
  storeOrg: req.storeOrg,
});

// The Shopify store can belong to this company or be shared from another company of the same owner.
// Orders, couriers and settings live with the store's company; invoices are made in the current company.
async function storeOrgFor(org) {
  if (
    await ShopifyStore.exists({ organization: org, shop: { $nin: ["", null] } })
  )
    return org;
  const shared = await ShopifyStore.findOne(
    { sharedWith: org, connected: true },
    { organization: 1 },
  ).lean();
  return shared ? shared.organization : org;
}
router.use(
  ah(async (req, res, next) => {
    req.storeOrg = await storeOrgFor(req.org);
    req.storeShared = String(req.storeOrg) !== String(req.org);
    next();
  }),
);
const ownerOnly = (req) => {
  if (req.storeShared)
    throw new HttpError(
      400,
      "This store is shared from another company. Change its settings there.",
    );
};

async function storeOf(req, required = true) {
  const s = await ShopifyStore.findOne({ organization: req.storeOrg });
  if (!s && required)
    throw new HttpError(
      400,
      "Connect your Shopify store first (Shopify Settings)",
    );
  return s;
}

/* ---------------- store settings ---------------- */
router.get(
  "/store",
  ah(async (req, res) => {
    const s = await storeOf(req, false);
    const out = s ? s.toJSON() : { connected: false };
    if (!out.rules) out.rules = DEFAULT_RULES;
    out.shared = req.storeShared;
    if (req.storeShared)
      out.ownerName = (
        await Organization.findById(req.storeOrg, { name: 1 })
      )?.name;
    // Companies this store can be shared with: the user's other companies where they're an admin.
    const Membership = require("../models/Membership");
    const mine = await Membership.find({
      user: req.user._id,
      status: "active",
      role: "admin",
      organization: { $ne: req.storeOrg },
    })
      .populate("organization", "name")
      .lean();
    out.shareable = mine
      .filter((m) => m.organization)
      .map((m) => ({
        _id: m.organization._id,
        name: m.organization.name,
        on: (s?.sharedWith || []).some(
          (x) => String(x) === String(m.organization._id),
        ),
      }));
    out.carriers = Object.fromEntries(
      Object.entries(CARRIERS).map(([k, c]) => [
        k,
        { label: c.title, fields: c.fields, help: c.help },
      ]),
    );
    res.send(out);
  }),
);

const ruleJoi = Joi.object({
  name: Joi.string().trim().required(),
  taxRate: Joi.number().min(0).max(100).required(),
  defaultHsn: Joi.string()
    .allow("")
    .pattern(/^\d{4}(\d{2}){0,2}$/)
    .message("Default HSN must be 4, 6 or 8 digits"),
  hsnPrefixes: Joi.array().items(Joi.string().trim()),
  keywords: Joi.array().items(Joi.string().trim()),
});

/* ---------- Sales ledgers for Store invoices (per company: the one selected at the top) ---------- */
const SLG = require("../utils/storeLedgers");
const SL_RATES = [5, 18, 40, 12, 28, 3, 0.25, 0];
// The combinations, with the ledger in use for each (saved, or found by name) and the company's sales ledgers.
router.get(
  "/store/sales-ledgers",
  ah(async (req, res) => {
    const { map, ambiguous, accounts } = await SLG.ledgerMap(req.org);
    const Organization = require("../models/Organization");
    const o = await Organization.findById(req.org, { name: 1, state: 1, storeSalesLedgers: 1 }).lean();
    const rows = [];
    for (const rate of SL_RATES)
      for (const inter of [false, true])
        for (const reg of [true, false]) {
          const k = SLG.key(rate, reg, inter);
          const hit = map.get(k);
          rows.push({ key: k, rate, registered: reg, inter, account: hit?.account || "", name: hit?.name || "", how: hit?.how || "", saved: Object.prototype.hasOwnProperty.call(o?.storeSalesLedgers || {}, k) });
        }
    res.send({ company: o?.name, state: o?.state, rows, ambiguous, ledgers: accounts.map((a) => ({ id: String(a._id), name: a.name })).sort((a, b) => a.name.localeCompare(b.name)) });
  }),
);
// Save the choice for some combinations: { choices: { "18|unreg|inter": "<account id>" | "" (Sales) | null (by name) } }
// Store return credit notes that posted to the plain Sales ledger while their invoice used Tally sales ledgers
// (made before 8 Dec 2026). Read-only list for the accountant; nothing is changed.
router.get(
  "/store/credit-note-ledgers",
  ah(async (req, res) => {
    const CreditNote = require("../models/CreditNote");
    const Invoice = require("../models/Invoice");
    const cns = (await CreditNote.find({ organization: req.org, invoice: { $ne: null }, status: { $ne: "void" } }, { number: 1, date: 1, invoice: 1, total: 1, lineItems: 1, customerNotes: 1, customerName: 1, customer: 1 }).lean()).filter((c) =>
      String(c.customerNotes || "").startsWith("Return of ")
    );
    const invs = new Map((await Invoice.find({ _id: { $in: cns.map((c) => c.invoice) }, organization: req.org }, { invoiceNumber: 1, lineItems: 1 }).lean()).map((i) => [String(i._id), i]));
    const chart = await require("../utils/ledger").chartOfAccounts(req.org);
    const nameOf = (code) => chart.find((a) => a.code === code)?.name || code;
    const rows = [];
    for (const c of cns) {
      const inv = invs.get(String(c.invoice));
      if (!inv || !(inv.lineItems || []).some((l) => l.account)) continue;
      if ((c.lineItems || []).some((l) => l.account)) continue;
      const m = /order (\S+)/.exec(c.customerNotes || "");
      rows.push({
        number: c.number,
        date: c.date,
        order: m ? m[1] : "",
        invoice: inv.invoiceNumber,
        amount: c.total,
        ledgers: [...new Set(inv.lineItems.map((l) => (l.account ? nameOf(l.account) : "Sales")))].join(", "),
      });
    }
    rows.sort((a, b) => new Date(a.date) - new Date(b.date));
    res.send({ rows });
  })
);

router.put(
  "/store/sales-ledgers",
  ah(async (req, res) => {
    const d = validate(Joi.object({ choices: Joi.object().pattern(/^[\d.]+\|(reg|unreg)\|(inter|intra)$/, Joi.string().allow("", null)).required() }), req.body);
    const Account = require("../models/Account");
    const Organization = require("../models/Organization");
    const o = await Organization.findById(req.org);
    const cur = { ...(o.storeSalesLedgers || {}) };
    for (const [k, v] of Object.entries(d.choices)) {
      if (v === null) delete cur[k];
      else if (v === "") cur[k] = "";
      else {
        if (!(await Account.exists({ _id: v, organization: req.org, group: { $in: ["Income", "Other Income"] } }))) throw new HttpError(400, "Pick one of this company's income ledgers");
        cur[k] = v;
      }
    }
    o.storeSalesLedgers = cur;
    o.markModified("storeSalesLedgers");
    await o.save();
    await audit.log(req, "store_sales_ledgers", { target: o.name, meta: { choices: d.choices } });
    res.send({ ok: true });
  }),
);
router.put(
  "/store",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        shop: Joi.string().trim().allow(""),
        authType: Joi.string().valid("client", "token"),
        clientId: Joi.string().trim().allow(""),
        clientSecret: Joi.string().trim().allow(""),
        accessToken: Joi.string().trim().allow(""),
        syncFrom: Joi.date().allow(null, ""),
        autoSync: Joi.boolean(),
        invoice: Joi.object({
          status: Joi.string().valid("draft", "sent"),
          dateFrom: Joi.string().valid("order", "today"),
          recordPayment: Joi.boolean(),
          paymentAccount: Joi.string().allow(""),
          branch: Joi.string().allow(null, ""),
          warehouse: Joi.string().allow(null, ""),
          shippingSac: Joi.string().allow(""),
          shippingTaxRate: Joi.number().valid(-2, -1, 0, 5, 12, 18, 28, 40),
          trackInventory: Joi.boolean(),
        }),
        pkg: Joi.object({
          weight: Joi.number().greater(0),
          length: Joi.number().greater(0),
          breadth: Joi.number().greater(0),
          height: Joi.number().greater(0),
        }),
        fulfillInShopify: Joi.boolean(),
        notifyCustomer: Joi.boolean(),
        rules: Joi.array().items(ruleJoi),
        fallbackTaxRate: Joi.number().min(0).max(100),
        inventorySync: Joi.boolean(),
        locationId: Joi.string().allow(""),
        locationName: Joi.string().allow(""),
        stockFrom: Joi.date().allow(null, ""),
        returnCreditNote: Joi.boolean(),
      }),
      req.body,
    );
    ownerOnly(req);
    let s = await storeOf(req, false);
    if (!s) {
      await require("../utils/subscription").checkLimit(
        req.org,
        "shopifyStores",
      );
      s = new ShopifyStore({ organization: req.org });
    }
    const credsChanged =
      (d.shop !== undefined && d.shop && shopHost(d.shop) !== s.shop) ||
      (d.clientId !== undefined && d.clientId !== s.clientId) ||
      d.clientSecret ||
      d.accessToken ||
      (d.authType && d.authType !== s.authType);
    if (d.shop !== undefined) s.shop = d.shop ? shopHost(d.shop) : "";
    if (d.authType) s.authType = d.authType;
    if (d.clientId !== undefined) s.clientId = d.clientId;
    if (d.clientSecret) s.clientSecret = d.clientSecret;
    if (d.accessToken) s.accessToken = d.accessToken;
    if (credsChanged && !d.accessToken) {
      if (s.authType === "client") s.accessToken = "";
      s.tokenExpires = null;
    }
    const syncWasOn = !!s.inventorySync;
    const stockFromBefore = s.stockFrom ? new Date(s.stockFrom).toISOString().slice(0, 10) : "";
    for (const k of [
      "autoSync",
      "fulfillInShopify",
      "notifyCustomer",
      "fallbackTaxRate",
      "rules",
      "inventorySync",
      "locationId",
      "locationName",
      "returnCreditNote",
    ])
      if (d[k] !== undefined) s[k] = d[k];
    if (d.stockFrom !== undefined) s.stockFrom = d.stockFrom || null;
    // Turning inventory sync on: orders from now on reserve stock, unless a different date was chosen just now.
    const chosen = d.stockFrom ? new Date(d.stockFrom).toISOString().slice(0, 10) : "";
    if (d.inventorySync && !syncWasOn && (!chosen || chosen === stockFromBefore)) s.stockFrom = new Date();
    if (d.inventorySync && !s.stockFrom) s.stockFrom = new Date();
    if (d.syncFrom !== undefined) s.syncFrom = d.syncFrom || null;
    if (d.invoice)
      s.invoice = {
        ...(s.invoice?.toObject?.() || {}),
        ...d.invoice,
        branch: d.invoice.branch || null,
        warehouse: d.invoice.warehouse || null,
      };
    if (d.pkg) s.pkg = { ...(s.pkg?.toObject?.() || {}), ...d.pkg };
    // Test the connection whenever the credentials change.
    if (credsChanged && s.shop) {
      try {
        const data = await gql(s, "{ shop { name myshopifyDomain } }");
        s.shopName = data.shop.name;
        s.shop = data.shop.myshopifyDomain || s.shop;
        s.connected = true;
        if (!s.syncFrom) s.syncFrom = new Date(Date.now() - 30 * 86400000);
        if (!s.stockFrom) s.stockFrom = new Date(); // only orders from now on reserve stock
      } catch (e) {
        s.connected = false;
        await s.save();
        throw new HttpError(400, `Saved, but couldn't connect: ${e.message}`);
      }
    }
    await s.save();
    if (s.connected && (d.inventorySync || credsChanged)) {
      // Real-time order webhooks (needs the public https address of this app).
      const base = env.APP_URL.startsWith("https://")
        ? env.APP_URL
        : req.get("origin") || `${req.get("x-forwarded-proto") || req.protocol}://${req.get("host")}`;
      require("../utils/shopify/sync")
        .registerWebhooks(s, base)
        .catch(() => {});
    }
    // Stock sync just turned on: every Shopify item syncs, except ones switched off by hand.
    if (s.inventorySync && !syncWasOn) await require("../utils/shopify/inventory").syncAllItems(String(req.storeOrg));
    if (s.inventorySync)
      require("../utils/shopify/inventory").schedulePush(
        String(req.storeOrg),
        1000,
      );
    res.send(s);
  }),
);

router.put(
  "/store/share",
  ah(async (req, res) => {
    ownerOnly(req);
    const { orgs } = validate(
      Joi.object({ orgs: Joi.array().items(Joi.string()).max(20).required() }),
      req.body,
    );
    const Membership = require("../models/Membership");
    for (const o of orgs)
      if (
        !(await Membership.exists({
          user: req.user._id,
          organization: o,
          role: "admin",
          status: "active",
        }))
      )
        throw new HttpError(
          403,
          "You can only share with companies where you're an admin",
        );
    const s = await storeOf(req);
    s.sharedWith = orgs;
    await s.save();
    res.send({ sharedWith: s.sharedWith });
  }),
);

router.get(
  "/locations",
  ah(async (req, res) => {
    const s = await storeOf(req);
    try {
      res.send(await require("../utils/shopify/inventory").locations(s));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  }),
);

router.delete(
  "/store",
  ah(async (req, res) => {
    ownerOnly(req);
    await ShopifyStore.updateOne(
      { organization: req.org },
      {
        connected: false,
        accessToken: "",
        clientSecret: "",
        clientId: "",
        tokenExpires: null,
      },
    );
    res.send({ ok: true });
  }),
);

router.post(
  "/sync",
  ah(async (req, res) => {
    const s = await storeOf(req);
    if (!s.connected)
      throw new HttpError(400, "Connect your Shopify store first");
    if (s.sync?.running && s.sync.startedAt > new Date(Date.now() - 30 * 60000))
      return res.send({ running: true });
    const full = !!req.body?.full;
    syncStore(s, { full }).catch((e) =>
      console.error("Shopify sync failed:", e.message),
    );
    res.send({ running: true });
  }),
);

/* ---------------- orders ---------------- */
const LIST_FIELDS = {
  partBooked: 1,
  awbScannedAt: 1,
  "flipkart.selfShip": 1,
  "flipkart.inventoryOnly": 1,
  "flipkart.label": 1,
  "flipkart.stockOut": 1,
  "flipkart.dispatchBy": 1,
  "flipkart.state": 1,
  returnStatus: 1,
  "b2b.gstin": 1,
  channel: 1,
  marketplace: 1,
  "amazon.easyShip": 1,
  "amazon.flex.shipmentId": 1,
  "amazon.flex.status": 1,
  "amazon.confirmedAt": 1,
  "amazon.confirmError": 1,
  "amazon.shipBy": 1,
  "amazon.label": 1,
  "amazon.slot": 1,
  "amazon.gstin": 1,
  "lines.title": 1,
  "lines.variantTitle": 1,
  "lines.quantity": 1,
  "lines.vendor": 1,
  sellers: 1,
  "lines.sku": 1,
  "lines.image": 1,
  prepaidAmount: 1,
  codAmount: 1,
  name: 1,
  orderNumber: 1,
  orderDate: 1,
  customer: 1,
  "shippingAddress.city": 1,
  "shippingAddress.state": 1,
  "shippingAddress.zip": 1,
  "shippingAddress.province": 1,
  paymentMode: 1,
  financialStatus: 1,
  fulfillmentStatus: 1,
  total: 1,
  status: 1,
  "shipment.courierName": 1,
  "shipment.awb": 1,
  "shipment.trackStatus": 1,
  "shipment.trackingUrl": 1,
  "shipment.carrier": 1,
  "shipment.account": 1,
  "extraShipments.awb": 1,
  "extraShipments.box": 1,
  invoice: 1,
  invoiceNumber: 1,
  invoiceOrg: 1,
  tags: 1,
  cancelledAt: 1,
  replacement: 1,
  returnCreditNote: 1,
  cancelCreditNote: 1,
};
// The order list: filters, counts, sort and search from the in-memory index; only the page shown is read.
router.get(
  "/orders",
  ah(async (req, res) => {
    const q = req.query;
    const page = Math.max(1, Number(q.page) || 1);
    const limit = Math.min(3000, Math.max(10, Number(q.limit) || 50)); // the list grows as you scroll
    const matched = filterEntries(await orderIndex(req.storeOrg), q);
    const counts = Object.fromEntries(
      [...STATUSES, "awb_scanned"].map((s) => [s, 0]),
    );
    for (const e of matched)
      counts[e.tab || e.status] = (counts[e.tab || e.status] || 0) + 1;
    counts.all = matched.length;
    const list =
      q.status && q.status !== "all"
        ? matched.filter((e) => (e.tab || e.status) === q.status)
        : matched;
    const cmp =
      {
        oldest: (a, b) => a.orderDate - b.orderDate,
        amount: (a, b) => b.total - a.total,
      }[q.sort] || ((a, b) => b.orderDate - a.orderDate);
    const pageIds = [...list]
      .sort(cmp)
      .slice((page - 1) * limit, page * limit)
      .map((e) => e._id);
    const docs = pageIds.length
      ? await ShopifyOrder.find({ _id: { $in: pageIds } }, LIST_FIELDS).lean()
      : [];
    const by = new Map(docs.map((d) => [String(d._id), d]));
    res.send({
      rows: pageIds.map((id) => by.get(String(id))).filter(Boolean),
      total: list.length,
      page,
      limit,
      counts,
    });
  }),
);

// Values for the filter dropdowns.
router.get(
  "/orders/facets",
  ah(async (req, res) => {
    const org = new mongoose.Types.ObjectId(String(req.storeOrg));
    const [states, tags, financial] = await Promise.all([
      ShopifyOrder.distinct("shippingAddress.state", { organization: org }),
      ShopifyOrder.distinct("tags", { organization: org }),
      ShopifyOrder.distinct("financialStatus", { organization: org }),
    ]);
    res.send({
      states: states.filter(Boolean).sort(),
      tags: tags.filter(Boolean).sort().slice(0, 300),
      financial: financial.filter(Boolean).sort(),
    });
  }),
);

router.get(
  "/orders/export",
  ah(async (req, res) => {
    const ids = filterEntries(await orderIndex(req.storeOrg), req.query)
      .filter(
        (e) =>
          !req.query.status ||
          req.query.status === "all" ||
          (e.tab || e.status) === req.query.status,
      )
      .map((e) => e._id);
    const rows = await ShopifyOrder.find({ _id: { $in: ids } })
      .sort({ orderDate: -1 })
      .limit(20000)
      .lean();
    const csv = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const head = [
      "Order",
      "Date",
      "Customer",
      "Phone",
      "Email",
      "City",
      "State",
      "Pincode",
      "Payment",
      "Financial status",
      "Status",
      "Items",
      "Total",
      "Courier",
      "AWB",
      "Invoice",
    ];
    const out = [head.map(csv).join(",")];
    for (const o of rows)
      out.push(
        [
          o.name,
          new Date(o.orderDate).toLocaleDateString("en-IN", {
            timeZone: "Asia/Kolkata",
          }),
          o.customer?.name,
          o.customer?.phone || o.shippingAddress?.phone,
          o.customer?.email,
          o.shippingAddress?.city,
          o.shippingAddress?.province,
          o.shippingAddress?.zip,
          o.paymentMode === "cod"
            ? "COD"
            : o.paymentMode === "partial"
              ? `Partly paid (${o.prepaidAmount} online, ${o.codAmount} COD)`
              : "Prepaid",
          o.financialStatus,
          o.status,
          (o.lines || [])
            .map(
              (l) => `${l.quantity} x ${l.title}${l.sku ? ` (${l.sku})` : ""}`,
            )
            .join("; "),
          o.total,
          o.shipment?.courierName,
          o.shipment?.awb,
          o.invoiceNumber,
        ]
          .map(csv)
          .join(","),
      );
    const amazonRows = rows.filter((o) => o.channel === "amazon").length;
    if (amazonRows)
      await devices.amazonData(req, "order_export", "orders CSV", {
        rows: rows.length,
        amazon: amazonRows,
        status: req.query.status || "all",
      });
    else
      await audit.log(req, "order_export", {
        target: "orders CSV",
        meta: {
          rows: rows.length,
          amazon: 0,
          status: req.query.status || "all",
        },
      });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="shopify-orders.csv"`,
    );
    res.send("﻿" + out.join("\r\n"));
  }),
);

// Abandoned checkouts, read live from Shopify; the team's remarks / status / next follow-up are kept here.
// ?after=<cursor>&q=<search>; 50 per page, newest first; completed checkouts are left out.
// ?status=<status>|any (checkouts with remarks) or ?due=1 (follow-up due today or earlier): from the remarks here.
const CheckoutFollowUp = require("../models/CheckoutFollowUp");
const CK_STATUSES = [
  "No answer",
  "Interested",
  "Will order later",
  "Price / shipping query",
  "Not interested",
  "Wrong number",
  "Ordered",
];
const CK_FIELDS = `id name createdAt updatedAt completedAt abandonedCheckoutUrl
  totalPriceSet { shopMoney { amount } }
  customer { id displayName defaultEmailAddress { emailAddress } defaultPhoneNumber { phoneNumber } numberOfOrders }
  shippingAddress { name firstName lastName company address1 address2 phone city province provinceCode zip }
  billingAddress { phone }
  lineItems(first: 50) { nodes { title variantTitle sku quantity originalUnitPriceSet { shopMoney { amount } } discountedUnitPriceSet { shopMoney { amount } } image { url } variant { id price inventoryQuantity } } }`;
const ckKey = (r) =>
  (r.customerId ? r.customerId.split("/").pop() : "") ||
  String(r.phone || "")
    .replace(/\D/g, "")
    .slice(-10) ||
  String(r.email || "").toLowerCase();
const ckRow = (x) => {
  const r = {
    id: x.id.split("/").pop(),
    name: x.name,
    createdAt: x.createdAt,
    updatedAt: x.updatedAt,
    completed: !!x.completedAt,
    url: x.abandonedCheckoutUrl,
    total: Number(x.totalPriceSet?.shopMoney?.amount) || 0,
    customer: x.customer?.displayName || x.shippingAddress?.name || "",
    email: x.customer?.defaultEmailAddress?.emailAddress || "",
    phone:
      x.shippingAddress?.phone ||
      x.customer?.defaultPhoneNumber?.phoneNumber ||
      x.billingAddress?.phone ||
      "",
    orders:
      x.customer?.numberOfOrders != null
        ? Number(x.customer.numberOfOrders)
        : null,
    city: [
      x.shippingAddress?.city,
      x.shippingAddress?.province,
      x.shippingAddress?.zip,
    ]
      .filter(Boolean)
      .join(", "),
    items: (x.lineItems?.nodes || []).map((l) => ({
      title: l.title,
      variant: l.variantTitle || "",
      sku: l.sku || "",
      quantity: l.quantity,
      price: Number(l.originalUnitPriceSet?.shopMoney?.amount) || 0,
      cartPrice:
        Number(l.discountedUnitPriceSet?.shopMoney?.amount) ||
        Number(l.originalUnitPriceSet?.shopMoney?.amount) ||
        0,
      image: l.image?.url || "",
      variantId: l.variant?.id || "",
      listPrice: Number(l.variant?.price) || 0,
      stock: l.variant?.inventoryQuantity ?? null,
    })),
    // For "Create order" from this checkout.
    customerId: x.customer?.id || "",
    address: {
      name:
        x.shippingAddress?.name ||
        [x.shippingAddress?.firstName, x.shippingAddress?.lastName]
          .filter(Boolean)
          .join(" "),
      company: x.shippingAddress?.company || "",
      address1: x.shippingAddress?.address1 || "",
      address2: x.shippingAddress?.address2 || "",
      city: x.shippingAddress?.city || "",
      state:
        stateCode(
          x.shippingAddress?.provinceCode || x.shippingAddress?.province,
        ) || "",
      zip: (x.shippingAddress?.zip || "").replace(/\s/g, ""),
      phone: x.shippingAddress?.phone || "",
    },
  };
  r.customerKey = ckKey(r);
  return r;
};
const fuOut = (f) =>
  f
    ? {
        status: f.status || "",
        nextOn: f.nextOn,
        orderName: f.orderName || "",
        lastAt: f.lastAt,
        notes: (f.notes || []).map((n) => ({
          _id: n._id,
          text: n.text,
          status: n.status || "",
          by: n.by,
          byId: n.byId,
          at: n.at,
        })),
      }
    : null;
// Remarks of these checkouts, and the same customer's remarks on their other checkouts.
async function withFollowUps(org, rows) {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const keys = [...new Set(rows.map((r) => r.customerKey).filter(Boolean))];
  const [own, byCust] = await Promise.all([
    CheckoutFollowUp.find({
      organization: org,
      checkoutId: { $in: ids },
    }).lean(),
    keys.length
      ? CheckoutFollowUp.find({
          organization: org,
          customerKey: { $in: keys },
        }).lean()
      : [],
  ]);
  const of = new Map(own.map((f) => [f.checkoutId, f]));
  return rows.map((r) => {
    const earlier = byCust
      .filter((f) => f.customerKey === r.customerKey && f.checkoutId !== r.id)
      .flatMap((f) =>
        (f.notes || []).map((n) => ({
          text: n.text,
          status: n.status || "",
          by: n.by,
          at: n.at,
          checkout: f.checkoutId,
        })),
      )
      .sort((a, b) => new Date(b.at) - new Date(a.at));
    return { ...r, followUp: fuOut(of.get(r.id)), earlier };
  });
}
router.get(
  "/abandoned-checkouts/statuses",
  ah(async (req, res) => res.send(CK_STATUSES)),
);
router.get(
  "/abandoned-checkouts",
  ah(async (req, res) => {
    const store = await ShopifyStore.findOne({ organization: req.storeOrg });
    if (!store?.connected)
      throw new HttpError(400, "Connect the Shopify store first");
    const { gql } = require("../utils/shopify/client");
    const scopeErr = (e) =>
      /access|scope|permission/i.test(e.message)
        ? new HttpError(
            400,
            "The Shopify app can't read abandoned checkouts — give it the read_orders access scope and reinstall it",
          )
        : new HttpError(400, e.message);
    // Filtered by the team's remarks: the checkouts are looked up by id.
    if (req.query.status || req.query.due) {
      const today = new Date(Date.now() + 330 * 60000); // end of today in India
      today.setUTCHours(23, 59, 59, 999);
      today.setTime(today.getTime() - 330 * 60000);
      let fus = (
        await CheckoutFollowUp.find({ organization: req.storeOrg }).lean()
      ).filter((f) =>
        req.query.due
          ? f.nextOn &&
            new Date(f.nextOn) <= today &&
            f.status !== "Ordered" &&
            f.status !== "Not interested"
          : req.query.status === "any"
            ? (f.notes || []).length
            : f.status === req.query.status,
      );
      fus.sort((a, b) =>
        req.query.due
          ? new Date(a.nextOn) - new Date(b.nextOn)
          : new Date(b.lastAt || 0) - new Date(a.lastAt || 0),
      );
      const start = Number(req.query.after) || 0;
      const page = fus.slice(start, start + 50);
      let nodes = [];
      try {
        if (page.length)
          nodes =
            (
              await gql(
                store,
                `query($ids: [ID!]!) { nodes(ids: $ids) { ... on AbandonedCheckout { ${CK_FIELDS} } } }`,
                {
                  ids: page.map(
                    (f) => `gid://shopify/AbandonedCheckout/${f.checkoutId}`,
                  ),
                },
              )
            ).nodes || [];
      } catch (e) {
        throw scopeErr(e);
      }
      const byId = new Map(
        nodes.filter((n) => n?.id).map((n) => [n.id.split("/").pop(), n]),
      );
      // A checkout Shopify no longer has still shows, from what was saved with the remarks.
      const rows = page.map((f) =>
        byId.get(f.checkoutId)
          ? ckRow(byId.get(f.checkoutId))
          : {
              id: f.checkoutId,
              gone: true,
              createdAt: f.createdAt,
              customer: f.customer,
              phone: f.phone,
              email: "",
              items: [],
              total: 0,
              city: "",
              customerKey: f.customerKey,
              address: {},
            },
      );
      return res.send({
        rows: await withFollowUps(req.storeOrg, rows),
        next: start + 50 < fus.length ? String(start + 50) : null,
        shop: store.shop,
        total: fus.length,
      });
    }
    const q = String(req.query.q || "")
      .replace(/["\\]/g, "")
      .trim();
    let d;
    try {
      d = await gql(
        store,
        `query($after: String, $query: String) { abandonedCheckouts(first: 50, after: $after, query: $query, sortKey: CREATED_AT, reverse: true) { pageInfo { hasNextPage endCursor } nodes { ${CK_FIELDS} } } }`,
        { after: req.query.after || null, query: q || null },
      );
    } catch (e) {
      throw scopeErr(e);
    }
    const c = d.abandonedCheckouts || {};
    const rows = (c.nodes || []).filter((x) => !x.completedAt).map(ckRow);
    res.send({
      rows: await withFollowUps(req.storeOrg, rows),
      next: c.pageInfo?.hasNextPage ? c.pageInfo.endCursor : null,
      shop: store.shop,
    });
  }),
);
// Add a remark (and/or change the status / next follow-up date).
router.post(
  "/abandoned-checkouts/:id/remarks",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        text: Joi.string().trim().allow("").max(2000).default(""),
        status: Joi.string()
          .valid("", ...CK_STATUSES)
          .allow(null),
        nextOn: Joi.date().allow(null, ""),
        customerKey: Joi.string().allow("").max(80).default(""),
        customer: Joi.string().allow("").max(200).default(""),
        phone: Joi.string().allow("").max(40).default(""),
      }),
      req.body,
    );
    if (!/^\d+$/.test(req.params.id)) throw new HttpError(400, "Bad checkout");
    if (!d.text && d.status == null && d.nextOn === undefined)
      throw new HttpError(400, "Write a remark or choose a status");
    let f = await CheckoutFollowUp.findOne({
      organization: req.storeOrg,
      checkoutId: req.params.id,
    });
    if (!f)
      f = new CheckoutFollowUp({
        organization: req.storeOrg,
        checkoutId: req.params.id,
      });
    if (d.customerKey) f.customerKey = d.customerKey;
    if (d.customer) f.customer = d.customer;
    if (d.phone) f.phone = d.phone;
    const statusChanged = d.status != null && d.status !== f.status;
    if (d.status != null) f.status = d.status;
    if (d.nextOn !== undefined) f.nextOn = d.nextOn || null;
    if (d.text || statusChanged)
      f.notes.push({
        text: d.text,
        status: statusChanged ? d.status : "",
        by: req.user?.name || "",
        byId: req.user?._id,
        at: new Date(),
      });
    f.lastAt = new Date();
    await f.save();
    res.send(fuOut(f));
  }),
);
router.delete(
  "/abandoned-checkouts/:id/remarks/:nid",
  ah(async (req, res) => {
    const f = await CheckoutFollowUp.findOne({
      organization: req.storeOrg,
      checkoutId: req.params.id,
    });
    const n = f?.notes.id(req.params.nid);
    if (!n) throw new HttpError(404, "Remark not found");
    const full = (req.perms?.store_orders || "none") === "full";
    if (!full && String(n.byId) !== String(req.user?._id))
      throw new HttpError(403, "You can delete only your own remarks");
    n.deleteOne();
    await f.save();
    res.send(fuOut(f));
  }),
);

// Create an order in Shopify from OrdexaGo (phone / WhatsApp orders): product and customer look-ups, then the order.
const CO = require("../utils/shopify/createOrder");
const draftScopeErr = (e) => {
  if (/access|scope|permission|denied/i.test(e.message))
    return new HttpError(
      400,
      "The Shopify app can't create orders yet — add the read_draft_orders and write_draft_orders scopes to the app, release it and reinstall it on the store (Store → Shopify settings has the steps)",
    );
  return new HttpError(400, e.message);
};
async function connectedStore(req) {
  const store = await ShopifyStore.findOne({ organization: req.storeOrg });
  if (!store?.connected)
    throw new HttpError(400, "Connect the Shopify store first");
  return store;
}
// Channels of orders entered for other marketplaces (channel filter in Store → Orders).
router.get(
  "/orders/other-channels",
  ah(async (req, res) => {
    const list = await ShopifyOrder.find({ organization: req.storeOrg, channel: "other" }, { marketplace: 1 }).sort({ orderDate: -1 }).limit(20000).lean();
    res.send([...new Set(list.map((o) => o.marketplace).filter(Boolean))].sort());
  })
);
router.get(
  "/new-order/products",
  ah(async (req, res) => {
    // No Shopify store: the company's own items (for orders entered here and shipped from OrdexaGo).
    if (!(await ShopifyStore.exists({ organization: req.storeOrg, connected: true }))) {
      const q = String(req.query.q || "").trim().toLowerCase();
      const list = (await Item.find({ organization: req.org, active: { $ne: false }, type: { $ne: "service" } }, { name: 1, sku: 1, rate: 1, taxRate: 1, image: 1, seller: 1 }).lean()).filter((i) => !i.seller && (!q || `${i.name} ${i.sku}`.toLowerCase().includes(q)));
      return res.send(list.slice(0, 30).map((i) => ({ variantId: `item:${i._id}`, title: i.name, variant: "", sku: i.sku || "", price: Math.round((i.rate || 0) * (1 + (Number(i.taxRate) || 0) / 100) * 100) / 100, image: i.image || "" })));
    }
    const store = await connectedStore(req);
    try {
      res.send(await CO.searchProducts(store, req.query.q));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  }),
);
router.get(
  "/new-order/customers",
  ah(async (req, res) => {
    if (!(await ShopifyStore.exists({ organization: req.storeOrg, connected: true }))) return res.send([]);
    const store = await connectedStore(req);
    try {
      res.send(await CO.searchCustomers(store, req.query.q));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  }),
);
const addrSchema = Joi.object({
  name: Joi.string().trim().required(),
  company: Joi.string().allow("").default(""),
  address1: Joi.string().trim().required(),
  address2: Joi.string().allow("").default(""),
  city: Joi.string().trim().required(),
  state: Joi.string().required(),
  zip: Joi.string()
    .trim()
    .pattern(/^\d{6}$/)
    .required()
    .messages({ "string.pattern.base": "Pincode must be 6 digits" }),
  phone: Joi.string().allow("").default(""),
});
const newOrderSchema = Joi.object({
  customerId: Joi.string().allow("", null),
  customer: Joi.object({
    name: Joi.string().allow("").default(""),
    email: Joi.string().email({ tlds: false }).allow("").default(""),
    phone: Joi.string().allow("").default(""),
  }).default({}),
  address: addrSchema.required(),
  billing: addrSchema.allow(null), // bill-to, when different from the delivery address
  lines: Joi.array()
    .items(
      Joi.object({
        variantId: Joi.string().required(),
        quantity: Joi.number().integer().min(1).required(),
        price: Joi.number().min(0).allow(null, ""),
        basePrice: Joi.number().allow(null),
      }).unknown(true),
    )
    .min(1)
    .required(),
  shipping: Joi.object({
    title: Joi.string().allow("").default(""),
    amount: Joi.number().min(0).default(0),
  }).default({}),
  discount: Joi.object({
    type: Joi.string().valid("percent", "amount").default("amount"),
    value: Joi.number().min(0).default(0),
    reason: Joi.string().allow("").default(""),
  }).default({}),
  payment: Joi.string().valid("cod", "paid", "advance", "link").required(),
  advance: Joi.number().min(0).allow(null, ""),
  proofs: Joi.array()
    .items(
      Joi.object({
        name: Joi.string().max(200).required(),
        type: Joi.string().allow("").default(""),
        data: Joi.string().required(),
      }),
    )
    .max(5)
    .default([]),
  proofReference: Joi.string().allow("").max(100).default(""),
  checkoutId: Joi.string().allow("").max(40).default(""),
  // another channel's order (Pepperfry, Urban Ladder…): kept in OrdexaGo only, under that channel's order number
  channel: Joi.string().valid("shopify", "other").default("shopify"),
  marketplace: Joi.string().trim().allow("").max(40).default(""),
  orderNumber: Joi.string().trim().allow("").max(60).default(""),
  orderDate: Joi.date().allow(null, ""),
  note: Joi.string().allow("").default(""),
  tags: Joi.array().items(Joi.string().allow("")).default([]),
});
router.post(
  "/new-order",
  ah(async (req, res) => {
    const body = validate(newOrderSchema, req.body);
    if (body.payment === "advance" && !(Number(body.advance) > 0))
      throw new HttpError(400, "Enter the advance amount received");
    if (body.proofs.length && !["paid", "advance"].includes(body.payment))
      body.proofs = [];
    // No Shopify store: orders are entered here only (as another channel's order).
    const hasStore = await ShopifyStore.exists({ organization: req.storeOrg, connected: true });
    if (!hasStore && body.channel !== "other") throw new HttpError(400, "This company has no Shopify store — choose where the order is from (e.g. WhatsApp, Phone, Dealer)");
    const store = hasStore ? await connectedStore(req) : { organization: req.storeOrg, invoice: {} };
    let r;
    if (body.channel === "other") {
      if (body.payment === "link") throw new HttpError(400, "A payment link is for Shopify orders — choose COD, paid or advance");
      try {
        r = await require("../utils/shopify/manualOrder").createManual(store, body, { user: req.user });
      } catch (e) {
        throw e.status ? new HttpError(e.status, e.message) : e;
      }
      const o = await ShopifyOrder.findById(r.order.id);
      r.proofs = [];
      for (const f of body.proofs) {
        try {
          r.proofs.push(proofOut(await addProof(req, o, { ...f, reference: body.proofReference })));
        } catch (e) {
          r.proofs.push({ name: f.name, error: e.message });
        }
      }
      await audit.log(req, "store_order_manual", { target: `${r.order.marketplace} ${r.order.name}`, meta: { total: r.order.total } });
      return res.send(r);
    }
    try {
      r = await CO.createOrder(
        store,
        { ...body, customerId: body.customerId || null },
        { user: req.user },
      );
    } catch (e) {
      throw draftScopeErr(e);
    }
    if (body.checkoutId && /^\d+$/.test(body.checkoutId)) {
      const f =
        (await CheckoutFollowUp.findOne({
          organization: req.storeOrg,
          checkoutId: body.checkoutId,
        })) ||
        new CheckoutFollowUp({
          organization: req.storeOrg,
          checkoutId: body.checkoutId,
          customer: body.customer?.name || body.address?.name || "",
          phone: body.customer?.phone || body.address?.phone || "",
        });
      const label = r.order?.name
        ? `Order ${r.order.name} created`
        : `Payment link ${r.draft?.name || ""} sent`;
      if (r.order) f.status = "Ordered";
      f.orderName = r.order?.name || f.orderName || "";
      f.notes.push({
        text: `${label} from this checkout`,
        status: r.order ? "Ordered" : "",
        by: req.user?.name || "",
        byId: req.user?._id,
        at: new Date(),
      });
      f.lastAt = new Date();
      await f.save().catch(() => {});
    }
    // Payment screenshots sent with the order: kept with it here and added to the Shopify order.
    if (body.proofs.length) {
      const o = r.order?.id ? await ShopifyOrder.findById(r.order.id) : null;
      r.proofs = [];
      if (!o)
        r.proofError = `Order ${r.order?.name || ""} was created, but it isn't in OrdexaGo yet, so the payment screenshot wasn't saved — add it from the order after the next sync.`;
      for (const f of o ? body.proofs : []) {
        try {
          r.proofs.push(
            proofOut(
              await addProof(req, o, { ...f, reference: body.proofReference }),
            ),
          );
        } catch (e) {
          r.proofs.push({ name: f.name, error: e.message });
        }
      }
    }
    await audit.log(req, "shopify_order_create", {
      target: r.order?.name || r.draft?.name || "",
      meta: { payment: body.payment, lines: body.lines.length },
    });
    res.status(201).send(r);
  }),
);

// Orders returned in Shopify that are still Shipped here (found by the delivery check): closing them posts the
// credit notes against their OrdexaGo invoices, so the user does it.
router.get(
  "/orders/returned-in-shopify",
  ah(async (req, res) => {
    const list = await ShopifyOrder.find(
      {
        organization: req.storeOrg,
        status: "shipped",
        returnStatus: "RETURNED",
      },
      { name: 1, invoiceNumber: 1, total: 1, orderDate: 1 },
    ).lean();
    res.send(list);
  }),
);
router.post(
  "/orders/returned-in-shopify/close",
  ah(async (req, res) => {
    const store = await ShopifyStore.findOne({ organization: req.storeOrg });
    const { markReturnClosed } = require("../utils/shopify/returns");
    const out = { closed: 0, creditNotes: [], failed: [] };
    for (const o of await ShopifyOrder.find({
      organization: req.storeOrg,
      status: "shipped",
      returnStatus: "RETURNED",
    })) {
      try {
        const r = await markReturnClosed(
          { org: req.storeOrg, user: req.user },
          o,
          store,
          { shopifyDone: true },
        );
        out.closed++;
        if (r.creditNote) out.creditNotes.push(r.creditNote);
      } catch (e) {
        out.failed.push(`${o.name}: ${e.message}`);
      }
    }
    require("../utils/shopify/orderIndex").forget(String(req.storeOrg));
    res.send(out);
  }),
);

// Handover scans: search by AWB / order, or a date range — was it scanned, when, by whom.
// Marketplace names typed in at Scan AWB / Manifests before (Meesho, JioMart…), most used first, for the picker.
router.get(
  "/orders/awb-scan-channels",
  ah(async (req, res) => {
    const AwbScan = require("../models/AwbScan");
    const list = [
      ...(await AwbScan.find({ organization: req.storeOrg, matched: false }, { channel: 1 }).sort({ at: -1 }).limit(20000).lean()),
      ...(await require("../models/ReturnScan").find({ organization: req.storeOrg, matched: false }, { channel: 1 }).sort({ at: -1 }).limit(5000).lean()),
    ];
    const n = {};
    for (const x of list) {
      const c = String(x.channel || "").trim();
      if (c && !["amazon", "flipkart", "pepperfry", "other", "shopify"].includes(c.toLowerCase())) n[c] = (n[c] || 0) + 1;
    }
    res.send(Object.entries(n).sort((a, b) => b[1] - a[1]).map(([c]) => c).slice(0, 50));
  }),
);

router.get(
  "/orders/awb-scans",
  ah(async (req, res) => {
    const AwbScan = require("../models/AwbScan");
    const q = String(req.query.q || "").trim().toUpperCase().replace(/^#/, "");
    const filter = { organization: req.storeOrg };
    if (!q) {
      const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? new Date(`${req.query.from}T00:00:00+05:30`) : new Date(Date.now() - 7 * 86400000);
      const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? new Date(`${req.query.to}T23:59:59.999+05:30`) : new Date();
      filter.at = { $gte: from, $lte: to };
    }
    let list = await AwbScan.find(filter).sort({ at: -1 }).limit(q ? 20000 : 5000).lean();
    if (q) list = list.filter((x) => x.code.includes(q) || String(x.orderName || "").replace(/^#/, "").toUpperCase() === q).slice(0, 200);
    res.send(list.map((x) => ({ _id: x._id, code: x.code, at: x.at, byName: x.byName, orderName: x.orderName, order: x.order, channel: x.channel, courier: x.courier, matched: x.matched })));
  }),
);

/* ---------------- courier charges: booking vs courier bill ---------------- */
const CC = () => require("../utils/shopify/courierCharges");
// Courier Charges is for admins only.
router.use("/courier-charges", (req, res, next) => (req.user?.superadmin || req.user?.role === "admin" ? next() : res.status(403).send({ message: "Courier Charges is for admins only" })));
router.get(
  "/courier-charges",
  ah(async (req, res) => res.send(await CC().report(req.storeOrg, req.query))),
);
router.get(
  "/courier-charges/export",
  ah(async (req, res) => {
    const rep = await CC().report(req.storeOrg, req.query);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="courier-charges-${rep.from}-to-${rep.to}.xlsx"`);
    res.send(CC().toExcel(rep));
  }),
);
router.post(
  "/courier-charges/charge",
  ah(async (req, res) => {
    const d = validate(Joi.object({ awb: Joi.string().trim().max(60).required(), charge: Joi.number().min(0).max(1000000).allow(null, "").required(), weight: Joi.number().min(0).max(10000).allow(null, "") }), req.body);
    if (!(await CC().setCharge(req.storeOrg, d))) throw new HttpError(404, `AWB ${d.awb} not found`);
    res.send({ ok: true });
  }),
);
// Box size for an AWB: a package type, or L × B × H (cm) typed in, with an optional weight (kg).
router.post(
  "/courier-charges/package",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        awb: Joi.string().trim().max(60).required(),
        packageType: Joi.string().hex().length(24).allow("", null),
        length: Joi.number().min(0).max(1000).allow(null, ""),
        breadth: Joi.number().min(0).max(1000).allow(null, ""),
        height: Joi.number().min(0).max(1000).allow(null, ""),
        weight: Joi.number().min(0).max(10000).allow(null, ""),
      }),
      req.body,
    );
    let out;
    try {
      out = await CC().setPackage(req.storeOrg, d);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    if (!out) throw new HttpError(404, `AWB ${d.awb} not found`);
    res.send(out);
  }),
);
const fileJoi = Joi.object({ name: Joi.string().max(200).required(), data: Joi.string().max(30000000).required(), billNo: Joi.string().allow("").max(60).default(""), billDate: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow("") });
router.post(
  "/courier-charges/bill",
  ah(async (req, res) => {
    const d = validate(fileJoi, req.body);
    try {
      res.send(await CC().importBill(req.storeOrg, req.user, { buffer: Buffer.from(d.data.replace(/^data:.*?;base64,/, ""), "base64"), fileName: d.name, billNo: d.billNo, billDate: d.billDate }));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  }),
);
router.post(
  "/courier-charges/accept",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ids: Joi.array().items(Joi.string().max(80)).min(1).max(3000).required(), undo: Joi.boolean().default(false) }), req.body);
    res.send(await CC().acceptDifference(req.storeOrg, req.user, d.ids, d.undo));
  }),
);
// Rate-card charges for the listed AWBs that have none (same filters as the list).
router.post(
  "/courier-charges/estimate",
  ah(async (req, res) => {
    // No charge yet, plus (recalculating) charges that were themselves estimated from the rate card — after the
    // rate card changed, or the bill's weights came in.
    const rep = await CC().report(req.storeOrg, { ...(req.body || {}), state: "all" });
    const rows = rep.rows.filter((r) => r.charge === null || /^rate card \(estimated\)/.test(r.chargeSource));
    const out = await CC().estimateCharges(req.storeOrg, rows.map((r) => r.id).slice(0, 3000), { recalc: true });
    res.send({ ...out, tried: Math.min(rows.length, 3000) });
  }),
);
router.delete(
  "/courier-charges/bill",
  ah(async (req, res) => {
    const billNo = String(req.query.billNo || "").trim();
    if (!billNo) throw new HttpError(400, "Which bill?");
    res.send(await CC().removeBill(req.storeOrg, billNo));
  }),
);
router.post(
  "/courier-charges/charges-file",
  ah(async (req, res) => {
    const d = validate(fileJoi, req.body);
    try {
      res.send(await CC().importCharges(req.storeOrg, Buffer.from(d.data.replace(/^data:.*?;base64,/, ""), "base64")));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  }),
);

/* ---------------- probably lost shipments ---------------- */
router.get(
  "/lost",
  ah(async (req, res) => res.send(await require("../utils/shopify/lostShipments").report(req.storeOrg, req.query))),
);
router.get(
  "/lost/export",
  ah(async (req, res) => {
    const L = require("../utils/shopify/lostShipments");
    const rep = await L.report(req.storeOrg, req.query);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="lost-shipments-${new Date(Date.now() + 19800000).toISOString().slice(0, 10)}.xlsx"`);
    res.send(L.toExcel(rep));
  }),
);

router.post(
  "/lost/reimbursed",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ids: Joi.array().items(Joi.string().hex().length(24)).min(1).max(2000).required(),
        date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(""),
        amount: Joi.number().min(0).max(100000000).allow(null, ""),
        ref: Joi.string().allow("").max(100).default(""),
        note: Joi.string().allow("").max(300).default(""),
        undo: Joi.boolean().default(false),
      }),
      req.body,
    );
    res.send(await require("../utils/shopify/lostShipments").markReimbursed(req.storeOrg, req.user, d));
  }),
);

/* ---------------- COD pending with couriers ---------------- */
const COD = () => require("../utils/shopify/codPending");
router.get(
  "/cod",
  ah(async (req, res) => res.send(await COD().report(req.storeOrg, req.query))),
);
router.get(
  "/cod/export",
  ah(async (req, res) => {
    const rep = await COD().report(req.storeOrg, req.query);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="cod-pending-${new Date(Date.now() + 19800000).toISOString().slice(0, 10)}.xlsx"`);
    res.send(COD().toExcel(rep, req.query));
  }),
);
router.post(
  "/cod/remit",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ids: Joi.array().items(Joi.string().hex().length(24)).min(1).max(5000).required(),
        date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(""),
        ref: Joi.string().allow("").max(100).default(""),
        undo: Joi.boolean().default(false),
        shopify: Joi.boolean().default(true),
      }),
      req.body,
    );
    res.send(await COD().markReceived(req.storeOrg, req.user, d));
  }),
);
router.post(
  "/cod/import",
  ah(async (req, res) => {
    const d = validate(Joi.object({ name: Joi.string().max(200).required(), data: Joi.string().max(25000000).required() }), req.body);
    try {
      res.send(await COD().importRemittance(req.storeOrg, req.user, Buffer.from(d.data, "base64"), d.name));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  }),
);

/* ---------------- manifests (courier handover) ---------------- */
const MF = () => require("../utils/shopify/manifest");
router.get(
  "/manifests",
  ah(async (req, res) => {
    const Manifest = require("../models/Manifest");
    const q = String(req.query.q || "").trim().toUpperCase().replace(/^#/, "");
    const filter = { organization: req.storeOrg };
    if (!q) {
      const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? new Date(`${req.query.from}T00:00:00+05:30`) : new Date(Date.now() - 7 * 86400000);
      const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? new Date(`${req.query.to}T23:59:59.999+05:30`) : new Date();
      filter.createdAt = { $gte: from, $lte: to };
    }
    let list = await Manifest.find(filter).sort({ createdAt: -1 }).limit(q ? 3000 : 500).lean();
    if (q)
      list = list
        .filter((m) => m.number.toUpperCase().includes(q) || (m.rows || []).some((r) => r.awb.includes(q) || String(r.orderName || "").replace(/^#/, "").toUpperCase() === q))
        .slice(0, 100);
    res.send(list);
  }),
);
router.get(
  "/manifests/pending",
  ah(async (req, res) => res.send(await MF().pending(req.storeOrg, { days: req.query.days }))),
);
router.post(
  "/manifests/lookup",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        codes: Joi.array().items(Joi.string().trim().max(80)).min(1).max(1000).required(),
        channel: Joi.string().trim().allow("").max(40).default(""), // amazon / flipkart / pepperfry / other, or a name typed in (Meesho…)
        courier: Joi.string().allow("").max(60).default(""),
      }),
      req.body,
    );
    res.send(await MF().resolve(req.storeOrg, d.codes, d));
  }),
);
router.post(
  "/manifests",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        rows: Joi.array()
          .items(Joi.object({ awb: Joi.string().trim().max(60).required(), channel: Joi.string().allow("").max(30).default(""), courier: Joi.string().allow("").max(60).default("") }).unknown(true))
          .min(1)
          .max(1000)
          .required(),
        note: Joi.string().allow("").max(300).default(""),
      }),
      req.body,
    );
    // Re-read every AWB (the order, courier and marketplace come from OrdexaGo, not from the browser).
    const out = [];
    const problems = [];
    const groups = {};
    for (const r of d.rows) {
      const ch = String(r.channel || "").toLowerCase();
      const key = `${ch === "shopify" || !ch ? "" : String(r.channel).replace(/\|/g, " ")}|${r.courier || ""}`;
      (groups[key] = groups[key] || []).push(r.awb);
    }
    for (const [key, codes] of Object.entries(groups)) {
      const [channel, courier] = key.split("|");
      const x = await MF().resolve(req.storeOrg, codes, { channel, courier });
      out.push(...x.rows);
      problems.push(...x.problems);
    }
    if (problems.length) throw new HttpError(400, problems.map((p) => p.message).join("; "));
    const seen = new Set();
    const rows = out.filter((r) => !seen.has(r.awb) && seen.add(r.awb));
    const m = await MF().create(req.storeOrg, req.user, { rows, note: d.note });
    res.status(201).send(m);
  }),
);
router.get(
  "/manifests/:id",
  ah(async (req, res) => {
    const m = await require("../models/Manifest").findOne({ _id: req.params.id, organization: req.storeOrg }).lean();
    if (!m) throw new HttpError(404, "Manifest not found");
    res.send(m);
  }),
);
router.get(
  "/manifests/:id/pdf",
  ah(async (req, res) => {
    const m = await require("../models/Manifest").findOne({ _id: req.params.id, organization: req.storeOrg }).lean();
    if (!m) throw new HttpError(404, "Manifest not found");
    // The company the user is working in (a shared store's manifest carries the shipping company's name).
    const org = await Organization.findById(req.org).lean();
    const pdf = await MF().manifestPdf(org || {}, m, String(req.query.paper || "A5").toUpperCase());
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `${req.query.download ? "attachment" : "inline"}; filename="manifest-${m.number}.pdf"`);
    res.send(pdf);
  }),
);
// Only someone with full Shipping (not the Manifest Desk role) can delete a manifest made by mistake.
router.delete(
  "/manifests/:id",
  ah(async (req, res) => {
    if ((req.perms?.store_shipping || "none") !== "full") throw new HttpError(403, "Only users with full Shipping access can delete a manifest");
    const m = await require("../models/Manifest").findOneAndDelete({ _id: req.params.id, organization: req.storeOrg });
    if (!m) throw new HttpError(404, "Manifest not found");
    res.send({ ok: true });
  }),
);

router.get(
  "/orders/:id",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    })
      .populate(
        "lines.item",
        "name sku hsnSac taxRate needsReview reviewNote trackInventory packageType",
      )
      .lean();
    if (!o) throw new HttpError(404, "Order not found");
    if (o.channel === "amazon")
      await devices.amazonData(req, "amazon_order_view", o.name, {
        orderId: String(o._id),
      });
    for (const x of o.extraShipments || []) delete x.labelPdf; // fetched with the label button
    // Where to pick each item from.
    const ids = o.lines.map((l) => l.item?._id).filter(Boolean);
    if (ids.length) {
      const { rows } = await require("../utils/stockview").stockView(
        req.storeOrg,
        { itemIds: ids },
      );
      const by = new Map(rows.map((r) => [String(r._id), r]));
      for (const l of o.lines) {
        const r = l.item && by.get(String(l.item._id));
        if (r)
          l.stock = {
            onHand: r.onHand,
            racks: r.racks.map((x) => `${x.code} (${x.qty})`),
            unassigned: r.unassigned.reduce((a, u) => a + u.qty, 0),
          };
      }
    }
    res.send(o);
  }),
);

// What's still to ship on an order: units per line not yet fulfilled in Shopify, and the fulfilments already made
// outside OrdexaGo (a seller's own shipment), so the booking and the boxes leave those out.
router.get(
  "/orders/:id/shippable",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    }).lean();
    if (!o) throw new HttpError(404, "Order not found");
    const SH = require("../utils/shopify/ship");
    const store = await ShopifyStore.findOne({ organization: req.storeOrg });
    const live = await SH.unfulfilledMap(store, o);
    const left = SH.remaining(o, SH.availOf(o, live || SH.storedUnfulfilled(o)));
    let fulfillments = [];
    if (left.done.length && live) {
      try {
        const own = new Set(SH.allShipments(o).map((x) => String(x.awb)));
        const r = await require("../utils/shopify/client").gql(
          store,
          `query($id: ID!) { order(id: $id) { fulfillments(first: 20) { status trackingInfo { company number } fulfillmentLineItems(first: 50) { nodes { quantity lineItem { id } } } } } }`,
          { id: o.shopifyId },
        );
        fulfillments = (r.order?.fulfillments || [])
          .filter((f) => f.status !== "CANCELLED")
          .map((f) => ({
            courier: f.trackingInfo?.[0]?.company || "",
            awb: f.trackingInfo?.[0]?.number || "",
            lines: (f.fulfillmentLineItems?.nodes || []).map((n) => ({
              lineId: n.lineItem?.id,
              title:
                (o.lines.find((l) => l.lineId === n.lineItem?.id) || {})
                  .title || "",
              quantity: n.quantity,
            })),
          }))
          .filter((f) => !own.has(String(f.awb)));
      } catch {
        /* the per-line counts are enough */
      }
    }
    res.send({
      lines: (o.lines || [])
        .filter((l) => l.quantity > 0)
        .map((l) => ({
          lineId: l.lineId,
          title: l.title,
          variantTitle: l.variantTitle,
          sku: l.sku,
          quantity: l.quantity,
          toShip:
            (left.rows.find((r) => r.line.lineId === l.lineId) || {})
              .quantity || 0,
        })),
      alreadyFulfilled: left.done,
      fulfillments,
      live: !!live,
      // Booked in parts: what OrdexaGo already booked (the rest is what's left above).
      partBooked: !!o.partBooked,
      booked: o.partBooked
        ? SH.allShipments(o).map((x) => ({ courier: x.courierName || "", awb: x.awb, lines: (x.lines || []).map((l) => ({ title: l.title, quantity: l.quantity })) }))
        : [],
    });
  }),
);

const idsJoi = Joi.array().items(Joi.string()).min(1).max(500).required();
const ordersFor = (req, ids) =>
  ShopifyOrder.find({ _id: { $in: ids }, organization: req.storeOrg }).sort({
    orderDate: 1,
  });

router.post(
  "/orders/status",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ids: idsJoi,
        status: Joi.string()
          .valid(...STATUSES)
          .required(),
      }),
      req.body,
    );
    const results = [];
    for (const o of await ordersFor(req, d.ids)) {
      if (o.status === "cancelled" && d.status !== "new") {
        results.push({
          id: o._id,
          name: o.name,
          error: "Cancelled in Shopify",
        });
        continue;
      }
      if (o.replacement?.hold && !["new", "cancelled"].includes(d.status)) {
        results.push({ id: o._id, name: o.name, error: `On hold: ${o.replacement.hold.reason} — cancel this replacement order in Shopify` });
        continue;
      }
      // Flipkart logistics: "packed" means packed ON Flipkart (box size → Flipkart's label) — not just here.
      if (d.status === "packed" && o.channel === "flipkart" && !o.flipkart?.selfShip && !o.flipkart?.packedAt) {
        results.push({ id: o._id, name: o.name, error: "Flipkart order — open it and use 'Pack & get label' (Flipkart needs the box size to make its label)" });
        continue;
      }
      if (d.status === "ready_to_ship" && !o.shipment?.awb) {
        results.push({
          id: o._id,
          name: o.name,
          error: "Book a courier first",
        });
        continue;
      }
      o.status = d.status;
      o.statusChangedAt = new Date();
      await o.save();
      // RTO / Delivered set by hand: tell Shopify too (an event on the fulfilment, the RTO tag).
      let shopify = "";
      if (["rto", "delivered"].includes(d.status))
        shopify = await require("../utils/shopify/ship")
          .pushManualStatus(o, d.status)
          .catch((e) => `Shopify not updated: ${e.message}`);
      results.push({ id: o._id, name: o.name, ok: true, ...(shopify ? { note: shopify } : {}) });
    }
    res.send({ results });
  }),
);

// Cancel an order that lives only in OrdexaGo (WhatsApp, phone, dealer… — not in Shopify or a marketplace): before
// it leaves. Invoiced → a credit note for the whole invoice (stock back; COD invoice closed, prepaid keeps the credit
// for the refund). Full Store: Orders access only.
router.post(
  "/orders/:id/cancel-order",
  ah(async (req, res) => {
    if ((req.perms?.store_orders || "none") !== "full" && req.user?.role !== "admin") throw new HttpError(403, "Only an admin or staff with full Store: Orders access can cancel orders");
    const d = validate(Joi.object({ reason: Joi.string().trim().min(2).max(300).required() }), req.body);
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    if (o.channel !== "other") throw new HttpError(400, o.channel === "flipkart" ? "Cancel Flipkart orders in Seller Hub — the next sync marks them cancelled here" : o.channel === "amazon" ? "Cancel Amazon orders in Seller Central" : "Cancel Shopify orders in Shopify admin — the sync marks them cancelled here");
    if (o.status === "cancelled") throw new HttpError(400, "Already cancelled");
    if (!["new", "packed", "ready_to_ship"].includes(o.status)) throw new HttpError(400, "It has already left — close it as a return when it comes back");
    if ([o.shipment, ...(o.extraShipments || [])].some((x) => x?.awb)) throw new HttpError(400, "Cancel its shipment first (Cancel Shipment), then cancel the order");
    o.status = "cancelled";
    o.cancelledAt = new Date();
    o.statusChangedAt = new Date();
    o.cancelReason = d.reason;
    o.note = [o.note, `Cancelled in OrdexaGo by ${req.user?.name || "staff"}: ${d.reason}`].filter(Boolean).join("\n");
    await o.save();
    let credit = null;
    if (o.invoice) {
      try {
        credit = await require("../utils/shopify/cancelCredit").creditForCancelled(o, { force: true });
      } catch (e) {
        credit = { error: e.message };
      }
    }
    await audit.log(req, "store_order_cancelled", { target: o.name, meta: { reason: d.reason, credit: credit?.creditNote || credit?.error || "" } });
    res.send({ ok: true, credit });
  }),
);

router.post(
  "/orders/invoice",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ids: idsJoi, po: Joi.object({ number: Joi.string().trim().allow("").max(100), date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow("", null) }).default({}) }), req.body);
    const store = await storeOf(req, false);
    const AmazonAccount = require("../models/AmazonAccount");
    // The buyer's PO number / date (one order at a time).
    const po = d.ids.length === 1 && (d.po.number || d.po.date) ? { number: d.po.number || "", date: d.po.date || null } : null;
    const results = [];
    for (const o of await ordersFor(req, d.ids)) {
      try {
        let r;
        if (o.channel === "flipkart") {
          // Flipkart orders: in the company that connected Flipkart, its own INV series (only once they've left).
          const acc = await require("../models/FlipkartAccount").findById(o.flipkart?.account);
          if (!acc) throw new Error("Its Flipkart account isn't connected any more");
          if (acc.inventoryOnly) throw new Error(`${acc.label || "Flipkart 2"} is an inventory-only channel — its orders aren't invoiced here (stock goes out on the day's adjustment when they leave)`);
          if (!acc.invoiceOrders) throw new Error("Flipkart sales come into the books with the monthly Flipkart import — turn on \"Invoice Flipkart orders when they leave\" in Store → Flipkart to invoice order by order");
          if (String(acc.organization) !== String(req.org)) throw new Error("Flipkart orders are invoiced in the company that connected Flipkart — switch to that company");
          if (!["shipped", "delivered"].includes(o.status)) throw new Error("Flipkart orders are invoiced once they've left (shipped)");
          r = await require("../utils/flipkart/invoice").invoiceFlipkartOrder(o, acc, { user: req.user });
        } else if (o.channel === "amazon") {
          // Amazon orders are invoiced in the company whose Amazon account they came from (its GSTIN).
          const acc = await AmazonAccount.findById(o.amazon?.account);
          if (!acc)
            throw new Error("Its Amazon account isn't connected any more");
          if (String(acc.organization) !== String(req.org))
            throw new Error(
              "Amazon orders are invoiced in the company that connected Amazon — switch to that company",
            );
          r = await require("../utils/amazon/invoice").invoiceAmazonOrder(
            o,
            acc,
            { user: req.user },
          );
        } else {
          if (!store && o.channel !== "other")
            throw new Error(
              "Connect your Shopify store first (Shopify Settings)",
            );
          r = await invoiceOrder(ctxOf(req), o, store || { organization: req.storeOrg, invoice: {} }, { po });
        }
        results.push({ id: o._id, name: o.name, ...r, ok: !r.skipped });
      } catch (e) {
        o.invoiceError = e.message;
        await o.save().catch(() => {});
        results.push({ id: o._id, name: o.name, error: e.message });
      }
    }
    res.send({ results });
  }),
);

const pkgJoi = Joi.object({
  packageType: Joi.string().allow("", null),
  weight: Joi.number().min(0).allow(null, ""),
  length: Joi.number().min(0).allow(null, ""),
  breadth: Joi.number().min(0).allow(null, ""),
  height: Joi.number().min(0).allow(null, ""),
}).default({});

// Live serviceability and expected charges of every active courier, for one or more orders.
router.post(
  "/orders/quotes",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ids: Joi.array().items(Joi.string()).min(1).max(50).required(),
        pkg: pkgJoi,
        pickupFrom: Joi.string().allow("").default(""),
      }),
      req.body,
    );
    const sellers = require("../utils/sellers");
    const [orders, accs, org] = await Promise.all([
      ordersFor(req, d.ids),
      CourierAccount.find({ organization: req.storeOrg, active: true }).sort({
        isDefault: -1,
        name: 1,
      }),
      Organization.findById(req.org),
    ]);
    // Log in once up front, so parallel checks share the session — all couriers at once, at most 6 seconds (a
    // courier that's slow or refusing its login no longer holds up the others one after another).
    await Promise.all(
      accs
        .filter((a) => CARRIERS[a.carrier].token)
        .map((a) =>
          Promise.race([
            CARRIERS[a.carrier].token(a).catch(() => {}),
            new Promise((r) => setTimeout(r, 6000)),
          ]),
        ),
    );
    const allItems = new Map(
      (
        await Item.find({
          _id: {
            $in: orders
              .flatMap((o) => o.lines.map((l) => l.item))
              .filter(Boolean),
          },
        }).lean()
      ).map((i) => [String(i._id), i]),
    );
    const out = [];
    const SH = require("../utils/shopify/ship");
    const store =
      d.ids.length === 1
        ? await ShopifyStore.findOne({ organization: req.storeOrg })
        : null;
    const one = async (full) => {
      // Only what's still to ship: units already fulfilled in Shopify (e.g. a seller's own shipment) are left out.
      const unf = SH.availOf(
        full,
        (store && (await SH.unfulfilledMap(store, full))) ||
          SH.storedUnfulfilled(full),
      );
      const left = SH.remaining(full, unf);
      const o = SH.shippableView(full, unf);
      const lines = o.lines
        .filter((l) => l.quantity > 0)
        .map((l) => ({
          item: l.item ? String(l.item) : "",
          sku: l.sku || allItems.get(String(l.item))?.sku || "",
          title: l.variantTitle ? `${l.title} - ${l.variantTitle}` : l.title,
          quantity: l.quantity,
          packageType: allItems.get(String(l.item))?.packageType
            ? String(allItems.get(String(l.item)).packageType)
            : "",
        }));
      const base = {
        id: String(o._id),
        name: o.name,
        pincode: o.shippingAddress?.zip || "",
        city: o.shippingAddress?.city || "",
        cod: false,
        paymentMode: full.paymentMode,
        codAmount: require("../utils/couriers").codOf(o),
        prepaidAmount: full.prepaidAmount || 0,
        orderTotal: full.total,
        rows: [],
        lines,
        alreadyFulfilled: left.done,
      };
      if (!left.rows.length)
        return {
          ...base,
          error: "Everything on this order is already fulfilled in Shopify",
        };
      let p;
      try {
        p = await resolvePackage(o, d.pkg, req.storeOrg, allItems);
      } catch (e) {
        return { ...base, error: e.message };
      }
      if (!p) return { ...base, pkg: null, needsPackage: true };
      const s = shipmentFrom(o, org, p, allItems);
      // Rates from the seller's pickup pincode for a marketplace seller's order.
      let seller = null;
      let pickupNote = "";
      try {
        seller = await sellers.pickupFor(
          req.storeOrg,
          o,
          d.ids.length === 1 ? d.pickupFrom : "",
        );
      } catch (e) {
        pickupNote = e.message;
      }
      // A COD order on a prepaid-only account (or the other way round) goes to the same courier's other account:
      // quote that one, under the account chosen, so picking either Blue Dart account books each order correctly.
      const SHP = require("../utils/shopify/ship");
      const rows = sortQuotes(
        await Promise.all(
          accs.map(async (a) => {
            if (SHP.takesPayment(a, s.cod))
              return quoteAccount(sellers.withPickup(a, seller), s);
            const other = accs.find(
              (x) =>
                x.carrier === a.carrier &&
                String(x._id) !== String(a._id) &&
                SHP.takesPayment(x, s.cod),
            );
            if (!other) return quoteAccount(sellers.withPickup(a, seller), s);
            const r = await quoteAccount(sellers.withPickup(other, seller), s);
            return {
              ...r,
              account: String(a._id),
              name: a.name,
              via: other.name,
              note: [`books with ${other.name}`, r.note]
                .filter(Boolean)
                .join(" · "),
            };
          }),
        ),
      );
      const choices = [
        ...new Map(
          o.lines
            .filter((l) => l.quantity > 0)
            .map((l) => [l.vendor || "", l.vendor || ""]),
        ).keys(),
      ];
      return {
        ...base,
        pkg: p,
        cod: s.cod,
        codAmount: s.codAmount,

        rows,
        pickup: seller
          ? {
              seller: String(seller._id),
              name: seller.name,
              city: seller.pickup?.city || "",
              pincode: seller.pickup?.pincode || "",
            }
          : { own: true },
        pickupNote,
        vendors: choices,
      };
    };
    for (let i = 0; i < orders.length; i += 5)
      out.push(...(await Promise.all(orders.slice(i, i + 5).map(one))));
    // Several orders: per courier, how many it serves and the total.
    const summary = accs.map((a) => {
      const rs = out
        .map((o) => ({ o, r: o.rows.find((x) => x.account === String(a._id)) }))
        .filter((x) => x.r);
      return {
        account: String(a._id),
        name: a.name,
        carrier: a.carrier,
        isDefault: !!a.isDefault,
        serviceable: rs.filter((x) => x.r.serviceable === true).length,
        unknown: rs.filter((x) => x.r.serviceable === null).length,
        notServiceable: rs
          .filter((x) => x.r.serviceable === false)
          .map((x) => x.o.name),
        total:
          Math.round(
            rs.reduce(
              (t, x) => t + (x.r.serviceable !== false ? x.r.charge || 0 : 0),
              0,
            ) * 100,
          ) / 100,
        priced: rs.filter(
          (x) => x.r.serviceable !== false && x.r.charge != null,
        ).length,
      };
    });
    const none = (s) => (s.serviceable + s.unknown === 0 ? 1 : 0);
    summary.sort(
      (a, b) =>
        none(a) - none(b) ||
        b.serviceable + b.unknown - (a.serviceable + a.unknown) ||
        (a.priced ? a.total : 1e12) - (b.priced ? b.total : 1e12),
    );
    res.send({ orders: out, summary });
  }),
);

router.post(
  "/orders/ship",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ids: idsJoi,
        account: Joi.string().required().label("Courier"),
        pkg: pkgJoi,
        manual: Joi.object({
          awb: Joi.string().allow(""),
          courierName: Joi.string().allow(""),
          courierId: Joi.string().allow(""),
          ewayBill: Joi.string().trim().allow("").max(20),
          trackingUrl: Joi.string().trim().allow("").max(500),
          charge: Joi.number().min(0).max(1000000).allow(null, ""), // courier charge typed at booking (manual AWB / self-booked)
          awbs: Joi.array().items(Joi.string().trim().allow("").max(60)).max(50), // one AWB per box (several boxes)
        }).default({}),
        invoiceFirst: Joi.boolean().default(false),
        skipCheck: Joi.boolean().default(false),
        pickupFrom: Joi.string().allow("").default(""), // "" automatic | "own" | "seller:<id>"
        // Several boxes (one order): each booked with its own AWB.
        boxes: Joi.array()
          .items(
            Joi.object({
              lines: Joi.array()
                .items(
                  Joi.object({
                    lineId: Joi.string().required(),
                    quantity: Joi.number().integer().min(0).required(),
                    // One unit packed in several boxes: this box holds part `part` of `of`.
                    part: Joi.number().integer().min(1).max(10),
                    of: Joi.number().integer().min(1).max(10),
                  }),
                )
                .required(),
              pkg: pkgJoi,
            }),
          )
          .max(20)
          .allow(null),
        leaveRest: Joi.boolean().default(false),
        // Ship together: other orders of the same customer in the same parcel (one AWB)
        together: Joi.array().items(Joi.string().hex().length(24)).max(10).default([]),
      }),
      req.body,
    );
    if (d.boxes?.length > 1 && d.ids.length > 1)
      throw new HttpError(400, "Split into boxes one order at a time");
    if (d.together.length && d.ids.length > 1) throw new HttpError(400, "Ship together from one order at a time");
    const store = await storeOf(req, false);
    const results = [];
    for (const o of await ordersFor(req, d.ids)) {
      try {
        if (
          d.invoiceFirst &&
          !o.invoice &&
          (store || o.channel === "other") &&
          o.channel !== "amazon" &&
          o.channel !== "flipkart"
        )
          await invoiceOrder(ctxOf(req), o, store || { organization: req.storeOrg, invoice: {} }).catch(() => {});
        // …and the orders shipped together with it
        if (d.invoiceFirst && d.together.length && (store || o.channel === "other"))
          for (const o2 of await ShopifyOrder.find({ _id: { $in: d.together }, organization: o.organization, invoice: null }))
            await invoiceOrder(ctxOf(req), o2, store || { organization: req.storeOrg, invoice: {} }).catch(() => {});
        const r = await bookOrder(ctxOf(req), o, {
          accountId: d.account,
          pkg: d.pkg,
          manual: d.ids.length === 1 ? d.manual : {},
          skipCheck: d.skipCheck,
          pickupFrom: d.ids.length === 1 ? d.pickupFrom : "",
          boxes: d.ids.length === 1 ? d.boxes : null,
          leaveRest: d.ids.length === 1 && d.leaveRest,
          together: d.ids.length === 1 ? d.together : [],
        });
        results.push({ id: o._id, name: o.name, ok: true, ...r });
      } catch (e) {
        await ShopifyOrder.updateOne(
          { _id: o._id },
          { "shipment.error": e.message },
        ).catch(() => {});
        results.push({ id: o._id, name: o.name, error: e.message });
      }
    }
    res.send({ results });
  }),
);

router.post(
  "/orders/track",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ids: idsJoi }), req.body);
    const results = [];
    for (const o of await ordersFor(req, d.ids)) {
      try {
        const t = await trackOrder(o);
        results.push({
          id: o._id,
          name: o.name,
          ok: !!t,
          status: o.status,
          text: t?.text || "",
        });
      } catch (e) {
        results.push({ id: o._id, name: o.name, error: e.message });
      }
    }
    res.send({ results });
  }),
);

const R = require("../utils/shopify/returns");
router.post(
  "/orders/return",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ids: idsJoi,
        action: Joi.string().valid("create", "close").required(),
        note: Joi.string().allow("").max(250),
      }),
      req.body,
    );
    const store = await storeOf(req, false);
    const results = [];
    for (const o of await ordersFor(req, d.ids)) {
      try {
        const r =
          d.action === "create"
            ? await R.markReturnCreated(ctxOf(req), o, store, d.note)
            : await R.markReturnClosed(ctxOf(req), o, store);
        results.push({
          id: o._id,
          name: o.name,
          ok: true,
          text: r.already
            ? "Already closed"
            : r.creditNote
              ? `Credit note ${r.creditNote}`
              : "",
          warning: r.warning,
        });
      } catch (e) {
        results.push({ id: o._id, name: o.name, error: e.message });
      }
    }
    res.send({ results });
  }),
);

// Scan an AWB before handing the parcel to the courier: records when (internal record only, status unchanged).
router.post(
  "/orders/awb-scan",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        code: Joi.string().trim().allow(""),
        codes: Joi.array().items(Joi.string().trim().max(80)).max(10),
        // For an AWB that isn't an order in OrdexaGo: which marketplace / courier it belongs to.
        channel: Joi.string().trim().allow("").max(40).default(""), // amazon / flipkart / pepperfry / other, or a name typed in (Meesho…)
      }).or("code", "codes"),
      req.body,
    );
    const codes = d.codes?.length ? d.codes : [d.code];
    if (["amazon", "flipkart", "pepperfry", "other"].includes(d.channel.toLowerCase())) d.channel = d.channel.toLowerCase();
    const AwbScan = require("../models/AwbScan");
    const fmtAt = (t) => new Date(t).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
    const o = await R.findByCode(req.storeOrg, codes);
    if (!o) {
      // Not an order here (Amazon / Flipkart / Pepperfry shipped outside OrdexaGo…): still recorded, once.
      const code = R.awbOf(codes);
      if (!code) throw new HttpError(400, `"${codes.join('" / "')}" doesn't look like an AWB`);
      const prev = (await AwbScan.find({ organization: req.storeOrg, code }).sort({ at: 1 }).limit(1).lean())[0];
      if (prev)
        return res.send({ already: true, unmatched: true, scannedAt: prev.at, message: `${code} already scanned on ${fmtAt(prev.at)}${prev.channel ? ` (${prev.channel})` : ""}` });
      if (!d.channel)
        throw new HttpError(404, `No order with AWB or order number "${codes.join('" / "')}" — if it's an Amazon / Flipkart / Pepperfry parcel, pick that marketplace above and scan again`);
      const now = new Date();
      await AwbScan.create({ organization: req.storeOrg, code, at: now, by: req.user._id, byName: req.user.name || "", channel: d.channel, matched: false });
      return res.send({ scanned: true, unmatched: true, scannedAt: now, order: { awb: code, courier: d.channel }, message: `${code} recorded · ${d.channel[0].toUpperCase()}${d.channel.slice(1)} (not an order in OrdexaGo)` });
    }
    if (o.replacement?.hold) throw new HttpError(409, `${o.name} is on hold: ${o.replacement.hold.reason} — don't hand it over; cancel it in Shopify`);
    // Several boxes: the box whose AWB was scanned.
    const boxesAll = require("../utils/shopify/ship").allShipments(o);
    const wanted = new Set(codes.map((c) => String(c).trim().toUpperCase()));
    const sh =
      boxesAll.find((x) => wanted.has(String(x.awb).toUpperCase())) ||
      o.shipment ||
      {};
    const boxNote =
      boxesAll.length > 1 ? ` (box ${sh.box || 1} of ${boxesAll.length})` : "";
    const fmt = (t) =>
      new Date(t).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      });
    const summary = {
      _id: o._id,
      name: o.name,
      customer: o.channel === "amazon" ? "" : o.customer?.name,
      awb: sh.awb,
      courier: sh.courierName,
      status: o.status,
      items: o.lines
        .filter((l) => l.quantity > 0)
        .map(
          (l) =>
            `${l.quantity} × ${l.title}${l.variantTitle ? ` (${l.variantTitle})` : ""}`,
        ),
    };
    if (o.status === "cancelled")
      throw new HttpError(400, `${o.name} is cancelled — don't hand it over`);
    if (!sh.awb) throw new HttpError(400, `${o.name} has no shipment booked`);
    if (["returned", "return_created", "rto"].includes(o.status))
      throw new HttpError(
        400,
        `${o.name} is ${o.status.replace(/_/g, " ")} — not going out`,
      );
    if (boxesAll.length > 1)
      summary.items = (sh.lines || []).map((l) => `${l.quantity} × ${l.title}`);
    if (o.awbScannedAt && (o.awbScans || []).some((x) => x.awb === sh.awb))
      return res.send({
        order: summary,
        already: true,
        scannedAt: o.awbScannedAt,
        message: `${o.name}${boxNote} already scanned on ${fmt(o.awbScannedAt)}`,
      });
    const now = new Date();
    o.awbScannedAt = now;
    o.awbScannedBy = req.user._id;
    o.awbScans = [
      ...(o.awbScans || []),
      {
        awb: sh.awb,
        courier: sh.courierName || "",
        at: now,
        by: req.user._id,
        byName: req.user.name || "",
      },
    ];
    await o.save();
    await AwbScan.create({ organization: req.storeOrg, code: String(sh.awb).toUpperCase(), at: now, by: req.user._id, byName: req.user.name || "", order: o._id, orderName: o.name, channel: o.channel || "shopify", courier: sh.courierName || "", matched: true }).catch(() => {});
    // Seller Flex: the scan at handover tells Amazon the package left (it then shows as shipped)
    let flexNote = "";
    if (o.amazon?.flex?.shipmentId && !o.amazon.flex.shippedAt)
      await require("../utils/amazon/flex")
        .markShipped(o)
        .catch((e) => (flexNote = ` · Amazon wasn't told it shipped: ${e.message}`));
    require("../utils/shopify/orderIndex").forget(req.storeOrg);
    const left = boxesAll.filter(
      (x) => !(o.awbScans || []).some((y) => y.awb === x.awb),
    ).length;
    res.send({
      order: summary,
      scanned: true,
      scannedAt: now,
      message:
        `${o.name}${boxNote} scanned · ${sh.courierName || ""} ${sh.awb}${left ? ` · ${left} more box${left === 1 ? "" : "es"} to scan` : ""}${flexNote}`.trim(),
    });
  }),
);

/* ---------------- racks: pick list, picked-from rack, put-back rack ---------------- */
const RP = require("../utils/rackPick");
// The companies whose racks this user may change from the store (the store's company and those sharing it).
async function rackOrgs(req) {
  const ShopifyStore = require("../models/ShopifyStore");
  const st = await ShopifyStore.findOne({ organization: req.storeOrg }, { sharedWith: 1 }).lean().catch(() => null);
  return [req.storeOrg, req.org, ...((st && st.sharedWith) || [])].filter(Boolean).map(String);
}
// Where returned items go back on (after a scan put their stock back).
async function returnPutAway(org, lines, order) {
  try {
    const plan = await RP.putAwayPlan(org, lines, { order });
    return plan.length ? { putAway: plan, putAwayOrg: String(org) } : {};
  } catch (e) {
    console.error(`Put-away plan: ${e.message}`);
    return {};
  }
}
router.get(
  "/pick-list",
  ah(async (req, res) => {
    const ids = String(req.query.ids || "").split(",").filter((x) => /^[a-f0-9]{24}$/i.test(x));
    const status = ["new", "packed", "ready_to_ship"].includes(req.query.status) ? req.query.status : "new";
    const orders = await ShopifyOrder.find(ids.length ? { organization: req.storeOrg, _id: { $in: ids } } : { organization: req.storeOrg, status }, { name: 1, lines: 1, picked: 1, status: 1, orderDate: 1 })
      .sort({ orderDate: 1 })
      .limit(500)
      .lean();
    res.send({ ...(await RP.pickList(req.storeOrg, orders)), count: orders.length });
  }),
);
router.post(
  "/pick-list/confirm",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        picks: Joi.array()
          .items(Joi.object({ order: Joi.string().hex().length(24).required(), item: Joi.string().hex().length(24).required(), rack: Joi.string().trim().allow("").max(40).default(""), qty: Joi.number().greater(0).max(10000).required() }))
          .min(1)
          .max(5000)
          .required(),
      }),
      req.body,
    );
    let r;
    try {
      r = await RP.confirmPicks(req.storeOrg, d.picks, req.user);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    await audit.log(req, "orders_picked", { target: r.picked.slice(0, 20).join(", "), meta: { orders: r.picked.length } }).catch(() => {});
    res.send(r);
  }),
);
router.post(
  "/returns/put-away",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        org: Joi.string().hex().length(24).allow("").default(""),
        ref: Joi.string().trim().allow("").max(80).default(""),
        lines: Joi.array().items(Joi.object({ item: Joi.string().hex().length(24).required(), rack: Joi.string().trim().min(1).max(40).required().label("Rack"), qty: Joi.number().greater(0).max(1000).required() })).min(1).max(50).required(),
      }),
      req.body,
    );
    const org = d.org || String(req.storeOrg);
    if (!(await rackOrgs(req)).includes(org)) throw new HttpError(403, "Not your company");
    let r;
    try {
      r = await RP.putAway(org, d.lines, { note: `Return${d.ref ? ` ${d.ref}` : ""} put back`, user: req.user });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    await audit.log(req, "return_put_away", { target: d.ref, meta: { lines: d.lines.length } }).catch(() => {});
    res.send({ ...r, message: `Put back: ${r.done.join(", ")}` });
  }),
);

// Scan an AWB or order number to close a return. Answers at once; Shopify + credit note finish in the background.
// A marketplace return OrdexaGo knows nothing about: the products to put back (this company's stock products).
router.get(
  "/returns/stock-items",
  ah(async (req, res) => {
    const Item = require("../models/Item");
    res.send((await Item.find({ organization: req.org, trackInventory: true }, { name: 1, sku: 1, amazonSkus: 1, flipkartSkus: 1, active: 1, seller: 1 }).lean()).filter((i) => i.active !== false && !i.seller).map((i) => ({ _id: i._id, name: i.name, sku: i.sku || "", other: [...(i.amazonSkus || []), ...(i.flipkartSkus || [])].join(" ") })));
  }),
);
router.post(
  "/returns/stock-back",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        channel: Joi.string().trim().lowercase().max(40).default("other"),
        orderId: Joi.string().trim().min(3).max(60).required().label("Order ID"),
        code: Joi.string().trim().allow("").max(60).default(""),
        lines: Joi.array().items(Joi.object({ item: Joi.string().hex().length(24).required(), quantity: Joi.number().integer().min(1).max(500).default(1) })).min(1).max(20).required(),
      }),
      req.body,
    );
    let r;
    // Marketplace returns through Customer App: a return request for QC instead of stock back now.
    const MR = require("../utils/returns/market");
    if (await MR.on(req.storeOrg)) {
      let k;
      try {
        k = await MR.fromEntry(req.storeOrg, req.org, { source: d.channel, orderId: d.orderId, code: d.code, lines: d.lines, by: req.user.name || "staff" });
      } catch (e) {
        throw new HttpError(400, e.message);
      }
      const rec = k.record;
      if (d.code) await require("../models/ReturnScan").updateOne({ organization: req.storeOrg, code: String(d.code).toUpperCase() }, { $set: { note: rec.number } }).catch(() => {});
      await audit.log(req, "marketplace_return_to_qc", { target: d.orderId, meta: { channel: d.channel, number: rec.number } }).catch(() => {});
      return res.send({ done: [], returnNumber: rec.number, message: k.already ? `${d.orderId}: return ${rec.number} is already waiting for QC` : `${d.orderId} → ${rec.number}: ${(rec.items || []).map((i) => `${i.quantity} × ${i.title}`).join(", ")} — do the quality check in Customer App → Inwarding & QC; stock comes back there` });
    }
    try {
      r = await require("../utils/marketStock").manualBack(req.org, { source: d.channel, orderId: d.orderId, code: d.code, lines: d.lines, user: req.user });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    if (r.via === "already") {
      const a = r.already[0];
      const when = a.at ? new Date(a.at).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" }) : "";
      const why = { quick: "refunded within a day of shipping (Amazon report)", cancel: "order cancelled (Amazon report)", scan: "its parcel was scanned earlier", manual: "marked received earlier" }[a.how] || "";
      return res.send({ done: [], already: r.already, message: `${d.orderId}: stock was already put back${when ? ` on ${when}` : ""}${a.number ? ` (${a.number})` : ""}${why ? ` — ${why}` : ""}. Nothing more to do: ${r.already.map((x) => `${x.quantity} × ${x.name}`).join(", ")}` });
    }
    await audit.log(req, "marketplace_return_stock_back", { target: d.orderId, meta: { channel: d.channel, lines: d.lines.length } }).catch(() => {});
    res.send({ ...r, ...(await returnPutAway(r.done[0]?.org || req.org, r.done.filter((x) => x.item).map((x) => ({ item: x.item, qty: x.quantity })))), message: `${d.orderId}: stock back — ${r.done.map((x) => `${x.quantity} × ${x.name}`).join(", ")}${r.done[0]?.adjustment ? ` (${r.done[0].adjustment})` : ""}` });
  }),
);
router.post(
  "/returns/scan",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        code: Joi.string().trim().allow(""),
        codes: Joi.array().items(Joi.string().trim().max(80)).max(10),
        // For a parcel that isn't an order in OrdexaGo: which marketplace it came back from.
        channel: Joi.string().trim().allow("").max(40).default(""),
      }).or("code", "codes"),
      req.body,
    );
    const codes = d.codes?.length ? d.codes : [d.code];
    if (["amazon", "flipkart", "pepperfry", "other"].includes(d.channel.toLowerCase())) d.channel = d.channel.toLowerCase();
    const ReturnScan = require("../models/ReturnScan");
    // R3: the AWB of a pickup booked on a return record → that return is received (QC follows); the order stays.
    {
      const { AppReturn } = require("../models/Integration_App");
      const awbs = codes.map((c) => String(c || "").trim()).filter(Boolean);
      const ret = awbs.length ? await AppReturn.findOne({ organization: req.storeOrg, "pickup.awb": { $in: [...awbs, ...awbs.map((a) => a.toUpperCase())] } }) : null;
      if (ret) {
        const EN = require("../utils/returns/engine");
        const st = EN.stageOf(ret);
        const items = (ret.items || []).map((i) => `${i.quantity} × ${i.title || i.sku}`);
        const summary = { _id: ret.order, name: `${ret.number} (${ret.orderName})`, awb: ret.pickup.awb, courier: ret.pickup.courier, items, total: ret.money?.itemsValue || 0, customer: "" };
        if (!["pickup_scheduled", "picked_up", "in_transit"].includes(st)) return res.send({ order: summary, already: true, message: `${ret.number} is ${EN.STAGES[st]?.label.toLowerCase()} already` });
        await require("../utils/returns/pickup").advance(ret, "delivered", { by: `${req.user.name || "staff"} (scan)` });
        await ReturnScan.create({ organization: req.storeOrg, code: String(ret.pickup.awb).toUpperCase(), at: new Date(), by: req.user._id, byName: req.user.name || "", order: ret.order, orderName: ret.orderName, channel: "return", courier: ret.pickup.courier || "", note: ret.number, matched: true }).catch(() => {});
        return res.send({ order: summary, received: true, message: `${ret.number} received — ${items.join(", ")} (check it in Returns)` });
      }
    }
    const o = await R.findByCode(req.storeOrg, codes);
    if (!o) {
      // Not an order here (Pepperfry / Amazon / Flipkart / Urban Ladder… sold outside OrdexaGo): recorded once,
      // with the marketplace, so it can be found later. Nothing else changes.
      // An Amazon / Flipkart order counted by the daily stock upload (its order ID scanned or typed): stock back, once.
      {
        const MS = require("../utils/marketStock");
        if (MS.orderIdsIn(codes).length) {
          const ShopifyStore = require("../models/ShopifyStore");
          const st = await ShopifyStore.findOne({ organization: req.storeOrg }, { sharedWith: 1 }).lean().catch(() => null);
          const orgs = [req.storeOrg, ...((st && st.sharedWith) || [])];
          // Marketplace returns through Customer App: a return request waits for QC (stock comes back there).
          const MR = require("../utils/returns/market");
          if (await MR.on(req.storeOrg)) {
            const k = await MR.fromKnownLines(req.storeOrg, orgs, MS.orderIdsIn(codes), { code: codes[0], by: req.user.name || "staff" });
            if (k?.record) {
              const now = new Date();
              if (!k.already) await ReturnScan.create({ organization: req.storeOrg, code: k.orderId, at: now, by: req.user._id, byName: req.user.name || "", channel: k.record.market?.source || "", matched: false, note: k.record.number }).catch(() => {});
              const items = (k.record.items || []).map((i) => `${i.quantity} × ${i.title || i.sku}`).join(", ");
              return res.send({ recorded: true, unmatched: true, already: !!k.already, scannedAt: now, returnNumber: k.record.number, message: k.already ? `${k.label} ${k.orderId}: return ${k.record.number} is already waiting for QC` : `${k.label} ${k.orderId} return → ${k.record.number} (${items}) — check it later in the QC tab (stock comes back at QC)` });
            }
            if (k?.noLines) return res.send({ already: true, unmatched: true, message: `${k.label} ${k.orderId}: stock is already back — nothing more to do` });
          }
          const r = await MS.backOnScan(orgs, codes, req.user).catch((e) => {
            throw new HttpError(400, `${MS.orderIdsIn(codes)[0]}: ${e.message}`);
          });
          if (r) {
            const id = r.orderIds[0];
            if (!r.done.length && !r.already) return res.send({ recorded: true, unmatched: true, needsItems: true, orderId: id, channel: r.source, message: `${r.label} ${id}: OrdexaGo doesn't know which product this is — enter the product below to put it back in stock` });
            if (!r.done.length) return res.send({ already: true, unmatched: true, message: `${r.label} ${id}: stock is already back` });
            const now = new Date();
            await ReturnScan.create({ organization: req.storeOrg, code: id, at: now, by: req.user._id, byName: req.user.name || "", channel: r.source, matched: false, note: `Stock back (${r.done[0].adjustment})` }).catch(() => {});
            return res.send({ recorded: true, unmatched: true, scannedAt: now, ...(await returnPutAway(r.done[0]?.org || req.storeOrg, r.done.filter((x) => x.item).map((x) => ({ item: x.item, qty: x.quantity })))), message: `${r.label} ${id} return — stock back: ${r.done.map((x) => `${x.quantity} × ${x.name}`).join(", ")}` });
          }
        }
      }
      const code = R.awbOf(codes);
      if (!code) throw new HttpError(400, `"${codes.join('" / "')}" doesn't look like an AWB`);
      const fmtAt = (t) => new Date(t).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" });
      const prev = (await ReturnScan.find({ organization: req.storeOrg, code }).sort({ at: 1 }).limit(1).lean())[0];
      const MSx = require("../utils/marketStock");
      const guess = MSx.orderIdsIn(codes)[0] || "";
      // Stock not back yet for this parcel: ask for the product (Amazon / Flipkart / Pepperfry / other returns).
      const stockBack = async (oid) => !!oid && !!(await require("../models/MarketStockLine").exists({ orderId: oid, state: "back", organization: req.org }));
      const qcFlow = await require("../utils/returns/market").on(req.storeOrg);
      // Scan first, QC later: the parcel is only recorded (a return request waiting for QC, where the order ID and
      // products are entered). The marketplace picked above says whose it is.
      if (qcFlow && (d.channel || prev?.channel)) {
        const MR = require("../utils/returns/market");
        const k = await MR.recordParcel(req.storeOrg, req.org, { source: d.channel || prev?.channel, code, by: req.user.name || "staff" });
        const now = new Date();
        if (!prev) await ReturnScan.create({ organization: req.storeOrg, code, at: now, by: req.user._id, byName: req.user.name || "", channel: d.channel || "other", matched: false, note: k.record.number });
        else if (!prev.note) await ReturnScan.updateOne({ _id: prev._id }, { $set: { note: k.record.number } }).catch(() => {});
        return res.send({ recorded: true, unmatched: true, already: !!(prev || k.already), scannedAt: prev?.at || now, returnNumber: k.record.number, message: prev || k.already ? `${code} return already recorded${prev ? ` on ${fmtAt(prev.at)}` : ""} — ${k.record.number} (QC: scan it in the QC tab)` : `${code} return recorded · ${k.label} → ${k.record.number}. Open and check it later in the QC tab.` });
      }
      if (prev && prev.note && /^RR-/.test(prev.note)) return res.send({ already: true, unmatched: true, scannedAt: prev.at, message: `${code} return already recorded on ${fmtAt(prev.at)} — ${prev.note} (Customer App)` });
      if (prev) return res.send({ already: true, unmatched: true, scannedAt: prev.at, qc: qcFlow, message: `${code} return already recorded on ${fmtAt(prev.at)}${prev.channel ? ` (${prev.channel})` : ""}`, ...(prev.channel && !(await stockBack(guess)) ? { needsItems: true, orderId: guess, channel: prev.channel } : {}) });
      if (!d.channel) throw new HttpError(404, `No order with AWB or order number "${codes.join('" / "')}" — if it's a Pepperfry / Amazon / Flipkart / other marketplace return, pick the marketplace above and scan again`);
      const now = new Date();
      await ReturnScan.create({ organization: req.storeOrg, code, at: now, by: req.user._id, byName: req.user.name || "", channel: d.channel, matched: false });
      const label = d.channel[0].toUpperCase() + d.channel.slice(1);
      return res.send({ recorded: true, unmatched: true, scannedAt: now, needsItems: true, qc: qcFlow, orderId: guess, channel: d.channel, message: `${code} return recorded · ${label} (not an order in OrdexaGo) — enter the product below ${qcFlow ? "to send it to the quality check" : "to put it back in stock"}` });
    }
    // An OrdexaGo order always wins, whatever marketplace is picked above. A parcel of it recorded earlier as a
    // marketplace return by mistake (wrong marketplace picked) is cancelled, so it isn't checked twice.
    {
      const { AppReturn } = require("../models/Integration_App");
      const tried = [...new Set(codes.map((c) => String(c || "").trim().toUpperCase()).filter(Boolean))];
      const stray = await AppReturn.find({ organization: req.storeOrg, source: "marketplace", "market.needsDetails": true, "market.code": { $in: tried } }).lean();
      for (const x of stray)
        await AppReturn.updateOne({ _id: x._id }, { $set: { stage: "cancelled", status: "cancelled", "market.needsDetails": false }, $push: { history: { status: "cancelled", stage: "cancelled", at: new Date(), by: req.user.name || "staff", note: `parcel is OrdexaGo order ${o.name} — recorded as a marketplace return by mistake` } } });
    }
    const summary = {
      _id: o._id,
      name: o.name,
      customer: o.customer?.name,
      awb: o.shipment?.awb,
      courier: o.shipment?.courierName,
      total: o.total,
      items: o.lines
        .filter((l) => l.quantity > 0)
        .map(
          (l) =>
            `${l.quantity} × ${l.title}${l.variantTitle ? ` (${l.variantTitle})` : ""}`,
        ),
      image: o.lines.find((l) => l.image)?.image || "",
    };
    if (o.status === "returned" && o.returnSync?.state !== "error")
      return res.send({
        order: summary,
        already: true,
        message: `${o.name} was already closed as returned${o.returnedAt ? ` on ${new Date(o.returnedAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}` : ""}`,
      });
    const store = await storeOf(req, false);
    try {
      const r = await R.markReturnClosed(ctxOf(req), o, store, {
        background: true,
      });
      await ReturnScan.create({ organization: req.storeOrg, code: String(o.shipment?.awb || codes[0] || "").toUpperCase(), at: new Date(), by: req.user._id, byName: req.user.name || "", order: o._id, orderName: o.name, channel: o.channel || "shopify", courier: o.shipment?.courierName || "", matched: true }).catch(() => {});
      // Where the items go back: the invoice's stock products (the credit note puts them back).
      let rack = {};
      if (o.invoice) {
        const inv = await require("../models/Invoice").findById(o.invoice, { organization: 1, lineItems: 1 }).lean().catch(() => null);
        if (inv) rack = await returnPutAway(inv.organization, inv.lineItems.filter((l) => l.item && l.quantity > 0).map((l) => ({ item: l.item, qty: l.quantity })), o);
      }
      res.send({
        order: summary,
        closed: true,
        was: r.was,
        pending: true,
        ...rack,
        message: `${o.name} return closed`,
      });
    } catch (e) {
      throw new HttpError(400, `${o.name}: ${e.message}`);
    }
  }),
);

// Returned parcels scanned: search an AWB / order number, or a date range (marketplace returns included).
router.get(
  "/returns/scans",
  ah(async (req, res) => {
    const ReturnScan = require("../models/ReturnScan");
    const q = String(req.query.q || "").trim().toUpperCase().replace(/^#/, "");
    const filter = { organization: req.storeOrg };
    if (!q) {
      const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? new Date(`${req.query.from}T00:00:00+05:30`) : new Date(Date.now() - 7 * 86400000);
      const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? new Date(`${req.query.to}T23:59:59.999+05:30`) : new Date();
      filter.at = { $gte: from, $lte: to };
    }
    if (req.query.only === "marketplace") filter.matched = false;
    let list = await ReturnScan.find(filter).sort({ at: -1 }).limit(q ? 20000 : 5000).lean();
    if (q) list = list.filter((x) => x.code.includes(q) || String(x.orderName || "").replace(/^#/, "").toUpperCase() === q).slice(0, 200);
    res.send(list.map((x) => ({ _id: x._id, code: x.code, at: x.at, byName: x.byName, orderName: x.orderName, order: x.order, channel: x.channel, courier: x.courier, matched: x.matched })));
  }),
);

// Returns whose stock never came back (credit note made without stock): list, then put back on the owner's OK.
router.get(
  "/returns/no-stock",
  ah(async (req, res) => res.send(await require("../utils/shopify/returnStock").missing(req.storeOrg))),
);
router.post(
  "/returns/no-stock/fix",
  ah(async (req, res) => {
    if (!["admin", "owner"].includes(req.user?.role) && !req.user?.superadmin) throw new HttpError(403, "Only an admin can put stock back");
    const d = validate(Joi.object({ ids: Joi.array().items(Joi.string()).min(1).max(2000).required() }), req.body);
    const done = await require("../utils/shopify/returnStock").fix(req.storeOrg, d.ids, req.user);
    audit.log(req, "return_stock_put_back", { meta: { orders: done.filter((x) => !x.error).length } });
    res.send({ done });
  }),
);

// How the background Shopify return / credit note went, for the scan screen.
router.get(
  "/returns/:id/sync",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne(
      { _id: req.params.id, organization: req.storeOrg },
      { returnSync: 1, name: 1 },
    ).lean();
    if (!o) throw new HttpError(404, "Order not found");
    res.send(o.returnSync || { state: "done" });
  }),
);

// Advance received outside Shopify (UPI / bank) on a COD order: noted on the Shopify order; the COD to
// collect becomes the rest. amount 0 removes it.
router.post(
  "/orders/:id/advance",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        amount: Joi.number().min(0).required(),
        reference: Joi.string().allow("").max(100).default(""),
      }),
      req.body,
    );
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    if (o.channel && o.channel !== "shopify")
      throw new HttpError(400, "Only for Shopify orders");
    if (
      ["shipped", "delivered", "rto", "returned", "cancelled"].includes(
        o.status,
      ) ||
      o.shipment?.awb
    )
      throw new HttpError(
        400,
        "Set the advance before booking the shipment (cancel the shipment first)",
      );
    const store = await ShopifyStore.findOne({ organization: req.storeOrg });
    if (!store?.connected)
      throw new HttpError(400, "Connect the Shopify store first");
    let r;
    try {
      r = await CO.setAdvance(store, o.shopifyId, {
        amount: d.amount,
        reference: d.reference,
        by: req.user?.name || "",
      });
    } catch (e) {
      throw new HttpError(
        400,
        /access|scope|denied/i.test(e.message)
          ? "The Shopify app needs the write_orders scope to note the advance"
          : e.message,
      );
    }
    const doc = await CO.pull(store, o.shopifyId);
    await audit.log(req, "order_advance", {
      target: o.name,
      meta: { amount: r.amount, reference: d.reference },
    });
    res.send({ ...(doc || o).toObject(), collect: r.collect });
  }),
);

// Reverse pickup: the courier collects a delivered order from the customer and brings it back.
const RV = require("../utils/shopify/reverse");
router.get("/reverse-reasons", (req, res) => res.send(RV.REASONS));
router.get(
  "/orders/:id/reverse/label",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    let l;
    try {
      l = await RV.reverseLabel(ctxOf(req), o);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    if (l.url) return res.send({ url: l.url });
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="return-${o.name}.pdf"`);
    res.send(l.pdf);
  }),
);

// Ship an RTO'd / returned parcel again (back to Packed, book any courier; old AWB kept in history).
router.post(
  "/orders/:id/reship",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    try {
      await require("../utils/shopify/ship").reshipOrder(o, req.user);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    require("../utils/shopify/orderIndex").forget(req.storeOrg);
    res.send(o);
  }),
);

router.post(
  "/orders/:id/reverse/quotes",
  ah(async (req, res) => {
    const d = validate(Joi.object({ returnTo: Joi.string().allow("").max(40).default(""), pkg: Joi.object().unknown(true).default({}) }), req.body);
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    res.send(await RV.quoteReverse(ctxOf(req), o, d));
  }),
);

router.post(
  "/orders/:id/reverse",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        accountId: Joi.string().hex().length(24).required(),
        reason: Joi.string().allow("").max(100).default(""),
        note: Joi.string().allow("").max(500).default(""),
        returnTo: Joi.string().allow("").max(40).default(""),
        pkg: Joi.object().unknown(true).default({}),
        manual: Joi.object({
          awb: Joi.string().trim().allow("").max(40),
          courierName: Joi.string().allow("").max(60),
        }).default({}),
      }),
      req.body,
    );
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    let r;
    try {
      r = await RV.bookReverse(ctxOf(req), o, {
        ...d,
        by: req.user?.name || "",
      });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    await audit.log(req, "reverse_pickup_booked", {
      target: o.name,
      meta: {
        awb: r.reverse.awb,
        courier: r.reverse.courierName,
        reason: d.reason,
      },
    });
    require("../utils/shopify/orderIndex").forget(req.storeOrg);
    res.send({ ...o.toObject(), warning: r.warning });
  }),
);
// Cancelled before dispatch: credit note for its invoice (stock back; COD invoice closed). For older cancellations.
router.post(
  "/orders/:id/cancel-credit-note",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg }).lean();
    if (!o) throw new HttpError(404, "Order not found");
    let r;
    try {
      r = await require("../utils/shopify/cancelCredit").creditForCancelled(o, { force: true });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    if (r.skipped) throw new HttpError(400, `No credit note made: ${r.skipped}`);
    await audit.log(req, "cancel_credit_note", { target: o.name, meta: { creditNote: r.creditNote || "", linked: !!r.linked } });
    res.send(r);
  }),
);
router.post(
  "/orders/:id/reverse/cancel",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    const awb = o.reverse?.awb;
    try {
      await RV.cancelReverse(o, { force: req.body?.force === true });
    } catch (e) {
      if (e.courierRefused)
        return res
          .status(409)
          .send({ message: e.message, courierRefused: true });
      throw new HttpError(400, e.message);
    }
    await audit.log(req, "reverse_pickup_cancelled", {
      target: o.name,
      meta: { awb },
    });
    res.send(o.toObject());
  }),
);
router.post(
  "/orders/:id/reverse/track",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    try {
      await RV.trackReverse(o);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    res.send(o.toObject());
  }),
);

// Blue Dart: register (again) the pickup of a booked shipment — gives the pickup token.
router.post(
  "/orders/:id/pickup",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    const sh = o.shipment || {};
    if (!sh.awb || sh.carrier !== "bluedart")
      throw new HttpError(
        400,
        "Pickup can be registered here for Blue Dart shipments only",
      );
    if (!["ready_to_ship", "packed", "new"].includes(o.status))
      throw new HttpError(400, "This shipment has already left");
    const realAcc = await CourierAccount.findOne({
      _id: sh.account,
      organization: req.storeOrg,
    });
    if (!realAcc)
      throw new HttpError(
        400,
        "The Blue Dart account of this shipment wasn't found",
      );
    const sellers = require("../utils/sellers");
    const Seller = require("../models/Seller");
    const seller = sh.seller
      ? await Seller.findOne({ _id: sh.seller, organization: req.storeOrg })
      : null;
    const acc = sellers.withPickup(realAcc, seller);
    const bd = CARRIERS.bluedart;
    let r;
    try {
      const area = await bd.areaFor(acc);
      r = await bd.registerPickup(acc, {
        awb: sh.awb,
        area,
        weight: sh.weight,
        reference: o.name,
        seller: { name: seller?.name || "" },
      });
    } catch (e) {
      o.shipment.refs = { ...(sh.refs || {}), pickupError: e.message };
      o.markModified("shipment");
      await o.save();
      throw new HttpError(400, e.message);
    }
    o.shipment.refs = { ...(sh.refs || {}), ...r };
    o.markModified("shipment");
    await o.save();
    await audit.log(req, "pickup_registered", {
      target: o.name,
      meta: { awb: sh.awb, token: r.token },
    });
    res.send(o.toObject());
  }),
);

router.post(
  "/orders/:id/cancel-shipment",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    let r;
    try {
      r = await cancelShipment(o, { force: req.body?.force === true });
    } catch (e) {
      if (e.courierRefused)
        return res
          .status(409)
          .send({ message: e.message, courierRefused: true });
      throw new HttpError(400, e.message);
    }
    await audit.log(req, "shipment_cancelled", {
      target: o.name,
      meta: {
        shopify: r?.shopify || "",
        courier: r?.courier || "",
        force: req.body?.force === true,
      },
    });
    res.send({
      ...o.toObject(),
      shopifyNote: r?.shopify || "",
      courierNote: r?.courier || "",
    });
  }),
);

// Mark a delivered order's invoice paid from its receipt ledger now (the automatic payment, tried again).
router.post(
  "/orders/:id/settle-payment",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg }, { _id: 1 }).lean();
    if (!o) throw new HttpError(404, "Order not found");
    const RL = require("../utils/receiptLedgers");
    RL.forget();
    const r = await RL.settleOrder(o._id);
    res.send(r);
  }),
);

// Ship together: open orders of the same customer at the same address that can go in this order's parcel.
router.get(
  "/orders/:id/ship-together",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    res.send({ orders: await require("../utils/shopify/ship").togetherCandidates(o) });
  }),
);

// Shipped outside OrdexaGo (another tool, a courier's own panel, Seller Hub): record its courier and AWB, so the
// OrdexaGo label, tracking and COD work. Nothing is sent to Shopify / Flipkart and the customer isn't notified.
router.post(
  "/orders/:id/outside-shipment",
  ah(async (req, res) => {
    const d = validate(Joi.object({ courierName: Joi.string().trim().min(2).max(60).required().label("Courier"), awb: Joi.string().trim().min(3).max(60).required().label("AWB") }), req.body);
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    if (o.shipment?.awb) throw new HttpError(400, `This order already has AWB ${o.shipment.awb} — use Edit tracking`);
    if (!["shipped", "delivered", "rto", "return_created", "returned"].includes(o.status)) throw new HttpError(400, "Only for an order already shipped");
    o.shipment = { carrier: "custom", courierName: d.courierName, awb: d.awb.toUpperCase(), bookedAt: new Date(), events: [] };
    const when = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
    o.remarks = [o.remarks, `${when}: shipped outside OrdexaGo — ${d.courierName} ${d.awb.toUpperCase()} (${req.user.name || "staff"})`].filter(Boolean).join("\n");
    await o.save();
    require("../utils/shopify/orderIndex").forget?.(req.storeOrg);
    await audit.log(req, "outside_shipment", { target: o.name, meta: { courier: d.courierName, awb: d.awb } });
    res.send(o.toObject());
  }),
);

// Correct the courier / tracking number (Shopify updated too, the customer isn't notified again).
router.post(
  "/orders/:id/edit-tracking",
  ah(async (req, res) => {
    const d = validate(Joi.object({ courierName: Joi.string().allow("").max(60).default(""), awb: Joi.string().trim().max(60).required() }), req.body);
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    if (!o.shipment?.awb) throw new HttpError(400, "This order has no shipment yet");
    const old = `${o.shipment.courierName || ""} ${o.shipment.awb}`.trim();
    let r;
    try {
      r = await require("../utils/shopify/ship").editTracking(o, d);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    if (r.changed) await audit.log(req, "tracking_edited", { target: o.name, meta: { from: old, to: `${d.courierName} ${d.awb}`.trim(), shopify: r.shopify } });
    res.send({ ...o.toObject(), shopifyNote: r.shopify || "" });
  }),
);

router.put(
  "/orders/:id/remarks",
  ah(async (req, res) => {
    const { remarks } = validate(
      Joi.object({ remarks: Joi.string().allow("").max(2000) }),
      req.body,
    );
    await ShopifyOrder.updateOne(
      { _id: req.params.id, organization: req.storeOrg },
      { remarks },
    );
    res.send({ ok: true });
  }),
);

// Payment proof (UPI / bank screenshots): kept here and sent to the Shopify order.
const proofBucket = () =>
  new mongoose.mongo.GridFSBucket(mongoose.connection.db, {
    bucketName: "attachments",
  });
const proofScopeErr = (msg) =>
  /access|scope|permission|denied/i.test(msg)
    ? "Saved in OrdexaGo, but the Shopify app can't add files yet — add the write_files, read_files and write_orders scopes, release and reinstall the app, then click Retry"
    : msg;
async function proofToShopify(req, o, p) {
  if (!String(o.shopifyId || "").startsWith("gid://shopify/Order/")) return; // an order that isn't in Shopify: kept here only
  const store = await ShopifyStore.findOne({ organization: req.storeOrg });
  if (!store?.connected) return (p.error = "Shopify store not connected");
  const chunks = [];
  await new Promise((resolve, reject) =>
    proofBucket()
      .openDownloadStream(p.fileId)
      .on("data", (c) => chunks.push(c))
      .on("end", resolve)
      .on("error", reject),
  );
  try {
    const f = await require("../utils/shopify/paymentProof").sendToShopify(
      store,
      o,
      {
        name: p.name,
        type: p.type,
        buf: Buffer.concat(chunks),
        reference: p.reference,
        by: p.by,
      },
    );
    p.shopifyFileId = f.id;
    p.shopifyUrl = f.url;
    p.error = "";
  } catch (e) {
    p.error = proofScopeErr(e.message);
  }
}
// Without full Store: Orders access, only the person who created the order here, within 30 minutes of creating it.
function ownProofOk(req, o) {
  if ((req.perms?.store_orders || "none") === "full") return;
  const mine = o.createdBy && String(o.createdBy) === String(req.user?._id);
  const recent =
    o.createdAt && Date.now() - new Date(o.createdAt).getTime() < 30 * 60000;
  if (!mine || !recent)
    throw new HttpError(
      403,
      "Only an admin or staff with full Store: Orders access can change this order now",
    );
}
// Keep one proof (base64) with the order and send it to Shopify; saves the order's proof list.
const PROOF_TYPE =
  /^(image\/|application\/pdf)|\.(png|jpe?g|webp|gif|heic|heif|pdf)$/i;
async function addProof(req, o, d) {
  if (!o.shopifyId || o.channel === "amazon" || o.channel === "flipkart")
    throw new HttpError(
      400,
      "Payment proof can be added to Shopify orders only",
    );
  const buf = Buffer.from(
    String(d.data).replace(/^data:.*?;base64,/, ""),
    "base64",
  );
  if (!buf.length) throw new HttpError(400, `${d.name}: the file is empty`);
  if (buf.length > 10 * 1024 * 1024)
    throw new HttpError(400, `${d.name}: files can be up to 10 MB`);
  if (!PROOF_TYPE.test(d.type || "") && !PROOF_TYPE.test(d.name || ""))
    throw new HttpError(400, `${d.name}: add a screenshot (image) or a PDF`);
  const type =
    d.type || (/\.pdf$/i.test(d.name) ? "application/pdf" : "image/jpeg");
  const fileId = new mongoose.Types.ObjectId();
  const { Readable } = require("stream");
  await new Promise((resolve, reject) =>
    Readable.from(buf)
      .pipe(
        proofBucket().openUploadStreamWithId(fileId, d.name, {
          metadata: { organization: req.storeOrg, type },
        }),
      )
      .on("finish", resolve)
      .on("error", reject),
  );
  o.paymentProofs.push({
    fileId,
    name: d.name,
    type,
    size: buf.length,
    reference: String(d.reference || "").trim(),
    by: req.user?.name || "",
    at: new Date(),
  });
  const p = o.paymentProofs[o.paymentProofs.length - 1];
  await ShopifyOrder.updateOne(
    { _id: o._id },
    { paymentProofs: o.paymentProofs },
  ); // kept even if Shopify fails
  await proofToShopify(req, o, p);
  await ShopifyOrder.updateOne(
    { _id: o._id },
    { paymentProofs: o.paymentProofs },
  );
  return p;
}
const proofOut = (p) => ({
  _id: p._id,
  name: p.name,
  type: p.type,
  size: p.size,
  reference: p.reference,
  by: p.by,
  at: p.at,
  inShopify: !!p.shopifyFileId,
  shopifyUrl: p.shopifyUrl,
  error: p.error,
});
router.get(
  "/orders/:id/payment-proofs",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne(
      { _id: req.params.id, organization: req.storeOrg },
      { paymentProofs: 1 },
    ).lean();
    if (!o) throw new HttpError(404, "Order not found");
    res.send((o.paymentProofs || []).map(proofOut));
  }),
);
router.post(
  "/orders/:id/payment-proofs",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        name: Joi.string().max(200).required(),
        type: Joi.string().allow("").default(""),
        data: Joi.string().required(),
        reference: Joi.string().allow("").max(100).default(""),
      }),
      req.body,
    );
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    ownProofOk(req, o);
    const p = await addProof(req, o, d);
    await audit.log(req, "payment_proof_add", {
      target: o.name,
      meta: { name: d.name, reference: d.reference, shopify: !p.error },
    });
    res.status(201).send(proofOut(p));
  }),
);
router.post(
  "/orders/:id/payment-proofs/:pid/retry",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    const p = o?.paymentProofs.id(req.params.pid);
    if (!p) throw new HttpError(404, "Not found");
    ownProofOk(req, o);
    if (!p.shopifyFileId) await proofToShopify(req, o, p);
    await ShopifyOrder.updateOne(
      { _id: o._id },
      { paymentProofs: o.paymentProofs },
    );
    res.send(proofOut(p));
  }),
);
router.get(
  "/orders/:id/payment-proofs/:pid/file",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne(
      { _id: req.params.id, organization: req.storeOrg },
      { paymentProofs: 1 },
    );
    const p = o?.paymentProofs.id(req.params.pid);
    if (!p) throw new HttpError(404, "Not found");
    res.setHeader("Content-Type", p.type || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${encodeURIComponent(p.name)}"`,
    );
    proofBucket()
      .openDownloadStream(p.fileId)
      .on("error", () => res.status(404).end())
      .pipe(res);
  }),
);

// B2B: the buyer's GSTIN (blank = back to B2C). Not invoiced yet → the invoice goes to the registered customer.
// Already invoiced → the invoice is moved to that customer (GSTR-1 moves it from B2C to B2B, or back).
router.put(
  "/orders/:id/b2b",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        gstin: Joi.string().trim().uppercase().allow(""),
        name: Joi.string().trim().max(200).allow(""),
      }),
      req.body,
    );
    const { gstinOk, customerFor } = require("../utils/shopify/invoice");
    if (d.gstin && !gstinOk(d.gstin))
      throw new HttpError(
        400,
        `${d.gstin} isn't a valid GSTIN (check the 15 characters)`,
      );
    if (d.gstin && !d.name)
      throw new HttpError(400, "Enter the buyer's registered business name");
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!o) throw new HttpError(404, "Order not found");
    o.b2b = d.gstin
      ? { gstin: d.gstin, name: d.name, at: new Date(), by: req.user._id }
      : undefined;
    let moved = null;
    if (o.invoice) {
      const invOrg = o.invoiceOrg || req.storeOrg;
      const Organization = require("../models/Organization");
      const org = await Organization.findById(invOrg);
      const c = await customerFor(invOrg, o, org);
      try {
        moved = await require("../utils/cashSale").changeCustomer(
          { org: invOrg, user: req.user },
          o.invoice,
          c._id,
        );
      } catch (e) {
        throw new HttpError(
          400,
          `GSTIN not saved: invoice ${o.invoiceNumber} couldn't be moved to ${c.displayName} — ${e.message}`,
        );
      }
    }
    await o.save();
    res.send({
      ok: true,
      b2b: o.b2b || null,
      invoiceNumber: o.invoiceNumber || "",
      movedTo: moved ? moved.invoice.customerName : "",
    });
  }),
);

// The buyer's public tracking page link (ordexago.com/t/<code>; the code is made on first use).
router.get(
  "/orders/:id/track-link",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg }, { trackCode: 1 });
    if (!o) throw new HttpError(404, "Order not found");
    const TP = require("../utils/marketing/trackPage");
    res.send({ url: TP.linkOf(await TP.codeOf(o)) });
  }),
);

// Labels: the courier's own label when there is one (single order), otherwise OrdexaGo's 4x6 label (any number of orders).
router.get(
  "/orders/:id/label",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    }).select("+shipment.labelPdf");
    if (!o) throw new HttpError(404, "Order not found");
    if (o.channel === "amazon")
      await devices.requireApproved(req, `Amazon label (${o.name})`);
    if (
      o.shipment?.carrier === "amazon_easyship" &&
      !o.shipment.labelPdf?.length
    ) {
      // Amazon's Easy Ship label: fetched from Amazon on first use.
      let r;
      try {
        r = await require("../utils/amazon/ship").fetchLabel(o);
      } catch (e) {
        throw new HttpError(400, e.message);
      }
      if (r.state !== "ready") throw new HttpError(409, r.message);
    }
    // Flipkart logistics: Flipkart's own label (4x6), or the whole label + invoice page with ?full=1.
    if (
      o.channel === "flipkart" &&
      (!o.shipment?.account || o.shipment?.carrier === "flipkart")
    ) {
      let buf;
      try {
        buf = await require("../utils/flipkart/orders").label(o);
        // 4x6: only Flipkart's label, cut out of its A4 label + invoice page (?full=1 for the whole page)
        if (req.query.full !== "1") buf = await require("../utils/flipkart/labelCrop").labelOnly(buf);
      } catch (e) {
        throw new HttpError(400, e.message);
      }
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader(
        "Content-Disposition",
        `inline; filename="flipkart-${o.name}.pdf"`,
      );
      return res.send(buf);
    }
    if (!o.shipment?.awb && o.shipment?.carrier !== "amazon_easyship")
      throw new HttpError(400, "Book a courier first");
    // Another box of a several-box order: its own label (?box=2).
    const boxNo = Number(req.query.box) || 1;
    if (
      boxNo > 1 ||
      (o.extraShipments || []).length ||
      (o.shipment?.lines || []).length
    ) {
      const views = require("../utils/shopify/ship").boxViews(o) || [];
      const view = views.find((v, i) => (v.shipment.box || i + 1) === boxNo);
      if (!view) throw new HttpError(404, `Box ${boxNo} isn't booked`);
      return require("../utils/shopify/labelOut").sendLabel(res, view, {
        org: req.org,
        storeOrg: req.storeOrg,
        own: req.query.own === "1",
      });
    }
    if (o.channel === "amazon")
      await devices.amazonData(req, "amazon_label_download", o.name, {
        orderId: String(o._id),
        carrier: o.shipment?.carrier || "",
      });
    await require("../utils/shopify/labelOut").sendLabel(res, o, {
      org: req.org,
      storeOrg: req.storeOrg,
      own: req.query.own === "1",
    });
  }),
);

router.post(
  "/orders/labels",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ids: idsJoi,
        format: Joi.string().valid("4x6", "a4").allow(""),
      }),
      req.body,
    );
    const all = await ordersFor(req, d.ids);
    // Easy Ship parcels carry Amazon's own label (open it from the order), never OrdexaGo's.
    const SH = require("../utils/shopify/ship");
    // Several-box orders: one label per box.
    const orders = all
      .filter(
        (o) => o.shipment?.awb && o.shipment.carrier !== "amazon_easyship",
      )
      .flatMap((o) => SH.boxViews(o) || [o]);
    if (!orders.length)
      throw new HttpError(
        400,
        all.some((o) => o.shipment?.carrier === "amazon_easyship")
          ? "Easy Ship orders use Amazon's label — open it from each order"
          : "None of these orders has a shipment booked",
      );
    const org = await Organization.findById(req.org);
    const accs = new Map(
      (await CourierAccount.find({ organization: req.storeOrg })).map((a) => [
        String(a._id),
        a,
      ]),
    );
    const amz = orders.filter((o) => o.channel === "amazon");
    if (amz.length)
      await devices.amazonData(
        req,
        "amazon_label_download",
        amz.length === 1 ? amz[0].name : `${amz.length} orders`,
        { count: amz.length, total: orders.length },
      );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="labels.pdf"`);
    res.send(await labelsPdf(orders, org, accs, d.format));
  }),
);

// Box slips: a delivery challan per box for orders shipped in several boxes (invoice, box n of N, AWB, contents,
// the box's share of the value).
router.post(
  "/orders/box-slips",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ids: idsJoi }), req.body);
    const orders = await ordersFor(req, d.ids);
    const cache = new Map();
    const orgOf = async (o) => {
      const id = String(o.invoiceOrg || req.org);
      if (!cache.has(id)) cache.set(id, await Organization.findById(id).select("+signatureImage"));
      return cache.get(id);
    };
    let pdf;
    try {
      pdf = await require("../utils/shopify/boxSlips").boxSlipsPdf(orders, orgOf);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="box-slips.pdf"`);
    res.send(pdf);
  }),
);

// WhatsApp consent taken by staff from the buyer (e.g. on the delivery call): needed before an Amazon buyer gets any
// campaign, journey or Shopify customer record. GET = current state; POST { agreed } records it (kept in the consent log).
router.get(
  "/orders/:id/whatsapp-consent",
  ah(async (req, res) => {
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg }, { customer: 1, shippingAddress: 1 }).lean();
    if (!o) throw new HttpError(404, "Order not found");
    const { last10 } = require("../utils/marketing/phone");
    const p = last10(o.customer?.phone) || last10(o.shippingAddress?.phone);
    const c = p ? await require("../utils/marketing/contacts").consentOf(req.storeOrg, "whatsapp", p) : null;
    res.send({ phone: p ? `******${p.slice(-4)}` : "", state: c?.state || "", source: c?.source || "", at: c?.at || null });
  }),
);
router.post(
  "/orders/:id/whatsapp-consent",
  ah(async (req, res) => {
    const d = validate(Joi.object({ agreed: Joi.boolean().required() }), req.body);
    const o = await ShopifyOrder.findOne({ _id: req.params.id, organization: req.storeOrg });
    if (!o) throw new HttpError(404, "Order not found");
    const { last10 } = require("../utils/marketing/phone");
    const p = last10(o.customer?.phone) || last10(o.shippingAddress?.phone);
    if (!p) throw new HttpError(400, "This order has no mobile number");
    const C = require("../utils/marketing/contacts");
    await C.upsertContact(req.storeOrg, { phone: p, name: o.customer?.name || o.shippingAddress?.name || "", source: "staff" });
    await C.setConsent(req.storeOrg, { channel: "whatsapp", value: p, state: d.agreed ? "granted" : "revoked", source: "staff", by: req.user?.name || "", note: `${d.agreed ? "Agreed" : "Said no"} to WhatsApp offers — ${o.channel || "shopify"} order ${o.name}` });
    if (d.agreed) await require("../utils/shopify/marketCustomers").onOrder(o).catch(() => {});
    await audit.log(req, "whatsapp_consent_recorded", { target: o.name, meta: { agreed: d.agreed } });
    res.send({ ok: true, state: d.agreed ? "granted" : "revoked" });
  }),
);

// Marketplace / manual-order buyers (not Amazon) with a mobile number → Shopify customers (no marketing consent).
router.get(
  "/marketplace-customers",
  ah(async (req, res) => {
    const s = await storeOf(req, false);
    const MC = require("../utils/shopify/marketCustomers");
    res.send({ on: !!s?.marketplaceCustomers, connected: !!s?.connected, ...(s?.connected ? await MC.backfill(req.storeOrg, { commit: false }) : {}) });
  }),
);
router.post(
  "/marketplace-customers",
  ah(async (req, res) => {
    const d = validate(Joi.object({ on: Joi.boolean(), run: Joi.boolean() }), req.body);
    ownerOnly(req);
    const s = await storeOf(req, false);
    if (!s?.connected) throw new HttpError(400, "Connect the Shopify store first");
    if (d.on !== undefined) {
      s.marketplaceCustomers = d.on;
      await s.save();
    }
    let out = null;
    if (d.run) {
      if (!s.marketplaceCustomers) throw new HttpError(400, "Turn it on first");
      try {
        out = await require("../utils/shopify/marketCustomers").backfill(req.storeOrg, { commit: true });
      } catch (e) {
        throw new HttpError(400, e.message);
      }
      await audit.log(req, "shopify_marketplace_customers", { meta: { created: out.created, found: out.found, failed: out.failed } });
    }
    res.send({ on: !!s.marketplaceCustomers, result: out });
  }),
);

/* ---------------- items created from Shopify ---------------- */
router.get(
  "/items/review",
  ah(async (req, res) => {
    res.send(
      await Item.find({ organization: req.org, needsReview: true })
        .select("name sku hsnSac taxRate reviewNote")
        .sort({ name: 1 })
        .limit(500)
        .lean(),
    );
  }),
);
router.post(
  "/items/:id/reviewed",
  ah(async (req, res) => {
    await Item.updateOne(
      { _id: req.params.id, organization: req.org },
      { needsReview: false },
    );
    res.send({ ok: true });
  }),
);
// Try the GST rules on a product name (settings page preview).
router.post(
  "/rules/test",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        title: Joi.string().allow(""),
        productType: Joi.string().allow(""),
        hsn: Joi.string().allow(""),
        shopifyTaxRate: Joi.number().allow(null),
        rules: Joi.array().items(ruleJoi),
      }),
      req.body,
    );
    const store = (await storeOf(req, false)) || { rules: DEFAULT_RULES };
    res.send(
      checkGst(
        {
          title: d.title,
          productType: d.productType,
          hsn: (d.hsn || "").replace(/\D/g, ""),
          shopifyTaxRate: d.shopifyTaxRate ?? null,
        },
        { ...(store.toObject?.() || store), rules: d.rules || store.rules },
      ),
    );
  }),
);

/* ---------------- copy couriers / package types from another company ---------------- */
// Copying between companies is only for the OrdexaGo owner (superadmin), who runs these companies; customers
// on a plan never see it. Companies the user is an active admin of (other than this one), with what could be copied.
router.get(
  "/copy-sources",
  ah(async (req, res) => {
    if (!req.user.superadmin) return res.send([]);
    const Membership = require("../models/Membership");
    const Organization = require("../models/Organization");
    const ms = await Membership.find({ user: req.user._id, role: "admin", status: "active" }, { organization: 1 }).lean();
    const ids = ms.map((m) => String(m.organization)).filter((id) => id !== String(req.storeOrg) && id !== String(req.org));
    const orgs = await Organization.find({ _id: { $in: ids } }, { name: 1 }).lean();
    const out = [];
    for (const o of orgs) {
      const couriers = (await CourierAccount.find({ organization: o._id }, { options: 1 }).lean()).filter((a) => !a.options?.manualAwb).length;
      const packages = (await PackageType.find({ organization: o._id, active: true }, { _id: 1 }).lean()).length;
      const items = (await Item.find({ organization: o._id, active: { $ne: false } }, { seller: 1, mergedInto: 1 }).lean()).filter((i) => !i.seller && !i.mergedInto).length;
      out.push({ _id: o._id, name: o.name, couriers, packages, items });
    }
    res.send(out.sort((a, b) => a.name.localeCompare(b.name)));
  }),
);

// Copy courier accounts (with their logins) and/or package types into this company. Same name = skipped.
// A custom courier's pool of pre-printed AWBs is not copied, so the same AWB is never used twice.
router.post(
  "/copy-from",
  ah(async (req, res) => {
    if (!req.user.superadmin) throw new HttpError(403, "Copying between companies isn't available on this account");
    const d = validate(Joi.object({ from: Joi.string().required(), couriers: Joi.boolean().default(false), packages: Joi.boolean().default(false), items: Joi.boolean().default(false) }), req.body);
    if (!d.couriers && !d.packages && !d.items) throw new HttpError(400, "Choose what to copy");
    if (!mongoose.isValidObjectId(d.from)) throw new HttpError(400, "Choose a company");
    const Membership = require("../models/Membership");
    const isAdmin = async (org) => !!(await Membership.exists({ user: req.user._id, organization: org, role: "admin", status: "active" }));
    if (String(req.storeOrg) !== String(req.org)) throw new HttpError(400, "This company uses another company's store settings, so it already uses that company's couriers and package types");
    if (!(await isAdmin(req.org)) || !(await isAdmin(d.from))) throw new HttpError(403, "You need to be an admin of both companies to copy");
    if (String(d.from) === String(req.org)) throw new HttpError(400, "Choose a different company");
    const out = { couriers: 0, couriersSkipped: 0, packages: 0, packagesSkipped: 0, items: 0, itemsSkipped: 0 };
    if (d.couriers) {
      const have = await CourierAccount.find({ organization: req.org }, { carrier: 1, name: 1, isDefault: 1 }).lean();
      const key = (a) => `${a.carrier}|${String(a.name).trim().toLowerCase()}`;
      const haveKeys = new Set(have.map(key));
      let hasDefault = have.some((a) => a.isDefault);
      for (const a of await CourierAccount.find({ organization: d.from })) {
        if (a.options?.manualAwb) continue;
        if (haveKeys.has(key(a))) {
          out.couriersSkipped++;
          continue;
        }
        const options = { ...(a.options || {}) };
        delete options.awbPool; // pre-printed AWBs belong to one company
        delete options.awbUsed;
        const makeDefault = !!a.isDefault && !hasDefault;
        if (makeDefault) hasDefault = true;
        await CourierAccount.create({ organization: req.org, carrier: a.carrier, name: a.name, active: a.active, isDefault: makeDefault, test: a.test, baseUrl: a.baseUrl, credentials: { ...(a.credentials || {}) }, options, pickup: a.pickup?.toObject?.() || a.pickup || {}, trackingUrl: a.trackingUrl, rateCard: a.rateCard || {} });
        haveKeys.add(key(a));
        out.couriers++;
      }
    }
    if (d.packages) {
      const have = new Set((await PackageType.find({ organization: req.org }, { name: 1 }).lean()).map((p) => p.name.trim().toLowerCase()));
      for (const p of await PackageType.find({ organization: d.from, active: true }).lean()) {
        if (have.has(p.name.trim().toLowerCase())) {
          out.packagesSkipped++;
          continue;
        }
        await PackageType.create({ organization: req.org, name: p.name, weight: p.weight, length: p.length, breadth: p.breadth, height: p.height, active: true });
        have.add(p.name.trim().toLowerCase());
        out.packages++;
      }
    }
    // Products: the catalogue only — no stock, no Shopify / Amazon links, no private costs. Package types matched
    // by name. Same SKU (or same name when there's no SKU) = skipped.
    if (d.items) {
      const norm = (x) => String(x || "").trim().toLowerCase();
      const have = await Item.find({ organization: req.org }, { sku: 1, name: 1 }).lean();
      const skus = new Set(have.map((i) => norm(i.sku)).filter(Boolean));
      const names = new Set(have.map((i) => norm(i.name)));
      const srcPk = new Map((await PackageType.find({ organization: d.from }, { name: 1 }).lean()).map((p) => [String(p._id), norm(p.name)]));
      const dstPk = new Map((await PackageType.find({ organization: req.org, active: true }, { name: 1 }).lean()).map((p) => [norm(p.name), p._id]));
      const rows = [];
      for (const i of await Item.find({ organization: d.from, active: { $ne: false } }).lean()) {
        if (i.seller || i.mergedInto) continue;
        const k = norm(i.sku);
        if ((k && skus.has(k)) || (!k && names.has(norm(i.name)))) {
          out.itemsSkipped++;
          continue;
        }
        if (k) skus.add(k);
        names.add(norm(i.name));
        rows.push({ organization: req.org, type: i.type, name: i.name, sku: i.sku || "", unit: i.unit, hsnSac: i.hsnSac, rate: i.rate, purchaseRate: i.purchaseRate, taxRate: i.taxRate, description: i.description, active: true, trackInventory: i.trackInventory, reorderLevel: i.reorderLevel, category: i.category, image: i.image, weight: i.weight, packageType: i.packageType ? dstPk.get(srcPk.get(String(i.packageType))) || null : null, source: "copy" });
      }
      for (let k = 0; k < rows.length; k += 300) {
        const part = rows.slice(k, k + 300);
        try {
          await Item.insertMany(part, { ordered: false });
          out.items += part.length;
        } catch {
          // Some or none may have gone in: add each one that isn't there yet.
          for (const r of part) {
            const there = await Item.exists(r.sku ? { organization: req.org, sku: r.sku } : { organization: req.org, name: r.name });
            if (there) out.items++;
            else if (await Item.create(r).then(() => true).catch(() => false)) out.items++;
          }
        }
      }
    }
    await require("../utils/audit").log(req, "settings_copied", { target: "couriers/package-types", meta: { from: String(d.from), ...out } });
    res.send(out);
  }),
);

/* ---------------- courier accounts ---------------- */
router.get(
  "/couriers",
  ah(async (req, res) => {
    // Every store has a "Manual AWB" courier: book with any courier by typing its name and the AWB.
    const all = await CourierAccount.find({ organization: req.storeOrg }, { options: 1 }).lean();
    if (!all.some((a) => a.options?.manualAwb))
      await CourierAccount.create({
        organization: req.storeOrg,
        carrier: "custom",
        name: "Manual AWB (any courier)",
        options: { manualAwb: true },
      });
    res.send(
      await CourierAccount.find({ organization: req.storeOrg }).sort({
        isDefault: -1,
        name: 1,
      }),
    );
  }),
);

const courierJoi = Joi.object({
  carrier: Joi.string()
    .valid(...Object.keys(CARRIERS))
    .required(),
  name: Joi.string().trim().required().label("Name"),
  active: Joi.boolean(),
  isDefault: Joi.boolean(),
  test: Joi.boolean(),
  baseUrl: Joi.string()
    .trim()
    .allow("")
    .uri({ scheme: ["https", "http"] })
    .label("API address"),
  credentials: Joi.object().pattern(Joi.string(), Joi.string().allow("")),
  options: Joi.object().pattern(
    Joi.string(),
    Joi.alternatives(Joi.string().allow(""), Joi.boolean(), Joi.number()),
  ),
  pickup: Joi.object({
    name: Joi.string().allow(""),
    phone: Joi.string().allow(""),
    address: Joi.string().allow(""),
    city: Joi.string().allow(""),
    state: Joi.string().allow(""),
    pincode: Joi.string().allow(""),
  }),
  trackingUrl: Joi.string().trim().allow(""),
  rateCard: Joi.object({ enabled: Joi.boolean() }).unknown(true), // same format as the Maganova calculator (see utils/couriers/rates.js)
});

async function saveCourier(req, acc) {
  const d = validate(courierJoi, req.body);
  const creds = { ...(acc.credentials || {}) };
  for (const [k, v] of Object.entries(d.credentials || {}))
    if (v) creds[k] = v.trim(); // blank = keep
  Object.assign(acc, { ...d, credentials: creds });
  acc.markModified("credentials");
  acc.markModified("rateCard");
  acc.markModified("options");
  acc.token = "";
  if (d.isDefault)
    await CourierAccount.updateMany(
      { organization: req.storeOrg, _id: { $ne: acc._id } },
      { isDefault: false },
    );
  await acc.save();
  return acc;
}
router.post(
  "/couriers",
  ah(async (req, res) => {
    ownerOnly(req);
    res.send(
      await saveCourier(req, new CourierAccount({ organization: req.org })),
    );
  }),
);
router.put(
  "/couriers/:id",
  ah(async (req, res) => {
    const acc = await CourierAccount.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!acc) throw new HttpError(404, "Courier not found");
    res.send(await saveCourier(req, acc));
  }),
);
router.delete(
  "/couriers/:id",
  ah(async (req, res) => {
    ownerOnly(req);
    await CourierAccount.updateOne(
      { _id: req.params.id, organization: req.org },
      { active: false, isDefault: false },
    );
    res.send({ ok: true });
  }),
);
// Check the credentials by logging in (carriers with a login step) or a tracking call.
router.post(
  "/couriers/:id/test",
  ah(async (req, res) => {
    const acc = await CourierAccount.findOne({
      _id: req.params.id,
      organization: req.storeOrg,
    });
    if (!acc) throw new HttpError(404, "Courier not found");
    const c = CARRIERS[acc.carrier];
    try {
      acc.token = "";
      if (c.token) await c.token.call(c, acc);
      else if (acc.carrier === "custom")
        return res.send({ message: "Custom couriers don't need a connection" });
      else {
        const miss = c.fields.credentials.filter(
          (k) => !acc.credentials?.[k] && !/^track/.test(k),
        );
        if (miss.length) throw new Error(`Add ${miss.join(", ")}`);
        return res.send({
          message:
            "Credentials saved. They're checked when you book the first shipment.",
        });
      }
      res.send({ message: `Connected to ${c.title}` });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  }),
);

/* ---------------- courier pincode lists + rate calculator ---------------- */
const courierOf = async (req) => {
  const acc = await CourierAccount.findOne({
    _id: req.params.id,
    organization: req.storeOrg,
  });
  if (!acc) throw new HttpError(404, "Courier not found");
  return acc;
};
// Rate cards to copy into a courier: this company's couriers with a rate card, and — for a superadmin who is an
// admin of both — those of the other companies. GET lists them; GET …/:id returns one card with its pincode lists
// (in the import format), which the courier form fills in and saves like an imported file.
async function rateCardOrgs(req) {
  const Membership = require("../models/Membership");
  const own = [String(req.storeOrg)];
  if (!req.user.superadmin) return own;
  const ms = await Membership.find({ user: req.user._id, role: "admin", status: "active" }, { organization: 1 }).lean();
  const isAdminHere = ms.some((m) => String(m.organization) === String(req.org));
  return isAdminHere ? [...new Set([...own, ...ms.map((m) => String(m.organization))])] : own;
}
router.get(
  "/rate-card-sources",
  ah(async (req, res) => {
    const orgs = await rateCardOrgs(req);
    const Organization = require("../models/Organization");
    const names = new Map((await Organization.find({ _id: { $in: orgs } }, { name: 1 }).lean()).map((o) => [String(o._id), o.name]));
    const accs = await CourierAccount.find({ organization: { $in: orgs }, "rateCard.enabled": true }, { name: 1, carrier: 1, organization: 1, rateCard: 1 }).lean();
    res.send(
      accs
        .filter((a) => Array.isArray(a.rateCard?.zones) && a.rateCard.zones.length)
        .map((a) => ({ _id: a._id, name: a.name, carrier: a.carrier, company: names.get(String(a.organization)) || "", same: String(a.organization) === String(req.storeOrg), zones: a.rateCard.zones.length }))
    );
  }),
);
router.get(
  "/rate-card-sources/:id",
  ah(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, "Courier not found");
    const orgs = await rateCardOrgs(req);
    const a = await CourierAccount.findOne({ _id: req.params.id, organization: { $in: orgs } }, { rateCard: 1, name: 1 }).lean();
    if (!a?.rateCard?.enabled) throw new HttpError(404, "That courier has no rate card");
    const lists = { zone: [], edl: [], ecc: [] };
    for (const p of await CourierPincode.find({ account: a._id }, { kind: 1, pincode: 1, zone: 1 }).lean()) lists[p.kind]?.push(p.kind === "zone" ? { pincode: p.pincode, zone: p.zone } : { pincode: p.pincode });
    res.send({ name: a.name, rateCard: a.rateCard, lists });
  }),
);
router.get(
  "/couriers/:id/pincodes",
  ah(async (req, res) => {
    const acc = await courierOf(req);
    const counts = await CourierPincode.aggregate([
      { $match: { account: acc._id } },
      { $group: { _id: { kind: "$kind", zone: "$zone" }, n: { $sum: 1 } } },
    ]);
    const out = { zone: 0, edl: 0, ecc: 0, zones: {} };
    for (const c of counts) {
      out[c._id.kind] += c.n;
      if (c._id.kind === "zone") out.zones[c._id.zone] = c.n;
    }
    res.send(out);
  }),
);
router.post(
  "/couriers/:id/pincodes",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        kind: Joi.string().valid("zone", "edl", "ecc").required(),
        replace: Joi.boolean().default(false),
        rows: Joi.array()
          .items(
            Joi.object({
              pincode: Joi.string().required(),
              zone: Joi.string().allow(""),
            }),
          )
          .max(20000)
          .required(),
      }),
      req.body,
    );
    const acc = await courierOf(req);
    if (d.replace)
      await CourierPincode.deleteMany({ account: acc._id, kind: d.kind });
    const seen = new Set();
    const rows = [];
    for (const r of d.rows) {
      const pin = String(r.pincode).replace(/\D/g, "");
      if (!/^\d{6}$/.test(pin) || seen.has(pin)) continue;
      if (d.kind === "zone" && !String(r.zone || "").trim()) continue;
      seen.add(pin);
      rows.push({
        organization: req.storeOrg,
        account: acc._id,
        kind: d.kind,
        pincode: pin,
        zone: String(r.zone || "").trim(),
      });
    }
    if (!d.replace && rows.length)
      await CourierPincode.deleteMany({
        account: acc._id,
        kind: d.kind,
        pincode: { $in: rows.map((r) => r.pincode) },
      });
    for (let i = 0; i < rows.length; i += 2000)
      await CourierPincode.insertMany(rows.slice(i, i + 2000), {
        ordered: false,
      });
    res.send({ added: rows.length, skipped: d.rows.length - rows.length });
  }),
);
router.delete(
  "/couriers/:id/pincodes/:kind",
  ah(async (req, res) => {
    const acc = await courierOf(req);
    const r = await CourierPincode.deleteMany({
      account: acc._id,
      kind: req.params.kind,
    });
    res.send({ deleted: r.deletedCount });
  }),
);
// Rate calculator: every active courier (or chosen ones) for a pincode, weight and size.
router.post(
  "/couriers/calculate",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        to: Joi.string()
          .pattern(/^\d{6}$/)
          .required()
          .label("Destination pincode"),
        weight: Joi.number().greater(0).required().label("Weight"),
        length: Joi.number().min(0).default(0),
        breadth: Joi.number().min(0).default(0),
        height: Joi.number().min(0).default(0),
        value: Joi.number().min(0).default(0),
        cod: Joi.boolean().default(false),
        accounts: Joi.array().items(Joi.string()).default([]),
      }),
      req.body,
    );
    const accs = await CourierAccount.find({
      organization: req.storeOrg,
      active: true,
      ...(d.accounts.length ? { _id: { $in: d.accounts } } : {}),
    });
    for (const a of accs)
      if (CARRIERS[a.carrier].token)
        await CARRIERS[a.carrier].token(a).catch(() => {});
    const { locatePincode } = require("../utils/couriers/rates");
    const loc = await locatePincode(d.to);
    const s = {
      consignee: { pincode: d.to, city: loc.district || "", state: "" },
      weight: d.weight,
      length: d.length,
      breadth: d.breadth,
      height: d.height,
      cod: d.cod,
      codAmount: d.cod ? d.value : 0,
      value: d.value,
    };
    res.send({
      destination: loc,
      rows: sortQuotes(await Promise.all(accs.map((a) => quoteAccount(a, s)))),
    });
  }),
);

/* ---------------- package types ---------------- */
const ptJoi = Joi.object({
  name: Joi.string().trim().required().label("Name"),
  weight: Joi.number().greater(0).required().label("Weight"),
  length: Joi.number().greater(0).required().label("Length"),
  breadth: Joi.number().greater(0).required().label("Breadth"),
  height: Joi.number().greater(0).required().label("Height"),
  active: Joi.boolean(),
  items: Joi.array().items(Joi.string()).max(2000),
});
const itemOrgs = (req) => [req.org, req.storeOrg];
// List, with search by name, size or the SKU / name of a product using it (filtered here: the list is small).
router.get(
  "/package-types",
  ah(async (req, res) => {
    const rows = await PackageType.find({
      organization: req.storeOrg,
      active: true,
    })
      .sort({ name: 1 })
      .lean();
    const ids = rows.map((r) => r._id);
    const used = ids.length
      ? await Item.find(
          { organization: { $in: itemOrgs(req) }, packageType: { $in: ids } },
          { packageType: 1, sku: 1, name: 1, shopifyLinks: 1 },
        ).lean()
      : [];
    const by = new Map();
    for (const it of used) {
      const k = String(it.packageType);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push({
        _id: it._id,
        sku: it.sku || "",
        name: it.name,
        links: (it.shopifyLinks || []).map((l) => l.sku).filter(Boolean),
      });
    }
    const q = String(req.query.q || "")
      .trim()
      .toLowerCase();
    const hit = (r) => {
      if (!q) return true;
      const prods = by.get(String(r._id)) || [];
      const text = [
        r.name,
        `${r.length}x${r.breadth}x${r.height}`,
        `${r.length}×${r.breadth}×${r.height}`,
        ...prods.flatMap((p) => [p.sku, p.name, ...p.links]),
      ]
        .join(" ")
        .toLowerCase();
      const n = Number(q);
      return (
        q.split(/\s+/).every((w) => text.includes(w)) ||
        (n > 0 && [r.weight, r.length, r.breadth, r.height].includes(n))
      );
    };
    res.send(
      rows.filter(hit).map((r) => {
        const prods = (by.get(String(r._id)) || []).map(({ links, ...p }) => p);
        return { ...r, items: prods.length, products: prods.slice(0, 50) };
      }),
    );
  }),
);
// Create; optionally give it to products straight away (e.g. from the booking screen).
router.post(
  "/package-types",
  ah(async (req, res) => {
    const { items, ...d } = validate(ptJoi, req.body);
    const pt = await PackageType.create({ ...d, organization: req.storeOrg });
    let assigned = 0;
    if (items?.length)
      assigned = (
        await Item.updateMany(
          { _id: { $in: items }, organization: { $in: itemOrgs(req) } },
          { packageType: pt._id },
        )
      ).modifiedCount;
    res.send({ ...pt.toObject(), assigned });
  }),
);
router.put(
  "/package-types/:id",
  ah(async (req, res) => {
    const { items, ...d } = validate(ptJoi, req.body);
    void items;
    const pt = await PackageType.findOneAndUpdate(
      { _id: req.params.id, organization: req.storeOrg },
      d,
      { returnDocument: "after" },
    );
    if (!pt) throw new HttpError(404, "Package type not found");
    res.send(pt);
  }),
);
router.delete(
  "/package-types/:id",
  ah(async (req, res) => {
    const pt = await PackageType.findOneAndUpdate(
      { _id: req.params.id, organization: req.storeOrg },
      { active: false },
    );
    if (!pt) throw new HttpError(404, "Package type not found");
    await Item.updateMany({ packageType: pt._id }, { packageType: null });
    res.send({ ok: true });
  }),
);
// Set (or clear, with packageType null) the package type of products.
router.post(
  "/package-types/assign",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        items: Joi.array().items(Joi.string()).min(1).max(2000).required(),
        packageType: Joi.string().allow(null, ""),
      }),
      req.body,
    );
    let pt = null;
    if (d.packageType) {
      pt = await PackageType.findOne({
        _id: d.packageType,
        organization: req.storeOrg,
        active: true,
      });
      if (!pt) throw new HttpError(404, "Package type not found");
    }
    const r = await Item.updateMany(
      { _id: { $in: d.items }, organization: { $in: itemOrgs(req) } },
      { packageType: pt ? pt._id : null },
    );
    res.send({ updated: r.modifiedCount });
  }),
);

// Which permission a request needs: returns, shipping, settings, or orders.
/* ---------- Staff incentives (Store → Staff Incentives) ---------- */
const INC = () => require("../utils/shopify/incentives");
const incErr = (fn) =>
  ah(async (req, res) => {
    try {
      await fn(req, res);
    } catch (e) {
      if (e.status) throw new HttpError(e.status, e.message);
      throw e;
    }
  });
const incAdmin = (req) => {
  if (!INC().isAdmin(req)) throw new HttpError(403, "Only an admin can do this");
};
router.get(
  "/incentives",
  ah(async (req, res) => res.send(await INC().report(req, req.query))),
);
router.get(
  "/incentives/export",
  ah(async (req, res) => {
    const rep = await INC().report(req, req.query);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="staff-incentives-${rep.from || "all"}-to-${rep.to || "today"}.xlsx"`);
    res.send(INC().toExcel(rep));
  }),
);
router.get(
  "/incentives/lookup",
  ah(async (req, res) => {
    const r = await INC().lookup(req, String(req.query.order || "").slice(0, 40));
    if (!r) throw new HttpError(404, "Order not found — check the order number");
    res.send(r);
  }),
);
// People an admin can credit an order to.
router.get(
  "/incentives/staff",
  ah(async (req, res) => {
    incAdmin(req);
    const Membership = require("../models/Membership");
    const ms = await Membership.find({ organization: req.org }).populate("user", "name email status").lean();
    res.send(ms.filter((m) => m.user && m.role !== "seller").map((m) => ({ _id: m.user._id, name: m.user.name || m.user.email })).sort((a, b) => a.name.localeCompare(b.name)));
  }),
);
router.post(
  "/incentives/claim",
  incErr(async (req, res) => {
    const d = validate(
      Joi.object({
        order: Joi.string().trim().max(40).required(),
        source: Joi.string().valid("abandoned", "chat", "other").required(),
        bankAmount: Joi.number().min(0).max(100000000).required(),
        note: Joi.string().allow("").max(300).default(""),
        user: Joi.string().hex().length(24).allow("", null),
        // The customer's payment screenshot — needed when the order has none yet.
        proof: Joi.object({ name: Joi.string().max(200).required(), type: Joi.string().allow("").default(""), data: Joi.string().max(20000000).required() }).allow(null),
      }),
      req.body,
    );
    if (!(d.bankAmount > 0)) throw new HttpError(400, "Enter the amount the customer paid into the bank account");
    const before = await ShopifyOrder.findOne({ _id: d.order, organization: req.storeOrg }, { paymentProofs: 1 }).lean().catch(() => null);
    const hasProof = (before?.paymentProofs || []).length > 0;
    if (!hasProof && !d.proof) throw new HttpError(400, "Attach the customer's payment screenshot — this order has none yet");
    const o = await INC().claim(req, d);
    if (!hasProof && d.proof) {
      // Saved on the order (and sent to the Shopify order) like any payment proof.
      const fresh = await ShopifyOrder.findById(o._id);
      await addProof(req, fresh, { ...d.proof, reference: d.note || "" });
      await audit.log(req, "payment_proof_add", { target: o.name, meta: { name: d.proof.name, via: "incentive claim" } });
    }
    await audit.log(req, "incentive_claim", { target: o.name, meta: { staff: o.incentive.userName, source: d.source, bankAmount: d.bankAmount } });
    res.send(INC().rowOf(o.toObject()));
  }),
);
router.post(
  "/incentives/withdraw",
  incErr(async (req, res) => {
    const d = validate(Joi.object({ order: Joi.string().trim().max(40).required() }), req.body);
    const o = await INC().withdraw(req, d.order);
    await audit.log(req, "incentive_withdraw", { target: o.name });
    res.send({ ok: true });
  }),
);
router.post(
  "/incentives/review",
  incErr(async (req, res) => {
    incAdmin(req);
    const d = validate(
      Joi.object({
        ids: Joi.array().items(Joi.string().hex().length(24)).min(1).max(3000).required(),
        action: Joi.string().valid("approve", "reject", "reset").required(),
        reason: Joi.string().allow("").max(300).default(""),
        rate: Joi.number().min(0).max(100).allow(null, ""),
      }),
      req.body,
    );
    const out = await INC().review(req, d);
    await audit.log(req, `incentive_${d.action}`, { meta: { orders: d.ids.length, reason: d.reason } });
    res.send(out);
  }),
);
router.post(
  "/incentives/paid",
  incErr(async (req, res) => {
    incAdmin(req);
    const d = validate(
      Joi.object({
        ids: Joi.array().items(Joi.string().hex().length(24)).min(1).max(3000).required(),
        date: Joi.string().pattern(/^\d{4}-\d{2}-\d{2}$/).allow(""),
        ref: Joi.string().allow("").max(100).default(""),
        undo: Joi.boolean().default(false),
      }),
      req.body,
    );
    const out = await INC().markPaid(req, d);
    await audit.log(req, d.undo ? "incentive_unpaid" : "incentive_paid", { meta: { orders: out.done, ref: d.ref } });
    res.send(out);
  }),
);
router.put(
  "/incentives/settings",
  incErr(async (req, res) => {
    incAdmin(req);
    const d = validate(Joi.object({ rate: Joi.number().min(0).max(100).required() }), req.body);
    await INC().setRate(req.storeOrg, d.rate);
    await audit.log(req, "incentive_rate", { meta: { rate: d.rate } });
    res.send({ rate: d.rate });
  }),
);

router.moduleOf = function (req) {
  const p = req.path;
  if (/^\/new-order/.test(p)) return "store_orders.new_order";
  if (/^\/abandoned-checkouts/.test(p)) return "store_orders.abandoned";
  if (/^\/incentives(\/|$)/.test(p)) return "store_orders.incentive";
  // Handover scan: shipping, or the scan-only permission (AWB Scan role).
  if (/^\/cod(\/|$)/.test(p)) return "store_cod";
  if (/^\/lost(\/|$)/.test(p)) return ["store_shipping", "store_cod"];
  if (/^\/courier-charges(\/|$)/.test(p)) return "store_shipping";
  if (/^\/manifests/.test(p)) return ["store_shipping", "store_shipping.manifest"];
  if (p === "/orders/awb-scan" || p === "/orders/awb-scans") return ["store_shipping", "store_shipping.awb_scan"];
  if (p === "/orders/awb-scan-channels") return ["store_shipping", "store_shipping.awb_scan", "store_shipping.manifest", "store_returns"];
  // Creating invoices from orders: full store orders, or the invoice-only permission (Invoicing Desk).
  if (/^\/orders\/[^/]+\/reship$/.test(p)) return ["store_orders", "store_shipping"];
  if (p === "/orders/invoice") return ["store_orders", "store_orders.invoice"];
  if (/^\/orders\/[^/]+\/settle-payment$/.test(p)) return ["store_orders", "store_orders.invoice"];
  if (/^\/pick-list/.test(p)) return ["store_orders", "store_shipping"];
  // Payment proof: full store_orders, or the order taker on an order they just created (checked in the route).
  if (/^\/orders\/[^/]+\/payment-proofs/.test(p))
    return ["store_orders", "store_orders.new_order"];
  if (
    /^\/returns\/|^\/orders\/return$|^\/orders\/[^/]+\/reverse|^\/reverse-reasons$/.test(
      p,
    )
  )
    return "store_returns";
  if (
    /^\/orders\/(ship|track|labels)$|^\/orders\/[^/]+\/(label|cancel-shipment|edit-tracking|outside-shipment|pickup|ship-together)$/.test(
      p,
    )
  )
    return "store_shipping";
  if (/^\/orders\/[^/]+\/shippable$/.test(p))
    return ["store_shipping", "store_orders"];
  if (p === "/orders/quotes" || p === "/couriers/calculate")
    return ["store_orders", "store_shipping", "store_settings"];
  if (/^\/couriers\/[^/]+\/pincodes/.test(p))
    return req.method === "GET"
      ? ["store_shipping", "store_settings"]
      : "store_settings";
  if (/^\/rate-card-sources/.test(p)) return "store_settings";
  if (/^\/package-types/.test(p))
    return ["store_shipping", "store_settings", "store_orders"];
  if (/^\/couriers/.test(p))
    return req.method === "GET"
      ? ["store_shipping", "store_settings"]
      : "store_settings";
  if (p === "/store/credit-note-ledgers") return "store_settings";
  if (/^\/(store|locations|rules)/.test(p) && req.method !== "GET")
    return "store_settings";
  if (/^\/(store|locations)/.test(p))
    return [
      "store_settings",
      "store_orders",
      "store_shipping",
      "store_returns",
    ];
  return "store_orders";
};
module.exports = router;
