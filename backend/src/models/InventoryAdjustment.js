const mongoose = require("mongoose");

// Change stock quantity (stocktake, damage, theft…) or stock value (revaluation).
const lineSchema = new mongoose.Schema(
  {
    item: { type: mongoose.Schema.Types.ObjectId, ref: "Item", required: true },
    name: { type: String, required: true },
    quantityAdjusted: { type: Number, default: 0 }, // + adds stock, − removes it (quantity mode)
    costPrice: { type: Number, default: 0 }, // cost per unit for stock added; 0 = current average
    valueAdjusted: { type: Number, default: 0 }, // value mode
    // Manufacturing (like Tally): a component's rate as entered, and a made item's share of the effective cost (%).
    rate: { type: Number },
    costPercent: { type: Number },
  },
  { _id: false }
);

const adjustmentSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    number: { type: String, required: true },
    warehouse: { type: mongoose.Schema.Types.ObjectId, ref: "Warehouse" },
    mode: { type: String, enum: ["quantity", "value"], default: "quantity" },
    date: { type: Date, required: true },
    reference: { type: String, default: "" },
    reason: { type: String, required: true },
    account: { type: String, default: "cogs" }, // the other side of the entry
    description: { type: String, default: "" },
    status: { type: String, enum: ["draft", "adjusted"], default: "adjusted" },
    lines: { type: [lineSchema], default: [] },
    // Manufacturing: labour and other costs added to what's made — { account (code), name, percent of components, amount }
    additionalCosts: { type: [{ _id: false, account: String, name: String, percent: Number, amount: Number }], default: undefined },
    importRef: { type: String, index: true }, // set by the importer (Tally stock journals)
    // Returns QC: stock coming back from a customer is valued like a credit note's stock (the cost it last went out
    // at), so the books end exactly as when today's scan returns it on the credit note.
    returnIn: { type: Boolean, default: undefined },
    // Made and kept up to date by OrdexaGo (e.g. "flipkart2:<account>:<day>" — one per day for an inventory-only channel).
    autoKey: { type: String, index: true },
  },
  { timestamps: true }
);

adjustmentSchema.index({ organization: 1, number: 1 }, { unique: true });
module.exports = mongoose.model("InventoryAdjustment", adjustmentSchema);
module.exports.REASONS = ["Manufacturing", "Stock journal", "Stocktaking results", "Damaged goods", "Stolen goods", "Stock on fire", "Stock written off", "Inventory revaluation", "Other"];
