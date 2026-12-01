const mongoose = require("mongoose");

// Marketing spend (Meta / Google ads) for the private profit valuation (Settings → Zakat → Private profit).
// Admins only; posts nothing to the accounts.
const privateSpendSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    date: { type: Date, required: true }, // the day, or the first of the month for a monthly figure
    channel: { type: String, enum: ["meta", "google"], required: true },
    amount: { type: Number, required: true },
    note: { type: String, default: "" },
    byName: { type: String, default: "" },
  },
  { timestamps: true }
);
module.exports = mongoose.model("PrivateSpend", privateSpendSchema);
