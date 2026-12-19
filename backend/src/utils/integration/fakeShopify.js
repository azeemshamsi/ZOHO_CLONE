/**
 * Test copy only: made-up Shopify orders in the exact shape Shopify's API returns, so they go through the real
 * intake code (utils/shopify/sync normalise + upsert) — payment mode, discounts, COD, partial payments.
 */
let seq = 900000;
const money = (n) => ({ shopMoney: { amount: String(Math.round(n * 100) / 100) } });

// pay: cod | cod_tagged | prepaid_cashfree | store_credit_cod | store_credit_online
function fakeOrder({ number, phone, name = "Test Customer", email = "", lines, pay = "cod", tags = [], createdAt = new Date(), address = {}, codPaid = false, gid }) {
  const n = number || ++seq;
  let subtotal = 0;
  let disc = 0;
  const nodes = lines.map((l, i) => {
    const qty = l.quantity || 1;
    subtotal += l.price * qty;
    disc += l.discount || 0;
    return {
      id: `gid://shopify/LineItem/${n}${i + 1}`,
      title: l.title || l.sku,
      variantTitle: l.variant || "",
      sku: l.sku,
      quantity: qty,
      currentQuantity: qty,
      unfulfilledQuantity: qty,
      vendor: l.vendor || "Wooden Twist",
      image: l.image ? { url: l.image } : null,
      originalUnitPriceSet: money(l.price),
      discountAllocations: l.discount ? [{ allocatedAmountSet: money(l.discount) }] : [],
      taxLines: [{ ratePercentage: 18 }],
      product: { id: `gid://shopify/Product/${l.productId || 7000 + i}`, productType: l.productType || "Furniture", tags: l.tags || [], category: null },
      variant: { id: `gid://shopify/ProductVariant/${l.variantId || 8000 + i}`, sku: l.sku, inventoryItem: { harmonizedSystemCode: "9403" } },
    };
  });
  const total = Math.round((subtotal - disc) * 100) / 100;
  const tx = [];
  let status = "PENDING";
  let gateways = ["manual"];
  const allTags = ["from-app", "mobile-app", ...tags];
  if (pay === "cod" || pay === "cod_tagged") {
    if (pay === "cod_tagged") allTags.push("COD");
    if (codPaid) {
      tx.push({ kind: "SALE", status: "SUCCESS", gateway: "manual", amountSet: money(total) });
      status = "PAID";
    }
  } else if (pay === "prepaid_cashfree") {
    gateways = ["Cashfree Payments"];
    tx.push({ kind: "SALE", status: "SUCCESS", gateway: "Cashfree Payments", amountSet: money(total) });
    status = "PAID";
  } else if (pay === "store_credit_cod") {
    const credit = Math.min(500, total);
    gateways = ["shopify_store_credit", "manual"];
    allTags.push("COD");
    tx.push({ kind: "SALE", status: "SUCCESS", gateway: "shopify_store_credit", amountSet: money(credit) });
    status = "PARTIALLY_PAID";
    if (codPaid) {
      tx.push({ kind: "SALE", status: "SUCCESS", gateway: "manual", amountSet: money(total - credit) });
      status = "PAID";
    }
  } else if (pay === "store_credit_online") {
    const credit = Math.min(500, total);
    gateways = ["shopify_store_credit", "Cashfree Payments"];
    tx.push({ kind: "SALE", status: "SUCCESS", gateway: "shopify_store_credit", amountSet: money(credit) }, { kind: "SALE", status: "SUCCESS", gateway: "Cashfree Payments", amountSet: money(total - credit) });
    status = "PAID";
  }
  const paid = tx.filter((t) => t.status === "SUCCESS").reduce((a, t) => a + Number(t.amountSet.shopMoney.amount), 0);
  const addr = { name, company: "", address1: address.address1 || "12 Test Lane", address2: address.address2 || "", city: address.city || "Saharanpur", province: address.province || "Uttar Pradesh", provinceCode: "UP", zip: address.zip || "247001", country: "India", countryCodeV2: "IN", phone };
  const at = new Date(createdAt).toISOString();
  return {
    id: gid || `gid://shopify/Order/${5550000000000 + n}`,
    name: `#${n}`,
    number: n,
    createdAt: at,
    updatedAt: new Date().toISOString(),
    processedAt: at,
    cancelledAt: null,
    cancelReason: null,
    displayFinancialStatus: status,
    displayFulfillmentStatus: "UNFULFILLED",
    returnStatus: "NO_RETURN",
    email,
    phone,
    note: "",
    tags: allTags,
    paymentGatewayNames: gateways,
    currencyCode: "INR",
    customAttributes: [],
    customer: { displayName: name, email, phone },
    shippingAddress: addr,
    billingAddress: addr,
    subtotalPriceSet: money(subtotal - disc),
    totalDiscountsSet: money(disc),
    totalShippingPriceSet: money(0),
    totalTaxSet: money(Math.round((total - total / 1.18) * 100) / 100),
    currentTotalPriceSet: money(total),
    totalOutstandingSet: money(Math.max(0, total - paid)),
    fulfillments: [],
    transactions: tx,
    lineItems: { nodes },
  };
}

module.exports = { fakeOrder };
