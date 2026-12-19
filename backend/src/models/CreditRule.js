const mongoose = require("mongoose");

/**
 * M5 — a store credit rule (Marketing → Store credit): when a shopper earns Shopify store credit, how much,
 * when it's given, when it expires, and whether staff approve each one first.
 *   status: draft · active · paused · archived (never deleted)
 *   trigger: order_delivered (cashback) · order_placed
 *   reward: fixed ₹ or % of the order (cap), or tiers by order value (the highest tier reached)
 *   delayDays: given N days after the trigger (e.g. after the return window); cancelled if the order comes back first
 *   approval: auto (given when due) · manual (staff approve each)
 * Nothing is given while the owner's switch "Store credit rules can give credit" is off.
 */
const creditRuleSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    status: { type: String, enum: ["draft", "active", "paused", "archived"], default: "draft" },
    trigger: { type: String, enum: ["order_delivered", "order_placed"], default: "order_delivered" },
    payment: { type: String, enum: ["any", "prepaid", "cod"], default: "any" },
    firstOrderOnly: { type: Boolean, default: false },
    minValue: { type: Number, default: 0 },
    reward: {
      type: { type: String, enum: ["fixed", "percent"], default: "percent" },
      value: { type: Number, default: 0 },
      max: { type: Number, default: 0 }, // percent: at most ₹ (0 = no cap)
      tiers: { type: [{ _id: false, minValue: Number, value: Number }], default: [] }, // by order value; value in the reward type
    },
    delayDays: { type: Number, default: 0 },
    expiryDays: { type: Number, default: 0 }, // 0 = never expires
    approval: { type: String, enum: ["auto", "manual"], default: "manual" },
    note: { type: String, default: "" },
    activatedAt: Date,
    activatedBy: { type: String, default: "" },
  },
  { timestamps: true },
);
creditRuleSchema.index({ organization: 1, status: 1 });

module.exports = mongoose.model("CreditRule", creditRuleSchema);
