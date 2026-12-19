# Returns R4 and "Refund instead": report (8 Dec 2026)

This work is on the test branch and the test copy only, with made-up data. No keys are in this file.

One thing went to live separately, with the owner's written approval of 7 Dec: the **credit-note ledger fix** (section 6). No returns work went to live.

## 1. Your reply of 7 Dec

| Point | Done |
|---|---|
| Credit-note ledger fix on live | **Live on 8 Dec**, after a backup (Superadmin → Back up now). Only that fix went to main. Section 6 has the list for your accountant and the real-parcel check. |
| "Refund instead" (REPORT_R3 §5) | **Built with R4, on test.** Every safeguard from §5 is in. It goes live together with the returns system. |
| Reverse-pickup couriers | The owner answered: **all couriers connected in OrdexaGo**. Staff choose one at the time of each pickup, by price and serviceability. The R3 pickup screen already does this: it shows every courier with its quote, plus "book on the courier's portal" for those without an API. |
| R4 | Built (section 2). |

## 2. R4: inwarding, quality check, damaged stock, missing claims

**Where:** Customer App now has three more tabs: **Inwarding & QC**, **Damaged stock** and **Missing claims**. The QC also opens from a return itself (**Quality check…**).

**Inwarding sheet (RIM-0001):**
- Staff open a sheet for each sitting. **Open / continue today's sheet** reuses the open one.
- Each parcel is scanned or typed in by its **return number**, **pickup AWB** or **order number**.
- A return still on its way back is marked **received** when it's added. It's the same move the pickup scan makes, and the app gets `return.closed`.
- A return can be on one sheet only. Adding it twice says so.
- Closing a sheet stops new entries.

**Quality check, per line:**
- **Good / damaged / missing.** They must add up to the quantity expected.
- **Rack for the good units.** The suggestion is the rack where the item already sits most; any rack can be chosen. Racks in the damaged-stock warehouse aren't offered.
- **Note.** It's required for damaged (or a photo) and for missing.
- **Photos.** Taken with the phone camera. The customer's own photos are shown beside the check.
- **Save draft** keeps the entries. **Complete QC** finishes it and can't be undone.

**Stock comes back only through the QC:**
- **Good units:** back in stock with the inventory adjustment "Return received (QC good)", then put away on the chosen rack.
- **Damaged units:** into the company's **"Damaged stock"** warehouse, made automatically the first time. They stay in the books but are **never offered for sale**: Shopify, Amazon and Flipkart stock all leave them out.
- **Stock company:** the company that invoiced the order. The item is the one on the invoice line, so the stock and the credit note always match.
- **Not put back:** items that don't track stock, and SKUs with no OrdexaGo item. Both are noted on the return.

**Missing units:** a **claim (CLM-00001)** is made with the courier, AWB, items and value.
- It moves: open → filed with the courier (their ticket number) → settled (the amount paid) or rejected.
- Nothing is posted to the books. Settlement booking is for the accountant (section 5).

**Credit note after QC:**
- Made for a **return (refund)** only, covering the **received units only** (good + damaged). Missing units aren't credited, and the return shows "check the refund amount".
- It covers that return's items only. Each line goes to its invoice line's sales ledger, using the same code as the live fix.
- It's money only, because the stock is moved by the QC. So nothing is ever put back twice.
- It's recorded on the return. A later whole-order credit (RTO or Store → Returns scan) leaves out what the QC already credited.
- A replacement or exchange makes no credit note, as before.

**After the QC:**
- A refund was decided → **Refund to issue**.
- Otherwise → **Completed**.
- **"I've issued it"** moves it to **Refund issued**. It's refused before the QC.

**Safety:**
- Completing the QC is claimed in one step.
- Each part (stock, put-away, claim, credit note) is recorded as it's done. If something fails part-way, **Finish QC** does only what's left. Stock is never put back twice and nothing is credited twice.

**Damaged stock tab:**
- **Repaired — back for sale** moves units back to the main warehouse.
- **Write off** needs a reason. It's an inventory adjustment out of "Damaged stock".
- Both are in the audit log.

**RTO and whole-order returns go through the QC too.** This was the owner's decision on 8 Dec.
- Scanning such a parcel at Store → Close Returns, or Shopify closing the return, marks the order returned and updates Shopify. The order's return records become **received**.
- An RTO, which nobody asked for, gets its own return record: source `rto`, no refund, no webhook to the app.
- **Nothing else happens at the scan.** The QC puts the stock back and makes the credit note. When everything came back, the credit note reverses **the whole invoice**, shipping included, as the scan used to.

## 3. "Refund instead"

This is as approved in REPORT_R3 §5.

- **Who:** admins only, from a replacement or exchange return that has a replacement order (**Refund instead…**). A note and the refund method are required, under the reason's rules.
- **Allowed when the replacement:**
  - **(a)** hasn't shipped. It's put **on hold**: no packing, booking or handover. It must be cancelled in Shopify.
  - or is already cancelled.
  - **(b)** was delivered. This needs a damage report on it first (a return on the replacement order). The refund waits until that parcel is received and **passes QC**.
- **Not allowed:**
  - while the replacement is on its way
  - when a courier is booked for it (cancel the shipment first)
  - twice on one return
  - on a return already refunded
- **What it does:**
  - The original return is kept and marked **converted**, with who, when and why. The app sees it unchanged (`closed`).
  - A **linked refund return** is made for the same line and quantity, valued at what the customer paid. It has `type: "return"` and `source: "staff"`, and starts at the new stage **Refund waits** (`refund_waiting`; the app sees `approved`).
  - The converted return stops counting and the refund return counts instead, so the item **can't be requested a third time**.
- **When it becomes payable:** only when (a) the replacement order is **cancelled in Shopify** (seen by the sync), or (b) its return **passes QC**. Then:
  - it moves to **Refund to issue** (webhook `return.closed`)
  - and the **credit note for the original sale** is made for that item only
- **Before that:** "I've issued it" is refused. It can never end with a refund paid and the replacement kept.
- **Audit:** an audit-log entry (who, note, both return numbers, amount, method) and the history line on both returns.

## 4. Test results (test.ordexago.com)

- **API self-test: 223 passed, 0 failed** (with RTO through QC: 2 more checks, plus the R2 credit-note guard now run after the QC).
  - One run on the way showed 1 failure in an older check ("product by SKU with stock"). That was test data, not code: the made-up Shopify orders give every first line the same variant id, and the first R4 run invoiced another SKU on it. The R4 checks now use their own SKU and variant, and the re-run is clean.
- There are **35 new checks**:
  - **Inwarding:** sheet opened; adding a return receives it; added twice; unknown return; sheet closed refuses more.
  - **QC rules:** lines must add up; note needed for damaged / missing; can't complete twice and stock doesn't move again.
  - **QC result:** 3 units checked as 1 good, 1 damaged, 1 missing:
    - stock: **+1 for sale and +1 in Damaged stock**
    - **credit note for 2 units only**, money only
    - **claim CLM-00001 for ₹1,999**
    - a later whole-order credit leaves out the 2 credited units
  - **Claims:** open can't jump to settled; filed → settled with the amount.
  - **Damaged stock:** listed; write-off needs a reason; repaired → back for sale (stock checked).
  - **Refund flow:** refund issued → refunded. Board search works without database regular expressions (needed for live).
  - **Refund instead:**
    - note required
    - refund return waits and the replacement is put on hold
    - can't be paid while waiting
    - never twice
    - no third request
    - replacement cancelled → refund to issue with a **credit note for that item**
    - then refunded
  - **Changed:** 2 R1 checks: "closed" now means received, and it waits for QC.
- **Screens: 67 passed, 0 failed.** The new checks are:
  - received → QC to do
  - QC panel
  - QC done → refund to issue
  - inwarding sheet with scan box
  - damaged stock and claims screens
  - new tabs load without errors
- **Unit tests: 248 passed** (3 new for the QC rules and the new stage).
- The live service stayed up.

## 5. Questions / still open

- **Accountant:**
  - replacement challan or nothing
  - store-credit booking
  - courier claims and write-offs: **the owner says leave them as they are**. The damaged-stock write-off goes to Cost of Goods Sold, and a settled claim posts nothing.
- **Courier API bookings:** before returns go live, one real booking per courier you use, on a real return, with staff watching.
- **Second company stock:** to test before live if India uses more than one company.

## 6. Credit-note ledger fix (live, 8 Dec)

- New return credit notes for Store orders put each line in the **same sales ledger as its invoice line**. Old credit notes aren't changed.
- **List for your accountant:** Store → Settings → Sales ledgers for Store invoices → **"Download the list to correct in Tally"**, in each company. It lists the credit-note number, date, order, invoice, amount, and the ledger it should have used. The owner will send you the files.
- **Real-parcel check:** waiting for the next real returned parcel, credited as normal work. Its ledger lines will be compared with the invoice and reported.

Next: **marketing M1–M3**.
