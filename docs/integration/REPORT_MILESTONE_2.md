# Report — Milestone 2: messages (M2 journeys + M3 cart reminders) — 19 Dec 2026

Test copy only (test.ordexago.com). Nothing is on live. Nothing sends to customers until the owner switches a journey on.

## 1. What was built

| Item | State |
|---|---|
| Journeys engine (restart-safe scheduler, entry rules, exits, quiet hours, frequency cap) | **Built** |
| Journey builder screen (Marketing → Journey builder) | **Built** |
| All triggers: every event in the event store (orders, Cashfree checkouts, returns, app events) | **Built** |
| Steps: wait, WhatsApp template, app push, email, order tag, check & branch | **Built** |
| Launch starters: order confirmation, shipped, out for delivery, delivered, COD confirmation (tag only), post-purchase follow-up, welcome | **Built** (drafts; owner picks templates) |
| More starters: winback, delivery attempt failed, app sign-up welcome, back in stock | **Built** |
| M3: app cart and app checkout reminders (10-minute default) | **Built** (starters) |
| M3: website abandoned checkout | **Already live** (Marketing → Abandoned carts, Cashfree); not moved |
| Moving the classic journeys (Welcome, Winback, Delivered & cashback) into the builder | **Not built** — they keep running as they are; see question 2 |

## 2. How it works

- **Start:** every accepted event in the event store is offered to the journeys that are on. Filters: payment (COD / prepaid), first order only, minimum order value. Entry: once per order, once per person, or every time (with "not again within N days"). Events more than 2 days old (a re-sync of old orders) never start a journey.
- **App events** (sign-up, cart, checkout, back in stock) start journeys only when Customer App → Switches → "App events can start messages" is on.
- **Exits:** a journey ends for a person when one of its exit events happens (e.g. "order placed" ends a winback and cart reminders; "RTO" or a return ends the review request). An order event only ends that order's run.
- **Never twice:** each send step writes its record first (unique per run and step). After a crash or restart a step that was being sent is never sent again; a claim left by a crash expires in 5 minutes and the run carries on.
- **Consent:** STOP / revoked consent checked before every message (WhatsApp, email, push).
- **Quiet hours:** marketing messages only 09:00–21:00 India time (held to 09:00).
- **Frequency cap:** per phone, default 1 a day and 3 a week (owner can change it on the screen). Over the cap the message waits for the next day, up to 3 times, then is skipped. Order updates (marked "transactional") are not counted and not held.
- **Order updates:** a journey made from an order-update starter replaces the matching Automations order update while it's on, so a buyer never gets both. Two journeys can't send the same update.
- **Classic journeys:** a builder journey from the Welcome or Winback starter can't be switched on while the classic one is on.
- **Nothing deleted:** journeys are paused or archived; a person can be taken out of a journey.
- **Push taps:** as agreed — `data.screen` (order / return / cart / product / collection / home).

## 3. Tests

- **Unit tests: 392 passed, 0 failed** (9 new for the engine: entry once per order, quiet hours, frequency cap hold and skip, exits by order, restart safety, branch + tag, app-event switch, switch-on checks, app cart reminder).
- **API self-test on the test copy: 272 passed, 1 failed.** The failure is the known go-live trial-balance comparison (QC path), unchanged from before. New M2 checks, all passed: starters listed; a starter is a draft and can't be switched on without a template; own journey edited and switched on; steps locked while on; an app event starts the journey and its push step runs (recorded, not sent); the same event id doesn't start it twice; pause and archive.
- **Screens: 78 passed, 0 failed.** New: builder page and daily limit, launch starters listed, a starter opens as a draft showing what's missing, its steps, phone width.

## 4. Not verified

- Real WhatsApp, email and push sending from a journey (the test copy sends nothing). First real check: switch one journey on live for a staff phone.
- Shopify order tag from the COD starter (no Shopify writes from test); the tag is added in OrdexaGo.

## 5. API additions

None. App events already go in through `POST /events` (M1); they now start journeys when the switch is on.

## 6. Questions (with my recommendation)

1. **Which launch starters to switch on first, and with which templates?** *Recommendation:* COD confirmation (tag only) and Post-purchase follow-up first; leave the order updates on Automations until the builder versions are checked on a staff phone.
2. **Classic journeys** (Welcome, Winback, Delivered & cashback, live): keep them, or rebuild them in the builder and switch the classic ones off? *Recommendation:* keep them for now; move them after launch.
3. **Frequency cap**: 1 a day / 3 a week to start? *Recommendation:* yes.

## 7. Next

Milestone 3: R5 Shopify two-way returns sync, admin QC correction, the "received, QC not done" alert, then the go-live pack update.
