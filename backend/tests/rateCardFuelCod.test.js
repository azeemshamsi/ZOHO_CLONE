const test = require("node:test");
const assert = require("node:assert");
const R = require("../src/utils/couriers/rates");

test("DTDC: fuel on freight + COD, billed weight rounded up — matches the bill", () => {
  const rc = { volumetric_divisor: 4736, rate_type: "slab", extras: { gst_pct: 18, cod_pct: 1.5, fuel_surcharge_pct: 5, fuel_on_cod: true }, zones: [{ zone: "A", slabs: [{ up_to_kg: 37, price: 350 }], additional_per_kg: 19 }] };
  const t = (w, v, cod) => Math.round(R.computeRateCard(rc, { zone: "A", cw: R.chargeableWeight({ weight: w }, rc).weight, orderValue: v, isCod: cod }).total * 10) / 10;
  assert.strictEqual(t(33.84, 8598, true), 593.4);
  assert.strictEqual(t(37.8, 3324, false), 457.2);
  assert.strictEqual(t(26.05, 2598, true), 481.9);
  assert.strictEqual(t(54.33, 6076, true), 970.3);
});
