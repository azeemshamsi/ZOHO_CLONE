/**
 * Customer-app API, version 1: /api/integration/v1 (OpenAPI 3: /api/integration/v1/openapi.json).
 * Authorization: Bearer <API key> (Settings → Customer App → API keys). JSON in and out. Every write accepts an
 * Idempotency-Key header and is written to the security log. Nothing is ever deleted: cancel / archive only.
 * The test copy (SANDBOX=1) never calls Shopify, couriers or messaging — those steps are recorded as "sandbox".
 */
const express = require("express");
const Joi = require("joi");
const mongoose = require("mongoose");
const router = express.Router();
const sandbox = require("../config/sandbox");
const ShopifyOrder = require("../models/ShopifyOrder");
const ShopifyStore = require("../models/ShopifyStore");
const { AppWebhook, AppWebhookDelivery, AppReturn, AppReview, AppCancel } = require("../models/Integration_App");
const C = require("../utils/integration/core");
const { ApiError, signLink } = C;
const S = require("../utils/integration/serialize");
const R = require("../utils/integration/rules");
const M = require("../utils/integration/media");
const W = require("../utils/integration/webhooks");
const E = require("../utils/integration/events");
const { normPhone } = require("../utils/integration/phone");
const secrets = require("../utils/secrets");

const ah = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
function check(schema, data) {
  const { error, value } = schema.validate(data, { abortEarly: false, stripUnknown: true, convert: true });
  if (error) throw new ApiError(400, "invalid_request", error.details.map((d) => d.message.replace(/"/g, "")).join("; "), error.details.map((d) => ({ field: d.path.join("."), message: d.message.replace(/"/g, "") })));
  return value;
}
const phoneJ = Joi.string().trim().max(20);
// Shopify's codes for Indian states (for writing an address back to Shopify).
const PROVINCE = { "andaman and nicobar islands": "AN", "andhra pradesh": "AP", "arunachal pradesh": "AR", assam: "AS", bihar: "BR", chandigarh: "CH", chhattisgarh: "CG", "dadra and nagar haveli and daman and diu": "DN", "dadra and nagar haveli": "DN", "daman and diu": "DD", delhi: "DL", goa: "GA", gujarat: "GJ", haryana: "HR", "himachal pradesh": "HP", "jammu and kashmir": "JK", jharkhand: "JH", karnataka: "KA", kerala: "KL", ladakh: "LA", lakshadweep: "LD", "madhya pradesh": "MP", maharashtra: "MH", manipur: "MN", meghalaya: "ML", mizoram: "MZ", nagaland: "NL", odisha: "OR", orissa: "OR", puducherry: "PY", pondicherry: "PY", punjab: "PB", rajasthan: "RJ", sikkim: "SK", "tamil nadu": "TN", telangana: "TS", tripura: "TR", "uttar pradesh": "UP", uttarakhand: "UK", "west bengal": "WB" };
const provinceCode = (p) => (/^[A-Z]{2}$/.test(String(p || "").trim()) ? String(p).trim() : PROVINCE[String(p || "").trim().toLowerCase()] || "");

/* ---------- public: OpenAPI and signed file links (no key) ---------- */
router.get("/openapi.json", (req, res) => res.json(require("../utils/integration/openapi").spec()));
router.get(
  "/files/:token",
  ah(async (req, res) => {
    const v = C.readLink(req.params.token);
    if (!v) throw new ApiError(404, "link_expired", "This link has expired — ask the API for a new one");
    if (v.k === "media") return M.stream(v.i, res, { req });
    if (v.k === "invoice") {
      const Organization = require("../models/Organization");
      const Invoice = require("../models/Invoice");
      const inv = await Invoice.findById(v.i).lean();
      if (!inv) throw new ApiError(404, "not_found", "Invoice not found");
      const org = await Organization.findById(inv.organization).select("+signatureImage");
      const { load, pdfFor, fileName } = require("../utils/documents");
      const { cfg, d } = await load(org, "invoice", String(inv._id));
      const buf = await pdfFor(org, "invoice", d, { paper: "A4" });
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `inline; filename="${fileName(cfg, d)}"`);
      return res.send(buf);
    }
    throw new ApiError(404, "not_found", "Not found");
  })
);

// Test copy only: a webhook receiver on this same server, so the self-test can check signed deliveries end to end.
const echoes = [];
if (sandbox.on) {
  router.post("/sandbox/webhook-echo", express.raw({ type: () => true, limit: "1mb" }), (req, res) => {
    echoes.unshift({ at: new Date().toISOString(), headers: { event: req.get("x-ordexago-event"), signature: req.get("x-ordexago-signature"), delivery: req.get("x-ordexago-delivery") }, body: Buffer.isBuffer(req.body) ? req.body.toString("utf8") : JSON.stringify(req.body ?? "") }); // JSON already parsed by the app: re-serialised (same bytes for OrdexaGo's own payloads)
    echoes.length = Math.min(echoes.length, 500); // the self-test makes many events before it reads them
    res.json({ ok: true });
  });
}

/* ---------- everything else needs a key ---------- */
router.use(C.keyAuth, C.auditWrites);
router.use(C.idempotency);

router.get("/me", (req, res) => res.json({ key: { name: req.appKey.name, prefix: req.appKey.prefix, scopes: req.appKey.scopes, environment: req.appKey.env }, sandbox: sandbox.on, limits: { reads_per_minute: C.LIMITS.read, writes_per_minute: C.LIMITS.write, upload_chunks_per_minute: C.LIMITS.chunk } }));

/* ---------- orders ---------- */
// An order by its OrdexaGo id, Shopify id (number or gid) or name ("#200128" / "200128").
async function findOrder(org, ref) {
  const r = String(ref || "").trim();
  let q = null;
  if (mongoose.isValidObjectId(r) && /^[a-f0-9]{24}$/i.test(r)) q = { _id: r };
  else if (/^gid:\/\/shopify\/Order\/\d+$/.test(r)) q = { shopifyId: r };
  else if (/^\d{10,}$/.test(r)) q = { shopifyId: `gid://shopify/Order/${r}` };
  else if (/^#?\d{1,9}$/.test(r)) q = { name: `#${r.replace(/^#/, "")}` };
  if (!q) throw new ApiError(400, "invalid_order_ref", "Order: OrdexaGo id, Shopify order id or order name (#200128)");
  const o = await ShopifyOrder.findOne({ organization: org, ...q, channel: { $nin: ["amazon", "flipkart"] } });
  if (!o) throw new ApiError(404, "order_not_found", "Order not found");
  return o;
}
// Writes about an order must come with the order's own phone number.
function samePhone(order, phone) {
  const p = normPhone(phone);
  if (!p) throw new ApiError(400, "phone_required", "Send the customer's phone number (the one on the order)");
  if (!order.phoneNorm || p !== order.phoneNorm) throw new ApiError(403, "phone_mismatch", "This phone number doesn't match the order");
}

router.get(
  "/orders",
  ah(async (req, res) => {
    const q = check(
      Joi.object({
        phone: phoneJ,
        order_number: Joi.string().trim().max(20),
        updated_since: Joi.date().iso(),
        status: Joi.string().valid("new", "packed", "ready_to_ship", "shipped", "delivered", "rto", "return_created", "returned", "cancelled"),
        limit: Joi.number().integer().min(1).max(100).default(25),
        cursor: Joi.string().hex().length(24),
      }),
      req.query
    );
    const f = { organization: req.org, channel: { $nin: ["amazon", "flipkart"] } };
    if (q.phone) {
      const p = normPhone(q.phone);
      if (!p) throw new ApiError(400, "invalid_phone", "Phone number not recognised");
      f.phoneNorm = p;
    }
    if (q.order_number) f.name = `#${q.order_number.replace(/^#/, "")}`;
    if (q.updated_since) f.updatedAt = { $gte: q.updated_since };
    if (q.status) f.status = q.status;
    if (!q.phone && !q.order_number && !q.updated_since) throw new ApiError(400, "filter_required", "Filter by phone, order_number or updated_since");
    if (q.cursor) f._id = { $lt: new mongoose.Types.ObjectId(q.cursor) };
    const list = await ShopifyOrder.find(f).sort({ _id: -1 }).limit(q.limit + 1).lean();
    const more = list.length > q.limit;
    const rows = list.slice(0, q.limit);
    res.json({ data: rows.map((o) => S.orderOut(o, { full: false })), next_cursor: more ? String(rows[rows.length - 1]._id) : null });
  })
);

router.get(
  "/orders/:ref",
  ah(async (req, res) => {
    const o = await findOrder(req.org, req.params.ref);
    const policy = await R.policyOf(req.org);
    const cancel = R.cancelCheck(o, policy);
    res.json({ data: { ...S.orderOut(o.toObject()), can_cancel: cancel.ok, cancel_until: cancel.deadline || null, cancel_blocked_reason: cancel.ok ? null : cancel.message } });
  })
);

router.get(
  "/orders/:ref/tracking",
  ah(async (req, res) => {
    const o = (await findOrder(req.org, req.params.ref)).toObject();
    res.json({
      data: {
        order_id: String(o._id),
        shopify_order_id: S.numId(o.shopifyId),
        shopify_order_name: o.name,
        status: o.status,
        status_label: S.STATUS_LABEL[o.status] || o.status,
        tracking_status: o.shipment?.trackStatus || null,
        delivered_at: S.iso(o.deliveredAt),
        history: (o.statusHistory || []).map((h) => ({ status: h.status, label: S.STATUS_LABEL[h.status] || h.status, at: S.iso(h.at) })),
        shipments: S.shipmentsOf(o),
        reverse_pickup: o.reverse?.awb ? { courier: o.reverse.courierName || "", awb: o.reverse.awb, tracking_url: o.reverse.trackingUrl || null, tracking_status: o.reverse.trackStatus || null } : null,
      },
    });
  })
);

// Update the delivery address / contact before the courier is booked (written to Shopify too).
const SW = require("../utils/integration/switches");
// The owner's switches: off → the app gets a clear code and OrdexaGo does nothing.
const needSwitch = (name, code, message) => async (req, res, next) => {
  try {
    if (!(await SW.isOn(req.org, name))) throw new ApiError(403, code, message);
    next();
  } catch (e) {
    next(e);
  }
};
const orderChangesOn = needSwitch("orderChanges", "order_changes_off", "Cancelling or changing an order from the app isn't open yet — please contact us");
const returnsOn = needSwitch("newReturns", "returns_off", "Returns through the app aren't open yet — please contact us");

router.patch(
  "/orders/:ref",
  orderChangesOn,
  ah(async (req, res) => {
    const d = check(
      Joi.object({
        phone: phoneJ.required(),
        shipping_address: Joi.object({
          name: Joi.string().trim().max(100),
          address1: Joi.string().trim().max(200),
          address2: Joi.string().trim().allow("").max(200),
          city: Joi.string().trim().max(80),
          province: Joi.string().trim().max(80),
          zip: Joi.string().trim().pattern(/^[1-9]\d{5}$/).message("zip must be a 6-digit PIN code"),
          phone: phoneJ,
        })
          .min(1)
          .required(),
      }),
      req.body
    );
    const o = await findOrder(req.org, req.params.ref);
    samePhone(o, d.phone);
    if (o.shipment?.awb || !["new", "packed"].includes(o.status)) throw new ApiError(409, "courier_booked", "The courier is already booked — the address can't be changed now");
    const before = { ...(o.shippingAddress?.toObject?.() || o.shippingAddress || {}) };
    const next = { ...before, ...d.shipping_address };
    let shopify = { done: false, note: "" };
    if (sandbox.on) shopify = { done: false, note: "sandbox: not sent to Shopify" };
    else {
      const store = await ShopifyStore.findOne({ organization: o.organization });
      const { gql } = require("../utils/shopify/client");
      const [first, ...rest] = String(next.name || "").split(/\s+/);
      const pc = provinceCode(next.province);
      const r = await gql(store, `mutation($input: OrderInput!) { orderUpdate(input: $input) { order { id } userErrors { field message } } }`, {
        input: { id: o.shopifyId, shippingAddress: { firstName: first || "", lastName: rest.join(" "), company: next.company || "", address1: next.address1 || "", address2: next.address2 || "", city: next.city || "", ...(pc ? { provinceCode: pc } : {}), zip: next.zip || "", countryCode: "IN", phone: next.phone || "" } },
      });
      const errs = r.orderUpdate?.userErrors || [];
      if (errs.length) throw new ApiError(422, "shopify_rejected", `Shopify: ${errs.map((e) => e.message).join("; ")}`);
      shopify = { done: true, note: "" };
    }
    o.shippingAddress = next;
    o.remarks = [o.remarks, `Delivery address changed from the app on ${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}`].filter(Boolean).join("\n");
    await o.save();
    res.locals.changed = { order: o.name, fields: Object.keys(d.shipping_address), shopify: shopify.note || "updated" };
    res.json({ data: S.orderOut(o.toObject()), shopify });
  })
);

// Cancel: only within the window, before the courier is booked, no sale products (all settings).
router.post(
  "/orders/:ref/cancel",
  orderChangesOn,
  ah(async (req, res) => {
    const d = check(Joi.object({ phone: phoneJ.required(), reason: Joi.string().trim().allow("").max(300).default("") }), req.body);
    const o = await findOrder(req.org, req.params.ref);
    samePhone(o, d.phone);
    const policy = await R.policyOf(req.org);
    const c = R.cancelCheck(o, policy);
    if (!c.ok) throw new ApiError(409, c.code, c.message);
    let shopify = { done: false, note: "" };
    if (sandbox.on) shopify = { done: false, note: "sandbox: not cancelled in Shopify" };
    else {
      const store = await ShopifyStore.findOne({ organization: o.organization });
      const { gql } = require("../utils/shopify/client");
      // No refundMethod: Shopify refunds nothing (staff decide the refund); restock the items.
      const r = await gql(store, `mutation($id: ID!, $note: String) { orderCancel(orderId: $id, reason: CUSTOMER, restock: true, notifyCustomer: true, staffNote: $note) { job { id } orderCancelUserErrors { message } } }`, { id: o.shopifyId, note: `Cancelled from the app${d.reason ? `: ${d.reason}` : ""}`.slice(0, 250) });
      const errs = r.orderCancel?.orderCancelUserErrors || [];
      if (errs.length) throw new ApiError(422, "shopify_rejected", `Shopify: ${errs.map((e) => e.message).join("; ")}`);
      shopify = { done: true, note: "" };
    }
    const paid = o.paymentMode === "prepaid" ? o.total || 0 : o.prepaidAmount || 0;
    const rec = await AppCancel.create({ organization: o.organization, order: o._id, orderName: o.name, shopifyId: o.shopifyId, phoneNorm: o.phoneNorm, reason: d.reason, paymentMode: o.paymentMode, paidAmount: paid, refundNeeded: paid > 0, shopify, createdByKey: req.appKey._id });
    o.status = "cancelled";
    o.statusChangedAt = new Date();
    o.cancelledAt = new Date();
    o.cancelReason = "customer";
    o.remarks = [o.remarks, `Cancelled from the app${d.reason ? `: ${d.reason}` : ""}${paid > 0 ? ` — refund ₹${paid} to be issued by staff` : ""}`].filter(Boolean).join("\n");
    await o.save();
    res.locals.changed = { order: o.name, cancelled: true, refundNeeded: paid > 0, shopify: shopify.note || "cancelled" };
    res.json({ data: { order: S.orderOut(o.toObject()), refund_needed: paid > 0, refund_amount: paid, refund_note: paid > 0 ? "Staff will issue the refund (store credit by default) — no money moves automatically" : null, cancellation_id: String(rec._id) }, shopify });
  })
);

router.get(
  "/orders/:ref/payment",
  ah(async (req, res) => {
    const o = (await findOrder(req.org, req.params.ref)).toObject();
    const cancels = await AppCancel.find({ order: o._id }).lean();
    const returns = await AppReturn.find({ order: o._id, "decision.refundMethod": { $in: ["store_credit", "bank"] } }).lean();
    res.json({
      data: {
        ...S.orderOut(o, { full: false }).payment,
        order_id: String(o._id),
        shopify_order_name: o.name,
        gateways: o.gateways || [],
        refunds: [
          ...cancels.filter((c) => c.refundNeeded).map((c) => ({ source: "cancellation", amount: c.paidAmount, method: "decided_by_staff", issued: !!c.refundDone, issued_at: S.iso(c.refundAt) })),
          ...returns.map((r) => ({ source: "return", return_id: String(r._id), amount: r.decision.refundAmount ?? null, method: r.decision.refundMethod, deduction_pct: r.decision.deductionPct ?? null, issued: !!r.decision.refundIssued })),
        ],
        shopify_refunded: ["REFUNDED", "PARTIALLY_REFUNDED"].includes(o.financialStatus),
      },
    });
  })
);

router.get(
  "/orders/:ref/invoice",
  ah(async (req, res) => {
    const o = await findOrder(req.org, req.params.ref);
    if (!o.invoice) return res.json({ data: null });
    const Invoice = require("../models/Invoice");
    const inv = await Invoice.findById(o.invoice, { invoiceNumber: 1, date: 1, total: 1, status: 1 }).lean();
    if (!inv || inv.status === "void" || inv.status === "draft") return res.json({ data: null });
    res.json({ data: { number: inv.invoiceNumber, date: S.iso(inv.date), total: inv.total, pdf: signLink("invoice", inv._id, 15) } });
  })
);

/* ---------- customers (Shopify is the source; OrdexaGo gives what it knows from orders) ---------- */
router.get(
  "/customers",
  ah(async (req, res) => {
    const q = check(Joi.object({ phone: phoneJ.required() }), req.query);
    const p = normPhone(q.phone);
    if (!p) throw new ApiError(400, "invalid_phone", "Phone number not recognised");
    const all = await ShopifyOrder.find({ organization: req.org, phoneNorm: p, channel: { $nin: ["amazon", "flipkart"] } }, { name: 1, orderDate: 1, customer: 1, shippingAddress: 1, status: 1, total: 1, replacement: 1, tags: 1 }).sort({ orderDate: -1 }).limit(200).lean();
    // free replacements aren't orders the customer placed: counted apart (R3 addition: replacement_orders_count)
    const { isReplacement } = require("../utils/shopify/invoice");
    const replacements = all.filter(isReplacement).length;
    const orders = all.filter((o) => !isReplacement(o));
    if (!orders.length) return res.json({ data: null });
    const seen = new Set();
    const addresses = [];
    for (const o of orders) {
      const a = o.shippingAddress || {};
      const k = [a.address1, a.address2, a.city, a.zip].map((x) => String(x || "").trim().toLowerCase()).join("|");
      if (!a.address1 || seen.has(k)) continue;
      seen.add(k);
      addresses.push({ name: a.name || "", address1: a.address1 || "", address2: a.address2 || "", city: a.city || "", province: a.province || "", zip: a.zip || "", country: a.country || "", phone: a.phone || "", last_used: S.iso(o.orderDate) });
    }
    const last = orders[0];
    res.json({ data: { phone: p, name: last.customer?.name || "", email: last.customer?.email || "", orders_count: orders.length, replacement_orders_count: replacements, last_order: { name: last.name, at: S.iso(last.orderDate), status: last.status }, addresses: addresses.slice(0, 10) } });
  })
);

/* ---------- products, stock, delivery ---------- */
router.get(
  "/products",
  ah(async (req, res) => {
    const q = check(Joi.object({ sku: Joi.string().trim().max(100), q: Joi.string().trim().max(100), limit: Joi.number().integer().min(1).max(100).default(50), cursor: Joi.string().hex().length(24) }), req.query);
    const Item = require("../models/Item");
    const f = { organization: req.org, active: { $ne: false } };
    if (q.cursor) f._id = { $gt: new mongoose.Types.ObjectId(q.cursor) };
    let items = await Item.find(f, { name: 1, sku: 1, image: 1, shopifyVariantId: 1, shopifyLinks: 1, shopifyStatus: 1 }).sort({ _id: 1 }).limit(q.sku || q.q ? 5000 : q.limit + 1).lean();
    if (q.sku) items = items.filter((i) => String(i.sku).toLowerCase() === q.sku.toLowerCase() || (i.shopifyLinks || []).some((l) => String(l.sku).toLowerCase() === q.sku.toLowerCase()));
    if (q.q) items = items.filter((i) => `${i.name} ${i.sku}`.toLowerCase().includes(q.q.toLowerCase()));
    const more = items.length > q.limit;
    items = items.slice(0, q.limit);
    const { stockView } = require("../utils/stockview");
    const sv = items.length ? await stockView(req.org, { itemIds: items.map((i) => i._id) }) : { rows: [] };
    const byId = new Map(sv.rows.map((r) => [String(r._id), r]));
    res.json({
      data: items.map((i) => {
        const s = byId.get(String(i._id)) || {};
        return { id: String(i._id), sku: i.sku, name: i.name, image: i.image || null, shopify_variant_ids: [i.shopifyVariantId, ...(i.shopifyLinks || []).map((l) => l.variantId)].filter(Boolean).map(S.numId), shopify_status: i.shopifyStatus || null, available: Math.max(0, Math.floor(s.shopifyIfOn ?? 0)) };
      }),
      next_cursor: more ? String(items[items.length - 1]._id) : null,
    });
  })
);

router.get(
  "/stock",
  ah(async (req, res) => {
    const q = check(Joi.object({ skus: Joi.string().trim().max(2000).required() }), req.query);
    const skus = [...new Set(q.skus.split(",").map((s) => s.trim()).filter(Boolean))].slice(0, 100);
    const Item = require("../models/Item");
    const all = await Item.find({ organization: req.org }, { sku: 1, shopifyLinks: 1 }).lean();
    const want = new Map();
    for (const s of skus) {
      const it = all.find((i) => String(i.sku).toLowerCase() === s.toLowerCase() || (i.shopifyLinks || []).some((l) => String(l.sku).toLowerCase() === s.toLowerCase()));
      if (it) want.set(s, it._id);
    }
    const { stockView } = require("../utils/stockview");
    const sv = want.size ? await stockView(req.org, { itemIds: [...want.values()] }) : { rows: [] };
    const byId = new Map(sv.rows.map((r) => [String(r._id), r]));
    res.json({ data: skus.map((s) => ({ sku: s, found: want.has(s), available: want.has(s) ? Math.max(0, Math.floor(byId.get(String(want.get(s)))?.shopifyIfOn ?? 0)) : 0 })) });
  })
);

router.get(
  "/delivery-estimate",
  ah(async (req, res) => {
    const q = check(Joi.object({ pincode: Joi.string().trim().pattern(/^[1-9]\d{5}$/).required(), sku: Joi.string().trim().max(100) }), req.query);
    const { locatePincode } = require("../utils/couriers/rates");
    const loc = await locatePincode(q.pincode).catch(() => ({}));
    const CourierAccount = require("../models/CourierAccount");
    const CourierPincode = require("../models/CourierPincode");
    const accs = await CourierAccount.find({ organization: req.org, active: true }, { _id: 1, rateCard: 1 }).lean();
    let serviceable = null;
    for (const a of accs) {
      const listed = await CourierPincode.exists({ account: a._id, kind: "zone", pincode: q.pincode });
      const hasList = listed || (await CourierPincode.exists({ account: a._id, kind: "zone" }));
      if (listed || (!hasList && a.rateCard?.enabled) || a.rateCard?.default_zone) {
        serviceable = true;
        break;
      }
      serviceable = false;
    }
    const policy = await R.policyOf(req.org);
    res.json({ data: { pincode: q.pincode, city: loc.district || null, state: loc.state || null, serviceable, estimated_days: { min: policy.delivery.minDays, max: policy.delivery.maxDays }, note: serviceable === null ? "No courier is set up to check this PIN code" : null } });
  })
);

/* ---------- uploads (photos / videos for returns and reviews) ---------- */
// One request: the file's bytes are the body (streamed to disk, never held in memory).
router.post(
  "/uploads",
  ah(async (req, res) => {
    if (req.is("application/json") || req.is("multipart/form-data")) throw new ApiError(400, "raw_body_required", "Send the file's bytes as the request body with Content-Type: image/jpeg, video/mp4 … (not JSON or a form)");
    const policy = await R.policyOf(req.org);
    const f = await M.saveStream(req.org, req.appKey._id, req, policy);
    res.locals.changed = { upload: f.id, kind: f.kind, size: f.size };
    res.status(201).json({ data: f });
  })
);
// Resumable (recommended for videos): start a session, then PUT chunks of up to 8 MB with Content-Range.
router.post(
  "/uploads/sessions",
  ah(async (req, res) => {
    const d = check(Joi.object({ size: Joi.number().integer().min(12).max(4 * 1024 * 1024 * 1024).required(), content_type: Joi.string().valid("image/jpeg", "image/png", "image/webp", "image/heic", "video/mp4", "video/quicktime").required() }), req.body || {});
    const policy = await R.policyOf(req.org);
    const s = await M.startSession(req.org, req.appKey._id, d, policy);
    res.locals.changed = { uploadSession: s.id, size: s.size };
    res.status(201).json({ data: s });
  })
);
router.get(
  "/uploads/sessions/:id",
  ah(async (req, res) => {
    const r = await M.session(req.org, req.params.id);
    if (!r) throw new ApiError(404, "upload_not_found", "Upload not found");
    res.json({ data: M.sessionOut(r) });
  })
);
router.put(
  "/uploads/sessions/:id",
  ah(async (req, res) => {
    const policy = await R.policyOf(req.org);
    const r = await M.putChunk(req.org, req.params.id, req, policy);
    res.locals.changed = { uploadSession: req.params.id, received: r.out.received, done: r.done };
    res.status(r.done ? 201 : 200).json({ data: { ...r.out, ...(r.done ? { media: r.media } : {}) } });
  })
);
async function mediaList(org, ids, policy, { requireVideo = false, minPhotos = 0 } = {}) {
  const uniq = [...new Set(ids || [])];
  if (uniq.length > policy.uploads.maxFilesPerRequest) throw new ApiError(400, "too_many_files", `Up to ${policy.uploads.maxFilesPerRequest} files`);
  const out = [];
  for (const id of uniq) {
    const m = await M.info(org, id);
    if (!m) throw new ApiError(400, "unknown_upload", `Upload ${id} not found`);
    if (m.attached) throw new ApiError(400, "upload_used", `Upload ${id} is already attached to another request`);
    out.push({ id: m.id, kind: m.kind, type: m.type, size: m.size, name: m.name });
  }
  if (!policy.returns.videoAllowed && out.some((m) => m.kind === "video")) throw new ApiError(400, "video_not_allowed", "Videos aren't accepted — send photos");
  if (requireVideo && !out.some((m) => m.kind === "video")) throw new ApiError(400, "video_required", "An unedited unboxing video is required");
  if (out.filter((m) => m.kind === "image").length < minPhotos) throw new ApiError(400, "photo_required", minPhotos > 1 ? `Add at least ${minPhotos} photos` : "Add at least one photo");
  return out;
}

/* ---------- returns, replacements, exchanges ---------- */
router.get(
  "/returns/policy",
  ah(async (req, res) => {
    const p = await R.policyOf(req.org);
    res.json({
      data: {
        window_days: p.returns.windowDays,
        sale_no_change_of_mind_return: p.returns.saleNoReturn,
        reasons: p.returns.reasons,
        restricted_reasons: R.RESTRICTED_REASONS,
        ...R.mediaRules(p.returns),
        // R1: each reason's own settings (window, types, refund methods, fees) and the product rules' messages
        reason_policies: require("../utils/returns/engine")
          .activeReasons(p)
          .map((x) => ({ code: x.code, label: x.label, help_text: x.helpText, window_days: x.windowDays ?? p.returns.windowDays, types: x.types, refund_methods: x.refundMethods, refund_shipping: x.refundShipping, restocking_fee: x.fee.kind === "none" ? null : { kind: x.fee.kind, value: x.fee.value, tiers: x.fee.tiers || [] }, store_credit_bonus_pct: x.storeCreditBonusPct })),
        product_rules: require("../utils/returns/engine")
          .rulesOf(p)
          .map((x) => ({ name: x.name, applies_to: x.match?.kind, action: x.action, message: x.message || "" })),
        refund_default: p.returns.refundDefault,
        bank_refund_deduction_pct: p.returns.bankDeductionPct,
        uploads: { image_max_mb: p.uploads.imageMaxMb, video_max_mb: p.uploads.videoMaxMb, max_files: p.uploads.maxFilesPerRequest, types: ["image/jpeg", "image/png", "image/webp", "image/heic", ...(p.returns.videoAllowed ? ["video/mp4", "video/quicktime"] : [])] },
        cancel: { window_minutes: p.cancel.windowMinutes, before_courier_booking_only: p.cancel.beforeBookingOnly, sale_no_cancel: p.cancel.saleNoCancel },
        policy_text: p.returns.policyText || "",
        approval: "Every request is approved or rejected by staff",
      },
    });
  })
);

router.get(
  "/orders/:ref/returns/eligibility",
  ah(async (req, res) => {
    const q = check(Joi.object({ phone: phoneJ.required() }), req.query);
    const o = await findOrder(req.org, req.params.ref);
    samePhone(o, q.phone);
    if (!(await SW.isOn(req.org, "newReturns"))) return res.json({ data: { eligible: false, reason: "Returns through the app aren't open yet — please contact us", code: "returns_off", deadline: null, lines: [], reasons: [] } });
    res.json({ data: await R.eligibility(o.toObject(), await R.policyOf(req.org)) });
  })
);

const nextNumber = async (org) => {
  const n = await AppReturn.countDocuments({ organization: org });
  return `RR-${String(n + 1).padStart(5, "0")}`;
};

router.post(
  "/orders/:ref/returns",
  returnsOn,
  ah(async (req, res) => {
    const d = check(
      Joi.object({
        phone: phoneJ.required(),
        type: Joi.string().valid("return", "replacement", "exchange").required(),
        reason: Joi.string().trim().max(40).required(),
        items: Joi.array().items(Joi.object({ line_id: Joi.string().max(100).required(), quantity: Joi.number().integer().min(1).max(999).required() })).min(1).max(50).required(),
        note: Joi.string().trim().allow("").max(1000).default(""),
        exchange_for: Joi.string().trim().allow("").max(300).default(""),
        media_ids: Joi.array().items(Joi.string().hex().length(24)).max(20).default([]),
      }),
      req.body
    );
    const o = await findOrder(req.org, req.params.ref);
    samePhone(o, d.phone);
    const policy = await R.policyOf(req.org);
    const RS = require("../utils/returns/service");
    const asApi = (e) => (e.code && e.status ? new ApiError(e.status, e.code, e.message) : e);
    // Rules first (eligibility, reason, window, type, quantity), then the photos.
    const v = await RS.validate(o.toObject(), policy, { type: d.type, reason: d.reason, items: d.items, exchangeFor: d.exchange_for }).catch((e) => {
      throw asApi(e);
    });
    const mr = R.mediaRules(policy.returns);
    const media = await mediaList(req.org, d.media_ids, policy, { requireVideo: mr.video_required, minPhotos: mr.min_photos });
    if (!policy.returns.photosAllowed && media.some((m) => m.kind === "image")) throw new ApiError(400, "photos_not_allowed", "Photos aren't accepted — send a video");
    const r = await RS.create({ org: req.org, order: o.toObject(), policy, source: "app", by: `app (${req.appKey.prefix})`, type: d.type, reason: d.reason, items: d.items, note: d.note, exchangeFor: d.exchange_for, media, createdByKey: req.appKey._id }).catch((e) => {
      throw asApi(e);
    });
    await M.markAttached(media.map((m) => m.id));
    await E.returnEvent(r, "return.requested");
    res.locals.changed = { return: r.number, order: o.name, type: d.type, reason: d.reason };
    res.status(201).json({ data: S.returnOut(r.toObject(), signLink) });
  })
);

router.get(
  "/returns",
  ah(async (req, res) => {
    const q = check(Joi.object({ phone: phoneJ, order: Joi.string().trim().max(60), status: Joi.string().valid("requested", "approved", "rejected", "pickup_booked", "picked_up", "closed", "cancelled"), stage: Joi.string().valid(...Object.keys(require("../utils/returns/engine").STAGES)), limit: Joi.number().integer().min(1).max(100).default(25) }), req.query);
    const f = { organization: req.org };
    if (q.phone) f.phoneNorm = normPhone(q.phone) || "-";
    if (q.order) f.order = (await findOrder(req.org, q.order))._id;
    if (q.status) f.status = q.status;
    if (q.stage) f.stage = q.stage;
    if (!q.phone && !q.order) throw new ApiError(400, "filter_required", "Filter by phone or order");
    const list = await AppReturn.find(f).sort({ createdAt: -1 }).limit(q.limit).lean();
    res.json({ data: list.map((r) => S.returnOut(r, signLink)) });
  })
);
async function findReturn(org, id) {
  if (!mongoose.isValidObjectId(id)) throw new ApiError(404, "return_not_found", "Request not found");
  const r = await AppReturn.findOne({ _id: id, organization: org });
  if (!r) throw new ApiError(404, "return_not_found", "Request not found");
  return r;
}
router.get(
  "/returns/:id",
  ah(async (req, res) => res.json({ data: S.returnOut((await findReturn(req.org, req.params.id)).toObject(), signLink) }))
);
// While it is waiting for staff: add a note or more photos / video.
router.patch(
  "/returns/:id",
  ah(async (req, res) => {
    const d = check(Joi.object({ phone: phoneJ.required(), note: Joi.string().trim().allow("").max(1000), exchange_for: Joi.string().trim().allow("").max(300), add_media_ids: Joi.array().items(Joi.string().hex().length(24)).max(20).default([]) }), req.body);
    const r = await findReturn(req.org, req.params.id);
    if (normPhone(d.phone) !== r.phoneNorm) throw new ApiError(403, "phone_mismatch", "This phone number doesn't match the request");
    if (r.status !== "requested") throw new ApiError(409, "not_editable", `The request is ${r.status} — it can't be changed now`);
    const policy = await R.policyOf(req.org);
    const add = await mediaList(req.org, d.add_media_ids, { ...policy, uploads: { ...policy.uploads, maxFilesPerRequest: Math.max(0, policy.uploads.maxFilesPerRequest - r.media.length) } });
    if (d.note !== undefined) r.note = d.note;
    if (d.exchange_for !== undefined) r.exchangeFor = d.exchange_for;
    r.media.push(...add);
    r.history.push({ status: r.status, at: new Date(), by: `app (${req.appKey.prefix})`, note: "updated by the customer" });
    await r.save();
    await M.markAttached(add.map((m) => m.id));
    res.locals.changed = { return: r.number, updated: Object.keys(d).filter((k) => k !== "phone") };
    res.json({ data: S.returnOut(r.toObject(), signLink) });
  })
);
router.post(
  "/returns/:id/cancel",
  returnsOn,
  ah(async (req, res) => {
    const d = check(Joi.object({ phone: phoneJ.required(), reason: Joi.string().trim().allow("").max(300).default("") }), req.body);
    const r = await findReturn(req.org, req.params.id);
    if (normPhone(d.phone) !== r.phoneNorm) throw new ApiError(403, "phone_mismatch", "This phone number doesn't match the request");
    if (!["requested", "approved"].includes(r.status) || !["requested", "accepted"].includes(require("../utils/returns/engine").stageOf(r))) throw new ApiError(409, "not_cancellable", `The request is ${r.status} — it can't be cancelled now`);
    await require("../utils/returns/service").move(r, "cancelled", { by: `app (${req.appKey.prefix})`, note: d.reason });
    res.locals.changed = { return: r.number, cancelled: true };
    res.json({ data: S.returnOut(r.toObject(), signLink) });
  })
);

/* ---------- ratings and photo reviews ---------- */
router.post(
  "/orders/:ref/reviews",
  ah(async (req, res) => {
    const d = check(
      Joi.object({
        phone: phoneJ.required(),
        delivery_rating: Joi.number().integer().min(1).max(5).required(),
        product_rating: Joi.number().integer().min(1).max(5),
        text: Joi.string().trim().allow("").max(2000).default(""),
        media_ids: Joi.array().items(Joi.string().hex().length(24)).max(10).default([]),
      }),
      req.body
    );
    const o = await findOrder(req.org, req.params.ref);
    samePhone(o, d.phone);
    const policy = await R.policyOf(req.org);
    if (!policy.reviews.enabled) throw new ApiError(409, "reviews_off", "Reviews are switched off");
    if (!["delivered", "return_created", "returned"].includes(o.status)) throw new ApiError(409, "not_delivered", "A review can be left once the order is delivered");
    if (await AppReview.exists({ order: o._id, status: { $ne: "rejected" } })) throw new ApiError(409, "already_reviewed", "This order already has a review");
    const media = await mediaList(req.org, d.media_ids, { ...policy, uploads: { ...policy.uploads, maxFilesPerRequest: policy.reviews.maxPhotos } });
    const v = await AppReview.create({ organization: req.org, order: o._id, orderName: o.name, shopifyId: o.shopifyId, phoneNorm: o.phoneNorm, customerName: o.customer?.name || "", skus: (o.lines || []).filter((l) => l.quantity > 0).map((l) => l.sku), deliveryRating: d.delivery_rating, productRating: d.product_rating, text: d.text, media, createdByKey: req.appKey._id });
    await M.markAttached(media.map((m) => m.id));
    await E.reviewEvent(v, "review.created");
    res.locals.changed = { review: String(v._id), order: o.name };
    res.status(201).json({ data: S.reviewOut(v.toObject(), signLink) });
  })
);
router.get(
  "/orders/:ref/reviews",
  ah(async (req, res) => {
    const o = await findOrder(req.org, req.params.ref);
    const list = await AppReview.find({ order: o._id }).sort({ createdAt: -1 }).lean();
    res.json({ data: list.map((v) => S.reviewOut(v, signLink)) });
  })
);
// Approved reviews for a product page (first names only).
router.get(
  "/reviews",
  ah(async (req, res) => {
    const q = check(Joi.object({ sku: Joi.string().trim().max(100), limit: Joi.number().integer().min(1).max(100).default(20) }), req.query);
    const list = await AppReview.find({ organization: req.org, status: "approved" }).sort({ createdAt: -1 }).limit(500).lean();
    const rows = (q.sku ? list.filter((v) => (v.skus || []).some((s) => String(s).toLowerCase() === q.sku.toLowerCase())) : list).slice(0, q.limit);
    res.json({ data: rows.map((v) => S.reviewOut(v, signLink, { publicView: true })) });
  })
);

/* ---------- marketing events and push devices (M1) ---------- */
const EV = require("../utils/marketing/eventStore");
const PUSH = require("../utils/marketing/push");
const idJ = Joi.string().trim().pattern(/^[A-Za-z0-9_\-:.]{8,100}$/).messages({ "string.pattern.base": "id: 8–100 letters, digits, - _ : ." });
const needPhone = (p) => {
  const full = normPhone(p);
  const n = /^\+91[6-9]\d{9}$/.test(full) ? full.slice(3) : "";
  if (!n) throw new ApiError(400, "invalid_phone", "phone: a 10-digit Indian mobile number (with or without +91)");
  return n;
};

// One thing a shopper did in the app. Rules: the same id twice → "duplicate" (first answer stands); older than
// 3 days → "too_old" (not stored); a second event of the same kind for the same phone within 48 h → "suppressed"
// (stored, never starts a message). Only "accepted" events can start journeys.
router.post(
  "/events",
  ah(async (req, res) => {
    const d = check(
      Joi.object({
        id: idJ.required(),
        kind: Joi.string().valid(...Object.keys(EV.APP_KINDS)).required(),
        // A (v8.3): phone, or the app install's device_id for an app user who hasn't given a phone yet
        phone: phoneJ,
        device_id: Joi.string().trim().max(200),
        email: Joi.string().trim().email({ tlds: { allow: false } }).allow("").max(200),
        name: Joi.string().trim().allow("").max(120),
        occurred_at: Joi.date().iso().required(),
        consent: Joi.object({ whatsapp: Joi.boolean(), email: Joi.boolean(), sms: Joi.boolean() }),
        data: Joi.object({
          value: Joi.number().min(0).max(10000000),
          currency: Joi.string().trim().uppercase().length(3),
          cart_id: Joi.string().trim().max(200),
          url: Joi.string().trim().uri({ scheme: ["https"] }).max(1000),
          items: Joi.array().items(Joi.object({ sku: Joi.string().trim().allow("").max(100), product_id: Joi.alternatives(Joi.string().max(60), Joi.number()), variant_id: Joi.alternatives(Joi.string().max(60), Joi.number()), title: Joi.string().trim().allow("").max(300), quantity: Joi.number().integer().min(1).max(1000), price: Joi.number().min(0).max(10000000), image: Joi.string().trim().uri({ scheme: ["https"] }).max(1000) })).max(50),
          product: Joi.object({ handle: Joi.string().trim().max(255), sku: Joi.string().trim().allow("").max(100), product_id: Joi.alternatives(Joi.string().max(60), Joi.number()), variant_id: Joi.alternatives(Joi.string().max(60), Joi.number()), title: Joi.string().trim().allow("").max(300), url: Joi.string().trim().uri({ scheme: ["https"] }).max(1000) }),
          // payment_failed
          order_number: Joi.string().trim().max(60),
          payment_method: Joi.string().trim().max(40),
          // push_opened: the push's data (push_id from OrdexaGo's pushes), its kind, journey / campaign
          push_id: Joi.string().trim().max(60),
          kind: Joi.string().trim().max(60),
          journey_id: Joi.string().trim().max(60),
          campaign_id: Joi.string().trim().max(60),
        }).default({}),
      }),
      req.body
    );
    if (d.phone || !d.device_id) needPhone(d.phone);
    if (d.consent && !d.phone) throw new ApiError(400, "invalid_request", "consent needs a phone");
    if (new Date(d.occurred_at).getTime() > Date.now() + 10 * 60000) throw new ApiError(400, "invalid_request", "occurred_at is in the future");
    if (d.consent && d.kind !== "signed_up") throw new ApiError(400, "invalid_request", "consent is only read with kind signed_up");
    const r = await EV.fromApp(req.org, d);
    const ev = r.event;
    res.locals.changed = { event: d.kind, status: r.status };
    res.status(r.status === "accepted" ? 201 : 200).json({
      data: {
        id: d.id,
        event_id: ev ? String(ev._id) : null,
        kind: d.kind,
        status: r.status,
        reason: { duplicate: "This id was already received", too_old: "Happened more than 3 days ago — not stored", suppressed: "Another event of this kind for this phone in the last 48 hours — stored, won't start messages" }[r.status] || null,
        received_at: ev ? S.iso(ev.createdAt) : null,
      },
    });
  })
);

const deviceOut = (d) => ({ id: String(d._id), phone: normPhone(d.phone) || null, platform: d.platform || null, device_id: d.deviceId || null, app_version: d.appVersion || null, language: d.language || null, active: !!d.active, off_reason: d.offReason || null, last_seen_at: S.iso(d.lastSeenAt), last_sent_at: S.iso(d.lastSentAt), created_at: S.iso(d.createdAt) });
// Register an Expo push token for the signed-in app user's phone (also used to switch it off: enabled false).
router.post(
  "/push-devices",
  ah(async (req, res) => {
    const d = check(
      Joi.object({
        phone: phoneJ, // A (v8.3): may be left out when device_id is sent (app user with no phone yet)
        token: Joi.string().trim().max(250).required(),
        platform: Joi.string().valid("ios", "android").required(),
        device_id: Joi.string().trim().allow("").max(200),
        app_version: Joi.string().trim().allow("").max(40),
        language: Joi.string().valid("en", "hi"),
        enabled: Joi.boolean().default(true),
      }),
      req.body
    );
    if (d.phone || !d.device_id) needPhone(d.phone);
    if (!PUSH.isExpoToken(d.token)) throw new ApiError(400, "invalid_push_token", "token: an Expo push token, ExponentPushToken[…]");
    const r = await PUSH.register(req.org, d, req.appKey._id);
    res.locals.changed = { pushDevice: String(r.device._id), active: r.device.active, created: r.created };
    res.status(r.created ? 201 : 200).json({ data: { ...deviceOut(r.device), moved_from_other_phone: !!r.moved } });
  })
);
router.get(
  "/push-devices",
  ah(async (req, res) => {
    const q = check(Joi.object({ phone: phoneJ, device_id: Joi.string().trim().max(200) }).or("phone", "device_id"), req.query);
    const find = q.phone ? { phone: needPhone(q.phone) } : { deviceId: q.device_id };
    const list = await require("../models/PushDevice").find({ organization: req.org, ...find }, { token: 0 }).sort({ createdAt: -1 }).limit(50).lean();
    res.json({ data: list.map(deviceOut) });
  })
);

/* ---------- webhooks ---------- */
const hookOut = (h) => ({ id: String(h._id), url: h.url, events: h.events, active: h.active, failures: h.failures || 0, last_ok_at: S.iso(h.lastOkAt), last_error: h.lastError || null, created_at: S.iso(h.createdAt) });
router.get("/webhooks/events", (req, res) => res.json({ data: W.EVENTS.filter((e) => e !== "ping") }));
router.get(
  "/webhooks",
  ah(async (req, res) => res.json({ data: (await AppWebhook.find({ organization: req.org }).sort({ createdAt: -1 }).lean()).map(hookOut) }))
);
router.post(
  "/webhooks",
  ah(async (req, res) => {
    const d = check(Joi.object({ url: Joi.string().trim().max(500).required(), events: Joi.array().items(Joi.string().valid(...W.EVENTS.filter((e) => e !== "ping"), "*")).min(1).max(40).required() }), req.body);
    const url = await W.checkUrl(d.url).catch((e) => {
      throw new ApiError(e.status || 400, e.code || "invalid_url", e.message);
    });
    if ((await AppWebhook.countDocuments({ organization: req.org, active: true })) >= 10) throw new ApiError(409, "too_many_webhooks", "Up to 10 active webhooks");
    const secret = `whsec_${require("crypto").randomBytes(32).toString("base64url")}`;
    const h = await AppWebhook.create({ organization: req.org, key: req.appKey._id, url, events: [...new Set(d.events)], secret: secrets.encrypt(secret) });
    res.locals.changed = { webhook: String(h._id), events: h.events.length };
    res.status(201).json({ data: { ...hookOut(h), secret, secret_note: "Shown once. Use it to verify X-OrdexaGo-Signature." } });
  })
);
// No permanent delete: switched off (kept with its delivery log).
router.delete(
  "/webhooks/:id",
  ah(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, "not_found", "Webhook not found");
    const h = await AppWebhook.findOneAndUpdate({ _id: req.params.id, organization: req.org }, { $set: { active: false, disabledAt: new Date(), disabledBy: `api (${req.appKey.prefix})` } }, { returnDocument: "after" });
    if (!h) throw new ApiError(404, "not_found", "Webhook not found");
    res.locals.changed = { webhook: String(h._id), disabled: true };
    res.json({ data: hookOut(h) });
  })
);
router.post(
  "/webhooks/:id/test",
  ah(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, "not_found", "Webhook not found");
    const h = await AppWebhook.findOne({ _id: req.params.id, organization: req.org, active: true });
    if (!h) throw new ApiError(404, "not_found", "Webhook not found or switched off");
    const eventId = `evt_${require("crypto").randomBytes(12).toString("hex")}`;
    const d = await AppWebhookDelivery.create({ organization: req.org, webhook: h._id, eventId, event: "ping", payload: { id: eventId, event: "ping", created_at: new Date().toISOString(), data: { message: "Test delivery from OrdexaGo" } } });
    await W.deliver(d);
    const after = await AppWebhookDelivery.findById(d._id).lean();
    res.json({ data: { delivery_id: String(d._id), state: after.state, http_status: after.lastStatus || null, error: after.lastError || null } });
  })
);
router.get(
  "/webhooks/:id/deliveries",
  ah(async (req, res) => {
    if (!mongoose.isValidObjectId(req.params.id)) throw new ApiError(404, "not_found", "Webhook not found");
    const h = await AppWebhook.findOne({ _id: req.params.id, organization: req.org }).lean();
    if (!h) throw new ApiError(404, "not_found", "Webhook not found");
    const list = await AppWebhookDelivery.find({ webhook: h._id }).sort({ at: -1 }).limit(50).lean();
    res.json({ data: list.map((x) => ({ id: String(x._id), event_id: x.eventId, event: x.event, state: x.state, attempts: x.attempts, http_status: x.lastStatus || null, error: x.lastError || null, at: S.iso(x.at), next_attempt_at: x.state === "pending" ? S.iso(x.nextAt) : null })) });
  })
);

/* ---------- test copy only: make orders and move them along ---------- */
if (sandbox.on) {
  router.get("/sandbox/webhook-echo", (req, res) => res.json({ data: echoes }));
  router.use("/sandbox", require("./integrationSandbox"));
}

router.use((req, res) => res.status(404).json({ error: { code: "not_found", message: `No such endpoint: ${req.method} ${req.originalUrl.split("?")[0]}` } }));
router.use(C.errorHandler);

module.exports = router;
module.exports.findOrder = findOrder;
