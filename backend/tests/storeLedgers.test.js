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

test("shipping included in product prices: shared by value, each share at the product's own rate, total unchanged", () => {
  const { includeShipping } = require("../src/utils/shopify/invoice");
  const incl = (ls) => Math.round(ls.reduce((t, l) => t + l.rate * l.quantity * (1 + l.taxRate / 100), 0) * 100) / 100;
  // the bench: ₹19,999 at 5 % + ₹99 shipping → one line of ₹20,098 at 5 %
  const one = [{ rate: 19999 / 1.05, quantity: 1, taxRate: 5 }];
  includeShipping(one, 99);
  assert.ok(Math.abs(incl(one) - 20098) < 0.01, String(incl(one)));
  // a 5 % chair (₹10,000) and an 18 % lamp (₹2 × ₹2,500): ₹300 shipping split 2:1, each at its own rate
  const two = [{ rate: 10000 / 1.05, quantity: 1, taxRate: 5 }, { rate: 2500 / 1.18, quantity: 2, taxRate: 18 }];
  includeShipping(two, 300);
  assert.ok(Math.abs(two[0].rate * 1.05 - 10200) < 0.01);
  assert.ok(Math.abs(two[1].rate * 2 * 1.18 - 5100) < 0.01);
  assert.ok(Math.abs(incl(two) - 15300) < 0.02);
});

test("scan: the AWB is picked out of the codes on a label (Amazon's 2-D code isn't one)", () => {
  const { awbOf } = require("../src/utils/shopify/returns");
  assert.strictEqual(awbOf(["SE8XhHOV1z_001_v", "515334742538"]), "515334742538");
  assert.strictEqual(awbOf(["SE8XhHOV1z_001_v"]), "");
  assert.strictEqual(awbOf(["FMPC1234567890"]), "FMPC1234567890");
  assert.strictEqual(awbOf(["ABCDEFGH", "12345678901"]), "12345678901");
});
