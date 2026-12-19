# GAP_ANALYSIS.md — Returns and marketing (India) vs. what OrdexaGo has today

For the owner and the app side. 4 Dec 2026. **Nothing in Parts 2 and 3 has been built or changed yet;** this waits for approval.

**How to read it**
- **Exists:** OrdexaGo already does it.
- **Partly:** some of it is there (what's missing is listed).
- **Missing:** not there yet.
- **Effort** is build + test time on the test copy:
  - **S:** up to 1 day
  - **M:** 2–4 days
  - **L:** 1–2 weeks
  - **XL:** more than 2 weeks
- All work happens on `test` only, with made-up data. Live needs the owner's separate written approval.

**Totals (rough):**
- **Returns (Part 2):** about **5–7 weeks** in 7 phases.
- **Marketing (Part 3):** about **10–14 weeks** in 10 phases.
- Each phase is usable on its own and can be approved, tested and taken live separately.

---

## A. What OrdexaGo already has that this builds on

- **Two return flows today, to be joined into one:**
  - **Store → Returns** (order level). Staff "mark return created", book a **reverse pickup** with the courier, and **scan returned parcels** (AWB or order number) to close the return. Closing an invoiced order makes a **credit note**, puts stock back (with inventory sync on) and mirrors the return in Shopify (`returnCreate` / `returnClose`).
  - **Customer App requests** (built for the app). Request, approve / reject, pickup booked, picked up, closed, refund decision; photos; webhooks to the app.
  - The plan: **one return record** that carries both. QC completion replaces "scan to close" for these returns, and the existing credit-note and stock logic is reused so the books keep matching Tally.
- **Reverse pickups can already be booked from OrdexaGo** with **Shiprocket, Delhivery, Blue Dart, DTDC, Shadowfax and Velocity**. Not with Bigship or "custom" couriers.
- **Warehouse:** warehouses, **racks** and put-away moves, inventory adjustments with a log, stock pushed to Shopify, and a camera barcode scanner (phone) for AWBs and orders.
- **Marketing / inbox:**
  - **WhatsApp:** connected through Meta (templates synced from Meta, sending, delivered / read status, incoming webhook with signature check).
  - **Order-update messages** for 6 events: placed, COD confirmation, shipped, out for delivery, delivered, RTO.
  - **Broadcasts:** WhatsApp template or plain email, with an order-based audience builder.
  - **Opt-outs:** WhatsApp STOP, email unsubscribe page. Shopify email / SMS consent is synced hourly.
  - **Keyword auto-replies**, saved replies and a **unified inbox**: WhatsApp, Instagram and Messenger DMs, Facebook / Instagram comments, Gmail. The inbox has assign, open / pending / closed, tags, media, templates, the customer's orders, and AI reply drafts (Gemini, optional auto-send). Business hours and an away message.
  - **Abandoned checkouts:** a list from Shopify with recovery links and staff follow-up (remarks, status, next date, incentives).
- **Permissions:** custom roles per module (view / full) plus sub-permissions, and ready roles such as Warehouse, Support, Marketing and Order Taker.
- **Customer-app API:** exact phone matching, rate limits, idempotency, audit log and signed webhooks.

---

## B. Part 2 — Complete return system

| # | Item | Today | What's missing | Effort |
|---|---|---|---|---|
| 2.1 | India decisions | **Partly** | Exists: 7 days after delivery, delivered only, staff approval, photos only (done 4 Dec), five reasons, sale / custom = replacement only for damage / defect / wrong, store credit default, bank −5 %, no automatic money. Missing: auto-approve (built, **off**); automatic Shopify store credit on "mark refunded" (built, **off**, needs owner's written approval) | S |
| 2.2 | Types | **Partly** | return / replacement / exchange exist in the app API. Missing: `refund_only` (staff only) and staff-created returns | S |
| 2.3 | Statuses | **Partly** | Exists: 7 statuses with server-checked moves and a timeline. Missing: the detailed stages (`accepted … completed`, `rto_in_transit`), the API `stage` field (added, nothing renamed), reopen, cancel-before-warehouse rule, order tags `return-requested / accepted / rejected / refunded` | M |
| 2.4 | Rules engine | **Partly** | Exists: one policy per company (window, reasons, sale / custom tags, photos). Missing: several rules (product → tag → collection → default), per-reason policies (help text, internal note, window, types, refund methods, fees, auto-approve, order), restocking fee (percent / fixed, tiers), store-credit bonus %, exclusions with customer message, "replacement only" action, duplicate-name check | L |
| 2.5 | Eligibility and money | **Partly** | Exists: delivered + window from delivery time, greyed-out lines with reason, one open request per item (rejected / cancelled / closed don't block), quantity cap, names / prices from the order. Missing: longest-reason window with per-reason offering, types allowed by **every** reason, order-level discount spread over lines, refund = value + shipping − fee − charges (− 5 % bank), staff "after the window" exception with name | M |
| 2.6 | Staff screens | **Partly** | Exists: request list (status tabs), detail with photos, approve / reject / pickup / picked up / close / refund issued, phone view. Missing: tabs with counts for the new stages, search by AWB / customer, type filter; **edit** (with recalculation and log), reopen, cancel, print slip; **staff-created returns** from the list and the order page (5 types); **replacement orders**; reopen order for re-delivery; automatic returns from failed / partial delivery | L |
| 2.6a | Replacement order in Shopify | **Missing** | Proposal (to approve): create it the way OrdexaGo already creates orders: a Shopify **draft order** for the same / different SKUs with 100 % discount, tagged `replacement`, named after the original (`#201563-R1`), completed without payment. It then flows through the normal shipping screens. No sale in the books; stock goes out against the return (see question Q3) | M |
| 2.7 | Pickup | **Partly** | Exists: reverse pickup booking with 6 couriers (order level). Missing: pickup on the return record (type courier / own driver / self-ship / none, date, instructions), **driver screen** (my pickups, Maps, call, photo on pickup, delivered to warehouse; only own pickups), **pickup slip PDF** (barcode, Maps QR, images, reasons). Keeps `return.pickup_booked` / `return.picked_up` webhooks | L |
| 2.8 | Warehouse | **Partly** | Exists: racks, put-away, adjustments log, stock push to Shopify, scanner, credit note + stock on close. Missing: **inwarding sheet** (RIM-0001; add by ID / AWB / return / order, scan), **QC per line** (good / damaged / missing, rack with suggestion, photos, notes, customer photos beside), completion rules, **damaged stock** location, **missing-stock claims**, put-away sheet by rack, combo sets piece by piece. "Stock only through QC" | L |
| 2.9a | Website return portal | **Missing** | Public page in OrdexaGo (Find order → items → type / pickup / refund → confirm), ineligible reasons, branding settings, **one-time code** to the order's phone / email, photo upload only after verification. Shopify's own return page stays on | L |
| 2.9b | Shopify two-way sync | **Partly** | Exists: `returnCreate` / `returnClose` when staff mark created / closed. Missing: `returnableFulfillments` lines + reason mapping on approve, `returnCancel`, webhooks `returns/request, approve, decline, cancel, close, reopen, update` into the same list, Shopify return id stored, never move back after QC, duplicate flag when the app already has an open request, failures on the timeline; sandbox notes on test | M |
| 2.10 | Analytics, permissions, journey triggers | **Partly** | Exists: "Store: Returns" and "Customer App" permissions, webhooks to the app. Missing: analytics (status, reason, source, monthly return rate vs delivered, refund value, top 10 SKUs); the 12 finer permissions + driver role; journey triggers (come with marketing phase M2) | M |
| 2.11 | Safety | **Partly** | Exists for the app API: exact phone match, company scope, rate limits, idempotency, every staff route checks login + company + permission. To add with the portal: order number **and** exact phone / email, same answer for "not found" / "not yours", one-time code; claim-first on mark refunded, store credit and inwarding completion (never pay or restock twice; unclear Shopify answer → ask staff, no retry) | (in phases) |
| 2.12 | Tests | — | All listed edges go into the self-test and the browser check, plus "app API unchanged" against the current openapi.json | (in phases) |

**Returns phases (proposal):**
1. **R1:** one return record, stages, rules engine, eligibility / money, additive API fields. About 1.5 weeks.
2. **R2:** staff screens: list, detail, edit, reopen, staff-created returns, replacement orders. About 1.5 weeks.
3. **R3:** pickup: courier link, driver screen, slip. About 1 week.
4. **R4:** inwarding, QC, damaged stock, missing claims. About 1 week.
5. **R5:** Shopify two-way sync. 3–4 days.
6. **R6:** website return portal with one-time code. About 1 week.
7. **R7:** analytics and permissions. 2–3 days.

---

## C. Part 3 — Complete marketing system

| # | Item | Today | What's missing | Effort |
|---|---|---|---|---|
| 3.1a | One contact per shopper | **Partly** | Audiences are built on the fly from orders / customers by phone (last 10 digits) / email. Missing: a stored marketing contact (from Shopify customers, orders, checkouts) with normalised phone + email, Shopify as master | M |
| 3.1b | Consent | **Partly** | Exists: Shopify email / SMS consent sync, WhatsApp STOP, email unsubscribe, staff opt-outs. Missing: per-channel consent with source and time (WhatsApp, push), bounces and complaints | M |
| 3.1c | Event store | **Partly** | Order status history and an order-change bus exist. Missing: one event store for every trigger in 3.2 | M |
| 3.1d | WhatsApp | **Partly** | Exists: connect, template sync, send, delivered / read, incoming webhook with signature check. Missing: create / edit / delete templates from OrdexaGo (all header types, variables with samples, buttons), test send, click tracking | M |
| 3.2 | Journeys (builder + engine) | **Missing** | Today only fixed order-update messages (6 events) and keyword replies. Needed: drag-and-drop builder, states, dry-run / test, run log with "why skipped / failed", stats; ~40 triggers; entry filters, no re-entry, cooldown; all exits (immediate, even mid-delay); every step type listed (WhatsApp / email / push, delay, condition, A/B split, wait for reply, button router, save reply, tags / notes, cancel order, store credit, webhook, Slack / Discord, staff task); outcome branches; skip-not-fail; restart-safe scheduler that never runs a step twice; revenue attribution; 10 starter journeys (COD auto-cancel **off**); **quiet hours (India time) and frequency cap** | XL |
| 3.3 | Abandoned checkout | **Partly** | Exists: list from Shopify, recovery link, staff follow-up. Missing: webhook + polling, wait setting (10 min – 24 h), automatic reminder runs (one per checkout), stop on order, recovered revenue. **Cashfree:** see Q7 | M |
| 3.4a | Segments | **Partly** | Exists: order-based filters (recency, state / city, SKUs / products, COD / prepaid, order count, spend, tags, consent) with preview. Missing: live AND / OR segments over events and properties, list membership, time operators, member list | L |
| 3.4b | Static lists | **Missing** | Add / remove, CSV import | S |
| 3.4c | RFM groups | **Missing** | 10 groups, each convertible to a live segment | M |
| 3.4d | Broadcasts | **Partly** | Exists: WhatsApp / email, audience, test, launch, duplicate, recipient status, WhatsApp daily-limit budget. Missing: WhatsApp-then-email priority with fallback, segment / list / typed audiences, scheduling window 09:00–21:00 IST, messages per minute, CSV export, retry failed | M |
| 3.5 | Store credit rules | **Missing** | Whole module: rules, tiers, delays, expiry, approval, award log, one award per order + rule, reverse on cancel / refund, needs-attention on unclear answers. Needs Shopify store-credit permission. Starts **off** | L |
| 3.6 | Email | **Partly** | Exists: sending (Brevo) for documents and plain-text campaigns, unsubscribe page, Gmail in the inbox. Missing: domain-authenticated marketing sender, bounce / complaint feed, suppression list, drag-and-drop editor (with order / cart / credit / tracking blocks and merge tags), starters, preview with a real order, open pixel, click tracking, one-click unsubscribe header, campaign analytics | L |
| 3.7 | Web push / app push | **Missing** | Opt-in prompt, service worker + script on woodentwist.com (theme change, needs approval), subscribers, linking, send, history; Expo push for the app (with 3.10) | L |
| 3.8a | Inbox | **Exists (mostly)** | Missing: star / pin / reactions, unread counts per agent, auto-assign, working hours per agent, create order from chat, team statistics | M |
| 3.8b | AI helpers | **Partly** | Exists: reply drafts with optional auto-send (Gemini). Missing: knowledge base, intent, summary, lead score, follow-up tasks, recommendations, image search, delivery estimate, weekly report. Running costs to approve first | L |
| 3.8c | Instagram | **Partly** | DMs and comments in the inbox exist. Missing: chatbot flows, publishing / auto-posting, deauthorise + data-deletion endpoints. Only if India uses it (Q11) | M |
| 3.9 | Tracking page | **Missing** | Branded page with live status, timeline, map / driver, cross-sell, videos, cashback banner, location sharing, rating; same Google-review link for everyone, no reward tied to it. Courier tracking links exist today | L |
| 3.10 | Customer-app events and push devices | **Partly** | The integration API exists. Missing: `POST /events` (cart / checkout abandoned, back in stock, signed up; unique id; ignore > 3 days; one per kind per phone per 48 h) and `POST /push-devices` (Expo tokens, invalid-token removal) as journey trigger / step | M |
| 3.11 | Moving over from Opswarex | **Missing** | Import contacts, opt-outs, bounces, WhatsApp history (if exportable), orders already credited; switch one journey at a time; WhatsApp webhook plan (one system per number) keeping app sign-in codes working | M |
| 3.12 | Permissions and tests | **Partly** | Inbox and Marketing modules exist. Missing: view / manage / send per area (inbox, journeys, WhatsApp, email, Instagram, broadcasts, segments, push, abandoned checkouts, store credit) | S |

**Marketing phases (proposal):**
1. **M1:** foundations: contacts, consent, event store, WhatsApp template management. About 1.5 weeks.
2. **M2:** journeys engine, builder, starter journeys, quiet hours, frequency cap. About 3–4 weeks.
3. **M3:** abandoned-checkout automation (after the Cashfree check). 3–4 days.
4. **M4:** segments, lists, RFM, broadcast upgrades. About 1.5 weeks.
5. **M5:** store credit rules. About 1 week.
6. **M6:** email (sender, editor, tracking, bounces). About 1.5 weeks.
7. **M7:** customer-app events and push (Expo + web push). About 1.5 weeks.
8. **M8:** tracking page. About 1 week.
9. **M9:** inbox upgrades, AI helpers, Instagram (only what India uses). 1–2 weeks.
10. **M10:** moving over from Opswarex. About 1 week, plus the switch-over days.

**Suggested overall order:**
1. Returns R1–R4 first: they stop India's dependence on Opswarex for the daily warehouse work.
2. Then M1–M3, so the order and abandoned-checkout messages move over.
3. Then the rest, by what India uses most (Q10 asks for the Opswarex usage numbers).

---

## D. Questions (answers change the effort)

1. **Approval:** may I start with **R1** (returns foundation) on test once you've read this?
2. **One return list:** OK to join Store → Returns and the Customer App requests into one return record and one list (old screens keep working until switched)?
3. **Replacement orders and the books:** a replacement goes out with no sale. Should OrdexaGo post it as (a) a stock issue against the return (inventory adjustment, no invoice), or (b) a zero-value invoice / delivery challan? (b) gives a GST document for the shipment.
4. **Store credit in the books:** when a refund is given as Shopify store credit, how should it be booked (credit note to the customer, held as a liability until used)? Matches Tally either way, but the owner should choose.
5. **Drivers:** does India use its own pickup drivers? How many, and should each get a login with the "driver" role?
6. **Reverse pickups:** which couriers does India use for reverse pickups? Shiprocket, Delhivery, Blue Dart, DTDC, Shadowfax and Velocity work from OrdexaGo today.
7. **Cashfree checkout:** Shopify's API only lists checkouts that reached Shopify's checkout. Carts abandoned inside Cashfree's one-click checkout may not appear there. Does the India team have Cashfree abandoned-cart data or webhooks (Cashfree dashboard → checkout settings)? Without it, abandoned-checkout reminders cover only part of the drop-offs.
8. **Shopify permissions to add before R5 / M5:** `read_returns`, `write_returns` (Shopify return sync and webhooks), and the store-credit read / write permissions. Owner adds them in the Shopify app settings, then reinstalls.
9. **Marketing email sender:** keep **Brevo** (already used, has bounce / complaint webhooks) instead of Amazon SES? Recommended: Brevo.
10. **Opswarex data:** please export or share (India team's login): all journeys with every step and message text, segments and lists, broadcasts, store-credit rules, email templates, and monthly message volumes per channel. These decide M2 / M4 / M6 priorities.
11. **Instagram, tips, AI helpers:** does India use Instagram chatbots or posting, tips on the tracking page, and the AI helpers? Unused items can be left out.
12. **Tracking page address:** `track.ordexago.com` (OrdexaGo) or under woodentwist.com (theme change, needs approval)?
13. **Web push on woodentwist.com** needs a small script and service worker in the live theme. Approve later, when M7 starts.

## E. Fixed rules for all of this

- Test branch and test copy only; live needs the owner's written approval per phase.
- No real messages, charges or Shopify writes from test (sandbox notes only).
- The app API only gains fields and endpoints; nothing renamed or removed.
- No money moves automatically. Auto-approve, automatic store credit and COD auto-cancel are built **off**.
- No permanent deletes of business records; keys and secrets never in chat, code, git or logs.
