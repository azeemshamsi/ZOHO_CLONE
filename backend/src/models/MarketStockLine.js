const mongoose = require("mongoose");

// One marketplace order line whose stock OrdexaGo takes out from the daily orders upload (Amazon's daily MTR
// "CUSTOM" report), so stock is right every day instead of only at the month-end import. Each line is counted once
// (by Amazon's Shipment Item Id); its stock comes back once — a refund within 24 hours of shipping (the parcel
// never left), a cancel, the return parcel scanned, or "Received" pressed. The month-end MTR import then makes
// money-only invoices / credit notes for these orders, so stock never moves twice.
// number: the adjustment's number, or the invoice / credit note number when the stock moved on that document
const ref = { adjustment: { type: mongoose.Schema.Types.ObjectId, ref: "InventoryAdjustment" }, number: String, at: Date, by: String, invoice: Boolean, creditNote: Boolean };
const schema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    source: { type: String, default: "amazon" },
    key: { type: String, required: true }, // Amazon Shipment Item Id (or order|sku|type when missing)
    orderId: { type: String, required: true },
    type: { type: String, default: "Shipment" }, // Shipment / FreeReplacement
    sku: { type: String, default: "" },
    item: { type: mongoose.Schema.Types.ObjectId, ref: "Item" },
    name: { type: String, default: "" },
    quantity: { type: Number, default: 1 },
    channel: { type: String, default: "" }, // AFN / MFN
    warehouse: { type: String, default: "" }, // KNSF …
    invoiceNumber: { type: String, default: "" },
    shippedAt: Date,
    // out: stock taken out · no_item: SKU not linked to a stock product yet (nothing taken out; retried next upload)
    // awaiting_scan: refunded more than 24 h after shipping — stock comes back when the parcel is scanned
    // back: stock put back (how: quick / cancel / scan / manual)
    state: { type: String, default: "out" },
    out: ref,
    refund: { at: Date, creditNote: String },
    back: { ...ref, how: String, code: String },
    upload: String,
  },
  { timestamps: true },
);
schema.index({ organization: 1, source: 1, key: 1 }, { unique: true });
schema.index({ organization: 1, orderId: 1 });
schema.index({ organization: 1, state: 1 });

module.exports = mongoose.model("MarketStockLine", schema);
