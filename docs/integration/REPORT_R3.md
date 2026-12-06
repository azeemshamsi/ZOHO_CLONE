# Returns R3 and the fixes from your reply of 5 Dec — report (6 Dec 2026)

Test branch and test copy only, made-up data. Nothing on `main` or live. No keys in this file.

## 1. Your points from the R2 reply

| # | Point | What was done | Proof (test copy) |
|---|---|---|---|
| 1 | Replacements in sales numbers | Replacement orders are left out of the profit report's orders, units and revenue, which shows them apart ("N free replacements not counted"). The app API's `orders_count` leaves them out too, and the new `replacement_orders_count` counts them. Sales reports come from invoices, and a replacement is never invoiced. In Store → Orders (packing and shipping) they stay, with a **Replacement #…-R1** badge. | Covered by the R2 checks (no invoice) plus the badge in the screen check. |
| 2 | Stock for a replacement | When the replacement order ships (shipped, in transit, out for delivery or delivered — whichever comes first), its items leave OrdexaGo's stock **once**, by an inventory adjustment "Replacement sent" (to Cost of Goods Sold). The order is marked in one atomic step, so later saves, syncs and tracking updates can't take it twice. Items that don't track stock are skipped and noted. The returned item is **not** put back by the scan; it comes back once, through QC, in R4. | Stock-tracked test item, 10 in stock. Not shipped: 10. Shipped: **9**. Delivered plus another save: **9**. Parcel scanned back in: **9** (nothing put back). |
| 3 | Credit-note guard on an invoiced order | Run: a made-up order was invoiced (INV-11), and its parcel was scanned back in. | See point 4. |
| 4 | Guard per item, not per order | The credit note now goes item by item. Items sent as a replacement or exchange aren't credited; every other item still is. Shipping isn't credited when part of the order was replaced. The warning names the replaced items and their amounts. If an invoice line can't be matched to an item, nothing is credited automatically, and the warning lists every invoice line and the replaced items, so staff credit exactly the right ones. | One order: a chair (refund return) and a stool (replacement). The credit note has **only the chair**. Warning: "Not credited (sent as replacement / exchange): 1 × TEST-REPL-07 (₹1,999.00)". |
| 5 | Cancelling a return after the replacement | Once the replacement has shipped, been delivered or come back (or its AWB was scanned at handover), **cancel is refused** (`replacement_shipped`). Before it ships, cancelling puts the replacement order **on hold**: Mark Packed / Ready to ship / Shipped, booking a courier and the handover scan are all refused until it's cancelled in Shopify. The order shows "ON HOLD" in the list and the reason in the order. Its delivery challan is cancelled and kept on file. | Shipped replacement: cancel → 409. Unshipped: cancel → hold; packing refused, handover scan refused, challan cancelled. |
| 6 | Opswarex import | The plan is now **the full return history**, not 90 days. The R1 report is corrected. The import tool never had a date limit. Rows whose order isn't in OrdexaGo (orders from before OrdexaGo started syncing) are listed and not imported. Nothing can be requested in OrdexaGo for those orders anyway, because the order isn't there. | — |
| 7 | Error codes | HANDOVER **§13** lists every code with its HTTP status, when it's used and since which version. Changes are marked: `reason_not_allowed` / `type_not_allowed` (v4), and `window_passed` and `quantity_too_high` widened in v4. The fixed order of checks is written out. No code changed in v6. | — |

## 2. R3 — courier pickup on the return record (built)

- **Book pickup** on an accepted return. The pickup covers **that return's items only**, not the whole order. Its courier reference is the return number (RR-…, then RR-…-2 if booked again).
  - **By API:** with the couriers that support reverse pickups by API (Shiprocket, Delhivery, Blue Dart, DTDC, Shadowfax, Velocity).
  - **On the courier's portal:** with **any** courier — staff enter the AWB. This includes **Bigship**, which has no reverse-pickup API in OrdexaGo.
  - **Package:** worked out from the products, or entered.
  - **Return address:** goes back to you, or to the seller for a seller's product, as with order pickups.
- The return moves to **pickup scheduled**. The app sees `pickup_booked` (webhook `return.pickup_booked`), and `pickup` gains `booked_at` and `tracking_status`.
- **Pickup slip:** 4x6 PDF with the AWB barcode, from the customer to the return address, with the items. It's the courier's own label when the courier gives one.
- **Cancel pickup:** cancelled with the courier while it hasn't been picked up. The return goes back to accepted, and the cancelled pickup is kept in its history. Cancelling the whole return also cancels its pickup first.
- **Tracking** (every 2 hours, with the other tracking, or **Refresh tracking**) moves the return to picked up → on the way back → **received**.
- **Scanning the pickup's AWB** at Store → Close Returns receives **that return only**. The order keeps its status, so a return of 1 of 2 items doesn't close the order.
- **refund_only** returns can't get a pickup.
- **Screens** (Customer App → Rules):
  - **Settings per reason:** window, types, refund methods, refund of shipping, restocking fee, store-credit bonus, help text, internal note, on/off. Auto-approve stays locked off.
  - **Product rules:** name, match by SKU / tag / sale / collection / default, action, reasons, window, message, on/off. Rules are switched off, never deleted.

## 3. Test results (test.ordexago.com)

- **API self-test: 184 passed, 0 failed.** There are 25 new checks:
  - 14 for your points 2–5.
  - 10 for R3:
    - couriers listed
    - a courier with no API sends you to its portal
    - pickup for the return's items
    - the app sees `pickup_booked` and the AWB
    - pickup slip PDF
    - cancel, then book again with its own reference
    - the pickup AWB scan receives only that return
    - the order stays delivered
    - refund-only can't get a pickup
  - 1 changed R2 check: a delivered replacement can't simply be cancelled.
- **Screens: 58 passed, 0 failed.** The 4 new checks cover booking the pickup on the return (slip and cancel offered), the per-reason window saved and seen by the app, and a product rule saved from the screen. The existing screens still pass.
  - On the way, the product-rule save was refused because the rule had no values (correct). The screen now waits until each rule has its values.
- **Unit tests: 237 passed.**
- The live service stayed up through every deploy.

## 4. Not verified yet

- **Booking by courier API.** The test copy has no courier accounts with real keys, so only the portal path was run. The API path uses the same courier code as order reverse pickups, which already run on live. It needs one real booking per courier India uses.
- **Courier tracking of return pickups.** Only the scan path was run. Tracking uses the same courier calls as order reverse pickups.
- **After "received".** QC, damaged stock, restocking and the refund's credit note for a return received through its own pickup come in **R4**. Until then, a return received this way has no automatic credit note or stock coming back.
- **Collection rules** still need order lines to carry collections (R5).
- **Stock in a second company.** The stock comes out of the company that invoiced the original order, or the store's company if it wasn't invoiced. Only one company was tested.

## 5. Proposal (not built) — a replacement fails and the customer wants their money back

**Today:** the original item counts as replaced. The replacement order offers only another replacement. The return can't be edited.

**Proposed: "Refund instead" — staff-only, admins (or a new `returns.refund_exception` permission).**

1. **Where it can be used:** on a replacement / exchange return, in one of two cases. It's not available anywhere else.
   - **(a)** The replacement order hasn't shipped. It's put on hold and must be cancelled in Shopify.
   - **(b)** The replacement **came back**: received and checked in through QC (R4), against a damage report on the replacement order.
2. **Required:** a note (why), plus the refund method, under the reason's rules.
3. **What it does:**
   - The original return is marked **converted** (kept, never deleted; its history says by whom and why).
   - A **linked refund return** is made for the same line and quantity, valued at what the customer paid on the original order. It starts accepted, with the refund to issue.
   - The quantity is counted once: the converted return stops blocking it, and the refund return blocks it instead. The item still can't be requested a third time.
4. **It can never end with both a refund paid and the replacement kept.**
   - The refund becomes payable ("refund to issue") only when case (a) is confirmed — the replacement order is cancelled in Shopify (seen by the sync) — or case (b) is done: the replacement unit was received through QC.
   - Before that, the refund return waits with "replacement still with the customer".
   - The credit note for the original sale is made then, for that item only.
5. **Audit:** an audit-log entry with who, when, the note, both return numbers and the amount, and the history line on both returns. The app sees the original as `closed` (unchanged) and a new return of type `return` with `source: "staff"`.
6. **Not allowed:** a second conversion on the same return, converting a return already refunded, or converting while the replacement is out for delivery.

**The owner decides.** Nothing of this is built.

## 6. Questions

- **Reverse-pickup couriers India uses** — still open. Bigship works through the portal path (enter the AWB). If India books returns with a courier not in the list above, tell us before R4.
- Accountant: challan or nothing; store-credit booking — still open.

Next: **R4** — inwarding, QC, damaged stock, missing claims, and the refund credit note after QC.
