const mongoose = require("mongoose");

/**
 * Per-channel marketing consent, one row per change (never edited or deleted): who said yes or no, on which
 * channel, where it came from and when. The latest row per channel + address is copied onto the contact
 * (MarketingContact.consent) and, for WhatsApp and email, kept in step with the opt-out list (OptOut), which every
 * send already checks.
 *   channel: whatsapp | email | sms | push
 *   state:   granted | revoked | bounced | complained
 *   source:  stop_keyword, start_keyword, unsubscribe_link, staff, app, shopify, brevo, expo, import …
 */
const consentLogSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    channel: { type: String, enum: ["whatsapp", "email", "sms", "push"], required: true },
    value: { type: String, required: true }, // last 10 digits (whatsapp / sms / push) or lower-case email
    state: { type: String, enum: ["granted", "revoked", "bounced", "complained"], required: true },
    source: { type: String, default: "" },
    note: { type: String, default: "" },
    by: { type: String, default: "" }, // staff name or api-key prefix
    at: { type: Date, default: Date.now },
  },
  { timestamps: false }
);
consentLogSchema.index({ organization: 1, channel: 1, value: 1, at: -1 });

module.exports = mongoose.model("ConsentLog", consentLogSchema);
