const mongoose = require("mongoose");

/**
 * The event store: everything a shopper did or that happened to their order, in one place, for journeys (M2),
 * segments and the contact timeline. Written by utils/marketing/eventStore.js from the order change bus, abandoned
 * carts, returns and the customer app (POST /api/integration/v1/events). Never edited or deleted.
 *   state: accepted (counts for journeys) · suppressed (kept only so a repeat is recognised; `reason` says why)
 *   uniqueId: the sender's id (app event id, "order:<id>:<kind>", cart id…) — the same id is stored once.
 */
const marketingEventSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    kind: { type: String, required: true }, // order_placed, order_shipped, cart_abandoned, signed_up …
    source: { type: String, default: "" }, // shopify, courier, staff, app, cashfree, returns
    uniqueId: { type: String, required: true },
    phone: { type: String, default: "" }, // last 10 digits
    deviceId: { type: String, default: "" }, // the app install (app users with no phone yet); the phone is filled in later
    email: { type: String, default: "" },
    name: { type: String, default: "" },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "ShopifyOrder" },
    orderName: { type: String, default: "" },
    value: Number,
    props: { type: mongoose.Schema.Types.Mixed, default: {} }, // flat details (no arrays inside arrays)
    at: { type: Date, required: true }, // when it happened
    state: { type: String, default: "accepted" },
    reason: { type: String, default: "" },
  },
  { timestamps: true }
);
marketingEventSchema.index({ organization: 1, uniqueId: 1 }, { unique: true });
marketingEventSchema.index({ organization: 1, phone: 1, at: -1 });
marketingEventSchema.index({ organization: 1, deviceId: 1, at: -1 });
marketingEventSchema.index({ organization: 1, kind: 1, at: -1 });
marketingEventSchema.index({ organization: 1, at: -1 });

module.exports = mongoose.model("MarketingEvent", marketingEventSchema);
// Events older than 3 years (owner, 19 Dec 2026): moved here once a day. They no longer start messages or show on the
// timeline, but can still be looked up (Marketing → events, "archived"). Consent history is never moved.
module.exports.Archive = mongoose.model("MarketingEventArchive", marketingEventSchema.clone(), "marketingevents_archive");
