# DISCOVERY — Wooden Twist India (OrdexaGo) for the customer app

Checked on 3 Dec 2026 against the code (repo `azeemshamsi/ZOHO_CLONE`, branch `main`) and, read-only, against the live database. Nothing was changed for this report.

India = the company **Shiraz Handicrafts** in OrdexaGo, connected to the Shopify store **woodentwist.myshopify.com**.

---

## 1. Tech stack, hosting, database, test environment

| | |
|---|---|
| Backend | Node.js 20+, Express 4, Mongoose 8, Joi validation |
| Frontend | React (Vite), served by the same server |
| Hosting | One Oracle Cloud (OCI) Ampere VM, Mumbai, Ubuntu. nginx (HTTPS, Let's Encrypt) in front of the app on 127.0.0.1:8080, run by systemd. Domain `ordexago.com` (DNS at BigRock). |
| Database | Oracle Autonomous Database through its MongoDB-compatible API. Some MongoDB features don't work there (e.g. `$regex` in queries), so code filters in JavaScript instead. |
| Files | PDFs and attachments in the database (GridFS). Nightly encrypted backups to an OCI bucket (30 days), optional copy to Google Drive. |
| Deploys | Every push to `main` deploys to live automatically (GitHub Actions → `deploy/oracle/update.sh` on the server). |
| Background jobs | In-process timers: Shopify order sync every 15 min, courier tracking every hour, stock push to Shopify every 30 min, nightly backup. |
| **Test environment** | **Not built.** There is only live. (A Docker file and an old Render config exist but aren't used.) |

## 2. Existing APIs and authentication

- One internal REST API under `/api/...`, used only by OrdexaGo's own web app.
- Auth: staff and seller logins get a JWT session token (`Authorization: Bearer <jwt>`, HS256), with roles and per-module permissions, optional 2-factor, a selected company (`X-Org`).
- **No API keys, no machine-to-machine access, no API versioning, no OpenAPI file — not built.**
- Public (no login) endpoints that exist: health check, password reset / invite links, Google OAuth callbacks, email unsubscribe, the Shopify webhook receiver, and the biometric attendance receiver.
- Already in place and reusable: rate limits (in-memory, per IP: 1,500 requests/min for the API, tighter on login/email), Joi input validation on every route, a security audit log (deletions, settings and credential changes, file downloads, plus explicit entries for most business writes; kept 400 days; never stores passwords, tokens, buyer names, phones or addresses).
- **Not built:** idempotency keys, outbound webhooks.

## 3. Shopify order intake

- **Both webhook and polling.** OrdexaGo registered Shopify webhooks `ORDERS_CREATE` and `ORDERS_UPDATED` (verified with HMAC); a webhook only triggers a quick sync. A full poll also runs every 15 minutes for every order updated since the last sync (minus 10 minutes overlap). Live: auto-sync on, last sync 3 Dec 2026 13:46 UTC.
- **Orders created by another app through the Admin API are picked up the same way** — the sync takes every order the store has, whatever created it (OrdexaGo itself creates orders through Shopify draft orders and reads them back the same way).
- **Payment status** — OrdexaGo sets `paymentMode` = `cod` / `prepaid` / `partial`, plus `prepaidAmount` and `codAmount`, from Shopify's payment gateway names, order tags and transactions:
  - COD when a gateway or a tag says COD (e.g. Cashfree's `CASHFREE - COD` tag with the `manual` gateway), or the order is pending with nothing paid online.
  - Partly paid when an advance is noted (order attribute `Advance received`) or Shopify says partially paid.
  - Otherwise prepaid.
  - Fixed today: COD orders that were marked paid after delivery had been saved as prepaid by an older version (3,543 orders corrected). **For the app:** COD orders should carry a COD gateway name or a COD tag, as Cashfree's checkout does now; an order created as `manual` + paid with no COD tag is read as prepaid.
- **Discounts** — read: per line (`discountAllocations`, spread per unit) and order total discount; line totals are after discount. Shipping charge, taxes, customer, shipping/billing address, tags, notes and additional details are stored too.

## 4. Written back to Shopify

| | |
|---|---|
| Courier + AWB + tracking link | Yes. When a courier is booked in OrdexaGo it creates the Shopify fulfillment with company, number and URL (or updates the tracking on an existing one). Customer notification on (store setting). |
| Shipped / out for delivery / delivered / RTO | Yes, as Shopify fulfillment events (`IN_TRANSIT`, `OUT_FOR_DELIVERY`, `DELIVERED`, `FAILURE` for RTO), with time, message and city, from courier tracking. |
| Returns | Yes: "return created" opens a Shopify return; "return closed" closes it; reverse pickup tracking is added. |
| Cancel a shipment | Cancels the fulfillment in Shopify. |
| Order cancel | **Not written back** — cancellation is read from Shopify (orders are cancelled in Shopify). |
| Payment status | Not written back (except payment proof as an order metafield). |

## 5. Order statuses (OrdexaGo workflow)

| Status | Set when |
|---|---|
| `new` | Synced from Shopify, not fulfilled |
| `packed` | Staff packs it, or a booked shipment is cancelled (back to packed) |
| `ready_to_ship` | Courier booked in OrdexaGo (AWB issued); also if a "shipped" order turns out not yet picked up |
| `shipped` | Courier tracking shows picked up / in transit, or the order was fulfilled in Shopify outside OrdexaGo |
| `delivered` | Courier tracking says delivered, or Shopify's fulfillment shows delivered |
| `rto` | Courier tracking says RTO (also from a courier bill's RTO line) |
| `return_created` | Staff marks return created, books a reverse pickup, or a return is opened in Shopify |
| `returned` | Return closed: parcel scanned back in the warehouse (by AWB or order number) |
| `cancelled` | Cancelled in Shopify (or on Amazon/Flipkart) |

- Each order also keeps the courier's own tracking status (`in_transit`, `out_for_delivery`, `delivered`, `rto`…) with the event list (time, status, location) per shipment.
- An order can ship in several boxes, each with its own AWB.
- **Not built:** a single status-history log per order (there's `statusChangedAt` and the courier event list, not a full history).
- Live counts today: new 65, packed 1, ready to ship 50, shipped 1,551, delivered 4,907, RTO 17, return created 258, returned 744, cancelled 1,260.

## 6. Returns, exchanges, refunds

- **Returns:** staff-driven. Return created → (optional reverse pickup booked with a courier, reasons: damaged in transit, wrong product, defective, customer return approved, size/colour exchange, other) → return closed when scanned back. Closing a return on an invoiced order makes a GST credit note and brings stock back. Stored: Shopify return id, return note, returned date, reverse pickup (courier, AWB, tracking, reason, note, events), credit note link.
- **Not built:** return rules / eligibility (return window, which products, reasons, photos), customer-initiated return requests, return photos.
- **Exchanges:** no exchange flow. Staff can book a reverse pickup with reason "Size / colour exchange" and can re-ship an order (after RTO/return) — the replacement isn't modelled as an exchange.
- **Refunds: not built** in OrdexaGo. Refunds are done in Shopify/Cashfree; OrdexaGo only reads Shopify's financial status (e.g. REFUNDED). The accounting side is the credit note.

## 7. COD collection, Cashfree, reconciliation

- **COD Pending** (Store → COD Pending, orders from 1 Apr 2026): delivered COD/part-paid orders are "with the courier" until marked received, by hand or by importing the courier's remittance file; in-transit ones are "to collect". RTO/returned/cancelled are left out.
- **Courier Charges:** courier bills (PDF/Excel) matched AWB by AWB against rate-card expected charges.
- **Cashfree: no direct integration.** OrdexaGo sees Cashfree only through Shopify (gateway name, tags like `CASHFREE - COD` / `CASHFREE - LOW RISK`). Cashfree settlements are not reconciled in OrdexaGo.
- Payment proofs (UTR + screenshot) can be attached to an order; partial advance can be noted.

## 8. Customers, addresses, store credit, invoices, GST

- **Customers (shoppers): not a separate list.** Name, email, phone and shipping/billing address are stored on each order as Shopify sent them. OrdexaGo's "Customers" are the accounting ledger (B2B customers by GSTIN, created when an invoice has a GSTIN).
- **Store credit / wallet: not built** (not read from Shopify either).
- **Invoices:** created from an order by staff (one click or in bulk), GST by HSN category, B2C or B2B (with GSTIN), PDF generated on request; e-invoice and e-way bill JSON for upload; IRN details can be recorded. Store setting today: invoices start as **draft**, no automatic payment entry. Credit notes on returns. No public/shareable invoice PDF link.
- GST returns (GSTR-1/3B JSON), e-way bills, TDS/TCS exist on the accounting side.

## 9. WhatsApp

- Built: WhatsApp Cloud API (Meta) connection per company, inbox, campaigns, and **automatic order updates** (order placed, COD confirmation with Confirm/Cancel buttons, shipped, out for delivery, delivered, RTO) using the company's approved templates.
- **Live for Shiraz Handicrafts: WhatsApp is not connected in OrdexaGo, no templates synced, all order-update events off.** So OrdexaGo sends no WhatsApp messages today. (The app's WhatsApp OTP and any current order messages come from elsewhere — Opswarex/Shopify apps.)

---

## Build plan (for approval — nothing built yet)

### Step 2 — Test environment
- A second copy of OrdexaGo on the same OCI server (own systemd service and port), at **`test.ordexago.com`** (needs one DNS record at BigRock, which you add).
- Its own database (a separate database in the Autonomous DB, never the live one), filled only with made-up products, customers and orders.
- A **sandbox switch** that blocks everything outside: no Shopify writes (a fake store), no courier bookings (fake AWBs and tracking), no WhatsApp/email/SMS, no payments. Fake tracking can be advanced by an API call so the app can test every status and webhook.
- Deploys from a `test` branch; live keeps deploying from `main` only after you approve.

### Step 3 — Integration API `/api/integration/v1`
- **Keys:** new `IntegrationKey` records — random 32-byte keys, only the SHA-256 hash stored, prefix `oxk_test_` / `oxk_live_`, one company each, scopes (read/write), switch off or replace instantly (Settings → Integrations, admins only). The key is shown once in OrdexaGo's own screen for you to copy — never in chat, code, git, logs or docs.
- **Security:** own rate limit per key, Joi validation, Idempotency-Key on every write (stored 24 h; same key + same body returns the first result), audit log row per write (key, what changed, when), no deletes (cancel/archive only), no access to staff users, passwords, settings or other services' secrets; existing logins untouched.
- **Endpoints** (JSON, OpenAPI 3 at `/api/integration/v1/openapi.json`):
  - Orders: list (by phone, order number, updated since, status; paged), get, create (passes the order to Shopify — see question 1), update (address/phone/notes before booking), cancel (before booking).
  - Tracking: status, history (new status-history log per order), courier, AWB(s) per box, tracking link, events, expected/actual delivery date.
  - Returns & exchanges: rules (from new settings), eligibility check, create request with photos, get, update status, cancel; exchange as a return linked to a replacement order.
  - Customers & addresses: find by phone, create, update (see question 2).
  - Payments: payment mode, paid/COD amounts, COD status (with courier / received), refunds (from Shopify), invoices with a signed, expiring PDF link.
  - Products & stock: catalogue with OrdexaGo stock (available = on hand + virtual), delivery time and serviceability by pincode (from courier APIs and pincode zones).
  - Ratings & photo reviews: new (per delivered order; staff can approve/hide).
  - Webhooks: register/list/delete (no hard delete — disable); events `order.created/updated/shipped/out_for_delivery/delivered/cancelled/rto`, `return.*`; signed with HMAC-SHA256 over `timestamp.body`, headers `X-OX-Timestamp` / `X-OX-Signature`, retries with backoff, delivery log.
  - Also useful for the app: order status timeline text for display, COD-confirmation reply, payment-proof upload, support ticket/complaint per order, pincode → city/state lookup.
- Backup before any database change; nothing to live until you approve.

### Step 4 — Hand-over
HANDOVER.md as you listed (URLs, OpenAPI link, example requests/responses for every endpoint, webhook samples and signature check, test records, limits, how to switch a key off — no keys), plus my test results for every endpoint, including anything not finished.

### Questions before I build
1. **Order create:** the app already creates orders in Shopify and OrdexaGo picks them up within seconds. Should `POST /orders` also exist (OrdexaGo creates it in Shopify for the app), or should the app keep creating in Shopify and use this API only to read and update?
2. **Customers:** there's no shopper list in OrdexaGo. Should customers live in Shopify (the API reads/writes Shopify customers and OrdexaGo's order history by phone), or should OrdexaGo keep its own customer list?
3. **Return rules:** window (days after delivery), products that can't be returned (e.g. custom-made), allowed reasons, photos required, who approves, refund method (original payment / store credit / bank for COD).
4. **Cancel:** may customers cancel only before the courier is booked? Should the API cancel in Shopify too (and refund prepaid orders through Shopify)?
5. **WhatsApp:** should OrdexaGo's own order-update messages stay off (the app/other system sends them)?
6. **Test DNS:** OK to use `test.ordexago.com` (you add one A record at BigRock)?
