const test = require("node:test");
const assert = require("node:assert");

test("advance on an order part-paid online: collect = total − paid online − advance (was total − advance)", async () => {
  const client = require("../src/utils/shopify/client");
  const real = client.gql;
  const sent = [];
  client.gql = async (store, q, v) => {
    sent.push(v);
    if (/^query/.test(q.trim()))
      return { order: { note: "", tags: ["CASHFREE - PARTIAL COD"], displayFinancialStatus: "PARTIALLY_PAID", paymentGatewayNames: ["Cashfree Payments"], customAttributes: [], currentTotalPriceSet: { shopMoney: { amount: "20098" } }, transactions: [{ kind: "SALE", status: "SUCCESS", gateway: "Cashfree Payments", amountSet: { shopMoney: { amount: "6599.6" } } }] } };
    return { orderUpdate: { userErrors: [] } };
  };
  delete require.cache[require.resolve("../src/utils/shopify/createOrder")];
  try {
    const C = require("../src/utils/shopify/createOrder");
    const r = await C.setAdvance({}, "gid://shopify/Order/1", { amount: 13498, reference: "bank" });
    assert.deepStrictEqual(r, { amount: 13498, collect: 0 });
    assert.match(sent[1].input.note, /Nothing to collect on delivery/);
    const r2 = await C.setAdvance({}, "gid://shopify/Order/1", { amount: 10000 });
    assert.strictEqual(r2.collect, 3498.4);
  } finally {
    client.gql = real;
    delete require.cache[require.resolve("../src/utils/shopify/createOrder")];
  }
});


