/**
 * Orders API v0 (getOrders + getOrderItems), for accounts where Amazon refuses the newer Orders API 2026-01-01
 * (Amazon supports v0 until 27 March 2027). Each v0 order is turned into the 2026-01-01 shape the sync already
 * reads, so everything after the search (lines, addresses, Easy Ship, invoices) works the same.
 * Buyer name and address come with a Restricted Data Token when the app has the restricted role.
 * v0 gives no package tracking, so an order shipped from Seller Central moves to Shipped without its AWB.
 */
const { call, rdtFor } = require("./client");

const PATH = "/orders/v0/orders";
const STATUS = {
  Pending: "PENDING",
  Unshipped: "UNSHIPPED",
  PartiallyShipped: "PARTIALLY_SHIPPED",
  Shipped: "SHIPPED",
  Canceled: "CANCELLED",
  Unfulfillable: "UNFULFILLABLE",
  InvoiceUnconfirmed: "INVOICE_UNCONFIRMED",
  PendingAvailability: "PENDING_AVAILABILITY",
};
const money = (x) => (x && x.Amount !== undefined ? { amount: String(x.Amount), currencyCode: x.CurrencyCode || "INR" } : undefined);
const num = (x) => Number(x?.Amount) || 0;

function address(a) {
  if (!a) return undefined;
  return {
    name: a.Name || "",
    companyName: a.CompanyName || "",
    addressLine1: a.AddressLine1 || "",
    addressLine2: a.AddressLine2 || "",
    addressLine3: a.AddressLine3 || "",
    city: a.City || "",
    stateOrRegion: a.StateOrRegion || "",
    postalCode: a.PostalCode || "",
    countryCode: a.CountryCode || "",
    phone: a.Phone || "",
  };
}

function itemOf(it) {
  const item = num(it.ItemPrice);
  const ship = num(it.ShippingPrice) + num(it.GiftWrapPrice) + num(it.CODFee);
  const disc = Math.abs(num(it.PromotionDiscount)) + Math.abs(num(it.ShippingDiscount)) + Math.abs(num(it.CODFeeDiscount));
  const cur = it.ItemPrice?.CurrencyCode || "INR";
  const m = (a) => ({ amount: String(Math.round(a * 100) / 100), currencyCode: cur });
  const qty = Number(it.QuantityOrdered) || 0;
  return {
    orderItemId: it.OrderItemId,
    quantityOrdered: qty,
    product: { asin: it.ASIN || "", title: it.Title || "", sellerSku: it.SellerSKU || "", price: { unitPrice: m(qty ? item / qty : 0) } },
    proceeds: item || ship || disc ? { proceedsTotal: m(item + ship - disc), breakdowns: [{ type: "ITEM", subtotal: m(item) }, { type: "SHIPPING", subtotal: m(ship) }, { type: "DISCOUNT", subtotal: m(-disc) }] } : undefined,
  };
}

// A v0 order (+ its items) in the 2026-01-01 shape.
function toV2026(o, items) {
  const bi = o.BuyerInfo || {};
  const regs = [];
  for (const c of bi.BuyerTaxInfo?.TaxClassifications || []) if (c.Value) regs.push({ entityType: "BUYER", taxRegistrationNumber: c.Value, legalName: bi.BuyerTaxInfo.CompanyLegalName || "" });
  if (o.BuyerTaxInformation?.BuyerTaxRegistrationId) regs.push({ entityType: "BUYER", taxRegistrationNumber: o.BuyerTaxInformation.BuyerTaxRegistrationId, legalName: o.BuyerTaxInformation.BuyerLegalCompanyName || "" });
  const programs = [...(o.EasyShipShipmentStatus ? ["AMAZON_EASY_SHIP"] : []), ...(o.IsPrime ? ["PRIME"] : []), ...(o.IsBusinessOrder ? ["AMAZON_BUSINESS"] : [])];
  return {
    orderId: o.AmazonOrderId,
    createdTime: o.PurchaseDate,
    lastUpdatedTime: o.LastUpdateDate || o.PurchaseDate,
    programs,
    salesChannel: { marketplaceId: o.MarketplaceId },
    buyer: { buyerName: bi.BuyerName || "", buyerEmail: bi.BuyerEmail || "", buyerCompanyName: bi.BuyerTaxInfo?.CompanyLegalName || o.BuyerTaxInformation?.BuyerLegalCompanyName || "" },
    recipient: { deliveryAddress: address(o.ShippingAddress) },
    proceeds: { grandTotal: money(o.OrderTotal) },
    payment: { paymentExecutions: [o.PaymentMethod, ...(o.PaymentMethodDetails || [])].filter(Boolean).map((p) => ({ paymentMethod: p })) },
    tax: { taxRegistrations: regs },
    fulfillment: {
      fulfillmentStatus: STATUS[o.OrderStatus] || String(o.OrderStatus || "").toUpperCase(),
      fulfilledBy: o.FulfillmentChannel === "AFN" ? "AMAZON" : "MERCHANT",
      fulfillmentServiceLevel: o.ShipmentServiceLevelCategory || "",
      shipByWindow: o.LatestShipDate ? { latestDateTime: o.LatestShipDate } : undefined,
      deliverByWindow: o.LatestDeliveryDate ? { latestDateTime: o.LatestDeliveryDate } : undefined,
    },
    packages: [],
    orderItems: items.map(itemOf),
  };
}

async function itemsOf(acc, orderId) {
  const out = [];
  let next = "";
  do {
    const r = await call(acc, "GET", `${PATH}/${encodeURIComponent(orderId)}/orderItems`, { query: next ? { NextToken: next } : {} });
    out.push(...(r.payload?.OrderItems || []));
    next = r.payload?.NextToken || "";
  } while (next);
  return out;
}

/**
 * searchOrders' query (2026-01-01 names) → getOrders; returns { orders, pagination } like searchOrders.
 * `token` is a Restricted Data Token for buyer details (or none).
 */
async function search(acc, query, token) {
  const q = query.paginationToken
    ? { MarketplaceIds: query.marketplaceIds, NextToken: query.paginationToken }
    : {
        MarketplaceIds: query.marketplaceIds,
        FulfillmentChannels: (query.fulfilledBy || []).includes("MERCHANT") ? "MFN" : undefined,
        CreatedAfter: query.createdAfter,
        LastUpdatedAfter: query.lastUpdatedAfter,
        MaxResultsPerPage: query.maxResultsPerPage,
      };
  const r = await call(acc, "GET", PATH, { query: q, token });
  const orders = [];
  for (const o of r.payload?.Orders || []) orders.push(toV2026(o, query.withItems === false ? [] : await itemsOf(acc, o.AmazonOrderId)));
  return { orders, pagination: { nextToken: r.payload?.NextToken || "" } };
}

// Restricted Data Token for getOrders (buyer info and shipping address).
const rdt = (acc) => rdtFor(acc, "GET", PATH);

module.exports = { search, rdt, toV2026, itemOf, PATH };
