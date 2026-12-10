const mongoose = require("mongoose");

const addressSchema = new mongoose.Schema(
  {
    street: { type: String, default: "" },
    city: { type: String, default: "" },
    state: { type: String, default: "" }, // GST state code, e.g. "27"
    pincode: { type: String, default: "" },
    country: { type: String, default: "India" },
  },
  { _id: false }
);

const organizationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    // The brand marketplace sellers see (seller login, invite and password emails) instead of the company name.
    sellerBrand: {
      name: { type: String, default: "" },
      website: { type: String, default: "" },
      logo: { type: String, default: "" },
    },
    subscriber: { type: mongoose.Schema.Types.ObjectId, ref: "Subscriber" }, // the OrdexaGo subscription this company belongs to
    gstin: { type: String, default: "", uppercase: true, trim: true },
    state: { type: String, required: true }, // GST state code of the business
    address: { type: addressSchema, default: () => ({}) },
    email: { type: String, default: "" },
    phone: { type: String, default: "" },
    website: { type: String, default: "" },
    currency: { type: String, default: "INR" },
    invoicePrefix: { type: String, default: "INV-" },
    paymentPrefix: { type: String, default: "PAY-" },
    quotePrefix: { type: String, default: "QT-" },
    salesOrderPrefix: { type: String, default: "SO-" },
    creditNotePrefix: { type: String, default: "CN-" },
    vendorPaymentPrefix: { type: String, default: "PM-" },
    journalPrefix: { type: String, default: "MJ-" },
    // Stock valuation: "fifo", or "average" like Tally's Average Cost (one rate per item per financial year).
    inventoryCosting: { type: String, enum: ["fifo", "average"], default: "fifo" },
    // Stock Room tab (a photo view of stock on hand): an admin can turn it off.
    stockRoom: { type: Boolean, default: true },
    // Authorised signatory on invoices and other documents: signature / stamp image (data URL, loaded only for PDFs).
    signatureImage: { type: String, default: "", select: false },
    hasSignature: { type: Boolean, default: false },
    signatoryLabel: { type: String, default: "Authorised Signatory" },
    tallyOpeningStock: { type: Number },
    // Closing stock entered by hand (like Tally): [{ date, amount }] — reports to that date (and later, until the next) use it.
    closingStock: { type: [{ _id: false, date: Date, amount: Number }], default: undefined }, // Tally's Opening Stock ledger balance (from a masters import): item opening values are matched to it
    purchaseOrderPrefix: { type: String, default: "PO-" },
    vendorCreditPrefix: { type: String, default: "DN-" },
    defaultPaymentTerms: { type: Number, default: 15 },
    defaultNotes: { type: String, default: "Thanks for your business." },
    defaultTerms: { type: String, default: "" },
    // Store (Shopify) invoices: sales ledger chosen per "rate|reg|inter" (e.g. "18|unreg|inter" → account id); a
    // combination not saved is found by ledger name (utils/storeLedgers.js). "" = post to Sales.
    storeSalesLedgers: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Outgoing email (e.g. Gmail with an app password). Falls back to the server's SMTP settings.
    smtp: {
      provider: { type: String, enum: ["smtp", "brevo", "resend"], default: "smtp" },
      apiKey: { type: String, default: "" },
      host: { type: String, default: "" },
      port: { type: Number, default: 587 },
      secure: { type: Boolean, default: false },
      user: { type: String, default: "" },
      pass: { type: String, default: "" },
      fromName: { type: String, default: "" },
    },
    // Automatic payment reminders: days after the due date to remind (e.g. [1, 7, 15]).
    fxAutoUpdate: { type: Boolean, default: false }, // fetch exchange rates daily
    einvoicing: { enabled: { type: Boolean, default: false }, fromDate: { type: Date } },
    ewayBills: { enabled: { type: Boolean, default: false }, threshold: { type: Number, default: 50000 } },
    // GSP connection summary (details and token in GspAccount)
    gsp: { provider: { type: String, default: "" }, active: { type: Boolean, default: false }, env: { type: String, default: "" }, mode: { type: String, default: "" } },
    // Google Gemini API key, used to read scanned bills and photos.
    ai: { geminiKey: { type: String, default: "" }, model: { type: String, default: "" }, resolvedModel: { type: String, default: "" }, groqKey: { type: String, default: "" }, groqModel: { type: String, default: "" }, provider: { type: String, enum: ["gemini", "groq"], default: "gemini" } },
    gstFiling: { frequency: { type: String, enum: ["monthly", "quarterly"], default: "monthly" } },
    fxUpdatedAt: { type: Date },
    reminders: {
      enabled: { type: Boolean, default: false },
      days: { type: [Number], default: [3, 10] },
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        // Never send the SMTP password to the browser.
        if (ret.smtp) {
          ret.smtp.hasPassword = Boolean(ret.smtp.pass);
          ret.smtp.hasApiKey = Boolean(ret.smtp.apiKey);
          delete ret.smtp.pass;
          delete ret.smtp.apiKey;
        }
        if (ret.ai) {
          ret.ai = { hasGeminiKey: Boolean(ret.ai.geminiKey), model: ret.ai.model || "", resolvedModel: ret.ai.resolvedModel || "", hasGroqKey: Boolean(ret.ai.groqKey), groqModel: ret.ai.groqModel || "", provider: ret.ai.provider || "gemini" };
        }
        return ret;
      },
    },
  }
);

// Secrets are stored encrypted (AES-256-GCM) and read back as plain text.
const { encryptFields, FIELDS } = require("../utils/secrets");
encryptFields(organizationSchema, FIELDS.Organization);

module.exports = mongoose.model("Organization", organizationSchema);
module.exports.addressSchema = addressSchema;
