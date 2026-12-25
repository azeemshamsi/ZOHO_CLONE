const mongoose = require("mongoose");
const { ObjectId, Mixed } = mongoose.Schema.Types;

/**
 * Customer-app integration API (/api/integration/v1).
 * - AppKey: an API key — only its SHA-256 hash is stored; `prefix` is shown so admins can tell keys apart.
 * - AppIdem: Idempotency-Key results (24 h) so a retried write never runs twice.
 * - AppWebhook / AppWebhookDelivery: the app's webhook URLs (secret kept encrypted) and each delivery.
 * - AppPolicy: returns / cancel / upload rules, every one an admin setting.
 * - AppReturn: a return / replacement / exchange request from the app (staff approve or reject).
 * - AppReview: a delivery rating and photo review (staff approve or reject).
 * - AppCancel: an order cancelled from the app (prepaid ones flagged for staff to refund).
 */
const AppKey = mongoose.model(
  "AppKey",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      name: { type: String, required: true, trim: true },
      env: { type: String, enum: ["test", "live"], required: true },
      prefix: { type: String, required: true }, // e.g. oxk_test_AbC1 (first characters only)
      hash: { type: String, required: true, unique: true },
      scopes: { type: [String], default: ["read", "write"] },
      active: { type: Boolean, default: true },
      createdBy: { type: ObjectId, ref: "User" },
      createdByName: { type: String, default: "" },
      revokedAt: Date,
      revokedByName: { type: String, default: "" },
      replacedBy: { type: ObjectId, ref: "AppKey" },
      lastUsedAt: Date,
      lastIp: { type: String, default: "" },
    },
    { timestamps: true }
  )
);

const idemSchema = new mongoose.Schema({
  key: { type: ObjectId, ref: "AppKey", required: true },
  idem: { type: String, required: true },
  route: { type: String, required: true },
  bodyHash: { type: String, required: true },
  state: { type: String, enum: ["running", "done"], default: "running" },
  status: Number,
  response: Mixed,
  at: { type: Date, default: Date.now },
});
idemSchema.index({ key: 1, idem: 1 }, { unique: true });
const AppIdem = mongoose.model("AppIdem", idemSchema);

const AppWebhook = mongoose.model(
  "AppWebhook",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      key: { type: ObjectId, ref: "AppKey" }, // registered with this key
      url: { type: String, required: true },
      events: { type: [String], default: [] },
      secret: { type: String, required: true }, // encrypted (utils/secrets)
      active: { type: Boolean, default: true },
      disabledAt: Date,
      disabledBy: { type: String, default: "" },
      failures: { type: Number, default: 0 },
      lastOkAt: Date,
      lastError: { type: String, default: "" },
    },
    { timestamps: true }
  )
);

const deliverySchema = new mongoose.Schema({
  organization: { type: ObjectId, ref: "Organization", required: true },
  webhook: { type: ObjectId, ref: "AppWebhook", required: true },
  eventId: { type: String, required: true },
  event: { type: String, required: true },
  payload: Mixed,
  state: { type: String, enum: ["pending", "ok", "failed"], default: "pending" },
  attempts: { type: Number, default: 0 },
  nextAt: { type: Date, default: Date.now },
  lastStatus: Number,
  lastError: { type: String, default: "" },
  at: { type: Date, default: Date.now },
});
deliverySchema.index({ state: 1, nextAt: 1 });
deliverySchema.index({ webhook: 1, at: -1 });
const AppWebhookDelivery = mongoose.model("AppWebhookDelivery", deliverySchema);

const AppPolicy = mongoose.model(
  "AppPolicy",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, unique: true },
      returns: {
        windowDays: { type: Number, default: 7 }, // request within this many days of delivery (0 = no limit)
        // Owner (22 Dec): scanning the parcel back in closes the return like today — every unit back in stock and the
        // credit note at once (an automatic all-good quality check). Off = the scan only receives; staff do the QC.
        scanCloses: { type: Boolean, default: true },
        saleNoReturn: { type: Boolean, default: true }, // sale / discounted products: no change-of-mind return
        saleTags: { type: [String], default: ["sale"] }, // product tags that mark a sale product (also any discount)
        nonReturnableTags: { type: [String], default: ["custom-made", "non-returnable", "customised", "made-to-order"] },
        changeOfMindReasons: { type: [String], default: ["size_colour_exchange", "other"] }, // not allowed on sale / non-returnable
        reasons: {
          type: [{ _id: false, code: String, label: String }],
          default: [
            { code: "damaged_in_transit", label: "Damaged in transit" },
            { code: "defective", label: "Defective" },
            { code: "wrong_product", label: "Wrong product" },
            { code: "size_colour_exchange", label: "Size / colour exchange" },
            { code: "other", label: "Other" },
          ],
        },
        // India (4 Dec 2026): photos only. Videos are a setting, off; when off, video uploads are refused.
        photoRequired: { type: Boolean, default: true },
        minPhotos: { type: Number, default: 1 },
        videoAllowed: { type: Boolean, default: false },
        videoRequired: { type: Boolean, default: false }, // only counts while videos are allowed
        photosAllowed: { type: Boolean, default: true },
        refundDefault: { type: String, default: "store_credit" },
        bankDeductionPct: { type: Number, default: 5 },
        // R2: how a replacement parcel is booked. "challan" = a zero-value delivery challan (India's choice, accountant
        // to confirm); "none" = nothing booked. Switchable so the accountant's answer is a setting, not a code change.
        replacementPosting: { type: String, enum: ["challan", "none"], default: "challan" },
        policyText: { type: String, default: "" },
        // Per-reason settings (R1). A reason without an entry uses the defaults above.
        reasonPolicies: {
          type: [
            {
              _id: false,
              code: String,
              helpText: { type: String, default: "" }, // shown to the customer
              internalNote: { type: String, default: "" }, // staff only
              windowDays: { type: Number, default: null }, // null = the policy's window
              types: { type: [String], default: ["return", "replacement", "exchange"] },
              refundMethods: { type: [String], default: ["store_credit", "bank"] },
              refundShipping: { type: Boolean, default: false }, // refund the shipping when the whole order comes back
              fee: { kind: { type: String, default: "none" }, value: { type: Number, default: 0 }, tiers: { type: [{ _id: false, from: Number, value: Number }], default: [] } },
              storeCreditBonusPct: { type: Number, default: 0 },
              autoApprove: { type: Boolean, default: false }, // built, off
              active: { type: Boolean, default: true },
              sort: { type: Number, default: 0 },
            },
          ],
          default: [],
        },
        // Product rules (R1): first match by product (SKU) → tag → collection → default.
        //   action "normal" (reasons allowed below), "replacement_only" (damage / defect / wrong only), "exclude".
        rules: {
          type: [
            {
              name: String,
              active: { type: Boolean, default: true },
              match: { kind: { type: String, default: "tag" }, values: { type: [String], default: [] } }, // sku | tag | collection | default
              action: { type: String, default: "normal" },
              reasons: { type: [String], default: [] }, // empty = all active reasons
              windowDays: { type: Number, default: null },
              message: { type: String, default: "" }, // shown to the customer when excluded / limited
              sort: { type: Number, default: 0 },
            },
          ],
          default: undefined, // unset = built from saleTags / nonReturnableTags (as before)
        },
      },
      cancel: {
        windowMinutes: { type: Number, default: 60 },
        beforeBookingOnly: { type: Boolean, default: true },
        saleNoCancel: { type: Boolean, default: true },
      },
      uploads: {
        imageMaxMb: { type: Number, default: 10 },
        videoMaxMb: { type: Number, default: 300 },
        maxFilesPerRequest: { type: Number, default: 6 },
      },
      reviews: { enabled: { type: Boolean, default: true }, maxPhotos: { type: Number, default: 5 } },
      delivery: { minDays: { type: Number, default: 5 }, maxDays: { type: Number, default: 10 } },
      // R6: the website return portal (ordexago.com/r/<slug>): customers sign in with the order number + the order's
      // phone or email and a one-time code (WhatsApp authentication template, else email). Off until the owner turns it on;
      // it also needs the "New returns process" switch.
      portal: {
        enabled: { type: Boolean, default: false },
        slug: { type: String, default: "" },
        waTemplate: { type: String, default: "" }, // approved WhatsApp authentication template (body {{1}} = code)
        waLanguage: { type: String, default: "en" },
        emailCodes: { type: Boolean, default: true },
        title: { type: String, default: "" },
        logoUrl: { type: String, default: "" }, // https link to the store logo (top of the portal)
        color: { type: String, default: "" }, // buttons and headings; empty = deep brown #3a2c2f
        siteUrl: { type: String, default: "" }, // "Back to shop" link
      },
      // The owner's switches (utils/integration/switches.js). Not set = off on live, on on the test copy.
      switches: {
        api: Boolean,
        orderChanges: Boolean,
        newReturns: Boolean,
        eventMarketing: Boolean,
        storeCredit: Boolean,
        orderPush: Boolean,
        marketReturns: Boolean,
        changedAt: Date,
        changedBy: String,
      },
    },
    { timestamps: true }
  )
);

const historyItem = { _id: false, status: String, stage: String, at: Date, by: String, note: String };
const media = { _id: false, id: String, kind: String, type: { type: String }, size: Number, name: String }; // "type" spelled out: a bare `type` key would mean the whole object is a String

// R6: a sign-in to the website return portal. The code and the browser's token are stored only as hashes.
const ReturnPortalSession = mongoose.model(
  "ReturnPortalSession",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      order: { type: ObjectId, ref: "ShopifyOrder" }, // empty when the details didn't match (same answer either way)
      via: { type: String, default: "" }, // whatsapp | email | "" (nothing sent)
      note: { type: String, default: "" }, // for staff: why a way wasn't used / why nothing was sent
      orderRef: { type: String, default: "" }, // what was typed, when no order matched
      codeHash: { type: String, default: "" },
      attempts: { type: Number, default: 0 },
      expiresAt: { type: Date, required: true }, // the code
      tokenHash: { type: String, index: true },
      verifiedAt: Date,
      until: Date, // the signed-in browser
      ip: String,
    },
    { timestamps: true }
  )
);

const AppReturn = mongoose.model(
  "AppReturn",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      number: { type: String, required: true }, // RR-0001
      // A marketplace return (source "marketplace") has no OrdexaGo order: market says which one it is.
      order: { type: ObjectId, ref: "ShopifyOrder", required: function () { return this.source !== "marketplace"; }, index: true },
      orderName: String,
      shopifyId: String,
      // { source: amazon|flipkart|pepperfry|urbanladder|other, label, orderId, code (AWB scanned), stockOrg,
      //   lines: [{ id (MarketStockLine), item, sku, name, quantity, stockBack (stock was already back before QC) }] }
      market: { type: mongoose.Schema.Types.Mixed, default: undefined },
      phoneNorm: { type: String, default: "" },
      type: { type: String, enum: ["return", "replacement", "exchange", "refund_only"], required: true },
      reason: { type: String, required: true },
      items: { type: [{ _id: false, lineId: String, sku: String, title: String, quantity: Number, unitPrice: Number, value: Number }], default: [] },
      note: { type: String, default: "" },
      exchangeFor: { type: String, default: "" }, // what they want instead (size / colour / SKU)
      media: { type: [media], default: [] },
      status: { type: String, enum: ["requested", "approved", "rejected", "pickup_booked", "picked_up", "closed", "cancelled"], default: "requested" },
      // R1: the detailed stage (status above stays as the app API knows it; it follows the stage).
      stage: { type: String, default: "requested", index: true },
      source: { type: String, default: "app" }, // app | staff | order (Store → Returns) | portal | shopify | rto | import
      rule: { name: String, action: String }, // product rule that applied
      money: {
        itemsValue: Number, // what the customer paid for these items (discounts spread over lines)
        shipping: Number, // refunded shipping
        fee: Number, // restocking fee
        charges: Number, // other charges staff entered
        bonus: Number, // store-credit bonus
        bankDeduction: Number,
        refund: Number,
        method: String,
      },
      exception: { by: String, at: Date, note: String }, // staff allowed it outside the rules (e.g. after the window)
      imported: { from: String, ref: String, at: Date }, // e.g. finished in Opswarex: blocks asking again
      decision: {
        by: String,
        at: Date,
        note: String,
        refundMethod: { type: String, enum: ["store_credit", "bank", "none", ""], default: "" },
        refundAmount: Number,
        deductionPct: Number,
        refundIssued: { type: Boolean, default: false }, // staff issued it in Shopify / Cashfree
        refundRef: String,
      },
      // The courier pickup (R3): { courier, awb, trackingUrl, account, carrier, labelUrl, refs, reference, weight,
      // returnTo, returnToName, bookedAt, by, trackStatus, trackText, trackedAt, events }. Older records: courier/awb/trackingUrl.
      pickup: { type: mongoose.Schema.Types.Mixed, default: undefined },
      pickups: { type: [mongoose.Schema.Types.Mixed], default: undefined }, // cancelled pickups, kept
      history: { type: [historyItem], default: [] },
      createdByKey: { type: ObjectId, ref: "AppKey" },
      // R2: the replacement parcel sent for this return (a Shopify order at 100 % discount, tag "replacement").
      replacementOrder: { order: { type: ObjectId, ref: "ShopifyOrder" }, name: String, label: String, at: Date, by: String, challan: { type: ObjectId, ref: "AppChallan" } },
      // R4: the inwarding sheet it was checked in on, and the quality check per line
      // qc: { state: draft | processing | done | error, lines: [{ lineId, sku, title, expected, good, damaged, missing, rack, note, photos }],
      //       by, at, startedAt, doneAt, message, results: { stock, putAway, claim, creditNote, warnings } }
      inward: { sheet: { type: ObjectId, ref: "AppInward" }, number: String, at: Date, by: String },
      qc: { type: mongoose.Schema.Types.Mixed, default: undefined },
      // R5: the matching Shopify return ({ returnId, status, at, error, pending }) and, for a return that came from
      // Shopify while another return of the order was open, that return's number (staff decide).
      shopify: { type: mongoose.Schema.Types.Mixed, default: undefined },
      duplicateOf: { type: String, default: "" },
      // "Refund instead" (REPORT_R3 §5): the replacement return converted into a linked refund return
      converted: { type: mongoose.Schema.Types.Mixed, default: undefined }, // { state, to, number, at, by, note }
      convertedFrom: { return: { type: ObjectId, ref: "AppReturn" }, number: String },
      // the refund return waits for: kind "cancel" (replacement cancelled in Shopify) or "qc" (replacement received through QC)
      waitsFor: { type: mongoose.Schema.Types.Mixed, default: undefined },
      // the credit note this return made on its own: { id, number, org, lines: [{ sku, quantity }], at }
      credit: { type: mongoose.Schema.Types.Mixed, default: undefined },
    },
    { timestamps: true }
  )
);

// R4: an inwarding sheet (RIM-0001) — the returned parcels checked in at the warehouse in one sitting.
const AppInward = mongoose.model(
  "AppInward",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      number: { type: String, required: true },
      status: { type: String, enum: ["open", "closed"], default: "open" },
      entries: { type: [{ _id: false, return: { type: ObjectId, ref: "AppReturn" }, number: String, orderName: String, awb: String, at: Date, by: String }], default: [] },
      createdBy: String,
      closedAt: Date,
      closedBy: String,
    },
    { timestamps: true }
  )
);

// R4: a missing-stock claim (CLM-00001) — items the quality check found missing from a returned parcel.
const AppClaim = mongoose.model(
  "AppClaim",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      number: { type: String, required: true },
      return: { type: ObjectId, ref: "AppReturn" },
      returnNumber: String,
      order: { type: ObjectId, ref: "ShopifyOrder" },
      orderName: String,
      courier: { type: String, default: "" },
      awb: { type: String, default: "" },
      lines: { type: [{ _id: false, sku: String, title: String, quantity: Number, value: Number, kind: String }], default: [] }, // kind: missing | damaged
      amount: { type: Number, default: 0 },
      photos: { type: [String], default: [] }, // QC photos (media ids) for the claim
      status: { type: String, enum: ["open", "filed", "settled", "rejected"], default: "open" },
      ref: { type: String, default: "" }, // the courier's claim / ticket number
      settledAmount: { type: Number, default: 0 },
      note: { type: String, default: "" },
      history: { type: [historyItem], default: [] },
    },
    { timestamps: true }
  )
);

const AppReview = mongoose.model(
  "AppReview",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      order: { type: ObjectId, ref: "ShopifyOrder", required: true, index: true },
      orderName: String,
      shopifyId: String,
      phoneNorm: String,
      customerName: String,
      skus: { type: [String], default: [] },
      deliveryRating: { type: Number, min: 1, max: 5 },
      productRating: { type: Number, min: 1, max: 5 },
      text: { type: String, default: "" },
      media: { type: [media], default: [] },
      status: { type: String, enum: ["pending", "approved", "rejected"], default: "pending" },
      decision: { by: String, at: Date, note: String },
      createdByKey: { type: ObjectId, ref: "AppKey" },
    },
    { timestamps: true }
  )
);

const AppCancel = mongoose.model(
  "AppCancel",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      order: { type: ObjectId, ref: "ShopifyOrder", required: true },
      orderName: String,
      shopifyId: String,
      phoneNorm: String,
      reason: { type: String, default: "" },
      paymentMode: String,
      paidAmount: Number,
      refundNeeded: { type: Boolean, default: false },
      refundDone: { type: Boolean, default: false },
      refundBy: String,
      refundAt: Date,
      refundRef: String,
      shopify: { done: Boolean, note: String },
      createdByKey: { type: ObjectId, ref: "AppKey" },
    },
    { timestamps: true }
  )
);

// Photos / videos from the app. The bytes are files on the server's disk (MEDIA_DIR), never in the database;
// this record says whose they are. Uploads arrive in one request or in resumable chunks (state "uploading").
const AppMedia = mongoose.model(
  "AppMedia",
  new mongoose.Schema(
    {
      organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", index: true },
      key: { type: mongoose.Schema.Types.ObjectId },
      state: { type: String, enum: ["uploading", "ready", "expired"], default: "uploading", index: true },
      kind: String,
      type: { type: String },
      ext: String,
      size: { type: Number, default: 0 }, // final size (declared for a resumable upload)
      received: { type: Number, default: 0 },
      sha256: String,
      file: String, // path below MEDIA_DIR
      attached: { type: Boolean, default: false },
      expiresAt: Date, // unfinished resumable uploads
    },
    { timestamps: true }
  )
);

// R2: zero-value delivery challan for a replacement parcel (goods out, no sale, no money). No ledger entry: the
// value is nil. Cancelled, never deleted.
const AppChallan = mongoose.model(
  "AppChallan",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      number: { type: String, required: true }, // DC-00001
      date: { type: Date, default: Date.now },
      purpose: { type: String, default: "replacement" },
      order: { type: ObjectId, ref: "ShopifyOrder" }, // the replacement order
      orderName: String,
      originalOrder: { type: ObjectId, ref: "ShopifyOrder" },
      originalName: String,
      return: { type: ObjectId, ref: "AppReturn" },
      returnNumber: String,
      customer: { name: String, phone: String, address: String },
      lines: { type: [{ _id: false, sku: String, title: String, quantity: Number, value: { type: Number, default: 0 } }], default: [] },
      total: { type: Number, default: 0 },
      status: { type: String, enum: ["open", "cancelled"], default: "open" },
      by: String,
    },
    { timestamps: true }
  )
);

module.exports = {
  ReturnPortalSession, AppKey, AppIdem, AppWebhook, AppWebhookDelivery, AppPolicy, AppReturn, AppReview, AppCancel, AppMedia, AppChallan, AppInward, AppClaim };
