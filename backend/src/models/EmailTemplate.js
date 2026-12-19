const mongoose = require("mongoose");

/**
 * M6 — a marketing email made in the email designer (Marketing → Email): subject, preview text and blocks in order.
 * Block types: heading, text, image, button, divider, spacer, product, order, cart, credit, tracking, columns.
 * Used by broadcasts (email part) and journey email steps. Never deleted: archived.
 */
const emailTemplateSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    starter: { type: String, default: "" },
    subject: { type: String, default: "" },
    preheader: { type: String, default: "" },
    style: { accent: { type: String, default: "#1f6feb" }, background: { type: String, default: "#f4f5f7" }, logoUrl: { type: String, default: "" } },
    blocks: { type: [mongoose.Schema.Types.Mixed], default: [] },
    archived: { type: Boolean, default: false },
    updatedByName: { type: String, default: "" },
  },
  { timestamps: true, minimize: false },
);
emailTemplateSchema.index({ organization: 1, archived: 1 });

module.exports = mongoose.model("EmailTemplate", emailTemplateSchema);
