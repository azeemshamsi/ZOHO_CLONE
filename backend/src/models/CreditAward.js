const mongoose = require("mongoose");

/**
 * M5 — one store credit earned under a rule, for one order (unique: rule + order — never twice).
 *   waiting (until dueAt) → awaiting_approval (manual rules) → issuing (claimed) → issued
 *   rejected (staff) · cancelled (order cancelled / returned before it was given)
 *   failed (Shopify said no — can be tried again) · needs_attention (no clear answer from Shopify: staff check
 *     Shopify, then mark it given or try again; never retried by itself)
 *   reverse_needed (order came back after it was given) → reversed (staff took it back) / kept (staff decided)
 */
const creditAwardSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    rule: { type: mongoose.Schema.Types.ObjectId, ref: "CreditRule", required: true },
    ruleName: { type: String, default: "" },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "ShopifyOrder", required: true },
    orderName: { type: String, default: "" },
    orderValue: { type: Number, default: 0 },
    phone: { type: String, default: "" },
    name: { type: String, default: "" },
    amount: { type: Number, required: true },
    status: { type: String, default: "waiting" },
    dueAt: Date,
    expiresAt: Date,
    txId: { type: String, default: "" },
    reverseTxId: { type: String, default: "" },
    error: { type: String, default: "" },
    history: { type: [{ _id: false, status: String, at: Date, by: String, note: String }], default: [] },
  },
  { timestamps: true },
);
creditAwardSchema.index({ rule: 1, order: 1 }, { unique: true });
creditAwardSchema.index({ organization: 1, status: 1, dueAt: 1 });
creditAwardSchema.index({ organization: 1, order: 1 });

module.exports = mongoose.model("CreditAward", creditAwardSchema);
