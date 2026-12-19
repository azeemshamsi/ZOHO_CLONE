const mongoose = require("mongoose");

/**
 * M4 — a saved audience for broadcasts and journeys (Marketing → Segments).
 *   rules: a filter kept up to date (who matches is worked out each time): the broadcast audience filters, RFM groups.
 *   list:  a fixed list of people (pasted / CSV import, or "save these people as a list"): members by phone / email.
 * Never deleted: archived.
 */
const segmentSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    kind: { type: String, enum: ["rules", "list"], required: true },
    rules: { type: mongoose.Schema.Types.Mixed, default: {} },
    members: { type: [{ _id: false, phone: String, email: String, name: String }], default: [] },
    note: { type: String, default: "" },
    archived: { type: Boolean, default: false },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true, minimize: false },
);
segmentSchema.index({ organization: 1, archived: 1 });

module.exports = mongoose.model("Segment", segmentSchema);
