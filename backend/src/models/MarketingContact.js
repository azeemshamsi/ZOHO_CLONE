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
  },
  { timestamps: true }
);
marketingContactSchema.index({ organization: 1, phone: 1 }, { unique: true });
marketingContactSchema.index({ organization: 1, lastOrderAt: -1 });

module.exports = mongoose.model("MarketingContact", marketingContactSchema);
