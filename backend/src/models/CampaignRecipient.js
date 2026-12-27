const mongoose = require("mongoose");

// One person a campaign goes to, with their delivery status.
const recipientSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    campaign: { type: mongoose.Schema.Types.ObjectId, ref: "Campaign", required: true },
    to: { type: String, required: true }, // WhatsApp number (digits with country code) or email
    channel: { type: String, default: "" }, // M4: whatsapp | email (a "WhatsApp, else email" campaign has both)
    name: { type: String, default: "" },
    vars: { type: mongoose.Schema.Types.Mixed, default: {} },
    status: { type: String, enum: ["queued", "sent", "delivered", "read", "failed", "replied", "skipped"], default: "queued" },
    error: { type: String, default: "" },
    externalId: { type: String, default: "" },
    attempts: { type: Number, default: 0 },
    nextTryAt: Date,
    sentAt: Date,
    // M6 email tracking: opens (image loaded) and clicks (tracked links); links = hashes of the addresses in the email
    openedAt: Date,
    opens: { type: Number, default: 0 },
    clickedAt: Date,
    clicks: { type: Number, default: 0 },
    links: { type: [String], default: undefined },
    pushIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined }, // I: the app pushes sent (PushMessage)
  },
  { timestamps: true }
);
recipientSchema.index({ campaign: 1, status: 1 });
recipientSchema.index({ externalId: 1 });

module.exports = mongoose.model("CampaignRecipient", recipientSchema);
