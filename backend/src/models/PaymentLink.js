const mongoose = require("mongoose");

/**
 * A Cashfree payment link made from an Inbox chat or by an admin in Sales → Payment links (utils/marketing/payLinks.js).
 * status follows Cashfree: ACTIVE · PARTIALLY_PAID · PAID · EXPIRED · CANCELLED.
 */
const schema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation" },
    linkId: { type: String, required: true }, // ours, sent to Cashfree as link_id
    cfLinkId: { type: String, default: "" },
    url: { type: String, default: "" },
    shortUrl: { type: String, default: "" }, // e.g. https://woodentwist.com/pay/k3x9q2 (a Shopify redirect to url)
    amount: { type: Number, required: true },
    purpose: { type: String, default: "" },
    phone: { type: String, default: "" },
    name: { type: String, default: "" },
    email: { type: String, default: "" },
    source: { type: String, default: "" }, // "" = Inbox chat · "admin" = Sales → Payment links
    sent: [{ via: String, to: String, at: Date, by: String }], // email / whatsapp / copied
    status: { type: String, default: "ACTIVE" },
    paidAmount: { type: Number, default: 0 },
    paidAt: Date,
    transactionId: { type: String, default: "" },
    expiresAt: Date,
    notifiedPaid: { type: Boolean, default: false },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true }
);
schema.index({ organization: 1, linkId: 1 }, { unique: true });
schema.index({ organization: 1, conversation: 1, createdAt: -1 });

module.exports = mongoose.model("PaymentLink", schema);
