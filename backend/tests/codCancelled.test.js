const test = require("node:test");
const assert = require("node:assert");
const { payment } = require("../src/utils/shopify/sync");

test("COD order cancelled before delivery (Shopify: Voided, total 0) stays COD", () => {
  const o = { displayFinancialStatus: "VOIDED", paymentGatewayNames: ["manual"], tags: ["CASHFREE - LOW RISK"], transactions: [{ kind: "AUTHORIZATION", status: "SUCCESS", gateway: "manual", amountSet: { shopMoney: { amount: "3397" } } }] };
  assert.equal(payment(o, 0).paymentMode, "cod");
  assert.equal(payment(o, 3397).paymentMode, "cod");
});

test("Prepaid order stays prepaid; cancelled with nothing paid online and no COD sign is not called prepaid wrongly when COD tagged", () => {
  const paid = { displayFinancialStatus: "PAID", paymentGatewayNames: ["Cashfree"], tags: [], transactions: [{ kind: "SALE", status: "SUCCESS", gateway: "Cashfree", amountSet: { shopMoney: { amount: "100" } } }] };
  assert.equal(payment(paid, 100).paymentMode, "prepaid");
  const codTag = { displayFinancialStatus: "VOIDED", paymentGatewayNames: ["manual"], tags: ["CASHFREE - COD"], transactions: [] };
  assert.equal(payment(codTag, 0).paymentMode, "cod");
});
