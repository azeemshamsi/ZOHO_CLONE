const mongoose = require("mongoose");

/**
 * A broadcast: a WhatsApp marketing template or an email to an audience of customers / store-order buyers.
 * audience: { source: orders|customers|both, lastDays, notSinceDays, states[], cities[], skus[], products[],
 *             payment: cod|prepaid|"", minOrders, maxOrders, minSpend, maxSpend, tags[] }
 */
const campaignSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    channel: { type: String, enum: ["whatsapp", "email", "whatsapp_email", "push"], required: true }, // whatsapp_email: WhatsApp, else email (M4); push: app push to app users (I)
    window: { type: Boolean, default: true }, // M4: sends only 09:00–21:00 India time
    audience: { type: mongoose.Schema.Types.Mixed, default: {} },
    whatsapp: { template: String, language: String, params: [String], headerParam: String, headerMediaUrl: String, headerFormat: String },
    // I: app push broadcast — words (Hindi optional), what a tap opens (the app's screens), an image link
    push: { title: String, body: String, titleHi: String, bodyHi: String, screen: String, handle: String, url: String, image: String },
    email: { subject: String, body: String, template: { type: mongoose.Schema.Types.ObjectId, ref: "EmailTemplate" } }, // body: plain text with {{name}}; or M6: a designed email (template)
    status: { type: String, enum: ["draft", "scheduled", "running", "paused", "done", "cancelled", "failed"], default: "draft" },
    scheduledAt: Date,
    startedAt: Date,
    finishedAt: Date,
    ratePerMinute: { type: Number, default: 60 },
    totals: { recipients: { type: Number, default: 0 }, sent: { type: Number, default: 0 }, delivered: { type: Number, default: 0 }, read: { type: Number, default: 0 }, failed: { type: Number, default: 0 }, replied: { type: Number, default: 0 }, skipped: { type: Number, default: 0 }, opened: { type: Number, default: 0 }, clicked: { type: Number, default: 0 } },
    error: { type: String, default: "" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    createdByName: String,
    testSentAt: Date,
  },
  { timestamps: true, minimize: false }
);
campaignSchema.index({ organization: 1, createdAt: -1 });

module.exports = mongoose.model("Campaign", campaignSchema);
