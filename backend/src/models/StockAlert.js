const mongoose = require("mongoose");

/**
 * H (app team, 27 Dec 2026): a shopper asked to hear when a product is back in stock (app event
 * back_in_stock_request). OrdexaGo watches the item's stock for sale; when it returns, a "back_in_stock" event is
 * recorded for that shopper (it starts the "Back in stock" journey) — once per request.
 *   state: waiting · sent (stock came back, event recorded) · expired (60 days without stock) · no_item (SKU unknown)
 * Never deleted.
 */
const stockAlertSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    sku: { type: String, required: true },
    handle: { type: String, default: "" },
    title: { type: String, default: "" },
    url: { type: String, default: "" },
    phone: { type: String, default: "" },
    deviceId: { type: String, default: "" },
    name: { type: String, default: "" },
    event: { type: mongoose.Schema.Types.ObjectId, ref: "MarketingEvent" },
    state: { type: String, default: "waiting" },
    sentAt: Date,
    available: Number, // units for sale when it came back
  },
  { timestamps: true },
);
stockAlertSchema.index({ organization: 1, state: 1, sku: 1 });

module.exports = mongoose.model("StockAlert", stockAlertSchema);
