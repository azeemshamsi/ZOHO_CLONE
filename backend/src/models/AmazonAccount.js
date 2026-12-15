const mongoose = require("mongoose");

// A company's Amazon seller account, connected through Amazon's Selling Partner API (a private app the seller
// registers in Seller Central). Self-ship (MFN) and Easy Ship orders come into Store → Orders. One per company.
const amazonAccountSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
    name: { type: String, default: "Amazon.in" },
    sellerId: { type: String, default: "" }, // Merchant Token (Seller Central → Settings → Account Info)
    // Amazon.in. Accounts saved before 7 Dec 2026 hold a mistyped ID ("…KGTV"), read as the real one.
    marketplaceId: { type: String, default: "A21TJRUUN4KGV", get: (v) => (!v || v === "A21TJRUUN4KGTV" ? "A21TJRUUN4KGV" : v) },
    clientId: { type: String, default: "" }, // LWA client ID (amzn1.application-oa2-client…)
    clientSecret: { type: String, default: "" },
    refreshToken: { type: String, default: "" }, // Atzr|… from self-authorising the app, or from "Connect with Amazon"
    appId: { type: String, default: "" }, // the app's ID (amzn1.sp.solution… / amzn1.sellerapps.app…), for "Connect with Amazon"
    // "Connect with Amazon" (OAuth): the pending one-time state (hash only, 15 minutes), then who connected and when.
    oauth: { stateHash: String, at: Date, by: String, connectedAt: Date, sellingPartnerId: String },
    accessToken: { type: String, default: "" },
    tokenExpires: { type: Date },
    connected: { type: Boolean, default: false },
    // Buyer name, phone and address need Amazon's restricted "Direct-to-Consumer Shipping" role.
    pii: { ok: { type: Boolean, default: false }, note: { type: String, default: "" }, checkedAt: Date },
    // Which Orders API Amazon lets this app use: "2026-01-01", or "v0" when it refuses the newer one (retried daily).
    // Stock to Amazon (self-ship listings): { on, buffer, listings, listingsAt, pushed, running, updated, failed, errors… }
    stockSync: { type: mongoose.Schema.Types.Mixed, default: () => ({ on: false, buffer: 0 }) },
    // Seller Flex (utils/amazon/flex): { on, locationId, orders, stock, buffer, ordersAt, ordersRun, stockRun, pushed, unknown }
    flex: { type: mongoose.Schema.Types.Mixed, default: () => ({ on: false }) },
    ordersApi: { version: { type: String, default: "" }, checkedAt: Date, note: { type: String, default: "" } },
    // Sync
    syncFrom: { type: Date },
    autoSync: { type: Boolean, default: true },
    lastSyncAt: { type: Date },
    sync: {
      running: { type: Boolean, default: false },
      startedAt: Date,
      finishedAt: Date,
      fetched: { type: Number, default: 0 },
      created: { type: Number, default: 0 },
      updated: { type: Number, default: 0 },
      invoiced: { type: Number, default: 0 },
      error: { type: String, default: "" },
    },
    // Invoices: "ordexago" — OrdexaGo invoices each order when it's shipped (the monthly MTR import then skips
    // those orders); "amazon" — Amazon issues the invoices (Amazon tax invoicing) and the MTR import brings them in.
    invoiceBy: { type: String, enum: ["ordexago", "amazon"], default: "ordexago" },
    // When OrdexaGo invoices: "staff" — staff press Invoice in Store → Orders, as for Shopify orders (default);
    // "auto" — each order is invoiced by itself when it's shipped.
    invoiceWhen: { type: String, enum: ["staff", "auto"], default: "staff" },
    invoiceFrom: { type: Date }, // orders placed from this date are invoiced by OrdexaGo (set when connected)
    invoiceStatus: { type: String, enum: ["draft", "sent"], default: "sent" },
    ledger: { type: String, default: "" }, // sales ledger id; blank = "Amazon Sales"
    shippingSac: { type: String, default: "996812" },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (doc, ret) => {
        ret.hasSecret = Boolean(ret.clientSecret);
        ret.hasRefreshToken = Boolean(ret.refreshToken);
        delete ret.clientSecret;
        delete ret.refreshToken;
        delete ret.accessToken;
        delete ret.tokenExpires;
        if (ret.oauth) delete ret.oauth.stateHash;
        if (ret.stockSync) {
          ret.stockSync = { ...ret.stockSync, listingsCount: Object.keys(ret.stockSync.listings || {}).length };
          delete ret.stockSync.listings;
          delete ret.stockSync.pushed;
        }
        if (ret.flex) {
          ret.flex = { ...ret.flex, pushedCount: Object.keys(ret.flex.pushed || {}).length, unknownCount: (ret.flex.unknown || []).length };
          delete ret.flex.pushed;
          delete ret.flex.unknown;
        }
        return ret;
      },
    },
  }
);

// Secrets are stored encrypted (AES-256-GCM) and read back as plain text.
const { encryptFields, FIELDS } = require("../utils/secrets");
encryptFields(amazonAccountSchema, FIELDS.AmazonAccount);

module.exports = mongoose.model("AmazonAccount", amazonAccountSchema);
