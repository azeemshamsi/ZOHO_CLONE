# Returns R1 — report (4 Dec 2026)

Test branch and test copy only, made-up data. Nothing on `main` or live. No keys in this file.

## What was built

1. **One return record for every source.**
   - The customer app's returns and Store → Returns (whole-order "return created" / "scan back in") now write the same return record, so there is one list.
   - Each record carries `source`: app, staff, order (Store → Returns), portal, shopify, rto or import.
   - The old screens work as before. No record was deleted or renamed. Existing ids, fields, statuses and webhooks are unchanged.
2. **Detailed stages, checked on the server:** requested → accepted → pickup scheduled → picked up → in transit → received → QC completed → refund pending → refunded → completed, plus rejected, cancelled and RTO in transit.
   - Only the allowed moves are accepted. Staff can reopen (rejected / cancelled → requested, completed → accepted), but only with a reason, and that is logged.
   - The app's `status` still follows the stage (table in openapi.json). The `return.*` webhooks fire exactly as before.
   - A one-time migration gave existing test records their stage.
3. **Product rules.**
   - A rule can match by SKU, tag, sale (discounted or sale-tagged), collection, or default. When several match, the most specific one applies.
   - Actions are **normal**, **replacement only** (damage / defect / wrong product) or **exclude**, each with a customer message.
   - A rule can also limit the reasons and change the window.
   - Two rules with the same name are refused. If no rules are saved, the current sale and custom-made settings apply as before.
4. **Per-reason policies.** For each reason: help text for the customer, an internal note, its own window, the types allowed, the refund methods allowed, refund of shipping (only when the whole order comes back), a restocking fee (percent or fixed, with tiers by value), a store-credit bonus, and an order.
   - **Auto-approve is built but locked off.** Saving it as "on" is refused until the owner approves.
5. **Eligibility.**
   - Requests open only after delivery. The window counts from the delivery time, per reason, so a line stays open for its longest reason.
   - Each line shows its reasons, with each reason's window and allowed types.
   - **An item already returned, replaced or refunded can't be asked for again.** Before R1 only *open* requests blocked an item. Now completed and imported ones do too.
6. **Money (worked out, never paid automatically).** Refund = what the customer paid for the items + shipping (whole order only, if the reason allows) − restocking fee − other charges.
   - Store credit adds the reason's bonus; a bank refund takes off the bank deduction (5 %).
   - Replacements and exchanges refund nothing.
   - The items' value comes from Shopify's line totals, which already spread order-level discounts over the lines.
   - Staff approving a return get this figure and can still enter another amount; the change is logged.
7. **Replacement parcels and credit notes.** Scanning a parcel back in Store → Returns makes a credit note for the order's invoice. If the order has a replacement or exchange, that credit note is now **not** made automatically, with a warning for staff, until India's accountant decides how replacements are booked.
8. **Moving over from Opswarex** — see the plan below. The import tool is built and tested.

## App API — additions only (openapi.json is updated on test)

| Where | Added |
|---|---|
| Return object | `stage`, `stage_label`, `source`, `money` {items_value, shipping, restocking_fee, charges, store_credit_bonus, bank_deduction, refund_amount, method}, `history[].stage`; `type` may now also be `refund_only` (staff-made only) |
| `GET /returns` | filter `stage` |
| `GET /orders/{ref}/returns/eligibility` | per line: `unit_paid`, `rule`, `deadline`, `reasons[]` (code, label, help_text, window_days, window_ends, open, types) |
| `GET /returns/policy` | `reason_policies[]`, `product_rules[]` |
| Errors | `409 window_passed` (that reason's window has ended) |
| Webhooks `return.*` | `data.stage` |

Nothing was renamed or removed. `allowed_reasons` now lists only reasons still open for that line, and the same request rules apply as before.

## Test results (test.ordexago.com, 4 Dec 2026)

- **API self-test: 131 passed, 0 failed.** The 21 new R1 checks cover:
  - stage and stage history
  - a returned item can't be asked for again
  - duplicate rule names and auto-approve refused
  - a per-reason 30-day window with every other reason closed (`window_passed`)
  - refund = value − 10 % fee − ₹100 charges + 5 % store-credit bonus
  - an excluded product shows the rule's message
  - Store → Returns "return created" appears in the one list, and scanning it back completes it
  - an Opswarex import (dry run, real run, item blocked, second import skipped, nothing to refund)
- **Screens clicked in a browser: 43 passed, 0 failed** (the existing Customer App screens still work on top of R1).
- **Unit tests: 231 passed** (4 new for the return engine).
- The live service stayed up through the deploy.

## Not verified yet

- **The replacement credit-note guard was not run against an invoiced order.** The test orders aren't invoiced. The code path is simple, but it isn't proven.
- **Collection rules** work when a line's collections are known. Order lines don't carry Shopify collections yet. They arrive with the Shopify sync work in R5, so until then use tag or SKU rules.
- **There are no staff screens yet** for the rules, per-reason settings, stages, or making a return. They come in R2; R1 settings are saved through the policy API.

## Moving over from Opswarex returns (plan)

1. **Before the switch:** export from Opswarex **the full return history** (order number, SKU, quantity, type, state, Opswarex id, date). *Changed 6 Dec 2026 (was: the last 90 days) — longer per-reason windows and staff exceptions after the window could otherwise let an older item be refunded or replaced twice.*
2. **Finished in Opswarex** (returned, replaced or refunded): import them with OrdexaGo's import tool. Each becomes a *completed* return record, source `import`, refund "none — settled in Opswarex". Those items then **can't be asked for again or paid again** in OrdexaGo.
   - The tool runs as a dry run first and shows what it would do.
   - Importing the same Opswarex id twice is skipped.
   - Rows whose order or SKU can't be found, or whose quantity is more than is left, are listed and not imported.
3. **Still open in Opswarex at the switch:** finish them in Opswarex (recommended), then import them as in step 2.
   - If India would rather close Opswarex returns on the same day, import them with state `open_in_opswarex`. They also block the items in OrdexaGo.
   - Staff then finish them in OrdexaGo by hand, because their history and photos stay in Opswarex.
4. **Switch order:** stop new requests in Opswarex → import → switch the app to OrdexaGo's return endpoints. The app already uses them on test.
5. **Live:** the import runs on live only after the owner approves R1 for live, with a backup first.

## Questions

None that change R2. Still open from the earlier files: the reverse-pickup couriers India uses (OrdexaGo supports Shiprocket, Delhivery, Blue Dart, DTDC, Shadowfax and Velocity), and the accountant's decisions on replacement challans and store-credit booking.

Next: **R2** — staff screens: list, detail, edit, reopen, staff-made returns, replacement orders.
