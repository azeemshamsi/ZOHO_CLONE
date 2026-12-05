const mongoose = require("mongoose");

// Every returned parcel scanned at Store → Close Returns: orders in OrdexaGo (closed as returned) and AWBs that
// aren't orders here (Pepperfry, Amazon, Flipkart, Urban Ladder… sold outside OrdexaGo), so any returned parcel
// can be looked up later — when it came back, from which marketplace, who scanned it. Kept apart from the handover
// scans (AwbScan), so returns never show up on manifests.
const returnScanSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    code: { type: String, required: true }, // as scanned, upper-case
    at: { type: Date, default: Date.now },
    by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    byName: { type: String, default: "" },
    order: { type: mongoose.Schema.Types.ObjectId, ref: "ShopifyOrder" },
    orderName: { type: String, default: "" },
    channel: { type: String, default: "" }, // shopify / amazon / flipkart / pepperfry / other, or a name typed in
    courier: { type: String, default: "" },
    note: { type: String, default: "" },
    matched: { type: Boolean, default: false }, // found an order in OrdexaGo
  },
  { timestamps: true },
);
returnScanSchema.index({ organization: 1, code: 1 });
returnScanSchema.index({ organization: 1, at: -1 });

module.exports = mongoose.model("ReturnScan", returnScanSchema);
