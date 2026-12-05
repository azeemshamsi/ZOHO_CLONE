const test = require("node:test");
const assert = require("node:assert");
const E = require("../src/utils/returns/engine");

const base = () => ({
  returns: {
    windowDays: 7,
    saleNoReturn: true,
    saleTags: ["sale"],
    nonReturnableTags: ["custom-made"],
    reasons: [
      { code: "damaged_in_transit", label: "Damaged in transit" },
      { code: "defective", label: "Defective" },
      { code: "wrong_product", label: "Wrong product" },
      { code: "size_colour_exchange", label: "Size / colour exchange" },
      { code: "other", label: "Other" },
    ],
    reasonPolicies: [],
    bankDeductionPct: 5,
    refundDefault: "store_credit",
  },
});
const DAY = 86400000;
const delivered = Date.UTC(2026, 11, 1);

test("stages: allowed moves, reopen only by staff with the right pair, status follows the stage", () => {
  assert.ok(E.canMove("requested", "accepted"));
  assert.ok(!E.canMove("requested", "completed"));
  assert.ok(!E.canMove("completed", "accepted"));
  assert.ok(E.canMove("completed", "accepted", { reopen: true }));
  assert.ok(!E.canMove("completed", "requested", { reopen: true }));
  assert.ok(E.canMove("rejected", "requested", { reopen: true }));
  assert.strictEqual(E.statusOfStage("pickup_scheduled"), "pickup_booked");
  assert.strictEqual(E.statusOfStage("in_transit"), "picked_up");
  assert.strictEqual(E.statusOfStage("qc_completed"), "closed");
  assert.strictEqual(E.stageOf({ status: "approved" }), "accepted"); // old record without a stage
  assert.ok(E.BLOCKING.includes("completed") && !E.BLOCKING.includes("rejected") && !E.BLOCKING.includes("cancelled"));
});

test("rules: built from the old tags when none saved; SKU beats tag beats collection beats default", () => {
  const p = base();
  assert.strictEqual(E.ruleFor({ tags: ["custom-made"] }, p).action, "replacement_only");
  assert.strictEqual(E.ruleFor({ discount: 50 }, p).name, "Sale products");
  assert.strictEqual(E.ruleFor({ tags: [] }, p), null);
  p.returns.rules = [
    { name: "Everything", match: { kind: "default", values: [] }, action: "normal" },
    { name: "Lamps", match: { kind: "collection", values: ["Lamps"] }, action: "exclude", message: "Lamps can't be returned" },
    { name: "Glass", match: { kind: "tag", values: ["glass"] }, action: "replacement_only" },
    { name: "One SKU", match: { kind: "sku", values: ["SKU-1"] }, action: "normal" },
  ];
  assert.strictEqual(E.ruleFor({ sku: "sku-1", tags: ["glass"] }, p, { collections: ["lamps"] }).name, "One SKU");
  assert.strictEqual(E.ruleFor({ sku: "x", tags: ["glass"] }, p, { collections: ["lamps"] }).name, "Glass");
  assert.strictEqual(E.ruleFor({ sku: "x", tags: [] }, p, { collections: ["lamps"] }).name, "Lamps");
  assert.strictEqual(E.ruleFor({ sku: "x" }, p).name, "Everything");
});

test("per-reason windows: a line stays open for its longest reason; replacement-only lines get damage reasons only", () => {
  const p = base();
  p.returns.reasonPolicies = [{ code: "defective", windowDays: 30 }, { code: "size_colour_exchange", windowDays: 3, types: ["exchange"] }];
  const o = E.lineOffer({ tags: [] }, p, { deliveredMs: delivered, now: delivered + 10 * DAY });
  const by = Object.fromEntries(o.reasons.map((x) => [x.code, x]));
  assert.strictEqual(by.defective.open, true);
  assert.strictEqual(by.damaged_in_transit.open, false);
  assert.strictEqual(by.size_colour_exchange.window_days, 3);
  assert.deepStrictEqual(by.size_colour_exchange.types, ["exchange"]);
  const sale = E.lineOffer({ tags: ["sale"] }, p, { deliveredMs: delivered, now: delivered });
  assert.deepStrictEqual(sale.reasons.map((x) => x.code).sort(), ["damaged_in_transit", "defective", "wrong_product"]);
  assert.ok(sale.reasons.every((x) => x.types.join() === "replacement"));
  p.returns.rules = [{ name: "No returns", match: { kind: "tag", values: ["final"] }, action: "exclude", message: "Final sale" }];
  assert.strictEqual(E.lineOffer({ tags: ["final"] }, p, { deliveredMs: delivered }).excluded, true);
});

test("money: fee tiers, shipping only for the whole order, bonus for store credit, bank deduction, replacement = 0", () => {
  assert.strictEqual(E.feeFor({ kind: "percent", value: 10 }, 1000), 100);
  assert.strictEqual(E.feeFor({ kind: "fixed", value: 150, tiers: [{ from: 2000, value: 250 }] }, 1000), 150);
  assert.strictEqual(E.feeFor({ kind: "fixed", value: 150, tiers: [{ from: 2000, value: 250 }] }, 2500), 250);
  assert.strictEqual(E.feeFor({ kind: "fixed", value: 500 }, 300), 300); // never more than the value
  const p = base();
  p.returns.reasonPolicies = [{ code: "defective", refundShipping: true, fee: { kind: "percent", value: 10 }, storeCreditBonusPct: 5 }];
  const order = { shippingTotal: 99, lines: [{ lineId: "a", quantity: 2, total: 2000 }] };
  const whole = E.refundFor({ type: "return", items: [{ lineId: "a", quantity: 2, value: 2000 }], order, reason: "defective", method: "store_credit", policy: p });
  assert.deepStrictEqual([whole.itemsValue, whole.shipping, whole.fee, whole.bonus, whole.refund], [2000, 99, 200, 94.95, 1993.95]);
  const part = E.refundFor({ type: "return", items: [{ lineId: "a", quantity: 1, value: 1000 }], order, reason: "defective", method: "bank", charges: 50, policy: p });
  assert.deepStrictEqual([part.shipping, part.fee, part.charges, part.bankDeduction, part.refund], [0, 100, 50, 42.5, 807.5]);
  assert.strictEqual(E.refundFor({ type: "replacement", items: [{ lineId: "a", quantity: 1, value: 1000 }], order, reason: "defective", method: "store_credit", policy: p }).refund, 0);
  assert.strictEqual(E.unitPaid({ quantity: 3, total: 1000 }), 333.33);
});

test("R2: a replacement order is recognised by its mark or by both OrdexaGo tags (not by 'replacement' alone)", () => {
  const { isReplacement } = require("../src/utils/shopify/invoice");
  assert.strictEqual(isReplacement({ replacement: { label: "#1-R1" } }), true);
  assert.strictEqual(isReplacement({ tags: ["replacement", "replacement-of-201563"] }), true);
  assert.strictEqual(isReplacement({ tags: ["replacement"] }), false); // a store's own tag stays a normal order
  assert.strictEqual(isReplacement({ tags: [] }), false);
});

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

test("store sales ledgers: names read as Tally writes them; each line goes by its own rate", () => {
  const SL = require("../src/utils/storeLedgers");
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% Ex UP (Un Reg.)"), { rate: 18, registered: false, inter: true });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% Ex Up Reg."), { rate: 18, registered: true, inter: true });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% UP (Un Reg.)"), { rate: 18, registered: false, inter: false });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 18% UP Reg."), { rate: 18, registered: true, inter: false });
  assert.deepStrictEqual(SL.parseName("Invoice Sale @ 5% U.P. (UnReg.)"), { rate: 5, registered: false, inter: false });
  assert.strictEqual(SL.parseName("Sales"), null);
  const map = new Map([[SL.key(18, false, true), { account: "A18" }], [SL.key(5, false, true), { account: "A5" }]]);
  const lines = [{ taxRate: 18 }, { taxRate: 5 }, { taxRate: 12 }];
  const missing = SL.applyLedgers(map, lines, { registered: false, inter: true });
  assert.deepStrictEqual(lines.map((l) => l.account || ""), ["A18", "A5", ""]);
  assert.deepStrictEqual(missing, ["12% unregistered outside the state"]);
});
