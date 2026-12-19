# Go-live pack: customer app, new returns, Milestones 1–3 (12 Dec 2026, updated 19 Dec 2026)

For the owner. Each step below needs your written "go".

**Done (19 Dec 2026):** Steps 1 and 2 — the code is on live with every switch off, and Milestone 1 is working (your go, backup taken first). Question 1 answered: (a). Milestones 2 and 3 are built on the test copy only.

## The rule this pack follows

Your accounts, invoicing, trial balance and inventory must not change. The customer app is another way to see and send the same order data as the website.
- **App orders** are placed in Shopify and synced like website orders. On the test copy, an app order and a website order with the same products gave the **identical invoice** (lines, rates, GST, ledgers, total) and took stock out the same way.
- Everything new arrives on live **switched off** (Customer App → **Switches**). While a switch is off, OrdexaGo works exactly as today.

## What goes live, and what stays out

**Goes live, switched off:**
- the customer-app API
- app order changes (cancel, address)
- the new returns process with its quality check
- Milestone 1: Contacts, consent, event timeline, Templates, Brevo, push
- the "move existing returns" tool

**Stays out of live:**
- **Amazon Seller Flex.** Your standing rule: never on main.

**Already on live, unchanged:**
- the invoice ledgers (per line by GST rate), shipping at 18% and the "include shipping in prices" option
- today's Store → Returns scan

## The switches

| Switch | Off (as today) | On |
|---|---|---|
| Customer app can connect | No API key works; OrdexaGo is untouched | The app reads orders, tracking, invoices; sends reviews, events, push devices |
| App can cancel / change address | The app only shows orders | Cancel or change the address before the courier is booked, through Shopify, as staff would |
| New returns process | A scanned return makes the credit note and puts stock back, as today | Return records with steps; the credit note and stock follow the quality check |
| App events start messages | Events are only recorded | App events (sign-up, cart, checkout, back in stock) can start builder journeys (Milestone 2) |

## New returns: same end result in the books

| Case | Today (scan) | New process (quality check) |
|---|---|---|
| Invoiced order comes back | Credit note at the scan | Credit note at the QC, for every unit received (pass **or** damaged), on the invoice line's ledger |
| Stock | Back at the scan | Back at the QC for units that pass; damaged units go to damaged stock (kept in the books, not offered for sale) |
| RTO / whole order fully back | Whole invoice reversed | Whole invoice reversed, shipping included |
| Item missing from the parcel | Credited with the rest | Not credited; a courier claim is opened. **You agreed (12 Dec)** |
| Replacement return | Credited like any return | No credit note (the sale stands; the replacement went out on a zero-value challan). **You agreed (12 Dec)** |

**One difference still to decide:** today's scan puts stock back **only for products with Shopify stock sync on** (and the store's inventory sync on). For a product without it, today's scan makes the credit note but puts no stock back. The quality check puts back every stock-tracked product that passes. See question 1.

## Order of the steps (one at a time, each with your "go")

Before **every** step:
1. Take a backup: Superadmin → Backups → **Back up now**, and wait for "done".
2. Note today's trial balance total and the stock of 3–4 products.

**Step 1 — code on live, everything off.**
- I put it live.
- You check that orders, invoices, the Store → Returns scan and the Inbox work as before.
- Next day: the trial balance is unchanged apart from normal business.

**Step 2 — Milestone 1 (marketing foundations).**
- Already on as soon as the code is live: Contacts, Templates, Brevo. None of it sends anything.
- Check:
  - Contacts fill in from orders.
  - One Utility template sent to Meta goes Pending → Approved.

**Step 3 — customer app, read only.**
- Switch on "Customer app can connect".
- Make a **read-only** live key and give it to the app team privately.
- The app team checks orders, tracking and invoices against live, and registers a staff phone for a real test push.

**Step 4 — app order changes.**
- Switch on "App can cancel / change address".
- Make the app a read-and-write key; switch the read-only key off.
- First live cancel: watch that it shows in Shopify and OrdexaGo the same as a staff cancel.

**Step 5 — new returns.**
1. Train the warehouse on the new steps (below).
2. Customer App → Switches → "Existing returns → the new list" → **Check**. Read the counts.
3. **Move.** This makes only return records: no credit notes, stock or Shopify.
4. Switch on "New returns process".
5. First week:
   - each day, compare the day's credit notes and stock with the returns received
   - in the first week, book one real reverse pickup per courier you use

**Step 6 — Milestone 2: the journey builder.**
- I put the builder live. Every journey arrives as a draft: nothing sends until you switch one on. Your current journeys (classic) keep running unchanged (your decision, 19 Dec).
- First two journeys (recommended): **COD confirmation (tag only)** — sends nothing, tags new COD orders "COD-Pending"; **Post-purchase follow-up** — one WhatsApp 3 days after delivery with your review link.
- Before switching each on: pick its approved template; test it on a staff phone.
- Daily limit: 1 marketing message a day, 3 a week per person (order updates don't count).

**Step 7 — messages from app events.**
- Switch on "App events can start messages", then the app cart / checkout reminders (push after 10 minutes, WhatsApp later).

**Step 8 — Shopify two-way returns (with new returns, Step 5).**
- Needs the Shopify app's `read_returns` / `write_returns` access and the returns webhooks (I add them; you approve the access in Shopify).
- From then on: a return accepted in OrdexaGo is made in Shopify (no Shopify email to the customer); rejected / cancelled / QC done follow; a return started in Shopify (customer account or Shopify admin) appears in Customer App → Return requests, flagged if the order already has one open.
- First week: check each Shopify return against OrdexaGo's list once a day.

## Staff steps with the new returns

1. A request comes in (from the app, or staff make it). Staff approve or reject it in **Customer App → Return requests**. Nothing is ever approved automatically.
2. Book the pickup from the return. This uses the same courier accounts.
3. The parcel arrives: **scan it** as today (Store → Returns → Scan). It shows as "received".
4. **Customer App → Inwarding & QC:** for each item choose good / damaged / missing, the rack and a photo, then complete. This makes the credit note and puts good stock back. Damaged units go to Damaged stock; missing ones to Missing claims.
5. Refund, if decided: issue it as today. No money moves automatically.
6. **QC overdue:** a parcel received more than 24 hours ago without its QC shows a red line on Return requests and its own tab "QC overdue (24 h+)". Stock and the credit note only follow the QC, so clear that tab daily.
7. **A QC counted wrong** (found later): an admin opens the return → **Correct the QC…** → line, from / to, how many, why. Good ↔ damaged only moves the stock; a missing unit found later comes into stock, gets its credit note (refund returns) and lowers the claim. Units already credited can't be made "missing" there — that needs a hand correction of the credit note.

## How to undo each step

| Step | Undo |
|---|---|
| Any switch | Switch it off. OrdexaGo goes back to today's behaviour at once. Nothing is deleted. |
| An app key | Customer App → API keys → switch it off. The app stops; OrdexaGo is untouched. |
| Step 1 (code) | I put back the previous live version (one deploy, about 5 minutes). Data made meanwhile stays. |
| Moved return records | They're list entries only. Switching new returns off hides their effect; nothing in the books depends on them. |
| A wrong credit note or stock move | Cancel / void it as today (never deleted), then make the right one. |

## Still manual after go-live

- Refunds: store credit or bank, issued by staff.
- Courier claims for missing items.
- Opswarex return history: optional import, history only.
- Replacement challans, as agreed.

## Checks done on the test copy (12 Dec 2026)

- **Invoice:** an app order gives the same invoice as a website order (lines, rates, GST, ledgers, total). ✅
- **Stock out:** an app order takes stock out the same way as a website order. ✅
- **Switch off:** with new returns switched off, a scanned return makes the credit note at once and no return record, as today. ✅
- **RTO, Shopify-synced product, quantity:** today's scan and the quality check put back the same quantity (+1 each). ✅
- **RTO, Shopify-synced product, trial balance:** **not yet matched.**
  - On the test copy, today's scan left Inventory −₹800 / Cost of goods +₹800 more than the quality check did.
  - Run on the same documents here, OrdexaGo's stock-value calculation gives identical books both ways (credit note at cost vs QC adjustment at cost, FIFO and average, same day or days later).
  - So the gap comes from something in the test copy's data. It's being traced, and this must be ✅ before Step 5.
- **RTO, product without Shopify sync:** today's scan puts **no** stock back; the QC puts it back. This is the difference in question 1.
- **Moving existing returns (unit test):**
  - a dry run saves nothing
  - finished returns become completed history, with their credit note recorded as done
  - ones in progress become accepted
  - a second run makes no doubles
  - no credit note is made
- **All tests:** OrdexaGo's own tests 339/339; test-copy API check 265/266 (the open item above); screen check 73/73.

## Questions

1. **Products without Shopify stock sync:** when one comes back and passes QC, should its stock come back? Today's scan doesn't put it back.
   - **(a) Yes**, every stock-tracked product that passes. This is what the QC does now.
   - **(b) Same as today**: only Shopify-synced products.

   *Recommendation:* (a), since the product physically came back. It changes nothing for Shopify-synced products, which are most of your catalogue.

   **Answered 19 Dec 2026: (a).**

2. **Still open before Step 5:** the RTO trial-balance comparison on the test copy (see "Checks" above) — it must match before the new returns process is switched on.
