# Returns R2 — report (4 Dec 2026)

Test branch and test copy only, made-up data. Nothing on `main` or live. No keys in this file.

## What was built

1. **One return list for staff** (Store → Customer App → Return requests).
   - Tabs by stage, each with its count: Waiting for you, Accepted, Pickup scheduled, On the way back, Received, Refund to issue, Completed, Rejected, Cancelled, All.
   - One search box finds a return by its number, the order number, the pickup AWB, the order's AWB, the phone, or the customer's name.
   - A type filter (return, replacement, exchange, refund only). Each row shows where the return came from (customer app, staff, Store → Returns, Opswarex…).
2. **Return detail.**
   - Shows the stage, the source, and any staff exception note.
   - Shows the refund worked out from the rules: items, shipping, restocking fee, other charges, store-credit bonus, bank deduction, total.
   - The approve / pickup / picked up / close / refund-issued buttons work as before.
3. **Staff-made returns.**
   - **New return** on the list, or **Create return** on an order (Store → Orders, delivered / shipped / RTO / returned orders).
   - Staff find the order by number or AWB, pick items and quantities, and choose a type: return, replacement, exchange, or **refund only** (no pickup). Then a reason, the refund method and any other charges.
   - The return starts as **accepted** and the app gets `return.approved`.
   - **Outside the rules** (after the window, or a reason not offered for that product), the return can't be saved without an **exception note**. The note is kept on the return with the staff name.
4. **Edit** a return before pickup (requested, accepted, pickup scheduled).
   - Staff can change the type, reason, items/quantities, what the customer wants instead, the note, the refund method or the charges.
   - Everything is checked again, including windows as they stood on the day the customer asked. The refund is worked out again.
   - The change is written in the return's history (old → new, with the reason given) and in the audit log.
5. **Cancel and reopen**, both only with a reason.
   - Cancel works from requested, accepted or pickup scheduled.
   - Reopen works from rejected or cancelled (back to requested) and from completed (back to accepted).
   - Nothing is deleted.
6. **Slip** — a one-page PDF with the return number, order, customer, address and items. It is a placeholder. The courier pickup slip with a barcode comes in R3.
7. **Free replacement orders** (button **Replacement order…** on an accepted replacement or exchange).
   - **On live:** a Shopify order made from a draft order at **100 % discount**, marked paid, tagged `replacement`, `replacement-of-<order no.>` and the return number. The note says "nothing to collect — not COD".
   - **On test:** a made-up order goes through the same intake code, because the test copy has no Shopify connection.
   - **Shown as `#<original>-R1`** in OrdexaGo, on the return and on the order. Shopify gives the order its own number, and the label is ours, because Shopify doesn't let an app name orders.
   - **Never COD, never collects money.** OrdexaGo reads an order with both OrdexaGo tags as prepaid with ₹0 to collect, even if Shopify says otherwise. A store's own `replacement` tag alone changes nothing.
   - **Never invoiced, so it is never in sales.** Creating an invoice for it is refused with a clear message, which also keeps it out of sales reports and GST.
   - **Flagged for store credit and marketing.** The order is marked so the store-credit and marketing work (M2 / M5) can leave it out. Those parts aren't built yet.
   - **No credit note for the original sale.** The R1 guard stays: the original sale isn't credited when it has a replacement.
   - **Booked as a zero-value delivery challan** (DC-00001 …, ₹0, one line per item). This is a **setting** in Rules: "Zero-value delivery challan" or "Nothing", so the accountant's answer doesn't need a code change. A challan makes no ledger entry, because its value is nil.
   - Making a second replacement order for the same return is refused.
   - After the replacement order is made, the return can't be edited. Cancelling the return **cancels its challan, which is kept on file**. The Shopify order has to be cancelled in Shopify, and the history says so.
   - **A damaged replacement can still be reported.** Once delivered, the replacement order offers only the damage / defect / wrong-product reasons, and only for another replacement, because nothing was paid.
8. **Store → Orders:** a replacement order shows a notice: "Free replacement #…-R1 for #… (return RR-…) — nothing to collect, not invoiced".

## App API — additions only (openapi.json updated on test)

| Where | Added |
|---|---|
| Return object | `replacement_order` {name, label} or null |
| Order object | `replacement_for` {order_name, return_number, label} or null |
| Behaviour | staff-made returns arrive with `source: "staff"`, already approved (`return.approved`); a delivered replacement order offers replacement only |

Nothing was renamed or removed. HANDOVER.md is at version 5.

## Test results (test.ordexago.com, 4 Dec 2026)

- **API self-test: 154 passed, 0 failed** (23 new for R2). The new checks cover:
  - stage counts
  - search by order number and by customer name with a type filter
  - a staff-made return with a bank refund (₹5,000 − 5 % = ₹4,750)
  - an edit to 2 items (₹9,500, logged)
  - editing to more than was bought (refused)
  - cancel without a reason (refused) and with one
  - reopen
  - the slip PDF
  - a staff return after the window: refused without a note, made with one
  - the replacement order: ₹0, prepaid, tagged, `#…-R1`, a ₹0 challan
  - a second replacement order (refused)
  - invoicing the replacement (refused)
  - the API showing `replacement_order` and `replacement_for`
  - a delivered replacement offering replacement only
  - no edits after the replacement
  - cancelling the return cancels its challan
  - the challan / none setting
- **Screens clicked in a browser: 54 passed, 0 failed.** The 11 new checks cover:
  - every stage tab loads, with counts
  - New return: find the order, choose a quantity and type, make it
  - edit (logged)
  - Replacement order (#…-R1, challan ₹0)
  - no Edit afterwards
  - cancel needs a reason, and cancels the challan
  - reopen
  - search
  - "Create return" from an order opens the form for that order
  - all of the R1 screens still pass
- **Unit tests: 232 passed** (1 new: a store's own `replacement` tag alone does not make an order a free replacement).
- The live service stayed up through the deploy.
- **Fixed on the way:** the test copy's webhook receiver kept only the last 100 events, and R2 made enough events to push the return webhooks out before they were checked. It now keeps 500. This only affects the test copy.

## Not verified yet

- **The live Shopify path for replacement orders hasn't run.** That covers the draft at 100 % discount completed as paid, the tags, and finding a different SKU for an exchange. The test copy has no Shopify connection. This is part of the real-Shopify test proposed for R5 (a development store).
  - It uses the same draft-order calls as phone orders, which already work on live.
  - **Open point:** whether Shopify emails the customer an order confirmation for the ₹0 order depends on the store's notification settings. It needs checking in the dev-store test.
- **Stock:** Shopify reduces stock for the replacement order, as for any order. The challan is a document only and doesn't move OrdexaGo stock.
- **Store credit and marketing exclusions** are a flag on the order. They take effect when M2 / M5 are built, and are tested then.
- **The replacement credit-note guard on an invoiced order** (from R1) is still not run against an invoiced order.
- **Screens for product rules and per-reason settings** (windows, fees, refund methods, bonus) aren't built. R1's report said they would come in R2, but R2's approved list didn't include them, and they are still set through the policy API. **I'll add them with R3** unless you'd rather they wait.
- Replacement orders appear in Store → Orders like any order, at ₹0, so they can be packed and shipped. Order counts on the dashboard include them.

## Questions

None that change R3. The accountant's decision (challan or nothing) is now a setting, defaulting to the zero-value challan India asked for.

Next: **R3** — pickup on the return record and the pickup slip (courier only, the six reverse couriers already supported; Bigship flagged before starting).
