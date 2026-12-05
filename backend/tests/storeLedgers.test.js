const test = require("node:test");
const assert = require("node:assert");
const SL = require("../src/utils/storeLedgers");

test("store sales ledgers: names read as Tally writes them; each line goes by its own rate", () => {
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% Ex UP (Un Reg.)"), { rate: 18, registered: false, inter: true });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% Ex Up Reg."), { rate: 18, registered: true, inter: true });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% UP (Un Reg.)"), { rate: 18, registered: false, inter: false });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% UP Reg."), { rate: 18, registered: true, inter: false });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 5% Ex Up (Un Reg.)"), { rate: 5, registered: false, inter: true });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 5% Ex Up Reg."), { rate: 5, registered: true, inter: true });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 5% U.P. (UnReg.)"), { rate: 5, registered: false, inter: false });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 5% UP Reg."), { rate: 5, registered: true, inter: false });
  assert.strictEqual(SL.parseName("Sales"), null);
  const map = new Map([[SL.key(18, false, true), { account: "A18" }], [SL.key(5, false, true), { account: "A5" }]]);
  const lines = [{ taxRate: 5 }, { taxRate: 18 }, { taxRate: 12 }];
  const missing = SL.applyLedgers(map, lines, { registered: false, inter: true });
  assert.deepStrictEqual(lines.map((l) => l.account || ""), ["A5", "A18", ""]);
  assert.deepStrictEqual(missing, ["12% unregistered outside the state"]);
});

test("shipping is taxed at 18 % even when every item is 5 % (store setting; -1 = highest item rate)", () => {
  const { shippingRate } = require("../src/utils/shopify/invoice");
  const five = [{ taxRate: 5 }, { taxRate: 5 }];
  assert.strictEqual(shippingRate({ invoice: {} }, five), 18);
  assert.strictEqual(shippingRate({ invoice: { shippingTaxRate: 18 } }, five), 18);
  assert.strictEqual(shippingRate({ invoice: { shippingTaxRate: -1 } }, five), 5);
  assert.strictEqual(shippingRate({ invoice: { shippingTaxRate: 5 } }, [{ taxRate: 18 }]), 5);
});
