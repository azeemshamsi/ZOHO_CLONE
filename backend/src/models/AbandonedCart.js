const mongoose = require("mongoose");

/**
 * A checkout the buyer left (Cashfree One Click Checkout "ABANDONED_CHECKOUT" webhook), and the WhatsApp
 * reminders OrdexaGo sent for it (utils/marketing/abandoned.js). Kept on the store's company.
 *   state: waiting (reminders due) · recovered (the buyer ordered) · stopped (newer cart, opted out, no phone,
 *          too old) · done (every reminder sent)
 */
const abandonedCartSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    source: { type: String, default: "cashfree" },
    cartId: { type: String, required: true },
    cartToken: { type: String, default: "" },
    at: { type: Date, required: true }, // when Cashfree marked it abandoned
    phone: { type: String, default: "" }, // last 10 digits
    name: { type: String, default: "" },
    email: { type: String, default: "" },
    city: { type: String, default: "" },
    items: { type: mongoose.Schema.Types.Mixed, default: [] }, // [{ name, sku, variantId, quantity, price, image }]
    total: { type: Number, default: 0 },
    discount: { type: Number, default: 0 },
    coupon: { type: String, default: "" },
    url: { type: String, default: "" }, // resume-checkout link
    utm: { type: mongoose.Schema.Types.Mixed },
    state: { type: String, default: "waiting" },
    reason: { type: String, default: "" }, // why it stopped
    sent: { type: mongoose.Schema.Types.Mixed, default: [] }, // [{ step, at, template, status, error, externalId }]
    recoveredOrder: { type: String, default: "" },
    recoveredAt: Date,
    recoveredTotal: Number,
  },
  { timestamps: true }
);
abandonedCartSchema.index({ organization: 1, cartId: 1 }, { unique: true });
abandonedCartSchema.index({ organization: 1, state: 1, at: -1 });
abandonedCartSchema.index({ organization: 1, at: -1 });

module.exports = mongoose.model("AbandonedCart", abandonedCartSchema);
