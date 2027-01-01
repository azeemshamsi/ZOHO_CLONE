// 1 Jan 2027: Delhivery's bill CSV — total_amount is the charge (with fuel + GST), charged_weight is in grams,
// an RTO line holds the forward and RTO charges together.
const test = require("node:test");
const assert = require("node:assert");
const CC = require("../src/utils/shopify/courierCharges");

test("Delhivery CSV: amount from total_amount (not product_value), weight in kg, RTO line not an RTO leg", () => {
  const rows = [
    ["waybill_num", "client", "package_type", "product_value", "cod_amount", "status", "charged_weight", "charge_DL", "charge_RTO", "gross_amount", "total_amount", "order_id"],
    ['="21926210043396"', "SHIRAZ1 SURFACE", "Pre-paid", "2999.00", "0.00", "Delivered", "23007.22", "606.00", "0.00", "625.86", "738.51", "201772"],
    ['="21926210043046"', "SHIRAZ1 SURFACE", "COD", "2681.05", "2681.05", "RTO", "8657.99", "298.00", "298.00", "615.57", "726.37", "#200840-1"],
  ];
  const it = CC._fromTable(rows);
  assert.deepEqual(it[0], { awb: "21926210043396", amount: 738.51, weight: 23.007, rtoHint: false });
  assert.equal(it[1].amount, 726.37);
  assert.equal(it[1].rtoHint, false);
});
