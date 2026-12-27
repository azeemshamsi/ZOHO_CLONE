const mongoose = require("mongoose");

/**
 * A buyer by phone number, per store company: first / last order and how many. Built once from all store orders,
 * then kept current from new orders (utils/marketing/journeys.js). Tells "first order" (welcome journey) and
 * "ordered again" (stops winback) without reading every order.
 */
const marketingContactSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    phone: { type: String, required: true }, // last 10 digits
    name: { type: String, default: "" },
    email: { type: String, default: "" },
    firstOrderAt: Date,
    lastOrderAt: Date,
    lastOrder: { type: mongoose.Schema.Types.ObjectId, ref: "ShopifyOrder" },
    orders: { type: Number, default: 0 },
    // M1: one contact per shopper, from every source (orders, Shopify customers, checkouts, the app, staff).
    sources: { type: [String], default: undefined }, // order, shopify_customer, checkout, app, staff, import
    shopifyCustomerId: { type: String, default: "" },
    appSignedUpAt: Date,
    lastEventAt: Date,
    // Latest consent per channel (history in ConsentLog): { whatsapp: { state, source, at }, email, sms, push }
    consent: { type: mongoose.Schema.Types.Mixed, default: {} },
    pushDevices: { type: Number, default: 0 }, // active app devices
    // E (app team, 27 Dec 2026): the app on this person's phone, for segments, journey checks and broadcasts
    app: {
      installed: Boolean, // a device registered and not reported gone by Expo
      pushOn: Boolean, // at least one device can receive push
      lastOpenAt: Date, // latest app registration or app event
      version: String,
      language: String, // en | hi
    },
    cartSource: { type: String, default: "" }, // latest abandoned cart / checkout: app | website
  },
  { timestamps: true }
);
marketingContactSchema.index({ organization: 1, phone: 1 }, { unique: true });
marketingContactSchema.index({ organization: 1, lastOrderAt: -1 });
marketingContactSchema.index({ organization: 1, email: 1 });

module.exports = mongoose.model("MarketingContact", marketingContactSchema);
