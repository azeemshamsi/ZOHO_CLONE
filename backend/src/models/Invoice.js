const mongoose = require("mongoose");
const { salesDocFields, startOfToday } = require("./shared");

const invoiceSchema = new mongoose.Schema(
  {
    ...salesDocFields(),
    // GST ledgers this invoice posts to, when not the built-in Output CGST/SGST/IGST (a cash sale from Tally
    // keeps Tally's own "CGST 2.5%" etc. ledgers, so naming the customer doesn't move GST between ledgers).
    taxAccounts: { cgst: { type: String, default: "" }, sgst: { type: String, default: "" }, igst: { type: String, default: "" } },
    // GST e-invoice details returned by the IRP
    einvoice: {
      status: { type: String, enum: ["none", "generated", "cancelled"], default: "none" },
      irn: { type: String, default: "" },
      ackNo: { type: String, default: "" },
      ackDate: { type: Date },
      signedQr: { type: String, default: "" },
      signedInvoice: { type: String, default: "", select: false },
      via: { type: String, default: "" }, // "clear" when generated through the GSP
      cancelReason: { type: String, default: "" },
      cancelledAt: { type: Date },
    },
    // E-way bill: transport details and the number from the e-way bill portal
    eway: {
      transMode: { type: String, default: "1" }, // 1 road, 2 rail, 3 air, 4 ship
      distance: { type: Number, default: 0 },
      transporterName: { type: String, default: "" },
      transporterId: { type: String, default: "" },
      vehicleNo: { type: String, default: "" },
      vehicleType: { type: String, default: "R" },
      transDocNo: { type: String, default: "" },
      transDocDate: { type: Date },
      shipTo: { street: String, city: String, state: String, pincode: String },
      status: { type: String, enum: ["none", "generated", "cancelled"], default: "none" },
      ewbNo: { type: String, default: "" },
      ewbDate: { type: Date },
      validUpto: { type: Date },
      via: { type: String, default: "" }, // "clear" when generated through the GSP
      cancelReason: { type: String, default: "" },
    },
    invoiceNumber: { type: String, required: true },
    orderNumber: { type: String, default: "" },
    poNumber: { type: String, default: "" }, // the buyer's purchase order number, if any
    poDate: { type: Date },
    dueDate: { type: Date, required: true },
    paymentTerms: { type: Number, default: 0 },
    amountPaid: { type: Number, default: 0 },
    creditsApplied: { type: Number, default: 0 },
    // Received outside bill-wise allocation (journal, cash/bank entry, marketplace settlement) — matched from the
    // customer's ledger balance (Invoices → Match to ledger). No entry of its own; undo sets it back to 0.
    settledInLedger: { type: Number, default: 0 },
    balance: { type: Number, default: 0 },
    status: {
      type: String,
      enum: ["draft", "sent", "partially_paid", "paid", "void"],
      default: "draft",
    },
    quote: { type: mongoose.Schema.Types.ObjectId, ref: "Quote" },
    salesOrder: { type: mongoose.Schema.Types.ObjectId, ref: "SalesOrder" },
    project: { type: mongoose.Schema.Types.ObjectId, ref: "Project" }, // invoiced from a project
  },
  { timestamps: true, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

invoiceSchema.index({ organization: 1, invoiceNumber: 1 }, { unique: true });

// Status shown to users: "overdue" is derived, not stored.
invoiceSchema.virtual("displayStatus").get(function () {
  if (["sent", "partially_paid"].includes(this.status) && this.balance > 0 && this.dueDate < startOfToday()) {
    return "overdue";
  }
  return this.status;
});

module.exports = mongoose.model("Invoice", invoiceSchema);
