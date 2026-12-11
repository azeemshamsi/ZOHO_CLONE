# Milestone 1 report: marketing foundations and the app's events / push endpoints (11 Dec 2026)

For the India team, the app team and their Claude. This work is on the **test branch and the test copy only**, with made-up data. Nothing from it is on live. No keys are in this file.

With it: `HANDOVER.md` **version 8** (endpoints, real examples, error codes §13, sandbox steps §7, test key steps §12.6) and the updated `openapi.json` at `https://test.ordexago.com/api/integration/v1/openapi.json`.

## 1. What was built

| Plan item | State | Where |
|---|---|---|
| M1 · Marketing contacts | **Built** | Marketing → **Contacts** |
| M1 · Per-channel consent | **Built** | Contact → Consent, and its history |
| M1 · Event store | **Built** | Contact → Timeline; `GET /api/marketing/events` |
| M1 · WhatsApp template management | **Built** (sending to Meta not tried: the test copy can't reach Meta) | Marketing → **Templates** |
| App · `POST /events` | **Built** | Customer-app API v8 |
| App · `POST /push-devices` (+ `GET`) with Expo push | **Built** (a real Expo send not tried: the test copy can't reach Expo) | Customer-app API v8; Marketing → Integrations → Customer app push |
| Updated openapi.json and HANDOVER | **Done** | HANDOVER v8 |

### Contacts
- **One contact per shopper**, per company, keyed by the last 10 digits of the phone.
- **Where they come from:** orders, Shopify customers (from the hourly Shopify sync), Cashfree checkouts, the app (sign-up, events, push devices) and staff.
- Name and email are only filled in when missing. Order counts are kept as before (they drive the existing Welcome / Winback journeys).
- **Screen:** search by name, email or phone. Filter by source or by consent (e.g. "WhatsApp: no", "Email: never asked").
- **Each contact shows:** consent per channel, consent history, timeline and app devices. There is also a **test push** button.

### Consent per channel
- **Channels:** WhatsApp, email, SMS and app push.
- **States:** yes, no, bounced or complained. Each change records where it came from and when.
- Every change is a row that is never edited or deleted. The latest one shows on the contact.
- **In step with the opt-out list** that every send already checks:
  - A "no", bounce or complaint opts the shopper out.
  - A "yes" lifts an opt-out **only** when the shopper said so themselves (the app's sign-up, a START reply) or staff recorded it.
  - Shopify's "subscribed" never undoes a WhatsApp STOP or an email unsubscribe.
- **Sources wired in:**
  - WhatsApp STOP / START
  - Email unsubscribe link
  - Staff (opt-out list and the contact screen)
  - Shopify email / SMS consent
  - The app's sign-up answers
  - Push devices (a device that can receive = push yes; Expo saying the device is gone = push no)
  - **Brevo bounces, complaints and unsubscribes** (new webhook: Marketing → Integrations → Brevo)

### Event store
One row per thing that happened, written once per id, never edited or deleted. Sources:

| Source | Events |
|---|---|
| **Orders** (every way an order changes: Shopify sync, courier tracking, staff, the app API) | placed, cancelled, courier booked, shipped, out for delivery (once a day), delivery attempted (each attempt), delivered, RTO |
| **Cashfree abandoned checkouts** | abandoned checkout (website) |
| **Returns** | each return update |
| **The app** (`POST /events`) | signed up, cart abandoned, checkout abandoned, back-in-stock request |

Details are stored flat (the Oracle database refuses arrays inside arrays).

### WhatsApp templates
- **Made and edited in OrdexaGo:**
  - **Header:** none, text with one variable, image, video or document. A media header needs a sample file link; OrdexaGo uploads it to Meta for the review.
  - **Body:** variables with samples.
  - **Footer.**
  - **Up to 10 buttons:** quick reply, website (fixed or ending in a variable), call, copy code.
- **Checked against Meta's rules while typing:**
  - Name format.
  - Variables numbered without gaps, not at the start or end of the body, and not side by side.
  - A sample for every variable.
  - Length limits.
  - Button counts, and quick replies kept together.
- There is a live preview.
- **Sending to Meta:** a new template goes to `/{WABA}/message_templates`. An edit goes to the template itself. Meta's approved / rejected / paused status comes back by webhook (`message_template_status_update`) and on **Sync templates**.
- **Rejection reasons** are shown on the template.
- **Archive, never delete:**
  - Archiving hides a template in OrdexaGo only.
  - Nothing is deleted on Meta.
  - A template removed in WhatsApp Manager is now archived on sync instead of deleted.
- **Test send** of an approved template to a staff number (never from the test copy).

### App push (Expo)
- **Registration:**
  - Expo tokens only, stored encrypted and never returned.
  - The same token is updated, never doubled.
  - It moves to a new phone when another user signs in on that device.
  - `enabled: false` switches it off.
- **Sending:** through `exp.host` in batches of 100, with a ticket per device. About 15 minutes later the receipt is checked (every 10 minutes).
- **`DeviceNotRegistered`** switches the device off (kept) and sets push consent to "no".
- **Expo access token:** optional (only if enhanced push security is on in Expo). Stored encrypted.

## 2. Tests

- **Unit tests:** 334 passed, 0 failed (all of OrdexaGo; 15 new for M1).
- **API self-test on test.ordexago.com:** 261 passed, 0 failed (last deploy, 11 Dec 2026 evening). The M1 checks:
  - **`POST /events`:**
    - accepted (`201`)
    - duplicate id (`200 duplicate`)
    - same kind and phone within 48 h (`suppressed`)
    - older than 3 days (`too_old`, not stored)
    - checkout abandoned and back-in-stock accepted
    - sign-up with consent answers
    - unknown kind, bad phone, consent on a non-sign-up event and a future time all refused (`400`)
    - read-only key refused (`403`)
  - **`POST /push-devices`:**
    - a non-Expo token refused (`invalid_push_token`)
    - registered (token never sent back)
    - same token again: updated, not doubled, fields not sent kept
    - list per phone
    - `enabled: false` switches it off (kept)
  - **Event store:** a made-up order moved from placed to delivered gives placed, courier booked, shipped, out for delivery and delivered, **once each**.
  - **Consent:**
    - the sign-up's answers are in the history (WhatsApp yes, email no, source app)
    - a registered device counts as push yes
    - staff "no" puts the number on the opt-out list; staff "yes" takes it off
  - **Templates:**
    - the rule check catches problems
    - a rule-breaking template is refused with the reason
    - created (test copy: saved as `SANDBOX`, not sent to Meta)
    - the same name twice is refused (`409`)
    - edit
    - test send refused unless approved, and never from the test copy
    - archive hides it from pickers but keeps it
  - **Push:**
    - test push to the made-up device: recorded with status `sandbox`, not sent
    - a phone without devices is refused
  - **Open item 8 proof:** see section 5.
- **Screens in a real browser:** 73 passed, 0 failed:
  - Contacts lists the app's contact; the timeline shows the app event; the app device is listed.
  - The template form shows rule problems while typing.
  - Contacts and Templates don't scroll sideways at phone width.
  - No browser errors and no failed API calls.
- **Live untouched:** nothing went to `main`; the live service stayed up through both test deploys.

## 3. Not verified (needs live, or a real account)

1. **Creating a template on Meta for real.** The payload follows Meta's documented format and is unit-tested, but the test copy can't reach Meta. First real check: make one Utility template on live once M1 is approved, and watch it go Pending → Approved.
2. **Media header samples** (Meta's resumable upload). They need the Meta App ID in Marketing → Integrations. Not tried for real.
3. **A real Expo push** to a phone, and a real `DeviceNotRegistered` receipt. Tested only against a stand-in for Expo's answers. First real check: register a staff phone from the app's test build against **live** once approved, then send a test push from Contacts.
4. **Brevo webhook deliveries** (the payload names follow Brevo's docs; not received for real yet).
5. **Contacts from the Shopify customer sync** fill in on the hourly sync after M1 goes live. On test there is no Shopify.

## 4. API additions (v8)

`POST /events`, `POST /push-devices`, `GET /push-devices`.
- **New error code:** `invalid_push_token`. `invalid_phone` is also used by the new endpoints.
- Nothing renamed or removed.

The details, real examples and rules are in HANDOVER §4, §5 ("Marketing events and push devices"), §10 and §13.

## 5. Your open items (plan §5), answered once

1. **Opswarex exports — needs India's Opswarex login.** I can't reach Opswarex. Please export and send:
   - journeys (every step and message text)
   - segments / lists
   - broadcasts
   - store-credit rules
   - email templates
   - monthly message volumes per channel
   - all return history (CSV or the API export)

   Return history goes through the existing Opswarex import (dry run first). The rest sets the M2 / M4 / M6 order.
2. **Cashfree.** OrdexaGo already receives Cashfree One Click Checkout's **abandoned-checkout webhook**. It is signed, and on live since 9 Dec for Shiraz Handicrafts. It carries:
   - cart id
   - name, phone, email, city
   - items (name, SKU, variant, quantity, price, image, link)
   - total, discount and coupon
   - the checkout link back
   - UTM tags

   **Who reminders can reach:**
   - **Reached:** every shopper who typed a phone number into Cashfree's checkout and didn't pay. Live → Marketing → **Abandoned carts** shows how many there are and the recovered ones.
   - **Not reached:** carts left **before** checkout (on the cart page). Only the app's `cart_abandoned` events cover those, for app users.
3. **What India uses.** Live today: Instagram and Facebook DMs and comment replies in the Inbox (comments answered by DM), AI reply drafts / auto-replies (Gemini + Groq), the tracking page (`ordexago.com/t/…`), payment links. Not used: Instagram chatbot flows, auto-posting, tips on the tracking page. **Recommendation:** leave chatbot flows, posting and tips out of M9 unless the owner asks.
4. **Second company.** Yes: **Maganova India** was added on 11 Dec.
   - It has **no Shopify store and doesn't share Shiraz's store**.
   - Its orders are entered by hand in OrdexaGo and shipped from there.
   - The app's key belongs to Shiraz Handicrafts, so the app sees only Shiraz's orders, stock and contacts. That is correct today.
   - **Not tested on the test copy with a second company.**
   - Recommendation: keep the app on Shiraz. If Maganova's stock should ever be sold through the app, it's a store-sharing decision for the owner, and I'll test it then.
5. **One real courier API booking per courier, on a real return.** Not done. It needs live returns (R1–R5 aren't live) and a staff day. **Proposal:**
   - Once returns are approved for live, pick a day with the warehouse.
   - For each courier India uses for pickups (Delhivery, Blue Dart, DTDC, Shadowfax, Shiprocket, Velocity), book one real reverse pickup from the return record, print the slip, and scan it in.
   - Then cancel any that aren't needed.
6. **Real-parcel credit-note ledger check (live fix of 8 Dec).** Not reported yet; I have no view of live data from here. **Steps:**
   1. On the next real RTO or return received in Store → Returns, open the credit note it makes.
   2. Check each line's ledger is the invoice line's sales ledger (not a single default).
   3. Send me its number.
7. **Accountant:**
   - (a) replacement as a zero-value delivery challan, or nothing
   - (b) how to book store credit given as a refund (credit note to the customer, held as a liability until used)
   - (c) correcting the old credit notes on the Tally list

   All three still need the accountant's answer; nothing was changed in the books.
8. **WhatsApp on the test copy.**
   - The test copy **has no WhatsApp number and no Meta credentials at all**.
   - Every call leaving it is blocked except webhooks to your registered URLs.
   - Proof from the self-test on the test copy:
     - "no company has WhatsApp / Meta credentials stored"
     - "a call to Meta (WhatsApp) is blocked before it leaves the server"
     - "a call to Expo (app push) is blocked too"
   - Nothing in M1 touches the number connected in Opswarex for app login codes. That stays as agreed until the last phase.

## 6. Already on live before this plan (owner's own requests, 8–10 Dec)

The owner had these built and pushed to live in his day-to-day OrdexaGo work. Each one overlaps something in M2 / M3, so M2 builds on them instead of starting again:

| Live feature | Plan item it overlaps |
|---|---|
| WhatsApp **order updates**: placed, COD confirmation, shipped, out for delivery, delivery attempted (up to 3), delivered, RTO | M2 launch starters |
| **Journeys**: Welcome (first order), Winback, **Delivered & cashback** (Shopify store credit, then messages). Quiet hours 09:00–21:00 IST | M2 |
| **Abandoned-cart reminders** from Cashfree, up to 3 steps, no repeat to the same phone within 3 days | M3 |
| **Tracking page** at `ordexago.com/t/<code>` | M8; the plan says `track.ordexago.com` |

## 7. Questions (with my recommendation)

1. **Delivered & cashback** adds Shopify store credit automatically when it's switched on. The plan says store-credit rules stay **off** until the owner approves in writing. Is it switched on for Shiraz today? *Recommendation:* the owner confirms in writing that this one journey is approved as it is. M5 then brings the full rules module, off by default.
2. **Tracking page address:** keep `ordexago.com/t/…` (live, already in WhatsApp buttons) or move to `track.ordexago.com`? *Recommendation:* keep `ordexago.com/t/` and add `track.ordexago.com` as the same page later if wanted.
3. **Push notification taps:** which app screens should a notification open (order, return, cart, product)? *Recommendation:* `data: { kind, order_id | return_id | sku }`, and you open the matching screen.
4. **Event retention:** events and consent history are kept forever (nothing deleted). *Recommendation:* keep consent forever (it's proof). Agree a limit for events later, e.g. 3 years, as archive rather than delete.
5. **M1 to live:** shall M1 go live by itself (contacts, consent, events, templates, push endpoints) after a backup, so the app can register devices early? Nothing in M1 sends to customers on its own. *Recommendation:* yes, with the owner's written approval. The app team can then point its test build at live for the real Expo check (section 3.3).

## 8. Next

**Milestone 2:**
- the journeys engine and builder, starting from the live journeys above
- all triggers, including the new app events
- exits, quiet hours, the frequency cap and a restart-safe scheduler
- launch starters first

Then M3. Same rules: test only, off by default, nothing to customers without the owner's written approval.
