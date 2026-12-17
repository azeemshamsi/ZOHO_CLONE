const mongoose = require("mongoose");

const itemSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, index: true },
    type: { type: String, enum: ["goods", "service"], default: "goods" },
    name: { type: String, required: true, trim: true },
    sku: { type: String, default: "" },
    // Amazon listing SKUs that are this item, when Amazon's SKU differs from the item's (linked in Store → Amazon)
    amazonSkus: { type: [String], default: undefined },
    // Flipkart seller SKUs that are this item (daily stock upload / monthly import), when they differ from its SKU.
    flipkartSkus: { type: [String], default: undefined },
    unit: { type: String, default: "pcs" },
    hsnSac: { type: String, default: "" },
    rate: { type: Number, default: 0 }, // selling price (excl. tax)
    purchaseRate: { type: Number, default: 0 },
    stockImportRef: { type: String, select: false }, // the stock-import file whose opening stock this item already got
    shopifyCostPushed: { type: mongoose.Schema.Types.Mixed, default: {} }, // inventoryItemId → zakat cost last sent
    // Cost for working out zakat only (admins, Settings → Zakat). Never in the books, reports or item screens:
    // not loaded unless asked for (select: false).
    zakatCost: { type: Number, default: 0, select: false },
    zakatRemoved: { type: Boolean, default: false, select: false }, // taken off the ZV list (affects ZV only)
    taxRate: { type: Number, default: 18 }, // GST %
    description: { type: String, default: "" },
    active: { type: Boolean, default: true },
    mergedInto: { type: mongoose.Schema.Types.ObjectId, ref: "Item", default: null }, // a duplicate merged into this item
    // Inventory (goods only)
    trackInventory: { type: Boolean, default: false },
    openingStock: { type: Number, default: 0 },
    openingStockRate: { type: Number, default: 0 }, // cost per unit of the opening stock
    openingStockDate: { type: Date },
    openingWarehouse: { type: mongoose.Schema.Types.ObjectId, ref: "Warehouse" },
    reorderLevel: { type: Number, default: 0 },
    category: { type: String, default: "" },
    image: { type: String, default: "" },
    weight: { type: Number, default: 0 }, // kg
    packageType: { type: mongoose.Schema.Types.ObjectId, ref: "PackageType", default: null }, // box it ships in
    // Stock shown on Shopify but not held: made-to-order capacity. No effect on the books.
    virtualStock: { type: Number, default: 0 },
    bufferStock: { type: Number, default: 0 }, // kept back from Shopify
    seller: { type: mongoose.Schema.Types.ObjectId, ref: "Seller" }, // a marketplace seller's product (not our stock)
    shopifySync: { type: Boolean, default: false }, // push this item's stock to Shopify (off until the user turns it on)
    shopifySyncByUser: { type: Boolean, default: false }, // the user set shopifySync themselves
    // Created from a Shopify order: the variant it came from and any GST/HSN corrections to check.
    shopifyVariantId: { type: String, default: "" },
    shopifyInventoryItemId: { type: String, default: "" },
    // Other Shopify products that are really this item (e.g. 4 listings of one metal table).
    // Their orders use this item's stock, and this item's stock is pushed to all of them.
    shopifyLinks: {
      type: [{ _id: false, variantId: String, inventoryItemId: String, sku: String, title: String, image: String }],
      default: [],
    },
    shopifyPushed: { type: mongoose.Schema.Types.Mixed, default: {} }, // variantId → last quantity sent
    // Where the item came from: shopify (created from a Shopify order), tally / zoho / sheet (an import),
    // ordexago (made here). Blank on old items whose origin isn't known.
    source: { type: String, default: "" },
    // Its Shopify product's status: ACTIVE / DRAFT / ARCHIVED, GONE (deleted); blank if not on Shopify or not checked yet.
    shopifyStatus: { type: String, default: "" },
    needsReview: { type: Boolean, default: false },
    reviewNote: { type: String, default: "" },
  },
  { timestamps: true }
);

itemSchema.index({ organization: 1, shopifyVariantId: 1 });
itemSchema.index({ organization: 1, "shopifyLinks.variantId": 1 });
module.exports = mongoose.model("Item", itemSchema);
