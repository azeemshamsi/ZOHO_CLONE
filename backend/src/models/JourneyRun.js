const mongoose = require("mongoose");

/**
 * One customer going through a WhatsApp journey (Marketing → Journeys: welcome after the first order, winback
 * after the last order). utils/marketing/journeys.js sends each step when `nextAt` comes.
 *   state: active · done (every step sent) · stopped (`reason`: ordered again, opted out, no phone…)
 */
const journeyRunSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    journey: { type: String, required: true }, // welcome | winback | delivered
    phone: { type: String, required: true }, // last 10 digits
    name: { type: String, default: "" },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "ShopifyOrder" },
    orderName: { type: String, default: "" },
    anchorAt: { type: Date, required: true }, // the order that started it
    next: { type: Number, default: 0 }, // index of the next step
    nextAt: Date,
    state: { type: String, default: "active" },
    reason: { type: String, default: "" },
    sent: { type: mongoose.Schema.Types.Mixed, default: [] }, // [{ step, at, template, status, error, externalId }]
    credit: { type: mongoose.Schema.Types.Mixed }, // delivered journey: { amount, expiresAt, status added|failed, error, txId, at }
    cameBack: { type: String, default: "" }, // order placed while in the journey
    cameBackTotal: Number,
  },
  { timestamps: true }
);
journeyRunSchema.index({ organization: 1, state: 1, nextAt: 1 });
journeyRunSchema.index({ organization: 1, journey: 1, phone: 1, state: 1 });
journeyRunSchema.index({ organization: 1, journey: 1, createdAt: -1 });

module.exports = mongoose.model("JourneyRun", journeyRunSchema);
