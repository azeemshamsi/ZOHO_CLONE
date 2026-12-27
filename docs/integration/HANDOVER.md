# HANDOVER — OrdexaGo customer-app API (India)

For the app side. **No keys in this file.** Everything below was run against the test copy with made-up data (last run 4 Dec 2026).

**Version 8 (11 Dec 2026)** — marketing **Milestone 1** on test: two new endpoints for the app, **`POST /events`** and **`POST /push-devices`** (+ `GET /push-devices`), app push through Expo, and the marketing foundations behind them (contacts, consent per channel, event store, WhatsApp templates). API additions only (§10); one new error code, `invalid_push_token` (§13). Report: `REPORT_MILESTONE_1.md`.

**Version 7 (8 Dec 2026)** — returns phase **R4** on test (inwarding, quality check, damaged stock, missing claims, credit note after QC) and **"Refund instead"**. API additions only (§10). No error code changed. Report: `REPORT_R4.md`.

**Version 8.4 (27 Dec 2026)** — requests E–J: webhooks `push.sent`, `push.delivered`, `push.failed`, `push.opened`, `journey.step_sent` (only to webhooks that name them); back in stock watched by OrdexaGo; app push broadcasts; one cart reminder and one message limit across website and app. Additions only (§10).

**Version 8.3 (27 Dec 2026)** — request A: app users with no phone. `POST /push-devices` and `POST /events` accept `device_id` without a phone; `GET /push-devices?device_id=`. Additions only (§10).

**Version 8.2 (27 Dec 2026)** — your journeys request, batch 1–2 (on test): new event kinds `payment_failed`, `cart_cleared`, `push_opened`; `language` on `/push-devices`; every push carries `data.order_number` (orders) and `data.push_id`; screen names `order`, `orders`, `bag`, `product`, `collection` (`handle`), `return`, or a plain `url`. Additions only (§10).

**Version 8.1 (19 Dec 2026)** — push taps: `data.screen` values agreed with the owner (§ Marketing events and push devices). Events older than 3 years move to an archive (no API change).

**Version 6 (6 Dec 2026)** — returns phase **R3** on test (courier pickup on the return record, pickup slip, screens for reason settings and product rules) and the fixes from your reply of 5 Dec. API additions only (§10). **Error codes are now listed in §13**, with every change marked. Report: `REPORT_R3.md`.

**Version 5 (4 Dec 2026, night)** — returns phase **R2** on test: staff screens, staff-made returns and free replacement orders. Two API additions only: `replacement_order` on a return and `replacement_for` on an order (§10). Report: `REPORT_R2.md`.

**Version 4 (4 Dec 2026, evening)** — returns phase **R1** on test: the return object gains `stage`, `source` and `money`; eligibility shows each reason's own window; the policy lists per-reason settings and product rules. Additions only (§10). Report: `REPORT_R1.md`.

**Version 3 (4 Dec 2026)** — answers your second reply: **photos only** (§3, §10), DNS fixed and re-checked (§12.1), answers to 1.3 / 1.4 (§12.4). The returns and marketing build is in a separate file, `GAP_ANALYSIS.md`, waiting for approval.

**Version 2 (3 Dec 2026, evening)** — answers your reply of 3 Dec. What changed in the API: §10. Test results: §11. Your items 1–6: §12 (item 1, DNS, fixed on 4 Dec). Still test only; nothing is on live.

| | |
|---|---|
| **Test base URL** | `https://test.ordexago.com/api/integration/v1` |
| **Live base URL** | Not yet — live needs the owner's written approval. It will be `https://ordexago.com/api/integration/v1`. |
| **OpenAPI 3** | `https://test.ordexago.com/api/integration/v1/openapi.json` (public, no key) |
| **Test company in OrdexaGo** | "Wooden Twist India — TEST" at https://test.ordexago.com (made-up data only) |

## 1. Basics

- **Auth:** `Authorization: Bearer <key>`. Test keys start `oxk_test_`, live keys `oxk_live_`; a test key is refused on live and the other way round. The owner creates the key in OrdexaGo → Store → **Customer App → API keys** and gives it to you privately. OrdexaGo stores only a SHA-256 fingerprint. Keys can be read-only or read + write.
- **JSON** in and out (uploads: the file's raw bytes). Times are ISO 8601 UTC. Money in ₹ (numbers).
- **Errors:** `{ "error": { "code": "phone_mismatch", "message": "…", "details": [...] } }` with 400 invalid · 401 key missing / wrong / off · 403 read-only key or phone doesn't match · 404 · 409 not allowed now (rules; for an upload chunk: wrong offset) · 410 resumable upload expired · 413 too large · 415 file type · 422 Idempotency-Key reused / Shopify refused · 429 rate limit (`Retry-After` seconds) · 507 uploads paused because the server is short of space (try later).
- **Idempotency:** send `Idempotency-Key: <8–100 chars>` on every write. The same key + same body within 24 h returns the first answer (header `Idempotent-Replayed: true`); same key + different body → 422; while the first is still running → 409.
- **Rate limits per key:** 600 reads and 60 writes a minute, plus 600 upload chunks a minute (for resumable uploads). `X-RateLimit-Remaining` on every answer.
- **Paging:** lists return `next_cursor`; pass it as `cursor` for the next page.
- **Order reference** (`{ref}` in paths): OrdexaGo id, Shopify order id (number or `gid://shopify/Order/…`) or order name (`%23200128` or `200128`).
- **Phone rule:** OrdexaGo keeps one normalised phone per order (`+91XXXXXXXXXX`, from the customer's phone, else the shipping, else the billing address). Lookups by phone return only orders with exactly that number. **Every write about an order or request must send the order's own phone** in the body (`phone`), or it gets 403 `phone_mismatch`.
- **Nothing is ever deleted.** Orders are cancelled, requests withdrawn, webhooks switched off.
- **Every write is in OrdexaGo's security log** (key, endpoint, what changed, when) — phone numbers and addresses are never logged.

## 2. How OrdexaGo reads app orders (Shopify)

The app keeps creating orders in Shopify; OrdexaGo picks them up within seconds (Shopify webhook) and also polls every 15 minutes. Tags `from-app`, `mobile-app` are kept.

| App order | Shopify | OrdexaGo reads |
|---|---|---|
| Cash on Delivery | pending, no transaction, tag **`COD`** | `cod`, COD = total — and **still `cod` after it is marked paid on delivery** (thanks to the `COD` tag) |
| Paid online (Cashfree) | paid | `prepaid` |
| Store credit + rest COD | partially paid, one store-credit transaction (+ `COD` tag) | `partial`, paid = credit, COD = the rest only (also after the cash is marked paid) |
| Store credit + rest online | paid, two transactions | `prepaid` |

All four are automated tests (they pass). Without the `COD` tag a COD order marked paid on delivery would read as prepaid — so please always add `COD` to COD orders.

## 3. Rules (all are admin settings in OrdexaGo → Customer App → Rules)

- **Cancel:** within **60 min** of ordering, only **before a courier is booked**, and **not** if any product is on sale / discounted (switch on). The API cancels the order in Shopify (reason customer, restock, customer notified, **no refund**). Prepaid / part-paid orders are flagged for staff to refund (store credit by default) — no money moves automatically.
- **Returns / replacements / exchanges:** only on **delivered** orders, within **7 days** of delivery (default, owner to confirm). Reasons: `damaged_in_transit`, `defective`, `wrong_product`, `size_colour_exchange`, `other`. **Sale / discounted** lines (any discount, or product tag `sale`) and **custom-made / non-returnable** lines (product tags `custom-made`, `non-returnable`, `customised`, `made-to-order`): **replacement only**, and only for damaged / defective / wrong product. **Photos only: at least one photo on every request** (JPEG / PNG / WEBP / HEIC, 10 MB each, up to 6). Videos are an admin setting, **off** — a video upload is refused with `415 video_not_allowed`. Use `GET /orders/{ref}/returns/eligibility` to show exactly what is allowed per line.
- **Every request waits for India staff** (approve / reject). Refunds are recorded as decisions — **store credit** by default, bank only as a staff exception with **5% deducted** — and staff issue them in Shopify / Cashfree. Request statuses: `requested → approved | rejected → pickup_booked → picked_up → closed`, or `cancelled` (withdrawn by the customer while requested / approved).
- **Uploads:** photos JPEG / PNG / WEBP / HEIC up to **10 MB** each, up to 6 files a request. Videos (MP4 / MOV, up to 300 MB) only if the owner switches them on; India has them **off**. `GET /returns/policy` → `video_allowed`, `photo_required`, `min_photos`, `uploads.types`; checked by the file's actual bytes. Upload first, then send the ids in `media_ids`. A file can be attached once. Files are written to the server's disk as they arrive (never held in memory, never in the database).
- **Reviews:** delivered orders only, one per order, delivery rating 1–5, optional product rating, text and up to 5 photos; shown (`GET /reviews`) only after staff approve, with the customer's first name only.

## 4. Endpoints

| Method | Path | What |
|---|---|---|
| GET | `/me` | The key in use, limits |
| GET | `/orders?phone=&order_number=&updated_since=&status=&limit=&cursor=` | List (one filter needed) |
| GET | `/orders/{ref}` | One order: lines, addresses, totals, payment, shipments, status history, `can_cancel` |
| PATCH | `/orders/{ref}` | Change the delivery address before the courier is booked (also written to Shopify) |
| POST | `/orders/{ref}/cancel` | Cancel (rules above) |
| GET | `/orders/{ref}/tracking` | Status, history, shipments (courier, AWB, tracking link, events), delivered date, reverse pickup |
| GET | `/orders/{ref}/payment` | Mode, paid, COD amount, COD status (`to_collect`, `with_courier`, `received`, `not_collected`…), refunds decided |
| GET | `/orders/{ref}/invoice` | Invoice number + signed PDF link (15 min); `null` until invoiced |
| GET | `/orders/{ref}/returns/eligibility?phone=` | What can be requested, per line |
| POST | `/orders/{ref}/returns` | Request a return / replacement / exchange |
| GET | `/returns?phone=` or `?order=` | Requests |
| GET / PATCH | `/returns/{id}` | One request / add a note or photos while `requested` |
| POST | `/returns/{id}/cancel` | Customer withdraws it |
| GET | `/returns/policy` | Rules, reasons, upload limits |
| POST | `/uploads` | One photo in one request (raw bytes) → id |
| POST | `/uploads/sessions` | Start a **resumable** upload `{size, content_type}` → id, `chunk_size` (8 MB) |
| PUT | `/uploads/sessions/{id}` | Send the next chunk (raw bytes, `Content-Range: bytes start-end/total`); the last one returns the media |
| GET | `/uploads/sessions/{id}` | How many bytes have arrived (to carry on after a dropped connection) |
| POST / GET | `/orders/{ref}/reviews` | Leave / read the order's review |
| GET | `/reviews?sku=` | Approved reviews (public view) |
| GET | `/customers?phone=` | What OrdexaGo knows from the customer's orders (name, email, addresses, order count). Shopify holds the customer record, so there's no create / update here |
| GET | `/products?sku=&q=&limit=&cursor=` | Products with units available to sell |
| GET | `/stock?skus=A,B,C` | Units available for up to 100 SKUs |
| GET | `/delivery-estimate?pincode=` | City, state, serviceable, estimated days |
| POST | `/events` | **v8.** Something the shopper did in the app: `signed_up`, `cart_abandoned`, `checkout_abandoned`, `back_in_stock_request` (rules in §5 "Marketing events") |
| POST | `/push-devices` | **v8.** Register the signed-in user's Expo push token (send it on every app start); `enabled: false` switches it off |
| GET | `/push-devices?phone=` | **v8.** That phone's devices (tokens are never sent back) |
| GET / POST | `/webhooks` | List / register (secret returned once) |
| DELETE | `/webhooks/{id}` | Switch off (kept; never deleted) |
| POST | `/webhooks/{id}/test` | Signed ping now |
| GET | `/webhooks/{id}/deliveries` | Last 50 deliveries |
| GET | `/webhooks/events` | Event names |
| POST | `/sandbox/orders`, `/sandbox/orders/{ref}/advance` | **Test copy only**: make a made-up order (through the real Shopify intake code) and move it to packed / ready_to_ship / shipped / out_for_delivery / delivered / rto / cod_paid |

**Upload a photo:** `POST /api/integration/v1/uploads` with `Content-Type: image/jpeg` (or png / webp / heic) and the file as the body → `201 {"data":{"id":"6b11…","kind":"image","type":"image/jpeg","size":2311042}}`. Then send the id in `media_ids`. Wrong bytes → `415 unsupported_type`; a video → `415 video_not_allowed`; over 10 MB → `413 too_large`. Tip: resizing photos on the phone to about 2000 px on the long side (1–2 MB) makes uploads fast on mobile data and is plenty for staff to judge damage.

**Resumable upload** (optional for photos; useful on weak connections): `POST /uploads/sessions` `{"size": 9437188, "content_type": "image/jpeg"}` → `201` with `id` and `chunk_size` (8 MB). Then `PUT /uploads/sessions/{id}` with `Content-Range: bytes start-end/total` for each piece; the last piece answers `201` with `media` (its `id` goes in `media_ids`). After a dropped connection, `GET /uploads/sessions/{id}` → `received` says where to carry on; a piece from the wrong place → `409 wrong_offset`. Unfinished uploads expire after 24 h (`410`).

**A request needs at least one photo:** `POST /orders/{ref}/returns` without a photo in `media_ids` → `400 photo_required`.

## 5. Example requests and responses (real answers from the test copy)

Ids, AWBs and links are made-up test data; signed links in the examples have expired. **Lists in these examples are cut to their first 2 items** (e.g. `tags` really also has `COD` on COD orders).

### Key check

**GET /api/integration/v1/me** → `401`

Response:
```json
{
  "error": {
    "code": "unauthorized",
    "message": "Send the API key as: Authorization: Bearer <key>"
  }
}
```

**GET /api/integration/v1/me** → `200`

Response:
```json
{
  "key": {
    "name": "Self-test (temporary)",
    "prefix": "oxk_test_earzWX",
    "scopes": [
      "read",
      "write"
    ],
    "environment": "test"
  },
  "sandbox": true,
  "limits": {
    "reads_per_minute": 600,
    "writes_per_minute": 60,
    "upload_chunks_per_minute": 600
  }
}
```

### Orders

**GET /api/integration/v1/orders** → `400`

Response:
```json
{
  "error": {
    "code": "filter_required",
    "message": "Filter by phone, order_number or updated_since"
  }
}
```

**GET /api/integration/v1/orders?phone=%2B91%2090000%2000001** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b117f0d3feb04088d2d9887",
      "shopify_order_id": "5550000900102",
      "shopify_order_gid": "gid://shopify/Order/5550000900102",
      "name": "#900102",
      "number": 900102,
      "created_at": "2026-11-28T14:39:09.681Z",
      "updated_at": "2026-12-03T14:39:09.703Z",
      "phone": "+919000000001",
      "status": "shipped",
      "status_label": "Shipped",
      "tracking_status": "out_for_delivery",
      "tracking_label": "Out for delivery",
      "delivered_at": null,
      "cancelled_at": null,
      "payment": {
        "mode": "prepaid",
        "financial_status": "PAID",
        "total": 3998,
        "paid": 3998,
        "cod_amount": 0,
        "cod_status": "not_cod",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app"
      ]
    },
    {
      "id": "6b117f0d3feb04088d2d9880",
      "shopify_order_id": "5550000900101",
      "shopify_order_gid": "gid://shopify/Order/5550000900101",
      "name": "#900101",
      "number": 900101,
      "created_at": "2026-12-03T14:19:09.652Z",
      "updated_at": "2026-12-03T14:39:09.663Z",
      "phone": "+919000000001",
      "status": "new",
      "status_label": "Order placed",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": null,
      "payment": {
        "mode": "cod",
        "financial_status": "PENDING",
        "total": 8999,
        "paid": 0,
        "cod_amount": 8999,
        "cod_status": "to_collect",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app"
      ]
    }
  …
```

**GET /api/integration/v1/orders/%23900103** → `200`

Response:
```json
{
  "data": {
    "id": "6b117f0d3feb04088d2d988d",
    "shopify_order_id": "5550000900103",
    "shopify_order_gid": "gid://shopify/Order/5550000900103",
    "name": "#900103",
    "number": 900103,
    "created_at": "2026-11-24T14:39:09.705Z",
    "updated_at": "2026-12-03T14:39:09.729Z",
    "phone": "+919000000002",
    "status": "delivered",
    "status_label": "Delivered",
    "tracking_status": "delivered",
    "tracking_label": "Delivered",
    "delivered_at": "2026-12-01T14:39:09.722Z",
    "cancelled_at": null,
    "payment": {
      "mode": "cod",
      "financial_status": "PAID",
      "total": 12999,
      "paid": 0,
      "cod_amount": 12999,
      "cod_status": "with_courier",
      "currency": "INR"
    },
    "tags": [
      "from-app",
      "mobile-app"
    ],
    "customer": {
      "name": "Rahul Mehta",
      "email": "rahul@example.com",
      "phone": "+91 90000 00002"
    },
    "shipping_address": {
      "name": "Rahul Mehta",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "+91 90000 00002"
    },
    "billing_address": {
      "name": "Rahul Mehta",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "+91 90000 00002"
    },
    "totals": {
      "subtotal": 12999,
      "discount": 0,
      "shipping": 0,
  …
```

**GET /api/integration/v1/orders/%23123** → `404`

Response:
```json
{
  "error": {
    "code": "order_not_found",
    "message": "Order not found"
  }
}
```

### Order tracking

**GET /api/integration/v1/orders/%23900102/tracking** → `200`

Response:
```json
{
  "data": {
    "order_id": "6b117f0d3feb04088d2d9887",
    "shopify_order_id": "5550000900102",
    "shopify_order_name": "#900102",
    "status": "shipped",
    "status_label": "Shipped",
    "tracking_status": "out_for_delivery",
    "delivered_at": null,
    "history": [
      {
        "status": "new",
        "label": "Order placed",
        "at": "2026-12-03T14:39:09.683Z"
      },
      {
        "status": "shipped",
        "label": "Shipped",
        "at": "2026-12-03T14:39:09.696Z"
      }
    ],
    "shipments": [
      {
        "box": 1,
        "boxes": 1,
        "courier": "Test Courier",
        "awb": "TEST11179374",
        "tracking_url": "https://example.com/track/TEST11179374",
        "tracking_status": "out_for_delivery",
        "booked_at": "2026-12-01T14:39:09.693Z",
        "events": [
          {
            "at": "2026-12-02T14:39:09.700Z",
            "status": "Out for delivery",
            "location": "Test Hub"
          },
          {
            "at": "2026-12-01T14:39:09.693Z",
            "status": "Picked up",
            "location": "Test Hub"
          }
        ]
      }
    ],
    "reverse_pickup": null
  }
}
```

### Payment, COD status, refunds

**GET /api/integration/v1/orders/%23900103/payment** → `200`

Response:
```json
{
  "data": {
    "mode": "cod",
    "financial_status": "PAID",
    "total": 12999,
    "paid": 0,
    "cod_amount": 12999,
    "cod_status": "with_courier",
    "currency": "INR",
    "order_id": "6b117f0d3feb04088d2d988d",
    "shopify_order_name": "#900103",
    "gateways": [
      "manual"
    ],
    "refunds": [],
    "shopify_refunded": false
  }
}
```

**GET /api/integration/v1/orders/{id}/payment** → `200`

Response:
```json
{
  "data": {
    "mode": "cod",
    "financial_status": "PENDING",
    "total": 12198,
    "paid": 0,
    "cod_amount": 12198,
    "cod_status": "with_courier",
    "currency": "INR",
    "order_id": "6b12a427379d8a462b5ae75b",
    "shopify_order_name": "#900299",
    "gateways": [
      "manual"
    ],
    "refunds": [
      {
        "source": "return",
        "return_id": "6b12a427379d8a462b5ae7f5",
        "amount": 8999,
        "method": "store_credit",
        "deduction_pct": 0,
        "issued": false
      }
    ],
    "shopify_refunded": false
  }
}
```

### Invoice

**GET /api/integration/v1/orders/%23900103/invoice** → `200`

Response:
```json
{
  "data": null
}
```

### Change the delivery address

**PATCH /api/integration/v1/orders/{id}** → `403`

Request body:
```json
{
  "phone": "9000000999",
  "shipping_address": {
    "city": "Delhi"
  }
}
```
Response:
```json
{
  "error": {
    "code": "phone_mismatch",
    "message": "This phone number doesn't match the order"
  }
}
```

**PATCH /api/integration/v1/orders/{id}** → `400`

Request body:
```json
{
  "phone": "9139418851",
  "shipping_address": {
    "zip": "12"
  }
}
```
Response:
```json
{
  "error": {
    "code": "invalid_request",
    "message": "zip must be a 6-digit PIN code",
    "details": [
      {
        "field": "shipping_address.zip",
        "message": "zip must be a 6-digit PIN code"
      }
    ]
  }
}
```

**PATCH /api/integration/v1/orders/{id}** → `200`

Request body:
```json
{
  "phone": "9139418851",
  "shipping_address": {
    "address1": "5 New Road",
    "city": "New Delhi",
    "zip": "110001"
  }
}
```
Response:
```json
{
  "data": {
    "id": "6b12a3e8379d8a462b5ae5cc",
    "shopify_order_id": "5550000900295",
    "shopify_order_gid": "gid://shopify/Order/5550000900295",
    "name": "#900295",
    "number": 900295,
    "created_at": "2026-12-04T11:23:40.784Z",
    "updated_at": "2026-12-04T11:28:40.914Z",
    "phone": "+919139418851",
    "status": "new",
    "status_label": "Order placed",
    "tracking_status": null,
    "tracking_label": null,
    "delivered_at": null,
    "cancelled_at": null,
    "payment": {
      "mode": "cod",
      "financial_status": "PENDING",
      "total": 8999,
      "paid": 0,
      "cod_amount": 8999,
      "cod_status": "to_collect",
      "currency": "INR"
    },
    "tags": [
      "from-app",
      "mobile-app"
    ],
    "customer": {
      "name": "Run 5996de1e",
      "email": "",
      "phone": "9139418851"
    },
    "shipping_address": {
      "name": "Run 5996de1e",
      "company": "",
      "address1": "5 New Road",
      "address2": "",
      "city": "New Delhi",
      "province": "Uttar Pradesh",
      "zip": "110001",
      "country": "India",
      "phone": "9139418851"
    },
    "billing_address": {
      "name": "Run 5996de1e",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9139418851"
    },
    "totals": {
      "subtotal": 8999,
      "discount": 0,
      "shipping": 0,
  …
```

**PATCH /api/integration/v1/orders/%23900112** → `409`

Request body:
```json
{
  "phone": "9000000006",
  "shipping_address": {
    "city": "X"
  }
}
```
Response:
```json
{
  "error": {
    "code": "courier_booked",
    "message": "The courier is already booked — the address can't be changed now"
  }
}
```

### Cancel an order

**POST /api/integration/v1/orders/{id}/cancel** → `200`

Request body (with `Idempotency-Key`):
```json
{
  "phone": "9139418851",
  "reason": "changed mind"
}
```
Response:
```json
{
  "data": {
    "order": {
      "id": "6b12a3e8379d8a462b5ae5cc",
      "shopify_order_id": "5550000900295",
      "shopify_order_gid": "gid://shopify/Order/5550000900295",
      "name": "#900295",
      "number": 900295,
      "created_at": "2026-12-04T11:23:40.784Z",
      "updated_at": "2026-12-04T11:28:40.989Z",
      "phone": "+919139418851",
      "status": "cancelled",
      "status_label": "Cancelled",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": "2026-12-04T11:28:40.988Z",
      "payment": {
        "mode": "cod",
        "financial_status": "PENDING",
        "total": 8999,
        "paid": 0,
        "cod_amount": 8999,
        "cod_status": "cancelled",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app"
      ],
      "customer": {
        "name": "Run 5996de1e",
        "email": "",
        "phone": "9139418851"
      },
      "shipping_address": {
        "name": "Run 5996de1e",
        "company": "",
        "address1": "5 New Road",
        "address2": "",
        "city": "New Delhi",
        "province": "Uttar Pradesh",
        "zip": "110001",
        "country": "India",
        "phone": "9139418851"
      },
      "billing_address": {
        "name": "Run 5996de1e",
        "company": "",
        "address1": "12 Test Lane",
        "address2": "",
        "city": "Saharanpur",
        "province": "Uttar Pradesh",
        "zip": "247001",
        "country": "India",
        "phone": "9139418851"
      },
      "totals": {
        "subtotal": 8999,
        "discount": 0,
  …
```

**POST /api/integration/v1/orders/{id}/cancel** → `422`

Request body (with `Idempotency-Key`):
```json
{
  "phone": "9139418851",
  "reason": "other"
}
```
Response:
```json
{
  "error": {
    "code": "idempotency_key_reused",
    "message": "This Idempotency-Key was used for a different request"
  }
}
```

**POST /api/integration/v1/orders/{id}/cancel** → `409`

Request body:
```json
{
  "phone": "9139418851"
}
```
Response:
```json
{
  "error": {
    "code": "already_cancelled",
    "message": "This order is already cancelled"
  }
}
```

**POST /api/integration/v1/orders/%23900112/cancel** → `409`

Request body:
```json
{
  "phone": "9000000006"
}
```
Response:
```json
{
  "error": {
    "code": "courier_booked",
    "message": "The courier is already booked — the order can't be cancelled now"
  }
}
```

**POST /api/integration/v1/orders/{id}/cancel** → `403`

Request body:
```json
{
  "phone": "9139418854"
}
```
Response:
```json
{
  "error": {
    "code": "read_only_key",
    "message": "This key can only read"
  }
}
```

**POST /api/integration/v1/orders/%23123/cancel** → `404`

Request body:
```json
{
  "phone": "9000000001"
}
```
Response:
```json
{
  "error": {
    "code": "order_not_found",
    "message": "Order not found"
  }
}
```

**POST /api/integration/v1/orders/%23123/cancel** → `429`

Request body:
```json
{
  "phone": "9000000001"
}
```
Response:
```json
{
  "error": {
    "code": "rate_limited",
    "message": "Too many requests: wait 60 s"
  }
}
```

### Customers

**GET /api/integration/v1/customers?phone=9000000002** → `200`

Response:
```json
{
  "data": {
    "phone": "+919000000002",
    "name": "Rahul Mehta",
    "email": "rahul@example.com",
    "orders_count": 2,
    "last_order": {
      "name": "#900104",
      "at": "2026-11-25T14:39:09.731Z",
      "status": "delivered"
    },
    "addresses": [
      {
        "name": "Rahul Mehta",
        "address1": "12 Test Lane",
        "address2": "",
        "city": "Saharanpur",
        "province": "Uttar Pradesh",
        "zip": "247001",
        "country": "India",
        "phone": "09000000002",
        "last_used": "2026-11-25T14:39:09.731Z"
      }
    ]
  }
}
```

### Products, stock, delivery estimate

**GET /api/integration/v1/products?limit=3** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b117f0d3feb04088d2d986e",
      "sku": "TEST-CHAIR-01",
      "name": "Sheesham Accent Chair (TEST)",
      "image": null,
      "shopify_variant_ids": [],
      "shopify_status": null,
      "available": 12
    },
    {
      "id": "6b117f0d3feb04088d2d9871",
      "sku": "TEST-TABLE-02",
      "name": "Marble Top Coffee Table (TEST)",
      "image": null,
      "shopify_variant_ids": [],
      "shopify_status": null,
      "available": 5
    }
  ],
  "next_cursor": "6b117f0d3feb04088d2d9874"
}
```

**GET /api/integration/v1/stock?skus=TEST-CHAIR-01,TEST-LAMP-04,NOPE** → `200`

Response:
```json
{
  "data": [
    {
      "sku": "TEST-CHAIR-01",
      "found": true,
      "available": 12
    },
    {
      "sku": "TEST-LAMP-04",
      "found": true,
      "available": 0
    }
  ]
}
```

**GET /api/integration/v1/delivery-estimate?pincode=247001** → `200`

Response:
```json
{
  "data": {
    "pincode": "247001",
    "city": "Saharanpur",
    "state": "Uttar Pradesh",
    "serviceable": true,
    "estimated_days": {
      "min": 5,
      "max": 10
    },
    "note": null
  }
}
```

**GET /api/integration/v1/delivery-estimate?pincode=12** → `400`

Response:
```json
{
  "error": {
    "code": "invalid_request",
    "message": "pincode with value 12 fails to match the required pattern: /^[1-9]\\d{5}$/",
    "details": [
      {
        "field": "pincode",
        "message": "pincode with value 12 fails to match the required pattern: /^[1-9]\\d{5}$/"
      }
    ]
  }
}
```

### Uploads (resumable)

**POST /api/integration/v1/uploads/sessions** → `201`

Request body:
```json
{
  "size": 9437188,
  "content_type": "image/jpeg"
}
```
Response:
```json
{
  "data": {
    "id": "6b12a3e9379d8a462b5ae6fd",
    "state": "uploading",
    "size": 9437188,
    "received": 0,
    "chunk_size": 8388608,
    "expires_at": "2026-12-05T11:28:41.782Z"
  }
}
```

**GET /api/integration/v1/uploads/sessions/{id}** → `200`

Response:
```json
{
  "data": {
    "id": "6b12a3e9379d8a462b5ae6fd",
    "state": "uploading",
    "size": 9437188,
    "received": 8388608,
    "chunk_size": 8388608,
    "expires_at": "2026-12-05T11:28:41.782Z"
  }
}
```

**POST /api/integration/v1/uploads/sessions** → `413`

Request body:
```json
{
  "size": 11534336,
  "content_type": "image/jpeg"
}
```
Response:
```json
{
  "error": {
    "code": "too_large",
    "message": "Photos can be up to 10 MB"
  }
}
```

**POST /api/integration/v1/uploads/sessions** → `415`

Request body:
```json
{
  "size": 5000,
  "content_type": "video/mp4"
}
```
Response:
```json
{
  "error": {
    "code": "video_not_allowed",
    "message": "Videos aren't accepted — send photos (JPEG, PNG, WEBP or HEIC)"
  }
}
```

### Returns, replacements, exchanges

**GET /api/integration/v1/returns/policy** → `200`

Response:
```json
{
  "data": {
    "window_days": 7,
    "sale_no_change_of_mind_return": true,
    "reasons": [
      {
        "code": "damaged_in_transit",
        "label": "Damaged in transit"
      },
      {
        "code": "defective",
        "label": "Defective"
      }
    ],
    "restricted_reasons": [
      "damaged_in_transit",
      "defective"
    ],
    "video_required": false,
    "video_allowed": false,
    "photos_allowed": true,
    "photo_required": true,
    "min_photos": 1,
    "reason_policies": [
      {
        "code": "damaged_in_transit",
        "label": "Damaged in transit",
        "help_text": "",
        "window_days": 7,
        "types": [
          "return",
          "replacement"
        ],
        "refund_methods": [
          "store_credit",
          "bank"
        ],
        "refund_shipping": false,
        "restocking_fee": null,
        "store_credit_bonus_pct": 0
      },
      {
        "code": "defective",
        "label": "Defective",
        "help_text": "",
        "window_days": 7,
        "types": [
          "return",
          "replacement"
        ],
        "refund_methods": [
          "store_credit",
          "bank"
        ],
        "refund_shipping": false,
        "restocking_fee": null,
        "store_credit_bonus_pct": 0
      }
    ],
    "product_rules": [
  …
```

**GET /api/integration/v1/orders/{id}/returns/eligibility?phone=9139418855** → `200`

Response:
```json
{
  "data": {
    "eligible": true,
    "reason": "",
    "deadline": "2026-12-10T11:29:43.139Z",
    "lines": [
      {
        "line_id": "gid://shopify/LineItem/9002991",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1,
        "available_quantity": 1,
        "sale": false,
        "non_returnable": false,
        "allowed_types": [
          "return",
          "replacement"
        ],
        "allowed_reasons": [
          "damaged_in_transit",
          "defective"
        ],
        "note": "",
        "unit_paid": 8999,
        "rule": null,
        "reasons": [
          {
            "code": "damaged_in_transit",
            "label": "Damaged in transit",
            "help_text": "",
            "window_days": 7,
            "window_ends": "2026-12-10T11:29:43.139Z",
            "open": true,
            "types": [
              "return",
              "replacement"
            ]
          },
          {
            "code": "defective",
            "label": "Defective",
            "help_text": "",
            "window_days": 7,
            "window_ends": "2026-12-10T11:29:43.139Z",
            "open": true,
            "types": [
              "return",
              "replacement"
            ]
          }
        ],
        "deadline": "2026-12-10T11:29:43.139Z"
      },
      {
        "line_id": "gid://shopify/LineItem/9002992",
        "sku": "TEST-SALE-05",
        "title": "TEST-SALE-05",
        "quantity": 1,
        "available_quantity": 1,
        "sale": true,
  …
```

**GET /api/integration/v1/orders/{id}/returns/eligibility?phone=9000000999** → `403`

Response:
```json
{
  "error": {
    "code": "phone_mismatch",
    "message": "This phone number doesn't match the order"
  }
}
```

**POST /api/integration/v1/orders/{id}/returns** → `400`

Request body:
```json
{
  "phone": "9139418855",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002991",
      "quantity": 1
    }
  ],
  "media_ids": []
}
```
Response:
```json
{
  "error": {
    "code": "photo_required",
    "message": "Add at least one photo"
  }
}
```

**POST /api/integration/v1/orders/{id}/returns** → `409`

Request body:
```json
{
  "phone": "9139418855",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002992",
      "quantity": 1
    }
  ],
  "media_ids": [
    "6b12a3e9379d8a462b5ae6d9"
  ]
}
```
Response:
```json
{
  "error": {
    "code": "reason_not_allowed",
    "message": "TEST-SALE-05: allowed reasons damaged_in_transit, defective, wrong_product"
  }
}
```

**POST /api/integration/v1/orders/{id}/returns** → `201`

Request body (with `Idempotency-Key`):
```json
{
  "phone": "9139418855",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002991",
      "quantity": 1
    }
  ],
  "note": "doesn't fit",
  "media_ids": [
    "6b12a3e9379d8a462b5ae6d9",
    "6b12a3e9379d8a462b5ae6d3"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b12a427379d8a462b5ae7f5",
    "number": "RR-00079",
    "order_id": "6b12a427379d8a462b5ae75b",
    "shopify_order_id": "5550000900299",
    "shopify_order_name": "#900299",
    "phone": "+919139418855",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002991",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b12a3e9379d8a462b5ae6d9",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2014,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      },
      {
        "id": "6b12a3e9379d8a462b5ae6d3",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      }
    ],
    "status": "requested",
    "stage": "requested",
    "stage_label": "Requested",
    "source": "app",
    "money": {
      "items_value": 8999,
      "shipping": 0,
      "restocking_fee": 0,
      "charges": 0,
      "store_credit_bonus": 0,
      "bank_deduction": 0,
      "refund_amount": 8999,
      "method": "store_credit"
    },
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "stage": "requested",
        "at": "2026-12-04T11:29:43.404Z",
        "note": ""
  …
```

**GET /api/integration/v1/returns?phone=9139418855** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b12a427379d8a462b5ae818",
      "number": "RR-00080",
      "order_id": "6b12a427379d8a462b5ae75b",
      "shopify_order_id": "5550000900299",
      "shopify_order_name": "#900299",
      "phone": "+919139418855",
      "type": "replacement",
      "reason": "damaged_in_transit",
      "items": [
        {
          "line_id": "gid://shopify/LineItem/9002992",
          "sku": "TEST-SALE-05",
          "title": "TEST-SALE-05",
          "quantity": 1
        }
      ],
      "note": "",
      "exchange_for": "",
      "media": [
        {
          "id": "6b12a3e9379d8a462b5ae6fd",
          "kind": "image",
          "type": "image/jpeg",
          "size": 9437188,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T12:29:43.000Z"
        }
      ],
      "status": "requested",
      "stage": "requested",
      "stage_label": "Requested",
      "source": "app",
      "money": {
        "items_value": 3199,
        "shipping": 0,
        "restocking_fee": 0,
        "charges": 0,
        "store_credit_bonus": 0,
        "bank_deduction": 0,
        "refund_amount": 0,
        "method": "store_credit"
      },
      "decision": null,
      "pickup": null,
      "history": [
        {
          "status": "requested",
          "stage": "requested",
          "at": "2026-12-04T11:29:43.494Z",
          "note": ""
        }
      ],
      "created_at": "2026-12-04T11:29:43.500Z",
      "updated_at": "2026-12-04T11:29:43.500Z"
    },
    {
      "id": "6b12a427379d8a462b5ae7f5",
  …
```

**GET /api/integration/v1/returns/{id}** → `200`

Response:
```json
{
  "data": {
    "id": "6b12a427379d8a462b5ae7f5",
    "number": "RR-00079",
    "order_id": "6b12a427379d8a462b5ae75b",
    "shopify_order_id": "5550000900299",
    "shopify_order_name": "#900299",
    "phone": "+919139418855",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002991",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b12a3e9379d8a462b5ae6d9",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2014,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      },
      {
        "id": "6b12a3e9379d8a462b5ae6d3",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      }
    ],
    "status": "requested",
    "stage": "requested",
    "stage_label": "Requested",
    "source": "app",
    "money": {
      "items_value": 8999,
      "shipping": 0,
      "restocking_fee": 0,
      "charges": 0,
      "store_credit_bonus": 0,
      "bank_deduction": 0,
      "refund_amount": 8999,
      "method": "store_credit"
    },
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "stage": "requested",
        "at": "2026-12-04T11:29:43.404Z",
        "note": ""
  …
```

**PATCH /api/integration/v1/returns/{id}** → `200`

Request body:
```json
{
  "phone": "9139418855",
  "note": "too big for the room"
}
```
Response:
```json
{
  "data": {
    "id": "6b12a427379d8a462b5ae7f5",
    "number": "RR-00079",
    "order_id": "6b12a427379d8a462b5ae75b",
    "shopify_order_id": "5550000900299",
    "shopify_order_name": "#900299",
    "phone": "+919139418855",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002991",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "too big for the room",
    "exchange_for": "",
    "media": [
      {
        "id": "6b12a3e9379d8a462b5ae6d9",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2014,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      },
      {
        "id": "6b12a3e9379d8a462b5ae6d3",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      }
    ],
    "status": "requested",
    "stage": "requested",
    "stage_label": "Requested",
    "source": "app",
    "money": {
      "items_value": 8999,
      "shipping": 0,
      "restocking_fee": 0,
      "charges": 0,
      "store_credit_bonus": 0,
      "bank_deduction": 0,
      "refund_amount": 8999,
      "method": "store_credit"
    },
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "stage": "requested",
        "at": "2026-12-04T11:29:43.404Z",
        "note": ""
  …
```

**POST /api/integration/v1/returns/{id}/cancel** → `200`

Request body:
```json
{
  "phone": "9139418855"
}
```
Response:
```json
{
  "data": {
    "id": "6b12a427379d8a462b5ae818",
    "number": "RR-00080",
    "order_id": "6b12a427379d8a462b5ae75b",
    "shopify_order_id": "5550000900299",
    "shopify_order_name": "#900299",
    "phone": "+919139418855",
    "type": "replacement",
    "reason": "damaged_in_transit",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002992",
        "sku": "TEST-SALE-05",
        "title": "TEST-SALE-05",
        "quantity": 1
      }
    ],
    "note": "",
    "exchange_for": "",
    "media": [
      {
        "id": "6b12a3e9379d8a462b5ae6fd",
        "kind": "image",
        "type": "image/jpeg",
        "size": 9437188,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      }
    ],
    "status": "cancelled",
    "stage": "cancelled",
    "stage_label": "Cancelled",
    "source": "app",
    "money": {
      "items_value": 3199,
      "shipping": 0,
      "restocking_fee": 0,
      "charges": 0,
      "store_credit_bonus": 0,
      "bank_deduction": 0,
      "refund_amount": 0,
      "method": "store_credit"
    },
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "stage": "requested",
        "at": "2026-12-04T11:29:43.494Z",
        "note": ""
      },
      {
        "status": "cancelled",
        "stage": "cancelled",
        "at": "2026-12-04T11:29:43.620Z",
        "note": ""
      }
    ],
  …
```

**POST /api/integration/v1/returns/{id}/cancel** → `403`

Request body:
```json
{
  "phone": "9000000999"
}
```
Response:
```json
{
  "error": {
    "code": "phone_mismatch",
    "message": "This phone number doesn't match the request"
  }
}
```

**GET /api/integration/v1/orders/%23900104/returns/eligibility?phone=9000000002** → `200`

Response:
```json
{
  "data": {
    "eligible": false,
    "reason": "Nothing on this order can be returned or replaced",
    "deadline": null,
    "lines": [
      {
        "line_id": "gid://shopify/LineItem/9001041",
        "sku": "TEST-LAMP-04",
        "title": "Brass Table Lamp (TEST)",
        "quantity": 1,
        "available_quantity": 1,
        "sale": false,
        "non_returnable": false,
        "allowed_types": [],
        "allowed_reasons": [],
        "note": "Lamps can't be returned (test rule)",
        "unit_paid": 2499,
        "rule": {
          "name": "Lamps excluded (test)",
          "action": "exclude"
        },
        "reasons": [],
        "deadline": null
      }
    ],
    "reasons": [
      {
        "code": "damaged_in_transit",
        "label": "Damaged in transit"
      },
      {
        "code": "defective",
        "label": "Defective"
      }
    ],
    "video_required": false,
    "video_allowed": false,
    "photos_allowed": true,
    "photo_required": true,
    "min_photos": 1
  }
}
```

### Reviews

**POST /api/integration/v1/orders/%23900102/reviews** → `409`

Request body:
```json
{
  "phone": "9000000001",
  "delivery_rating": 5
}
```
Response:
```json
{
  "error": {
    "code": "not_delivered",
    "message": "A review can be left once the order is delivered"
  }
}
```

**POST /api/integration/v1/orders/{id}/reviews** → `201`

Request body:
```json
{
  "phone": "9139418855",
  "delivery_rating": 4,
  "product_rating": 5,
  "text": "Lovely chair",
  "media_ids": [
    "6b12a427379d8a462b5ae861"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b12a427379d8a462b5ae86a",
    "order_id": "6b12a427379d8a462b5ae75b",
    "shopify_order_id": "5550000900299",
    "shopify_order_name": "#900299",
    "phone": "+919139418855",
    "status": "pending",
    "customer_name": "Run 5996de1e",
    "skus": [
      "TEST-CHAIR-01",
      "TEST-SALE-05"
    ],
    "delivery_rating": 4,
    "product_rating": 5,
    "text": "Lovely chair",
    "media": [
      {
        "id": "6b12a427379d8a462b5ae861",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T12:29:43.000Z"
      }
    ],
    "created_at": "2026-12-04T11:29:43.691Z"
  }
}
```

**POST /api/integration/v1/orders/{id}/reviews** → `409`

Request body:
```json
{
  "phone": "9139418855",
  "delivery_rating": 3
}
```
Response:
```json
{
  "error": {
    "code": "already_reviewed",
    "message": "This order already has a review"
  }
}
```

**POST /api/integration/v1/orders/%23900107/reviews** → `400`

Request body:
```json
{
  "phone": "9000000004",
  "delivery_rating": 9
}
```
Response:
```json
{
  "error": {
    "code": "invalid_request",
    "message": "delivery_rating must be less than or equal to 5",
    "details": [
      {
        "field": "delivery_rating",
        "message": "delivery_rating must be less than or equal to 5"
      }
    ]
  }
}
```

**GET /api/integration/v1/orders/{id}/reviews** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b12a427379d8a462b5ae86a",
      "order_id": "6b12a427379d8a462b5ae75b",
      "shopify_order_id": "5550000900299",
      "shopify_order_name": "#900299",
      "phone": "+919139418855",
      "status": "pending",
      "customer_name": "Run 5996de1e",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-SALE-05"
      ],
      "delivery_rating": 4,
      "product_rating": 5,
      "text": "Lovely chair",
      "media": [
        {
          "id": "6b12a427379d8a462b5ae861",
          "kind": "image",
          "type": "image/jpeg",
          "size": 2004,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T12:29:43.000Z"
        }
      ],
      "created_at": "2026-12-04T11:29:43.691Z"
    }
  ]
}
```

**GET /api/integration/v1/reviews?sku=TEST-CHAIR-01** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b12a301a3fc6977862b8238",
      "customer_name": "Run",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-SALE-05"
      ],
      "delivery_rating": 4,
      "product_rating": 5,
      "text": "Lovely chair",
      "media": [
        {
          "id": "6b12a301a3fc6977862b822d",
          "kind": "image",
          "type": "image/jpeg",
          "size": 2004,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T12:29:43.000Z"
        }
      ],
      "created_at": "2026-12-04T11:24:49.774Z"
    },
    {
      "id": "6b12a21eafa2d1da7e5204a2",
      "customer_name": "UI",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-LAMP-04"
      ],
      "delivery_rating": 5,
      "product_rating": 4,
      "text": "UI check review 96a8b4",
      "media": [
        {
          "id": "6b12a21eafa2d1da7e520499",
          "kind": "image",
          "type": "image/jpeg",
          "size": 9516,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T12:29:43.000Z"
        }
      ],
      "created_at": "2026-12-04T11:21:02.899Z"
    }
  ]
}
```

### Marketing events and push devices (added in v8)

**Rules for `POST /events`** (from the agreed spec), checked in this order:
1. The same `id` again → `200`, `status: "duplicate"` with the first `event_id` (safe to retry; an `Idempotency-Key` also works).
2. `occurred_at` more than 3 days ago → `200`, `status: "too_old"`, not stored. More than 10 minutes in the future → `400`.
3. Another **accepted** event of the same `kind` for the same phone within 48 hours → `200`, `status: "suppressed"`: stored (so its id is known) but it never starts a message.
4. Otherwise → `201`, `status: "accepted"`. Only accepted events can start journeys (Milestone 2).

`consent` is read only with `signed_up`: the user's marketing answers per channel (`whatsapp`, `email`, `sms`, each true / false). A `false` opts them out of that channel; a `true` from the app also lifts an earlier opt-out (the shopper said yes themselves). Leave a channel out if it wasn't asked.

**POST /api/integration/v1/events** → `201`

Request body:
```json
{
  "id": "cart1_0b354c1b",
  "kind": "cart_abandoned",
  "phone": "9114868040",
  "occurred_at": "2026-12-11T13:32:10.968Z",
  "data": { "value": 4999, "currency": "INR", "items": [ { "sku": "TEST-CHAIR-01", "title": "Test chair", "quantity": 1, "price": 4999 } ] }
}
```
Response:
```json
{ "data": { "id": "cart1_0b354c1b", "event_id": "6b1bfc86a7b4d55a76cb6ecf", "kind": "cart_abandoned", "status": "accepted", "reason": null, "received_at": "2026-12-11T13:37:10.979Z" } }
```

**The same id again** → `200`:
```json
{ "data": { "id": "cart1_0b354c1b", "event_id": "6b1bfc86a7b4d55a76cb6ecf", "kind": "cart_abandoned", "status": "duplicate", "reason": "This id was already received", "received_at": "2026-12-11T13:37:10.979Z" } }
```

**A second cart_abandoned for the same phone within 48 h** → `200`, `"status": "suppressed"`, `"reason": "Another event of this kind for this phone in the last 48 hours — stored, won't start messages"`. **Older than 3 days** → `200`, `"status": "too_old"`, `"event_id": null`.

**Sign-up with consent answers:**
```json
{ "id": "signup_8f2a1c", "kind": "signed_up", "phone": "+919876543210", "email": "asha@example.com", "name": "Asha", "occurred_at": "2026-12-11T10:00:00Z", "consent": { "whatsapp": true, "email": false } }
```

**Back in stock request:** `"kind": "back_in_stock_request", "data": { "product": { "sku": "TEST-SHELF-03", "title": "Test shelf" } }`. **Checkout abandoned:** `"data": { "value": 4999, "url": "https://woodentwist.com/checkouts/…", "items": [...] }`.

`data` fields: `value`, `currency`, `cart_id`, `url` (https), `items[]` (`sku`, `product_id`, `variant_id`, `title`, `quantity`, `price`, `image`), `product` (`sku`, `product_id`, `variant_id`, `title`, `url`). Unknown fields are dropped.

**POST /api/integration/v1/push-devices** → `201` (first time) / `200` (same token again: updated, never doubled; fields you leave out keep their value)

Request body:
```json
{ "phone": "9114868042", "token": "ExponentPushToken[selftest0b354c1babcdef]", "platform": "android", "device_id": "selftest-device", "app_version": "2.4.0" }
```
Response:
```json
{ "data": { "id": "6b1bfc87a7b4d55a76cb6f0f", "phone": "+919114868042", "platform": "android", "device_id": "selftest-device", "app_version": "2.4.0", "active": true, "off_reason": null, "last_seen_at": "2026-12-11T13:37:11.103Z", "last_sent_at": null, "created_at": "2026-12-11T13:37:11.103Z", "moved_from_other_phone": false } }
```

- Send it on every app start and after sign-in (it also tells us the app version).
- **Sign-out / notifications turned off:** send the same token with `"enabled": false` → `active: false`, `off_reason: "app_disabled"`. Nothing is deleted.
- **The same token with another phone** (a different user signs in on that phone) moves it: `moved_from_other_phone: true`.
- **Expo says the token is gone** (`DeviceNotRegistered`, e.g. the app was removed): OrdexaGo switches it off by itself (`off_reason: "DeviceNotRegistered"`). The next registration switches it on again.
- Only Expo tokens (`ExponentPushToken[…]` / `ExpoPushToken[…]`) → otherwise `400 invalid_push_token`.

**What OrdexaGo sends:** `{ to, title, body, data, sound: "default" }` through `https://exp.host/--/api/v2/push/send`. `data` tells the app which screen to open when the notification is tapped. **Agreed with the owner on 19 Dec 2026 (v8.1):** every push carries `data.screen` and the id that screen needs:

| `data.screen` | Extra key | Open |
|---|---|---|
| `order` | `order_id` | that order's tracking screen (confirmed, shipped, out for delivery, delivered, delivery failed) |
| `return` | `return_id` | that return (approved, pickup booked, refund issued) |
| `cart` | — | the cart (cart reminders) |
| `product` | `sku` | that product (back in stock, price drop) |
| `collection` | `url` | a collection or offer page (offers, sales) |
| `home` | — | app home (anything else) |

OrdexaGo checks this before sending: an unknown screen, or a screen without its id, is sent as `home`. Other keys (e.g. `kind`) may be present; ignore what you don't use. If your app doesn't have a screen yet, open home. If your Expo project has "enhanced push security" on, the owner pastes an Expo access token in OrdexaGo → Marketing → Integrations.

### Webhooks

**POST /api/integration/v1/webhooks** → `400`

Request body:
```json
{
  "url": "http://example.com/hook",
  "events": [
    "*"
  ]
}
```
Response:
```json
{
  "error": {
    "code": "invalid_url",
    "message": "Webhook URLs must be https://"
  }
}
```

**POST /api/integration/v1/webhooks** → `201`

Request body:
```json
{
  "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
  "events": [
    "*"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b12a3e8379d8a462b5ae598",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": true,
    "failures": 0,
    "last_ok_at": null,
    "last_error": null,
    "created_at": "2026-12-04T11:28:40.408Z",
    "secret": "whsec_…(shown once — not in this file)",
    "secret_note": "Shown once. Use it to verify X-OrdexaGo-Signature."
  }
}
```

**GET /api/integration/v1/webhooks** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b12a3e8379d8a462b5ae598",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": true,
      "failures": 0,
      "last_ok_at": null,
      "last_error": null,
      "created_at": "2026-12-04T11:28:40.408Z"
    },
    {
      "id": "6b12a3631e2b3eeaab0fd324",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": true,
      "failures": 0,
      "last_ok_at": "2026-12-04T11:27:46.643Z",
      "last_error": null,
      "created_at": "2026-12-04T11:26:27.311Z"
    }
  ]
}
```

**POST /api/integration/v1/webhooks/{id}/test** → `200`

Response:
```json
{
  "data": {
    "delivery_id": "6b12a3e8379d8a462b5ae5a0",
    "state": "ok",
    "http_status": 200,
    "error": null
  }
}
```

**GET /api/integration/v1/webhooks/{id}/deliveries** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b12a429379d8a462b5aea7c",
      "event_id": "evt_ec0fb556f39598b264334a06",
      "event": "order.delivered",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-04T11:29:45.048Z",
      "next_attempt_at": null
    },
    {
      "id": "6b12a429379d8a462b5aea75",
      "event_id": "evt_796ac37efcc784052738b9c7",
      "event": "order.updated",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-04T11:29:45.025Z",
      "next_attempt_at": null
    }
  ]
}
```

**DELETE /api/integration/v1/webhooks/{id}** → `200`

Response:
```json
{
  "data": {
    "id": "6b12a3e8379d8a462b5ae598",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": false,
    "failures": 0,
    "last_ok_at": "2026-12-04T11:29:58.794Z",
    "last_error": null,
    "created_at": "2026-12-04T11:28:40.408Z"
  }
}
```

### Test copy only (sandbox)

**POST /api/integration/v1/sandbox/orders** → `201`

Request body:
```json
{
  "phone": "9139418851",
  "name": "Run 5996de1e",
  "payment": "cod_tagged",
  "lines": [
    {
      "sku": "TEST-CHAIR-01",
      "price": 8999
    }
  ],
  "minutes_ago": 5,
  "tags": []
}
```
Response:
```json
{
  "data": {
    "id": "6b12a3e8379d8a462b5ae5cc",
    "shopify_order_id": "5550000900295",
    "shopify_order_gid": "gid://shopify/Order/5550000900295",
    "name": "#900295",
    "number": 900295,
    "created_at": "2026-12-04T11:23:40.784Z",
    "updated_at": "2026-12-04T11:28:40.797Z",
    "phone": "+919139418851",
    "status": "new",
    "status_label": "Order placed",
    "tracking_status": null,
    "tracking_label": null,
    "delivered_at": null,
    "cancelled_at": null,
    "payment": {
      "mode": "cod",
      "financial_status": "PENDING",
      "total": 8999,
      "paid": 0,
      "cod_amount": 8999,
      "cod_status": "to_collect",
      "currency": "INR"
    },
    "tags": [
      "from-app",
      "mobile-app"
    ],
    "customer": {
      "name": "Run 5996de1e",
      "email": "",
      "phone": "9139418851"
    },
    "shipping_address": {
      "name": "Run 5996de1e",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9139418851"
    },
    "billing_address": {
      "name": "Run 5996de1e",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9139418851"
    },
    "totals": {
      "subtotal": 8999,
      "discount": 0,
      "shipping": 0,
  …
```

**POST /api/integration/v1/sandbox/orders/{id}/advance** → `200`

Request body:
```json
{
  "to": "shipped",
  "days_ago": 1
}
```
Response:
```json
{
  "data": {
    "id": "6b12a427379d8a462b5ae75b",
    "shopify_order_id": "5550000900299",
    "shopify_order_gid": "gid://shopify/Order/5550000900299",
    "name": "#900299",
    "number": 900299,
    "created_at": "2026-12-01T11:29:43.085Z",
    "updated_at": "2026-12-04T11:29:43.117Z",
    "phone": "+919139418855",
    "status": "shipped",
    "status_label": "Shipped",
    "tracking_status": "in_transit",
    "tracking_label": "In transit",
    "delivered_at": null,
    "cancelled_at": null,
    "payment": {
      "mode": "cod",
      "financial_status": "PENDING",
      "total": 12198,
      "paid": 0,
      "cod_amount": 12198,
      "cod_status": "to_collect",
      "currency": "INR"
    },
    "tags": [
      "from-app",
      "mobile-app"
    ],
    "customer": {
      "name": "Run 5996de1e",
      "email": "",
      "phone": "9139418855"
    },
    "shipping_address": {
      "name": "Run 5996de1e",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9139418855"
    },
    "billing_address": {
      "name": "Run 5996de1e",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9139418855"
    },
    "totals": {
      "subtotal": 12198,
      "discount": 800,
      "shipping": 0,
  …
```


## 6. Webhooks

Register with `POST /webhooks {"url":"https://…","events":["*"]}` (public **https** only; private / local addresses refused). The answer includes `secret` (`whsec_…`) **once** — store it in your secrets.

Each delivery is a `POST` with JSON body and headers:
- `X-OrdexaGo-Event`: e.g. `order.shipped`
- `X-OrdexaGo-Event-Id`: same for every webhook that gets this event (deduplicate on it)
- `X-OrdexaGo-Delivery`: this delivery's id
- `X-OrdexaGo-Signature`: `t=<unix seconds>,v1=<hex>` where `v1 = HMAC-SHA256(secret, "<t>.<raw body>")`

Answer 2xx within 10 s. Otherwise it is retried after 1 m, 5 m, 15 m, 1 h, 3 h, 6 h, 12 h, 24 h, then marked failed (visible in `/webhooks/{id}/deliveries` and to the owner in OrdexaGo).

**Events:** `order.created`, `order.updated` (every status change), `order.shipped`, `order.out_for_delivery`, `order.delivered`, `order.cancelled`, `order.rto`, `return.requested`, `return.approved`, `return.rejected`, `return.pickup_booked`, `return.picked_up`, `return.closed`, `return.cancelled`, `review.created`, `review.approved`, `review.rejected`. Every event's `data` has the Shopify order id and name, the phone, the new status and its time (`status_at`).

**Verify the signature** (use the raw body exactly as received, before JSON parsing):

```js
// Node
const crypto = require("crypto");
function verify(rawBody, header, secret, toleranceSec = 300) {
  const { t, v1 } = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec) return false; // replay protection
  const want = crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return crypto.timingSafeEqual(Buffer.from(want), Buffer.from(v1));
}
```

```python
# Python
import hmac, hashlib, time
def verify(raw_body: bytes, header: str, secret: str, tolerance=300) -> bool:
    parts = dict(p.split("=", 1) for p in header.split(","))
    if abs(time.time() - int(parts["t"])) > tolerance:
        return False
    want = hmac.new(secret.encode(), f"{parts['t']}.".encode() + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(want, parts["v1"])
```

**Samples** (real deliveries from the test copy):

**order.created**
```json
{
  "id": "evt_03864bfc67e133308faaad6d",
  "event": "order.created",
  "created_at": "2026-12-04T11:29:44.893Z",
  "data": {
    "order_id": "6b12a428379d8a462b5aea29",
    "shopify_order_id": "5550000900302",
    "shopify_order_name": "#900302",
    "phone": "+919139418856",
    "status": "new",
    "status_at": "2026-12-04T11:29:44.881Z",
    "previous_status": null,
    "order": {
      "id": "6b12a428379d8a462b5aea29",
      "shopify_order_id": "5550000900302",
      "shopify_order_gid": "gid://shopify/Order/5550000900302",
      "name": "#900302",
      "number": 900302,
      "created_at": "2026-12-04T11:28:44.879Z",
      "updated_at": "2026-12-04T11:29:44.884Z",
      "phone": "+919139418856",
      "status": "new",
      "status_label": "Order placed",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": null,
      "payment": {
        "mode": "cod",
        "financial_status": "PENDING",
        "total": 1999,
        "paid": 0,
        "cod_amount": 1999,
        "cod_status": "to_collect",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app",
        "COD"
      ]
    }
  }
}
```
**order.updated**
```json
{
  "id": "evt_796ac37efcc784052738b9c7",
  "event": "order.updated",
  "created_at": "2026-12-04T11:29:45.025Z",
  "data": {
    "order_id": "6b12a428379d8a462b5aea29",
    "shopify_order_id": "5550000900302",
    "shopify_order_name": "#900302",
    "phone": "+919139418856",
    "status": "delivered",
    "status_at": "2026-12-04T11:29:45.011Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b12a428379d8a462b5aea29",
      "shopify_order_id": "5550000900302",
      "shopify_order_gid": "gid://shopify/Order/5550000900302",
      "name": "#900302",
      "number": 900302,
      "created_at": "2026-12-04T11:28:44.879Z",
      "updated_at": "2026-12-04T11:29:45.013Z",
      "phone": "+919139418856",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-04T11:29:45.011Z",
      "cancelled_at": null,
      "payment": {
        "mode": "cod",
        "financial_status": "PENDING",
        "total": 1999,
        "paid": 0,
        "cod_amount": 1999,
        "cod_status": "with_courier",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app",
        "COD"
      ]
    }
  }
}
```
**order.shipped**
```json
{
  "id": "evt_0cb908a4b0698b681e49071f",
  "event": "order.shipped",
  "created_at": "2026-12-04T11:29:44.992Z",
  "data": {
    "order_id": "6b12a428379d8a462b5aea29",
    "shopify_order_id": "5550000900302",
    "shopify_order_name": "#900302",
    "phone": "+919139418856",
    "status": "shipped",
    "status_at": "2026-12-04T11:29:44.970Z",
    "previous_status": "ready_to_ship",
    "order": {
      "id": "6b12a428379d8a462b5aea29",
      "shopify_order_id": "5550000900302",
      "shopify_order_gid": "gid://shopify/Order/5550000900302",
      "name": "#900302",
      "number": 900302,
      "created_at": "2026-12-04T11:28:44.879Z",
      "updated_at": "2026-12-04T11:29:44.972Z",
      "phone": "+919139418856",
      "status": "shipped",
      "status_label": "Shipped",
      "tracking_status": "in_transit",
      "tracking_label": "In transit",
      "delivered_at": null,
      "cancelled_at": null,
      "payment": {
        "mode": "cod",
        "financial_status": "PENDING",
        "total": 1999,
        "paid": 0,
        "cod_amount": 1999,
        "cod_status": "to_collect",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app",
        "COD"
      ]
    }
  }
}
```
**order.out_for_delivery**
```json
{
  "id": "evt_bb04a75dc1d2820c1da71d5a",
  "event": "order.out_for_delivery",
  "created_at": "2026-12-04T11:29:45.008Z",
  "data": {
    "order_id": "6b12a428379d8a462b5aea29",
    "shopify_order_id": "5550000900302",
    "shopify_order_name": "#900302",
    "phone": "+919139418856",
    "status": "out_for_delivery",
    "status_at": "2026-12-04T11:29:45.002Z",
    "previous_status": "in_transit",
    "order": {
      "id": "6b12a428379d8a462b5aea29",
      "shopify_order_id": "5550000900302",
      "shopify_order_gid": "gid://shopify/Order/5550000900302",
      "name": "#900302",
      "number": 900302,
      "created_at": "2026-12-04T11:28:44.879Z",
      "updated_at": "2026-12-04T11:29:44.996Z",
      "phone": "+919139418856",
      "status": "shipped",
      "status_label": "Shipped",
      "tracking_status": "out_for_delivery",
      "tracking_label": "Out for delivery",
      "delivered_at": null,
      "cancelled_at": null,
      "payment": {
        "mode": "cod",
        "financial_status": "PENDING",
        "total": 1999,
        "paid": 0,
        "cod_amount": 1999,
        "cod_status": "to_collect",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app",
        "COD"
      ]
    }
  }
}
```
**order.delivered**
```json
{
  "id": "evt_ec0fb556f39598b264334a06",
  "event": "order.delivered",
  "created_at": "2026-12-04T11:29:45.048Z",
  "data": {
    "order_id": "6b12a428379d8a462b5aea29",
    "shopify_order_id": "5550000900302",
    "shopify_order_name": "#900302",
    "phone": "+919139418856",
    "status": "delivered",
    "status_at": "2026-12-04T11:29:45.011Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b12a428379d8a462b5aea29",
      "shopify_order_id": "5550000900302",
      "shopify_order_gid": "gid://shopify/Order/5550000900302",
      "name": "#900302",
      "number": 900302,
      "created_at": "2026-12-04T11:28:44.879Z",
      "updated_at": "2026-12-04T11:29:45.013Z",
      "phone": "+919139418856",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-04T11:29:45.011Z",
      "cancelled_at": null,
      "payment": {
        "mode": "cod",
        "financial_status": "PENDING",
        "total": 1999,
        "paid": 0,
        "cod_amount": 1999,
        "cod_status": "with_courier",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app",
        "COD"
      ]
    }
  }
}
```
**return.closed**
```json
{
  "id": "evt_7c454cd7a6ddfa1ca01e0a5a",
  "event": "return.closed",
  "created_at": "2026-12-04T11:29:44.599Z",
  "data": {
    "return_id": "6b12a428379d8a462b5ae9d6",
    "return_number": "RR-00082",
    "order_id": "6b12a428379d8a462b5ae991",
    "shopify_order_id": "5550000900301",
    "shopify_order_name": "#900301",
    "phone": "+919139418857",
    "status": "closed",
    "stage": "received",
    "status_at": "2026-12-04T11:29:44.592Z",
    "type": "return",
    "note": "parcel scanned back in (Store → Returns)",
    "refund": null
  }
}
```


`return.approved / rejected / pickup_booked / picked_up / closed` and `review.approved / rejected` have the same shape as `return.requested` / `review.created`, with the new status, the staff note and (returns) the refund decision: `"refund": {"method": "store_credit", "amount": 8999, "deduction_pct": 0, "issued": false}`.

## 7. Test records (made-up)

Phones are made-up. All orders are in "Wooden Twist India — TEST".

| Order | Phone | Case |
|---|---|---|
| #900101 | 9000000001 | COD (tag `COD`), new — cancel within the hour (the self-test cancels its own copies, not this one) |
| #900102 | 9000000001 | Prepaid (Cashfree), shipped, **out for delivery** |
| #900103 | 9000000002 | COD with tag, delivered, **marked paid on delivery → still COD** |
| #900104 | 9000000002 | **Store credit ₹500 + COD** → partial, COD ₹1,999 |
| #900105 | 9000000003 | Store credit + online → prepaid; delivered 10 days ago → **outside the 7-day window** |
| #900106 | 9000000003 | **Sale** item (discounted), delivered → replacement only |
| #900107 | 9000000004 | **Custom-made** item, delivered → replacement only |
| #900108 | 9000000004 | COD, **RTO** |
| #900109 | 9000000005 | Prepaid, packed, 2 h old → **can't cancel** (window) |
| #900110 | 9000000005 | Prepaid, 10 min old → cancel flags a refund |
| #900111 | 9000000006 | Sale item, 15 min old → **can't cancel** (sale) |
| #900112 | 9000000006 | COD, **courier booked** → can't cancel or change address |
| Products | | `TEST-CHAIR-01`, `TEST-TABLE-02`, `TEST-SHELF-03`, `TEST-LAMP-04` (out of stock), `TEST-SALE-05` (tag sale), `TEST-CUSTOM-06` (tag custom-made) |
| PIN codes | | 247001, 110001, 560001, 400001, 700001 |

Make more with `POST /sandbox/orders` and move them with `POST /sandbox/orders/{ref}/advance` (fires the webhooks).

**Events and push devices on the test copy (v8):** send them exactly as on live. The test copy never calls Expo or WhatsApp: a push is recorded with status `sandbox`, and you can see the contact, its timeline and devices in OrdexaGo → Marketing → **Contacts** (test login). Order changes made with `/sandbox/orders/{ref}/advance` also appear on the contact's timeline (placed, courier booked, shipped, out for delivery, delivered).

## 8. Known limits / not included

- **No `POST /orders`** — by decision, the app creates orders in Shopify.
- **Customers:** Shopify is the source; OrdexaGo only reads what its orders show (no customer create / update, no wallet). Store credit is issued by staff in Shopify; OrdexaGo's Shopify access can't read store credit balances today.
- **Refunds** are decisions recorded for staff, never money movements.
- **Delivery estimate:** serviceability comes from the couriers set up in OrdexaGo; the days are a setting (5–10 by default), not a courier promise.
- **Invoices** exist only once staff invoice the order; the PDF link lasts 15 minutes.
- **Expected delivery date** per shipment isn't available (couriers' tracking gives events and the delivered date).
- **Order status history** starts from when this feature is switched on; older live orders will show their current status (and courier events) only.
- **Webhooks:** at most 10 active per company; retries for 24 h.
- **Photos on live** go to the server's disk (about 1.5 GB a month in the usual case, §12 item 2); uploads pause at 5 GB free. The test copy keeps files in its own folder.
- **Test copy:** nothing leaves the server except webhooks; "Shopify" steps (cancel, address change) are recorded as `"shopify": {"done": false, "note": "sandbox: …"}`. The test copy runs on the same server as live but is capped (1 CPU core at low priority, 1 GB memory; its own MongoDB ≤ 1.5 GB) and has its own database, database user and secrets.

- **Events and push (v8):** accepted events are stored and shown on the contact's timeline, but nothing is sent from them until the journeys (Milestone 2) are built and switched on by the owner. Push is sent only as a staff test from OrdexaGo until then.

## 9. Switching a key off (owner)

OrdexaGo → Store → **Customer App → API keys** → **Switch off** on the key. It stops working on the next request (401 `key_disabled`). To rotate without downtime: **Replace** creates a new key (shown once) and switches the old one off at the same moment — give the new one to the app side first if you need overlap, by creating a second key, then switch the old one off. Webhooks can be switched off in the **Webhooks** tab.

## 10. What changed in the API

**Version 8.4 (27 Dec 2026): requests E–J — additions only**
- New webhook events: `push.sent`, `push.delivered` (Expo receipt ok), `push.failed` (with `error`, e.g. `DeviceNotRegistered`), `push.opened` (after your `push_opened` event), `journey.step_sent` (journey_id, journey_name, step, channel, status sent / sandbox / skipped / failed, error, phone, device_id, order_number, push_ids). Same signature as the others. **They go only to webhooks whose `events` list names them** — `"*"` and existing webhooks get nothing new. Register them with `POST /webhooks`.
- Push payloads (`push.*`): push_id, phone, device_id, title, kind, screen, journey_id, campaign_id, order_number, source, at.
- Back in stock: OrdexaGo watches each `back_in_stock_request` (needs `data.product.sku`; `handle` is passed on to the push) and checks every 15 minutes whether the item has units for sale (the number `GET /stock` gives). When it does, each person who asked gets the "Back in stock" journey once per request (push to the product, WhatsApp only if the push didn't reach them). Requests expire after 60 days.
- App push broadcasts (owner's Marketing → Campaigns, channel "App push"): data `{ screen, handle, url, image, kind: "campaign", campaign_id, push_id }`; the image is also sent as Expo `richContent.image`.
- One cart reminder across website and app: a cart / checkout / payment reminder in the app doesn't start if the website (Cashfree) reminded the same number in the last 48 hours, and the other way round. Journeys and app push broadcasts share one daily / weekly limit per person.
- Nothing removed or renamed.

**Version 8.3 (27 Dec 2026): app users with no phone (request A) — additions only**
- `POST /push-devices`: `phone` may be left out when `device_id` is sent. A device already known by a phone keeps it.
- `POST /events`: `phone` or `device_id` (one is needed; `consent` still needs a phone). The one-per-kind-per-48-hours rule counts per phone, else per `device_id`.
- When the same `device_id` later comes with a phone (registration or an event), its devices, earlier events and waiting journeys get the phone; the earlier cart reminder carries on and can now use WhatsApp / email.
- Journeys for a person known only by device send app push only; WhatsApp and email steps are skipped ("no phone" / "no email"). The daily / weekly limit counts per device.
- `GET /push-devices?device_id=` lists that install's devices. `PushDevice.phone` is `null` while there is no phone.
- Calls with a phone work exactly as before.

**Version 8.2 (27 Dec 2026): app journeys request — additions only**
- `POST /events`: new kinds `payment_failed` (data `order_number`, `items`, `value`, `currency`, `payment_method`, `url`), `cart_cleared` and `push_opened` (data `push_id`, `kind`, `journey_id`, `campaign_id`). `cart_cleared` and `push_opened` are never "suppressed" by the one-per-48-hours rule. `data.product.handle` is accepted.
- Shopping reminders stop each other on OrdexaGo's side, even in the middle of a wait: a checkout stops the cart reminder; a failed payment stops checkout; `cart_cleared` or an order stops all of them.
- `POST /push-devices`: optional `language` (`en` / `hi`), returned on `PushDevice`. Journey pushes use the Hindi words for `hi` devices when the owner wrote them.
- Every OrdexaGo push's `data` now has `push_id` (send it back in `push_opened`), and order pushes have `order_number` (e.g. `#200128`). Screens: `order`, `orders`, `bag` (OrdexaGo sends `bag` where it used to send `cart`), `product` / `collection` with `handle`, `return` with `return_id`, or only `url`.
- New order pushes (each behind its own owner switch): `delivery_attempted` (once per failed attempt, up to 3), `cancelled`; return pushes (`screen: "return"`, kind `return_accepted` / `return_picked_up` / `return_refunded`); store credit pushes (kind `store_credit_added` / `store_credit_expiring`).
- Nothing removed or renamed.

**Version 8 (11 Dec 2026): marketing Milestone 1 — additions only**
- New `POST /events` (`signed_up`, `cart_abandoned`, `checkout_abandoned`, `back_in_stock_request`) with the agreed rules: unique id, nothing older than 3 days, one per kind per phone per 48 h (§5 "Marketing events and push devices").
- New `POST /push-devices` and `GET /push-devices?phone=` for Expo push tokens. Tokens are stored encrypted and never returned; a token Expo reports as gone is switched off, never deleted.
- New error code `invalid_push_token` (400). `invalid_phone` (400) is also used by the two new endpoints: they need an Indian mobile number.
- Nothing else changed: existing calls, fields and webhooks are the same. openapi.json lists the new endpoints and the `EventResult` and `PushDevice` objects.
- Accepted events don't send anything yet: they start journeys once Milestone 2 is built and the owner switches journeys on.

**Version 7 (8 Dec 2026): returns R4 — additions only**
- A return marked received (`status: "closed"`, stage `received`, webhook `return.closed` as before) now **waits for the warehouse quality check**. QC done moves it on to `refund_pending` (a refund was decided) or `completed`. No webhook for these inner stages, as before.
- New stage **`refund_waiting`** (status `approved`): a refund that staff gave **instead of a failed replacement**. It's a new return with `type: "return"`, `source: "staff"` and the same item and quantity as the replacement return. It becomes `refund_pending` (webhook `return.closed`) once the replacement is cancelled in Shopify or comes back and passes QC. The original replacement return is unchanged for the app (`closed`). Please show `refund_waiting` like `approved` ("refund on its way once the replacement is cancelled / returned").
- The item stays used: it can't be requested a third time (`409 quantity_too_high`), as before.
- openapi.json lists the new stage. Nothing removed or renamed.

**Version 6 (6 Dec 2026): returns R3 — additions only**
- Return `pickup` adds `booked_at` and `tracking_status` (the courier's latest status for the pickup). The pickup is now booked by staff with a courier on the return record; `return.pickup_booked` fires as before, and courier tracking then moves the return to `picked_up` and, when it's back with us, `closed` (stage `received`).
- `GET /customers`: `orders_count` no longer counts free replacement orders; the new `replacement_orders_count` counts them.
- A pickup is for the return's own items, not the whole order. Scanning the pickup's AWB in OrdexaGo receives only that return; the order keeps its status.
- No error code changed in v6 (§13).

**Version 5 (4 Dec 2026): returns R2 — additions only**
- Return object adds `replacement_order` {name, label}: the free replacement order staff made for it (`label` like `#201563-R1`; `name` is Shopify's own order number). `null` otherwise.
- Order object adds `replacement_for` {order_name, return_number, label}: this order is a free replacement (100 % discount, never COD, nothing to collect). `null` for every other order. **Please don't show a payment or COD amount for these orders, and don't offer a refund on them.**
- A delivered replacement order can be reported damaged / defective / wrong, but only for **another replacement** (eligibility shows `allowed_types: ["replacement"]`), because nothing was paid.
- Returns staff make in OrdexaGo arrive with `source: "staff"`, already `approved` (stage `accepted`), and fire `return.approved`. They can have `type: "refund_only"`.
- Staff can now cancel a return with a reason (`return.cancelled`, the reason in the history note) and reopen one (`return.requested` again, or `return.approved` for a reopened completed one). Handle these the same way as before.

**Version 4 (4 Dec 2026): returns R1 — additions only**
- Return object adds:
  - `stage` and `stage_label`: the detailed stage — requested, accepted, rejected, pickup_scheduled, picked_up, in_transit, rto_in_transit, received, qc_completed, refund_pending, refunded, completed, cancelled. `status` is unchanged and follows the stage (table in openapi.json).
  - `source`: app, staff, order (Store → Returns), portal, shopify, rto, import.
  - `money`: items_value, shipping, restocking_fee, charges, store_credit_bonus, bank_deduction, refund_amount, method — the refund worked out from the rules, never paid automatically.
  - `history[].stage`.
  - `type` can also be `refund_only`, but only on returns staff make.
- `GET /returns` adds the `stage` filter.
- `GET /orders/{ref}/returns/eligibility` adds per line `unit_paid`, `rule`, `deadline` and `reasons[]`. Each reason carries its own window (`window_days`, `window_ends`, `open`), its allowed `types` and its `help_text` (show it under the reason). `allowed_reasons` lists only reasons still open.
- `GET /returns/policy` adds `reason_policies[]` and `product_rules[]`.
- New error `409 window_passed`: that reason's window has ended (another reason may still be open).
- `return.*` webhooks add `data.stage`. The same events fire at the same moments as before.
- **An item already returned, replaced or refunded can't be requested again.** That includes returns finished in Opswarex once they're imported. You get `409 quantity_too_high` or `not_eligible`.
- **One list:** returns staff open in OrdexaGo's Store → Returns now appear in `GET /returns` too (`source: "order"`).

**Version 3 (4 Dec 2026): photos only**
- At least one photo is required on every return / replacement / exchange request: `400 photo_required` otherwise.
- Videos are an admin setting, **off**: video uploads are refused (`415 video_not_allowed`, also when video bytes are sent as a photo), and a video can't be attached (`400 video_not_allowed`).
- `GET /returns/policy` and `GET /orders/{ref}/returns/eligibility` **add** `video_allowed` (false), `photo_required` (true) and `min_photos` (1); `video_required` is now **false**; `uploads.types` lists only photo types while videos are off. Nothing removed or renamed (`uploads.video_max_mb` stays, for when videos are switched on).

**Version 2 (3 Dec 2026)**

- **Videos up to 300 MB** (was 50 MB; switched off again in version 3). `GET /returns/policy` → `uploads.video_max_mb: 300`; the owner can lower it in Rules (1–300).
- **Uploads stream to disk.** `POST /uploads` no longer reads the whole file into memory; the 60 MB request cap is gone (limits are the policy's).
- **New: resumable uploads** — `POST /uploads/sessions`, `PUT /uploads/sessions/{id}`, `GET /uploads/sessions/{id}` (§4).
- **New errors:** `410 upload_expired`, `409 wrong_offset` / `chunk_in_progress`, `400 content_range_required` / `bad_range` / `upload_interrupted`, `507 storage_full`.
- **Signed file links now support `Range`** (`206 Partial Content`), so a video link can be played and skipped through without downloading it all.
- **`GET /me`** also reports `limits.upload_chunks_per_minute: 600`.
- openapi.json is updated. Nothing else changed: existing calls, fields and webhooks are the same.

## 11. Test results (4 Dec 2026, on test.ordexago.com)

- **Latest run (R3): see REPORT_R3.md.**
- **Run R2: see REPORT_R2.md.** The R2 checks cover the staff list and search, staff-made returns (and the exception note after the window), editing with the refund worked out again, cancel / reopen, the slip, and the replacement order (total 0, not COD, not invoiced, `replacement_order` / `replacement_for` in the API, a zero-value challan).
- **Run R1: API self-test 131 passed, 0 failed; screens 43 passed, 0 failed.**
  - The 21 new checks cover stages, blocking re-requests, per-reason windows (`window_passed`), the refund calculation (fee, charges, store-credit bonus), product rules, Store → Returns in the same list, and the Opswarex import.
- **Version 3 run — API self-test: 110 passed, 0 failed.** Everything from versions 1–2, now with photos: photo uploads (one request and resumable in 8 MB pieces, repeated piece `409`, resume), video upload refused (`415 video_not_allowed`, also video bytes sent as a photo), resumable video refused, too-large photo `413`, request without a photo `400 photo_required`, policy and eligibility show `video_allowed: false`, `photo_required: true`, `min_photos: 1`.
- **Screens clicked through in a real browser: 43 passed, 0 failed.** Return requests with the customer's photos (no video player), approve → pickup booked → picked up → closed → refund issued, reject with a reason, cancellations, reviews, rules (photos required on, videos off), API keys (create → shown once → works → switch off → refused), webhooks, and the same at phone width.
- **Fixed on the way** (found by the screen check): staff video player now streams instead of downloading the whole video first; on a phone, a request opens from its number (the Open button was off-screen), and wide tables now scroll inside their box instead of widening the whole page — which also made dialogs run off the right edge (the same fix helps the Stock Room, Attendance and Security screens on phones); switched-off keys and webhooks are hidden until asked, so the owner's real key isn't buried among test ones.
- **Live untouched:** the live service stayed up through every test deploy; the test copy uses about 100 MB of memory. Nothing has been pushed to `main`.

## 12. Your items

### 1. Domain `ordexago.com` (DNS) — fixed

**Cause:** BigRock's name servers refused most questions at random. On 3 Dec, asking `dns1`–`dns4.bigrock.in` directly, about three answers in four were `REFUSED`, on every server, for every name and record type. That is why Cloudflare's resolver (`1.1.1.1`) returned `SERVFAIL` while Google's, which retries, usually worked.

**Fix (done by the owner on 3 Dec, 23:09 IST):** the domain stays registered at BigRock, but its DNS is now hosted by **Cloudflare** (name servers `athena.ns.cloudflare.com`, `yadiel.ns.cloudflare.com`). All 14 records were copied exactly and set to **"DNS only"**: Cloudflare only answers lookups, and traffic still goes straight to the server, so uploads, HTTPS and webhooks work as before.

**Re-checked on 4 Dec, 11:00 IST, from the server:**
- The `.com` registry, `8.8.8.8` and `1.1.1.1` all point to Cloudflare's name servers.
- `ordexago.com`, `www` and `test`: A, AAAA, CAA, HTTPS, TXT, MX and SOA all answer `NOERROR`, every time, over UDP and TCP, from both Cloudflare name servers and from `8.8.8.8` and `1.1.1.1`. No `REFUSED`, no `SERVFAIL`.
- Email records are all present: MX (Titan), SPF, DMARC, Titan DKIM, Brevo DKIM (`brevo1` / `brevo2`) and Brevo link records (`send`, `r.send`, `img.send`).
- `https://ordexago.com`, `https://www.ordexago.com` and `https://test.ordexago.com` answer `200` with valid certificates; the `ordexago.com` certificate renews automatically before 1 Feb 2027.
- `9.9.9.9` (Quad9) gave no answer to any question from the server, before and after the move, so the server's network can't reach Quad9 at all. Please re-check Quad9 from your side.

### 2. Photos only (your reply 2, item 1.1)

Done on test (§10). The 300 MB video work stays in the code but is **switched off**, so no extra storage volume or Object Storage is needed.

**How long the live disk lasts with photos only:** about 150 return requests a month. A phone photo is 2–5 MB, about 1–2 MB if the app resizes it.
- **Usual case:** 3 photos at ~3 MB each, about **1.5 GB a month**.
- **Worst case:** 6 photos at 10 MB on every request, about **9 GB a month**.
- **Review photos** add a little more.
- The server has **36 GB free**; uploads stop at 5 GB free (`507`), so the disk can never fill and stop live.
- That leaves about **1½–2 years** in the usual case and **3–4 months** in the worst case. If the app resizes photos to ~2000 px, several years.

**Owner:** woodentwist.com's refund policy page still says an unboxing video is mandatory. Please change it to photos (it's on the live website, so the owner edits it in Shopify → Online Store → Policies).

### 3. Return window

**Confirmed: 7 days after delivery** (admin setting: Rules → *Request within (days after delivery)*).

### 4. Other answers (reply 2, 1.3 and 1.4)

- **Opswarex stock sync:** India confirms it is already off. Opswarex last fulfilled an order on 19 Nov 2026.
- **Shopify self-serve returns:** kept on, as decided. Showing them in the same staff list with duplicate blocking and the same rules is part of the returns build (`GAP_ANALYSIS.md`, item 2.9b).
- **WhatsApp login codes — owner to confirm:** the app's codes go through the WhatsApp number connected for India in **Opswarex**. OrdexaGo has its own WhatsApp connection (Marketing → Integrations) but doesn't touch Opswarex's. Nothing in this build moves or disconnects that number. Before any marketing switch-over (M10 in the gap analysis), the owner confirms which number it is and that its authentication template is approved, and we test a replacement first so app sign-in never breaks.
- **Store credit — owner to check:** OrdexaGo issues no store credit, and the Shopify access available to me can't read store-credit accounts or Shopify Flow. The owner checks Opswarex India's store-credit rules, Shopify Flow (Shopify admin → Apps → Flow) and other apps for anything that issues credit automatically, and decides what should happen to it. If OrdexaGo should take it over, it becomes the store credit rules module (M5), built **off** until approved.

### 5. Testing the screens

Done — see §11 (43 / 43). The owner's test login is set up (the `TEST_ADMIN_PASSWORD` secret) and works.

### 6. Test API key

Not created by me, by design: the owner creates it in OrdexaGo → Store → **Customer App → API keys** (name e.g. "Customer app (India) — test", read + write), copies it from the screen (shown once) and gives it to you privately.

## 13. Error codes (kept up to date — every change is marked)

All errors look like `{ "error": { "code": "…", "message": "…", "details": [...] } }`. Handle by `code`; the `message` is for people and may be reworded.

| Code | HTTP | When | Since / changed |
|---|---|---|---|
| `unauthorized` | 401 | No key, or not `Bearer <key>` | v1 |
| `key_disabled` | 401 | Key unknown or switched off | v1 |
| `wrong_environment` | 401 | Test key on live / live key on test | v1 |
| `read_only_key` | 403 | A write with a read-only key | v1 |
| `phone_mismatch` | 403 | The phone sent isn't the order's / request's | v1 |
| `invalid_request` | 400 | A field is missing or wrong (`details` lists them) | v1 |
| `bad_idempotency_key` | 400 | Idempotency-Key not 8–100 characters | v1 |
| `idempotency_key_reused` | 422 | Same key, different body | v1 |
| `request_in_progress` | 409 | Same key while the first is still running | v1 |
| `rate_limited` | 429 | Over the limit (`Retry-After`) | v1 |
| `filter_required` | 400 | `GET /orders` without phone / order_number / updated_since | v1 |
| `invalid_order_ref`, `invalid_phone`, `phone_required` | 400 | Order reference or phone not usable | v1 |
| `order_not_found`, `return_not_found`, `not_found` | 404 | Not found (for this key's company) | v1 |
| `already_cancelled` | 409 | Order already cancelled | v1 |
| `window_passed` | 409 | Order cancel: after the cancel window. **Return request (from v4): that reason's window has ended** — another reason may still be open | v1; meaning added v4 |
| `courier_booked` | 409 | Cancel / address change after the courier is booked | v1 |
| `sale_item` | 409 | Cancel refused: an item is on sale | v1 |
| `not_cancellable` | 409 | Request can't be withdrawn now | v1 |
| `not_editable` | 409 | Request can't be changed now | v1 |
| `shopify_rejected` | 422 | Shopify refused the change (message says why) | v1 |
| `not_delivered` | 409 | Review / request before delivery | v1 |
| `already_reviewed`, `reviews_off` | 409 | Reviews | v1 |
| `invalid_type` | 400 | Type isn't return / replacement / exchange (`refund_only` is staff-only) | v1; `refund_only` mentioned from v4 |
| `invalid_reason` | 400 | Reason code unknown | v1 |
| `exchange_for_required` | 400 | Exchange without `exchange_for` | v1 |
| `not_eligible` | 409 | Nothing on the order can be requested (message says why) | v1 |
| `invalid_line` | 400 | `line_id` not on the order | v1 |
| `quantity_too_high` | 409 | More than is left to request. **From v4 also counts items already returned, replaced, refunded or imported from Opswarex** | v1; widened v4 |
| `reason_not_allowed` | 409 | That reason isn't offered for that line. **Changed in v4: a sale / custom-made item asked with a non-damage reason now gets this** (v3 answered `type_not_allowed`) | v1; **changed v4** |
| `type_not_allowed` | 409 | The reason is offered for the line, but not with that type (e.g. a return where only replacement is allowed) | v1; narrowed v4 |
| `photo_required` | 400 | No photo on a request | v3 |
| `video_not_allowed` | 400 / 415 | A video sent while videos are off | v3 |
| `video_required`, `photos_not_allowed` | 400 | Only if the owner switches these on | v1 |
| `too_many_files`, `unknown_upload`, `upload_used` | 400 | `media_ids` problems | v1 |
| `too_large` | 413 | File over the limit | v1 |
| `unsupported_type` | 415 | File type not accepted (checked by the bytes) | v1 |
| `upload_not_found`, `link_expired` | 404 | Upload / signed link | v1 |
| `upload_expired` | 410 | Resumable upload older than 24 h | v2 |
| `wrong_offset`, `chunk_in_progress` | 409 | Resumable upload piece out of order / still arriving | v2 |
| `content_range_required`, `bad_range`, `upload_interrupted`, `raw_body_required` | 400 | Resumable upload piece problems | v2 |
| `storage_full` | 507 | Uploads paused (server short of space) — try later | v2 |
| `invalid_url`, `too_many_webhooks` | 400 / 409 | Webhooks | v1 |
| `invalid_push_token` | 400 | `POST /push-devices`: the token isn't an Expo push token | **new v8** |
| `invalid_phone` | 400 | Also on `POST /events` and `/push-devices`: not an Indian mobile number | v1; **used by v8 endpoints** |

The order of checks for a request is fixed: reason known → exchange details → eligible at all → each line: exists → quantity → reason offered (`reason_not_allowed`) → reason still open (`window_passed`) → type allowed (`type_not_allowed`) → then the photos (`photo_required`, `video_not_allowed`…). A new code is only ever added; one that changes meaning is marked here first.

