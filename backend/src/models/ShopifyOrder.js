const mongoose = require("mongoose");

const addr = {
  name: String,
  company: String,
  address1: String,
  address2: String,
  city: String,
  province: String,
  state: String, // GST state code
  zip: String,
  country: String,
  phone: String,
};

const lineSchema = new mongoose.Schema(
  {
    lineId: String,
    productId: String,
    variantId: String,
    title: String,
    variantTitle: String,
    sku: String,
    vendor: String,
    productType: String,
    category: String, // Shopify taxonomy category
    tags: [String],
    image: String,
    hsn: String, // from Shopify (inventory item)
    shopifyTaxRate: Number, // sum of the line's tax lines
    quantity: Number, // current quantity (after removals)
    unfulfilled: Number, // units not yet fulfilled in Shopify (another fulfilment, e.g. a seller's, took the rest)
    unitPrice: Number, // list price per unit, GST inclusive
    discount: Number, // all discounts allocated to the line
    total: Number, // after discounts, GST inclusive
    item: { type: mongoose.Schema.Types.ObjectId, ref: "Item" },
  },
  { _id: false },
);

const eventSchema = new mongoose.Schema(
  { at: Date, status: String, location: String },
  { _id: false },
);

const shopifyOrderSchema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Organization",
      required: true,
    },
    shopifyId: { type: String, required: true }, // gid://shopify/Order/123, or "amazon:<order id>" for Amazon orders
    channel: {
      type: String,
      enum: ["shopify", "amazon", "flipkart", "other"],
      default: "shopify",
    },
    // channel "other": an order taken in OrdexaGo for another marketplace / channel (Pepperfry, Urban Ladder, a
    // custom one…), with that channel's own order number as `name`. It isn't in Shopify. shopifyId = "manual:…".
    marketplace: { type: String, default: "" },
    // Amazon order details: { account, orderId, marketplaceId, easyShip, programs, fulfillmentStatus, serviceLevel,
    // shipBy, deliverBy, gstin, buyerCompany, items [{orderItemId, sku, quantity}], confirmedAt, confirmError,
    // packageStatus, slot {slotId, start, end, method}, scheduledAt, label {feedId, state, error, at} }
    amazon: { type: mongoose.Schema.Types.Mixed },
    // Flipkart shipment ("flipkart:<shipmentId>"): { account, shipmentId, orderId, state, selfShip, locationId, items
    // [{orderItemId, orderId, sku, quantity, status}], subShipments, courier, packedAt, rtdAt, dispatchReportedAt… }
    flipkart: { type: mongoose.Schema.Types.Mixed },
    name: String, // "#1001"
    orderNumber: Number,
    orderDate: Date,
    shopifyUpdatedAt: Date,
    customer: { name: String, email: String, phone: String },
    shippingAddress: addr,
    billingAddress: addr,
    financialStatus: String, // PAID, PENDING, REFUNDED…
    fulfillmentStatus: String, // UNFULFILLED, FULFILLED…
    cancelledAt: Date,
    shopifyCustomerId: String, // marketplace / manual orders: the Shopify customer made for the buyer (or found by phone)
    cancelReason: String,
    paymentMode: {
      type: String,
      enum: ["cod", "prepaid", "partial"],
      default: "prepaid",
    },
    prepaidAmount: { type: Number, default: 0 }, // paid online
    codAmount: { type: Number, default: 0 }, // to collect on delivery
    gateways: [String],
    tags: [String],
    note: String,
    currency: String,
    subtotal: Number,
    discount: Number,
    shippingTotal: Number,
    tax: Number,
    total: Number, // current total (after edits/refunds)
    outstanding: Number,
    // COD / part-paid amount the courier paid us (Store → COD Pending): when, reference (UTR / remittance no.), amount.
    codRemit: { type: mongoose.Schema.Types.Mixed },
    // Lost shipment the courier paid for (Store → Lost Shipments): { at, amount, ref, note, by, byName, markedAt }.
    lostReimbursed: { type: mongoose.Schema.Types.Mixed },
    // Staff incentive for converting the customer (abandoned cart / chat → bank payment): see utils/shopify/incentives.js
    incentive: { type: mongoose.Schema.Types.Mixed },
    lines: [lineSchema],
    shopifyFulfillments: [
      { _id: false, company: String, number: String, url: String },
    ],
    // OrdexaGo workflow
    status: {
      type: String,
      enum: [
        "new",
        "packed",
        "ready_to_ship",
        "shipped",
        "delivered",
        "rto",
        "return_created",
        "returned",
        "cancelled",
      ],
      default: "new",
    },
    // R2: this order is a free replacement for a return ({ of, ofName, returnId, returnNumber, label }): never
    // invoiced, never COD, no money; left out of sales, store credit and marketing.
    replacement: { type: mongoose.Schema.Types.Mixed },
    returnStatus: String, // Shopify's
    shopifyReturnId: String,
    returnedAt: Date,
    returnNote: String,
    returnCreditNote: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "CreditNote",
    },
    // Shopify return + credit note, finished in the background after a scan.
    returnSync: {
      state: String,
      message: String,
      creditNoteNumber: String,
      at: Date,
    },
    statusChangedAt: Date,
    // Picked from the racks (pick list): { at, by, lines: [{ item, rack (code, "" = not on a rack), qty }] }.
    picked: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Customer-app API: the order's phone in one form (+91XXXXXXXXXX) for exact lookups, and every status
    // change with its time (courier "out for delivery" too).
    phoneNorm: { type: String, default: "" },
    statusHistory: { type: [{ _id: false, status: String, at: Date, source: String }], default: undefined },
    // Cancelled before dispatch: the credit note that cancels its invoice ({ id, number, at, linked }).
    cancelCreditNote: { type: mongoose.Schema.Types.Mixed, default: undefined },
    shipment: {
      account: { type: mongoose.Schema.Types.ObjectId, ref: "CourierAccount" },
      carrier: String, // shiprocket, delhivery…
      courierName: String, // what's printed (e.g. "Delhivery Surface" via Shiprocket)
      awb: String,
      labelUrl: String,
      // Ship together (owner, 1 Jan 2027): one parcel and AWB for several orders of the same customer. The order it
      // was booked from lists the others in `together`; each other order names it in `togetherWith`.
      together: { type: [String], default: undefined },
      togetherWith: String,
      labelPdf: { type: Buffer, select: false }, // label returned at booking (Blue Dart)
      trackingUrl: String,
      refs: { type: mongoose.Schema.Types.Mixed }, // carrier ids (shipment_id etc.)
      weight: Number,
      length: Number,
      breadth: Number,
      height: Number,
      packageName: String,
      sizeSource: String, // "manual" when the box size was set in Courier Charges (not at booking)
      weightSource: String, // "manual" when the weight was typed in Courier Charges
      charge: Number, // expected courier charge at booking
      chargeSource: String, // "api", "rate card" or "manual" (typed at booking / in Courier Charges)
      // The courier's own bill for this AWB (Store → Courier Charges): { lines: [{ billNo, billDate, amount, kind:
      // forward|rto|other, weight, file, at, byName, dup, dupOf }] } — dup = billed again for something already billed.
      bill: { type: mongoose.Schema.Types.Mixed },
      chargeBasis: { type: mongoose.Schema.Types.Mixed }, // how an estimated charge was worked out: { weight, cw, zone, from }
      bookedAt: Date,
      trackStatus: String,
      trackError: String, // the last tracking failure (cleared when tracking works again)
      trackVia: String, // the courier account tracking a shipment entered without one (marketplace / outside)
      shopifyEvent: String, // last tracking status sent to Shopify (IN_TRANSIT, DELIVERED…)
      trackedAt: Date,
      events: [eventSchema],
      pickup: { type: mongoose.Schema.Types.Mixed }, // where it was picked up from (a marketplace seller's address)
      seller: { type: mongoose.Schema.Types.ObjectId, ref: "Seller" },
      shopifyFulfilled: Boolean,
      error: String,
      // Several boxes: this is box `box` of `of`, holding `lines`, collecting `codAmount` (the rest are in extraShipments).
      box: Number,
      of: Number,
      lines: { type: mongoose.Schema.Types.Mixed },
      codAmount: Number,
    },
    bookingAt: Date, // a courier booking started (the sync leaves the status alone for a while)
    partBooked: Boolean, // booked in parts: some products still to book (maybe with another courier)
    deliveredAt: Date, // when it was delivered (for sellers' monthly purchase orders)
    // Invoice payment marked from the receipt ledger after delivery (utils/receiptLedgers.js): { at, paid, note }
    paymentSync: { type: mongoose.Schema.Types.Mixed },
    // Stock put back later for a return whose credit note didn't (utils/shopify/returnStock.js): { adjustment, number, at, by }
    returnRestock: { type: mongoose.Schema.Types.Mixed },
    deliveredChecked: Boolean, // deliveredAt confirmed from Shopify's fulfilment
    // Marketplace sellers whose products are on this order (from each line's Shopify Vendor) and what was settled.
    sellers: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    // excluded: settled outside OrdexaGo (e.g. paid in the old software) — never goes on a purchase order.
    sellerSettled: [
      {
        _id: false,
        seller: mongoose.Schema.Types.ObjectId,
        purchaseOrder: mongoose.Schema.Types.ObjectId,
        number: String,
        organization: mongoose.Schema.Types.ObjectId,
        amount: Number,
        at: Date,
        excluded: Boolean,
        reason: String,
        by: mongoose.Schema.Types.ObjectId,
      },
    ],
    invoice: { type: mongoose.Schema.Types.ObjectId, ref: "Invoice" },
    invoiceNumber: String,
    invoiceOrg: { type: mongoose.Schema.Types.ObjectId, ref: "Organization" }, // the company the invoice is in
    invoiceError: String,
    remarks: String,
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" }, // created from OrdexaGo (New order) by
    createdByName: String,
    // Payment screenshots (bytes in GridFS "attachments"); sent to the Shopify order (metafield + note).
    paymentProofs: [
      {
        fileId: mongoose.Schema.Types.ObjectId,
        name: String,
        type: { type: String }, // MIME type (written this way: a bare "type" key would make the whole entry a String)
        size: Number,
        reference: String,
        by: String,
        at: Date,
        shopifyFileId: String,
        shopifyUrl: String,
        error: String,
      },
    ],
    // B2B: the buyer's GSTIN and registered name, entered on the order; its invoice goes to that registered customer.
    b2b: {
      gstin: String,
      name: String,
      at: Date,
      by: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    },
    // AWB scanned by us before handing the parcel to the courier (internal record): latest scan + every scan.
    awbScannedAt: Date,
    awbScannedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    awbScans: [
      {
        _id: false,
        awb: String,
        courier: String,
        at: Date,
        by: mongoose.Schema.Types.ObjectId,
        byName: String,
      },
    ],
    // Shipments booked and cancelled: a new booking then uses "<order>-2", "-3"… as the courier's order reference
    // (couriers refuse a reference they have seen before).
    cancelledShipments: [
      { _id: false, courier: String, awb: String, at: Date },
    ],
    // Shipped in several boxes (each its own AWB): box 1 is `shipment`, boxes 2… are here, each like `shipment`
    // plus { box, of, lines: [{ lineId, title, sku, quantity }] }. `boxes` keeps the split: [{ box, lines }].
    extraShipments: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    // Shipped again after an RTO / return: the earlier shipments (AWB, courier, status, dates) and invoices.
    pastShipments: { type: [mongoose.Schema.Types.Mixed], default: undefined },
    reshipAt: Date,
    boxes: { type: mongoose.Schema.Types.Mixed, default: undefined },
    // Reverse pickup (utils/shopify/reverse.js): the courier brings a delivered order back.
    reverse: { type: mongoose.Schema.Types.Mixed, default: undefined },
    returnFrom: String, // status before the return was opened (to go back to if it's declined)
    // COD order confirmed / cancel requested by the buyer with the WhatsApp buttons (Marketing → Automations).
    // A cancel request only flags the order for staff; it is never cancelled automatically.
    codConfirm: { state: String, at: Date, via: String },
    // Code of the buyer's public tracking page (ordexago.com/t/<code>), made when the first WhatsApp update needs it.
    trackCode: String,
    // M8: the buyer's delivery rating from the tracking page ({ stars 1–5, comment, at }) and page views
    trackRating: { type: mongoose.Schema.Types.Mixed, default: undefined },
    trackViews: { type: Number, default: 0 },
  },
  { timestamps: true },
);
shopifyOrderSchema.index({ organization: 1, shopifyId: 1 }, { unique: true });
shopifyOrderSchema.index({ organization: 1, status: 1, orderDate: -1 });
shopifyOrderSchema.index({ organization: 1, orderDate: -1 });
shopifyOrderSchema.index({ trackCode: 1 });
shopifyOrderSchema.index({ organization: 1, "shipment.awb": 1 });
shopifyOrderSchema.index({ organization: 1, "extraShipments.awb": 1 });
shopifyOrderSchema.index({ organization: 1, "incentive.status": 1 });
shopifyOrderSchema.index({ organization: 1, name: 1 });
shopifyOrderSchema.index({ organization: 1, orderNumber: 1 });
shopifyOrderSchema.index({ organization: 1, updatedAt: -1 });
shopifyOrderSchema.index({ organization: 1, sellers: 1, orderDate: -1 });
shopifyOrderSchema.index({ organization: 1, phoneNorm: 1, orderDate: -1 });

// Keep `sellers` in step with the lines' Shopify Vendor, and note when an order is delivered.
shopifyOrderSchema.pre("save", async function () {
  const { sellersOfLines } = require("../utils/sellers");
  const ids = await sellersOfLines(this.organization, this.lines || []);
  if (
    ids.map(String).sort().join() !==
    (this.sellers || []).map(String).sort().join()
  )
    this.sellers = ids;
  if (this.status === "delivered" && !this.deliveredAt) {
    const ev = (this.shipment?.events || [])
      .filter(
        (e) =>
          /deliver/i.test(e.status || "") &&
          !/undeliver|not deliver/i.test(e.status || "") &&
          e.at &&
          !isNaN(e.at),
      )
      .sort((a, b) => b.at - a.at)[0];
    // Best guess until Shopify's own delivery time is read (refreshDeliveries sets it and deliveredChecked).
    this.deliveredAt =
      ev?.at ||
      (this.isModified("status")
        ? new Date()
        : this.statusChangedAt || new Date());
  }
});

// Status changes → utils/marketing/orderEvents (WhatsApp order updates). Listeners run after the save, in the
// background: they can never block or fail the change itself.
// Failed delivery attempts in the courier's scans (WhatsApp "delivery attempted" update).
const NDR_RE = /undeliver|not delivered|delivery attempt|attempt(ed)? (fail|unsuccess)|customer (not |un)(available|reachable|contactable)|consignee (not |un)(available|reachable)|consignee refused|refused|door (locked|closed)|premises closed|address (incomplete|incorrect|not found|unlocatable)|cod (amount )?not ready|future delivery|delivery reschedul|\bndr\b/i;
const ndrCount = (doc) => (doc.shipment?.events || []).filter((e) => NDR_RE.test(String(e?.status || "")) && !/pick ?up/i.test(String(e?.status || ""))).length;
shopifyOrderSchema.statics.ndrCount = ndrCount;
shopifyOrderSchema.post("init", function () {
  this.$locals.orig = {
    status: this.status,
    track: this.shipment?.trackStatus || "",
    awb: this.shipment?.awb || "",
    ndr: ndrCount(this),
  };
});
shopifyOrderSchema.pre("save", function () {
  const o = this.$locals.orig || {};
  const pn = require("../utils/integration/phone").orderPhone(this);
  if (pn !== (this.phoneNorm || "")) this.phoneNorm = pn;
  const track = this.shipment?.trackStatus || "";
  const hist = this.statusHistory || [];
  const now = new Date();
  if (this.isNew || o.status !== this.status) hist.push({ status: this.status, at: this.isNew ? this.statusChangedAt || this.orderDate || now : now, source: "status" });
  if (!this.isNew && track && track !== (o.track || "") && ["out_for_delivery", "in_transit"].includes(track)) hist.push({ status: track, at: now, source: "tracking" });
  if (hist.length !== (this.statusHistory || []).length) this.statusHistory = hist.slice(-60);
  this.$locals.change = {
    isNew: this.isNew,
    prevStatus: this.isNew ? "" : o.status || "",
    status: this.status,
    prevTrack: this.isNew ? "" : o.track || "",
    track: this.shipment?.trackStatus || "",
    awb: this.shipment?.awb || "",
    prevNdr: this.isNew ? 0 : o.ndr || 0,
    ndr: ndrCount(this),
  };
});
shopifyOrderSchema.post("save", function (doc) {
  // "Refund instead" (R4): a free replacement cancelled → refunds waiting for that make their credit note and become payable.
  if (doc.replacement && doc.status === "cancelled")
    setImmediate(() =>
      require("../utils/returns/refundInstead")
        .onReplacementCancelled(doc._id)
        .catch((e) => console.error(`[refund instead] ${doc.name}: ${e.message}`)),
    );
  // A free replacement that has just shipped: its items leave OrdexaGo's stock once (utils/returns/replacementStock).
  if (doc.replacement && !doc.replacement.stockOut && doc.status !== "cancelled")
    setImmediate(() =>
      require("../utils/returns/replacementStock")
        .stockOut(doc)
        .catch((e) => console.error(`[replacement stock] ${doc.name}: ${e.message}`)),
    );
  const ch = doc.$locals.change;
  doc.$locals.orig = {
    status: doc.status,
    track: doc.shipment?.trackStatus || "",
    awb: doc.shipment?.awb || "",
    ndr: ndrCount(doc),
  };
  if (
    !ch ||
    (!ch.isNew && ch.prevStatus === ch.status && ch.prevTrack === ch.track && !(ch.ndr > ch.prevNdr))
  )
    return;
  try {
    require("../utils/marketing/orderEvents").emitChange(doc, ch);
  } catch (e) {
    console.error(`[order events] ${e.message}`);
  }
});

module.exports = mongoose.model("ShopifyOrder", shopifyOrderSchema);
