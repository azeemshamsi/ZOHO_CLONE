# HANDOVER — OrdexaGo customer-app API (India)

For the app side. **No keys in this file.** Everything below was run against the test copy with made-up data on 3 Dec 2026.

**Version 2 (3 Dec 2026, evening)** — answers your reply of 3 Dec. What changed in the API: §10. Test results: §11. Your items 1–6: §12. Still test only; nothing is on live.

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
- **Rate limits per key:** 600 reads and 60 writes a minute, plus 600 upload chunks a minute (a 300 MB video is 38 chunks). `X-RateLimit-Remaining` on every answer.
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
- **Returns / replacements / exchanges:** only on **delivered** orders, within **7 days** of delivery (default, owner to confirm). Reasons: `damaged_in_transit`, `defective`, `wrong_product`, `size_colour_exchange`, `other`. **Sale / discounted** lines (any discount, or product tag `sale`) and **custom-made / non-returnable** lines (product tags `custom-made`, `non-returnable`, `customised`, `made-to-order`): **replacement only**, and only for damaged / defective / wrong product. An **unedited unboxing video is required**; photos allowed too. Use `GET /orders/{ref}/returns/eligibility` to show exactly what is allowed per line.
- **Every request waits for India staff** (approve / reject). Refunds are recorded as decisions — **store credit** by default, bank only as a staff exception with **5% deducted** — and staff issue them in Shopify / Cashfree. Request statuses: `requested → approved | rejected → pickup_booked → picked_up → closed`, or `cancelled` (withdrawn by the customer while requested / approved).
- **Uploads:** photos JPEG / PNG / WEBP / HEIC up to **10 MB**, videos MP4 / MOV up to **300 MB** (admin settings; `GET /returns/policy` → `uploads`), up to 6 files a request; checked by the file's actual bytes. Upload first, then send the ids in `media_ids`. A file can be attached once. Files are written to the server's disk as they arrive (never held in memory, never in the database).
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
| GET / PATCH | `/returns/{id}` | One request / add note, photos, video while `requested` |
| POST | `/returns/{id}/cancel` | Customer withdraws it |
| GET | `/returns/policy` | Rules, reasons, upload limits |
| POST | `/uploads` | One photo / video in one request (raw bytes) → id |
| POST | `/uploads/sessions` | Start a **resumable** upload `{size, content_type}` → id, `chunk_size` (8 MB) |
| PUT | `/uploads/sessions/{id}` | Send the next chunk (raw bytes, `Content-Range: bytes start-end/total`); the last one returns the media |
| GET | `/uploads/sessions/{id}` | How many bytes have arrived (to carry on after a dropped connection) |
| POST / GET | `/orders/{ref}/reviews` | Leave / read the order's review |
| GET | `/reviews?sku=` | Approved reviews (public view) |
| GET | `/customers?phone=` | What OrdexaGo knows from the customer's orders (name, email, addresses, order count). Shopify holds the customer record, so there's no create / update here |
| GET | `/products?sku=&q=&limit=&cursor=` | Products with units available to sell |
| GET | `/stock?skus=A,B,C` | Units available for up to 100 SKUs |
| GET | `/delivery-estimate?pincode=` | City, state, serviceable, estimated days |
| GET / POST | `/webhooks` | List / register (secret returned once) |
| DELETE | `/webhooks/{id}` | Switch off (kept; never deleted) |
| POST | `/webhooks/{id}/test` | Signed ping now |
| GET | `/webhooks/{id}/deliveries` | Last 50 deliveries |
| GET | `/webhooks/events` | Event names |
| POST | `/sandbox/orders`, `/sandbox/orders/{ref}/advance` | **Test copy only**: make a made-up order (through the real Shopify intake code) and move it to packed / ready_to_ship / shipped / out_for_delivery / delivered / rto / cod_paid |

**Upload in one request** (photos; small videos on Wi-Fi): `POST /api/integration/v1/uploads` with `Content-Type: video/mp4` and the file as the body → `201 {"data":{"id":"6b11…","kind":"video","type":"video/mp4","size":73400332}}`. Wrong bytes → `415 unsupported_type`; too big → `413 too_large`. Allowed up to the 300 MB limit, but a single request has to start again from zero if the connection drops.

**Resumable upload — recommended for videos** (anything over ~20 MB, or on mobile data):

1. `POST /uploads/sessions` `{"size": 157286400, "content_type": "video/mp4"}` → `201 {"data":{"id":"6b11…","state":"uploading","size":157286400,"received":0,"chunk_size":8388608,"expires_at":"…"}}`. Over the limit → `413` before anything is sent.
2. For each 8 MB piece: `PUT /uploads/sessions/{id}` with `Content-Type: application/octet-stream`, `Content-Range: bytes 0-8388607/157286400` and the bytes. Answer `200 {"data":{…,"received":8388608}}`.
3. The last piece answers `201 {"data":{…,"state":"complete","media":{"id":"6b11…","kind":"video","type":"video/mp4","size":157286400}}}`. Use `media.id` (the same as the session id) in `media_ids`.
4. **Connection dropped?** `GET /uploads/sessions/{id}` → `received`; carry on from that byte. A piece sent from the wrong place → `409 wrong_offset` (the message says where to carry on). A piece cut off half-way is discarded, so just send it again. Unfinished uploads expire after **24 h** (`410 upload_expired`).
5. The first piece is checked for the file type straight away (`415` if it isn't a photo / video).

Pieces may be smaller than 8 MB but not bigger. Send them one after another (not in parallel). A ready-made client: any "tus"-style or chunked-upload code works; the only header that matters is `Content-Range`.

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
    "prefix": "oxk_test_4GHCQh",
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
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_name": "#900227",
    "gateways": [
      "manual"
    ],
    "refunds": [
      {
        "source": "return",
        "return_id": "6b119a49667deddff6b6cba6",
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
  "phone": "9128114565",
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
  "phone": "9128114565",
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
    "id": "6b119a0a667deddff6b6ca13",
    "shopify_order_id": "5550000900223",
    "shopify_order_gid": "gid://shopify/Order/5550000900223",
    "name": "#900223",
    "number": 900223,
    "created_at": "2026-12-03T16:29:18.458Z",
    "updated_at": "2026-12-03T16:34:18.580Z",
    "phone": "+919128114565",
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
      "name": "Run 02ca34c5",
      "email": "",
      "phone": "9128114565"
    },
    "shipping_address": {
      "name": "Run 02ca34c5",
      "company": "",
      "address1": "5 New Road",
      "address2": "",
      "city": "New Delhi",
      "province": "Uttar Pradesh",
      "zip": "110001",
      "country": "India",
      "phone": "9128114565"
    },
    "billing_address": {
      "name": "Run 02ca34c5",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9128114565"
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
  "phone": "9128114565",
  "reason": "changed mind"
}
```
Response:
```json
{
  "data": {
    "order": {
      "id": "6b119a0a667deddff6b6ca13",
      "shopify_order_id": "5550000900223",
      "shopify_order_gid": "gid://shopify/Order/5550000900223",
      "name": "#900223",
      "number": 900223,
      "created_at": "2026-12-03T16:29:18.458Z",
      "updated_at": "2026-12-03T16:34:18.685Z",
      "phone": "+919128114565",
      "status": "cancelled",
      "status_label": "Cancelled",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": "2026-12-03T16:34:18.684Z",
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
        "name": "Run 02ca34c5",
        "email": "",
        "phone": "9128114565"
      },
      "shipping_address": {
        "name": "Run 02ca34c5",
        "company": "",
        "address1": "5 New Road",
        "address2": "",
        "city": "New Delhi",
        "province": "Uttar Pradesh",
        "zip": "110001",
        "country": "India",
        "phone": "9128114565"
      },
      "billing_address": {
        "name": "Run 02ca34c5",
        "company": "",
        "address1": "12 Test Lane",
        "address2": "",
        "city": "Saharanpur",
        "province": "Uttar Pradesh",
        "zip": "247001",
        "country": "India",
        "phone": "9128114565"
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
  "phone": "9128114565",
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
  "phone": "9128114565"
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
  "phone": "9128114568"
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
  "size": 20971532,
  "content_type": "video/mp4"
}
```
Response:
```json
{
  "data": {
    "id": "6b119a0b667deddff6b6cb18",
    "state": "uploading",
    "size": 20971532,
    "received": 0,
    "chunk_size": 8388608,
    "expires_at": "2026-12-04T16:34:19.907Z"
  }
}
```

**GET /api/integration/v1/uploads/sessions/{id}** → `200`

Response:
```json
{
  "data": {
    "id": "6b119a0b667deddff6b6cb18",
    "state": "uploading",
    "size": 20971532,
    "received": 8388608,
    "chunk_size": 8388608,
    "expires_at": "2026-12-04T16:34:19.907Z"
  }
}
```

**POST /api/integration/v1/uploads/sessions** → `413`

Request body:
```json
{
  "size": 315621376,
  "content_type": "video/mp4"
}
```
Response:
```json
{
  "error": {
    "code": "too_large",
    "message": "Videos can be up to 300 MB"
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
    "video_required": true,
    "photos_allowed": true,
    "refund_default": "store_credit",
    "bank_refund_deduction_pct": 5,
    "uploads": {
      "image_max_mb": 10,
      "video_max_mb": 300,
      "max_files": 6,
      "types": [
        "image/jpeg",
        "image/png"
      ]
    },
    "cancel": {
      "window_minutes": 60,
      "before_courier_booking_only": true,
      "sale_no_cancel": true
    },
    "policy_text": "",
    "approval": "Every request is approved or rejected by staff"
  }
}
```

**GET /api/integration/v1/orders/{id}/returns/eligibility?phone=9128114569** → `200`

Response:
```json
{
  "data": {
    "eligible": true,
    "reason": "",
    "deadline": "2026-12-09T16:35:21.139Z",
    "lines": [
      {
        "line_id": "gid://shopify/LineItem/9002271",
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
        "note": ""
      },
      {
        "line_id": "gid://shopify/LineItem/9002272",
        "sku": "TEST-SALE-05",
        "title": "TEST-SALE-05",
        "quantity": 1,
        "available_quantity": 1,
        "sale": true,
        "non_returnable": false,
        "allowed_types": [
          "replacement"
        ],
        "allowed_reasons": [
          "damaged_in_transit",
          "defective"
        ],
        "note": "Sale product: no change-of-mind return; replacement for damage or defect"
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
    "video_required": true,
    "photos_allowed": true
  }
}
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

**GET /api/integration/v1/orders/%23900105/returns/eligibility?phone=9000000003** → `200`

Response:
```json
{
  "data": {
    "eligible": false,
    "reason": "The 7-day request window ended on 30/11/2026",
    "deadline": "2026-11-30T14:39:09.764Z",
    "lines": [],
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
    "video_required": true,
    "photos_allowed": true
  }
}
```

**POST /api/integration/v1/orders/{id}/returns** → `400`

Request body:
```json
{
  "phone": "9128114569",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002271",
      "quantity": 1
    }
  ],
  "media_ids": [
    "6b119a0b667deddff6b6caf6"
  ]
}
```
Response:
```json
{
  "error": {
    "code": "video_required",
    "message": "An unedited unboxing video is required"
  }
}
```

**POST /api/integration/v1/orders/{id}/returns** → `409`

Request body:
```json
{
  "phone": "9128114569",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002272",
      "quantity": 1
    }
  ],
  "media_ids": [
    "6b119a0b667deddff6b6cafc"
  ]
}
```
Response:
```json
{
  "error": {
    "code": "type_not_allowed",
    "message": "TEST-SALE-05: Sale product: no change-of-mind return; replacement for damage or defect (allowed: replacement)"
  }
}
```

**POST /api/integration/v1/orders/{id}/returns** → `201`

Request body (with `Idempotency-Key`):
```json
{
  "phone": "9128114569",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002271",
      "quantity": 1
    }
  ],
  "note": "doesn't fit",
  "media_ids": [
    "6b119a0b667deddff6b6cafc",
    "6b119a0b667deddff6b6caf6"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b119a49667deddff6b6cba6",
    "number": "RR-00043",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002271",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b119a0b667deddff6b6cafc",
        "kind": "video",
        "type": "video/mp4",
        "size": 5012,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      },
      {
        "id": "6b119a0b667deddff6b6caf6",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T16:35:21.260Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-03T16:35:21.262Z",
    "updated_at": "2026-12-03T16:35:21.262Z"
  }
}
```

**GET /api/integration/v1/returns?phone=9128114569** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b119a49667deddff6b6cbc2",
      "number": "RR-00044",
      "order_id": "6b119a49667deddff6b6cb5d",
      "shopify_order_id": "5550000900227",
      "shopify_order_name": "#900227",
      "phone": "+919128114569",
      "type": "replacement",
      "reason": "damaged_in_transit",
      "items": [
        {
          "line_id": "gid://shopify/LineItem/9002272",
          "sku": "TEST-SALE-05",
          "title": "TEST-SALE-05",
          "quantity": 1
        }
      ],
      "note": "",
      "exchange_for": "",
      "media": [
        {
          "id": "6b119a0b667deddff6b6cb18",
          "kind": "video",
          "type": "video/mp4",
          "size": 20971532,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-03T17:35:21.000Z"
        }
      ],
      "status": "requested",
      "decision": null,
      "pickup": null,
      "history": [
        {
          "status": "requested",
          "at": "2026-12-03T16:35:21.310Z",
          "note": ""
        }
      ],
      "created_at": "2026-12-03T16:35:21.312Z",
      "updated_at": "2026-12-03T16:35:21.312Z"
    },
    {
      "id": "6b119a49667deddff6b6cba6",
      "number": "RR-00043",
      "order_id": "6b119a49667deddff6b6cb5d",
      "shopify_order_id": "5550000900227",
      "shopify_order_name": "#900227",
      "phone": "+919128114569",
      "type": "return",
      "reason": "other",
      "items": [
        {
          "line_id": "gid://shopify/LineItem/9002271",
          "sku": "TEST-CHAIR-01",
          "title": "TEST-CHAIR-01",
          "quantity": 1
        }
  …
```

**GET /api/integration/v1/returns/{id}** → `200`

Response:
```json
{
  "data": {
    "id": "6b119a49667deddff6b6cba6",
    "number": "RR-00043",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002271",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b119a0b667deddff6b6cafc",
        "kind": "video",
        "type": "video/mp4",
        "size": 5012,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      },
      {
        "id": "6b119a0b667deddff6b6caf6",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T16:35:21.260Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-03T16:35:21.262Z",
    "updated_at": "2026-12-03T16:35:21.262Z"
  }
}
```

**PATCH /api/integration/v1/returns/{id}** → `200`

Request body:
```json
{
  "phone": "9128114569",
  "note": "too big for the room"
}
```
Response:
```json
{
  "data": {
    "id": "6b119a49667deddff6b6cba6",
    "number": "RR-00043",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002271",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "too big for the room",
    "exchange_for": "",
    "media": [
      {
        "id": "6b119a0b667deddff6b6cafc",
        "kind": "video",
        "type": "video/mp4",
        "size": 5012,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      },
      {
        "id": "6b119a0b667deddff6b6caf6",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T16:35:21.260Z",
        "note": ""
      },
      {
        "status": "requested",
        "at": "2026-12-03T16:35:21.386Z",
        "note": "updated by the customer"
      }
    ],
    "created_at": "2026-12-03T16:35:21.262Z",
    "updated_at": "2026-12-03T16:35:21.387Z"
  }
}
```

**POST /api/integration/v1/returns/{id}/cancel** → `200`

Request body:
```json
{
  "phone": "9128114569"
}
```
Response:
```json
{
  "data": {
    "id": "6b119a49667deddff6b6cbc2",
    "number": "RR-00044",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "type": "replacement",
    "reason": "damaged_in_transit",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002272",
        "sku": "TEST-SALE-05",
        "title": "TEST-SALE-05",
        "quantity": 1
      }
    ],
    "note": "",
    "exchange_for": "",
    "media": [
      {
        "id": "6b119a0b667deddff6b6cb18",
        "kind": "video",
        "type": "video/mp4",
        "size": 20971532,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      }
    ],
    "status": "cancelled",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T16:35:21.310Z",
        "note": ""
      },
      {
        "status": "cancelled",
        "at": "2026-12-03T16:35:21.423Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-03T16:35:21.312Z",
    "updated_at": "2026-12-03T16:35:21.424Z"
  }
}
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
  "phone": "9128114569",
  "delivery_rating": 4,
  "product_rating": 5,
  "text": "Lovely chair",
  "media_ids": [
    "6b119a49667deddff6b6cc00"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b119a49667deddff6b6cc0a",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "pending",
    "customer_name": "Run 02ca34c5",
    "skus": [
      "TEST-CHAIR-01",
      "TEST-SALE-05"
    ],
    "delivery_rating": 4,
    "product_rating": 5,
    "text": "Lovely chair",
    "media": [
      {
        "id": "6b119a49667deddff6b6cc00",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-03T17:35:21.000Z"
      }
    ],
    "created_at": "2026-12-03T16:35:21.481Z"
  }
}
```

**POST /api/integration/v1/orders/{id}/reviews** → `409`

Request body:
```json
{
  "phone": "9128114569",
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
      "id": "6b119a49667deddff6b6cc0a",
      "order_id": "6b119a49667deddff6b6cb5d",
      "shopify_order_id": "5550000900227",
      "shopify_order_name": "#900227",
      "phone": "+919128114569",
      "status": "pending",
      "customer_name": "Run 02ca34c5",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-SALE-05"
      ],
      "delivery_rating": 4,
      "product_rating": 5,
      "text": "Lovely chair",
      "media": [
        {
          "id": "6b119a49667deddff6b6cc00",
          "kind": "image",
          "type": "image/jpeg",
          "size": 2004,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-03T17:35:21.000Z"
        }
      ],
      "created_at": "2026-12-03T16:35:21.481Z"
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
      "id": "6b11992ccfaba8df5be1fa5e",
      "customer_name": "UI",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-LAMP-04"
      ],
      "delivery_rating": 5,
      "product_rating": 4,
      "text": "UI check review 9edac2",
      "media": [
        {
          "id": "6b11992ccfaba8df5be1fa55",
          "kind": "image",
          "type": "image/jpeg",
          "size": 9516,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-03T17:35:21.000Z"
        }
      ],
      "created_at": "2026-12-03T16:30:36.629Z"
    },
    {
      "id": "6b1198c9cfaba8df5be1f825",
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
          "id": "6b1198c9cfaba8df5be1f81a",
          "kind": "image",
          "type": "image/jpeg",
          "size": 2004,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-03T17:35:21.000Z"
        }
      ],
      "created_at": "2026-12-03T16:28:57.665Z"
    }
  ]
}
```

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
    "id": "6b119a0a667deddff6b6c9df",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": true,
    "failures": 0,
    "last_ok_at": null,
    "last_error": null,
    "created_at": "2026-12-03T16:34:18.110Z",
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
      "id": "6b119a0a667deddff6b6c9df",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": true,
      "failures": 0,
      "last_ok_at": null,
      "last_error": null,
      "created_at": "2026-12-03T16:34:18.110Z"
    },
    {
      "id": "6b11988acfaba8df5be1f5fa",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": false,
      "failures": 0,
      "last_ok_at": "2026-12-03T16:29:12.337Z",
      "last_error": null,
      "created_at": "2026-12-03T16:27:54.185Z"
    }
  ]
}
```

**POST /api/integration/v1/webhooks/{id}/test** → `200`

Response:
```json
{
  "data": {
    "delivery_id": "6b119a0a667deddff6b6c9e7",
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
      "id": "6b119a49667deddff6b6ccc4",
      "event_id": "evt_d2b4fbf0de9fcac4db1b0096",
      "event": "order.delivered",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-03T16:35:21.996Z",
      "next_attempt_at": null
    },
    {
      "id": "6b119a49667deddff6b6ccbb",
      "event_id": "evt_64234a12be7884d87815bf05",
      "event": "order.updated",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-03T16:35:21.982Z",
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
    "id": "6b119a0a667deddff6b6c9df",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": false,
    "failures": 0,
    "last_ok_at": "2026-12-03T16:35:36.275Z",
    "last_error": null,
    "created_at": "2026-12-03T16:34:18.110Z"
  }
}
```

### Test copy only (sandbox)

**POST /api/integration/v1/sandbox/orders** → `201`

Request body:
```json
{
  "phone": "9128114565",
  "name": "Run 02ca34c5",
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
    "id": "6b119a0a667deddff6b6ca13",
    "shopify_order_id": "5550000900223",
    "shopify_order_gid": "gid://shopify/Order/5550000900223",
    "name": "#900223",
    "number": 900223,
    "created_at": "2026-12-03T16:29:18.458Z",
    "updated_at": "2026-12-03T16:34:18.471Z",
    "phone": "+919128114565",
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
      "name": "Run 02ca34c5",
      "email": "",
      "phone": "9128114565"
    },
    "shipping_address": {
      "name": "Run 02ca34c5",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9128114565"
    },
    "billing_address": {
      "name": "Run 02ca34c5",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9128114565"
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
    "id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_gid": "gid://shopify/Order/5550000900227",
    "name": "#900227",
    "number": 900227,
    "created_at": "2026-11-30T16:35:21.088Z",
    "updated_at": "2026-12-03T16:35:21.117Z",
    "phone": "+919128114569",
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
      "name": "Run 02ca34c5",
      "email": "",
      "phone": "9128114569"
    },
    "shipping_address": {
      "name": "Run 02ca34c5",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9128114569"
    },
    "billing_address": {
      "name": "Run 02ca34c5",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9128114569"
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
  "id": "evt_9c09b741325f8da1355a0932",
  "event": "order.created",
  "created_at": "2026-12-03T16:35:21.895Z",
  "data": {
    "order_id": "6b119a49667deddff6b6cc7a",
    "shopify_order_id": "5550000900228",
    "shopify_order_name": "#900228",
    "phone": "+919128114570",
    "status": "new",
    "status_at": "2026-12-03T16:35:21.881Z",
    "previous_status": null,
    "order": {
      "id": "6b119a49667deddff6b6cc7a",
      "shopify_order_id": "5550000900228",
      "shopify_order_gid": "gid://shopify/Order/5550000900228",
      "name": "#900228",
      "number": 900228,
      "created_at": "2026-12-03T16:34:21.878Z",
      "updated_at": "2026-12-03T16:35:21.884Z",
      "phone": "+919128114570",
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
  "id": "evt_64234a12be7884d87815bf05",
  "event": "order.updated",
  "created_at": "2026-12-03T16:35:21.981Z",
  "data": {
    "order_id": "6b119a49667deddff6b6cc7a",
    "shopify_order_id": "5550000900228",
    "shopify_order_name": "#900228",
    "phone": "+919128114570",
    "status": "delivered",
    "status_at": "2026-12-03T16:35:21.967Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b119a49667deddff6b6cc7a",
      "shopify_order_id": "5550000900228",
      "shopify_order_gid": "gid://shopify/Order/5550000900228",
      "name": "#900228",
      "number": 900228,
      "created_at": "2026-12-03T16:34:21.878Z",
      "updated_at": "2026-12-03T16:35:21.969Z",
      "phone": "+919128114570",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-03T16:35:21.967Z",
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
  "id": "evt_a523d5d05487835782b6e8af",
  "event": "order.shipped",
  "created_at": "2026-12-03T16:35:21.947Z",
  "data": {
    "order_id": "6b119a49667deddff6b6cc7a",
    "shopify_order_id": "5550000900228",
    "shopify_order_name": "#900228",
    "phone": "+919128114570",
    "status": "shipped",
    "status_at": "2026-12-03T16:35:21.929Z",
    "previous_status": "ready_to_ship",
    "order": {
      "id": "6b119a49667deddff6b6cc7a",
      "shopify_order_id": "5550000900228",
      "shopify_order_gid": "gid://shopify/Order/5550000900228",
      "name": "#900228",
      "number": 900228,
      "created_at": "2026-12-03T16:34:21.878Z",
      "updated_at": "2026-12-03T16:35:21.930Z",
      "phone": "+919128114570",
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
  "id": "evt_2a18411c928183753be45ce0",
  "event": "order.out_for_delivery",
  "created_at": "2026-12-03T16:35:21.960Z",
  "data": {
    "order_id": "6b119a49667deddff6b6cc7a",
    "shopify_order_id": "5550000900228",
    "shopify_order_name": "#900228",
    "phone": "+919128114570",
    "status": "out_for_delivery",
    "status_at": "2026-12-03T16:35:21.956Z",
    "previous_status": "in_transit",
    "order": {
      "id": "6b119a49667deddff6b6cc7a",
      "shopify_order_id": "5550000900228",
      "shopify_order_gid": "gid://shopify/Order/5550000900228",
      "name": "#900228",
      "number": 900228,
      "created_at": "2026-12-03T16:34:21.878Z",
      "updated_at": "2026-12-03T16:35:21.951Z",
      "phone": "+919128114570",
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
  "id": "evt_d2b4fbf0de9fcac4db1b0096",
  "event": "order.delivered",
  "created_at": "2026-12-03T16:35:21.996Z",
  "data": {
    "order_id": "6b119a49667deddff6b6cc7a",
    "shopify_order_id": "5550000900228",
    "shopify_order_name": "#900228",
    "phone": "+919128114570",
    "status": "delivered",
    "status_at": "2026-12-03T16:35:21.967Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b119a49667deddff6b6cc7a",
      "shopify_order_id": "5550000900228",
      "shopify_order_gid": "gid://shopify/Order/5550000900228",
      "name": "#900228",
      "number": 900228,
      "created_at": "2026-12-03T16:34:21.878Z",
      "updated_at": "2026-12-03T16:35:21.969Z",
      "phone": "+919128114570",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-03T16:35:21.967Z",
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
**order.cancelled**
```json
{
  "id": "evt_d88c7acdf787754521fc14a0",
  "event": "order.cancelled",
  "created_at": "2026-12-03T16:34:18.791Z",
  "data": {
    "order_id": "6b119a0a667deddff6b6ca5b",
    "shopify_order_id": "5550000900224",
    "shopify_order_name": "#900224",
    "phone": "+919128114566",
    "status": "cancelled",
    "status_at": "2026-12-03T16:34:18.772Z",
    "previous_status": "new",
    "order": {
      "id": "6b119a0a667deddff6b6ca5b",
      "shopify_order_id": "5550000900224",
      "shopify_order_gid": "gid://shopify/Order/5550000900224",
      "name": "#900224",
      "number": 900224,
      "created_at": "2026-12-03T16:24:18.743Z",
      "updated_at": "2026-12-03T16:34:18.773Z",
      "phone": "+919128114566",
      "status": "cancelled",
      "status_label": "Cancelled",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": "2026-12-03T16:34:18.772Z",
      "payment": {
        "mode": "prepaid",
        "financial_status": "PAID",
        "total": 2499,
        "paid": 2499,
        "cod_amount": 0,
        "cod_status": "not_cod",
        "currency": "INR"
      },
      "tags": [
        "from-app",
        "mobile-app"
      ]
    }
  }
}
```
**return.requested**
```json
{
  "id": "evt_0e0291b78c79d1275930892a",
  "event": "return.requested",
  "created_at": "2026-12-03T16:35:21.327Z",
  "data": {
    "return_id": "6b119a49667deddff6b6cbc2",
    "return_number": "RR-00044",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "requested",
    "status_at": "2026-12-03T16:35:21.310Z",
    "type": "replacement",
    "note": "",
    "refund": null
  }
}
```
**return.approved**
```json
{
  "id": "evt_d4cbd3028a7aceab337a134d",
  "event": "return.approved",
  "created_at": "2026-12-03T16:35:21.640Z",
  "data": {
    "return_id": "6b119a49667deddff6b6cba6",
    "return_number": "RR-00043",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "approved",
    "status_at": "2026-12-03T16:35:21.634Z",
    "type": "return",
    "note": "Approved — pickup soon",
    "refund": {
      "method": "store_credit",
      "amount": 8999,
      "deduction_pct": 0,
      "issued": false
    }
  }
}
```
**return.pickup_booked**
```json
{
  "id": "evt_4ad4ac928c642f79564f88a1",
  "event": "return.pickup_booked",
  "created_at": "2026-12-03T16:35:21.745Z",
  "data": {
    "return_id": "6b119a49667deddff6b6cba6",
    "return_number": "RR-00043",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "pickup_booked",
    "status_at": "2026-12-03T16:35:21.737Z",
    "type": "return",
    "note": "",
    "refund": {
      "method": "store_credit",
      "amount": 8999,
      "deduction_pct": 0,
      "issued": false
    }
  }
}
```
**return.picked_up**
```json
{
  "id": "evt_59448f88a814187524dfc1ab",
  "event": "return.picked_up",
  "created_at": "2026-12-03T16:35:21.766Z",
  "data": {
    "return_id": "6b119a49667deddff6b6cba6",
    "return_number": "RR-00043",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "picked_up",
    "status_at": "2026-12-03T16:35:21.759Z",
    "type": "return",
    "note": "",
    "refund": {
      "method": "store_credit",
      "amount": 8999,
      "deduction_pct": 0,
      "issued": false
    }
  }
}
```
**return.closed**
```json
{
  "id": "evt_52d2f97af8c64502766875e8",
  "event": "return.closed",
  "created_at": "2026-12-03T16:35:21.790Z",
  "data": {
    "return_id": "6b119a49667deddff6b6cba6",
    "return_number": "RR-00043",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "closed",
    "status_at": "2026-12-03T16:35:21.784Z",
    "type": "return",
    "note": "Received in good condition",
    "refund": {
      "method": "store_credit",
      "amount": 8999,
      "deduction_pct": 0,
      "issued": false
    }
  }
}
```
**return.cancelled**
```json
{
  "id": "evt_292e992e5680f402fba39929",
  "event": "return.cancelled",
  "created_at": "2026-12-03T16:35:21.428Z",
  "data": {
    "return_id": "6b119a49667deddff6b6cbc2",
    "return_number": "RR-00044",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "cancelled",
    "status_at": "2026-12-03T16:35:21.423Z",
    "type": "replacement",
    "note": "",
    "refund": null
  }
}
```
**review.created**
```json
{
  "id": "evt_f226d4a51af3b871fdb5d925",
  "event": "review.created",
  "created_at": "2026-12-03T16:35:21.488Z",
  "data": {
    "review_id": "6b119a49667deddff6b6cc0a",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "pending",
    "status_at": "2026-12-03T16:35:21.481Z",
    "note": ""
  }
}
```
**review.approved**
```json
{
  "id": "evt_cf5434cd1e8186e160fdf465",
  "event": "review.approved",
  "created_at": "2026-12-03T16:35:21.844Z",
  "data": {
    "review_id": "6b119a49667deddff6b6cc0a",
    "order_id": "6b119a49667deddff6b6cb5d",
    "shopify_order_id": "5550000900227",
    "shopify_order_name": "#900227",
    "phone": "+919128114569",
    "status": "approved",
    "status_at": "2026-12-03T16:35:21.841Z",
    "note": ""
  }
}
```
**ping**
```json
{
  "id": "evt_a2b651c175c969471f8a576f",
  "event": "ping",
  "created_at": "2026-12-03T16:34:18.135Z",
  "data": {
    "message": "Test delivery from OrdexaGo"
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

## 8. Known limits / not included

- **No `POST /orders`** — by decision, the app creates orders in Shopify.
- **Customers:** Shopify is the source; OrdexaGo only reads what its orders show (no customer create / update, no wallet). Store credit is issued by staff in Shopify; OrdexaGo's Shopify access can't read store credit balances today.
- **Refunds** are decisions recorded for staff, never money movements.
- **Delivery estimate:** serviceability comes from the couriers set up in OrdexaGo; the days are a setting (5–10 by default), not a courier promise.
- **Invoices** exist only once staff invoice the order; the PDF link lasts 15 minutes.
- **Expected delivery date** per shipment isn't available (couriers' tracking gives events and the delivered date).
- **Order status history** starts from when this feature is switched on; older live orders will show their current status (and courier events) only.
- **Webhooks:** at most 10 active per company; retries for 24 h.
- **Video storage on live** isn't set up yet — see §12, item 2. The test copy keeps files on its own disk folder.
- **Test copy:** nothing leaves the server except webhooks; "Shopify" steps (cancel, address change) are recorded as `"shopify": {"done": false, "note": "sandbox: …"}`. The test copy runs on the same server as live but is capped (1 CPU core at low priority, 1 GB memory; its own MongoDB ≤ 1.5 GB) and has its own database, database user and secrets.

## 9. Switching a key off (owner)

OrdexaGo → Store → **Customer App → API keys** → **Switch off** on the key. It stops working on the next request (401 `key_disabled`). To rotate without downtime: **Replace** creates a new key (shown once) and switches the old one off at the same moment — give the new one to the app side first if you need overlap, by creating a second key, then switch the old one off. Webhooks can be switched off in the **Webhooks** tab.

## 10. What changed in the API (version 2)

- **Videos up to 300 MB** (was 50 MB). `GET /returns/policy` → `uploads.video_max_mb: 300`; the owner can lower it in Rules (1–300).
- **Uploads stream to disk.** `POST /uploads` no longer reads the whole file into memory; the 60 MB request cap is gone (limits are the policy's).
- **New: resumable uploads** — `POST /uploads/sessions`, `PUT /uploads/sessions/{id}`, `GET /uploads/sessions/{id}` (§4).
- **New errors:** `410 upload_expired`, `409 wrong_offset` / `chunk_in_progress`, `400 content_range_required` / `bad_range` / `upload_interrupted`, `507 storage_full`.
- **Signed file links now support `Range`** (`206 Partial Content`), so a video link can be played and skipped through without downloading it all.
- **`GET /me`** also reports `limits.upload_chunks_per_minute: 600`.
- openapi.json is updated. Nothing else changed: existing calls, fields and webhooks are the same.

## 11. Test results (3 Dec 2026, on test.ordexago.com)

- **API self-test: 107 passed, 0 failed.** It covers everything in version 1 (98 checks) plus: a 70 MB video in one request; a 20 MB video in three 8 MB pieces with a repeated piece (`409`), a resume check and completion; over-the-limit (`413`) and not-a-video (`415`) resumable uploads; video seeking (`206`); the policy's 300 MB limit.
- **Screens clicked through in a real browser: 42 passed, 0 failed.** A headless Chrome on the test server, signed in as a temporary admin, went through: return requests (open, video player and photo, approve → pickup booked → picked up → closed → refund marked issued; reject needs a reason; every status filter), cancellations (mark refunded with a reference), reviews (approve), rules (change, save, put back), API keys (create → shown once → works → switch off → refused at once) and webhooks, plus the same screens at phone width. No browser errors, no failed API calls.
- **Fixed on the way** (found by the screen check): staff video player now streams instead of downloading the whole video first; on a phone, a request opens from its number (the Open button was off-screen), and wide tables now scroll inside their box instead of widening the whole page — which also made dialogs run off the right edge (the same fix helps the Stock Room, Attendance and Security screens on phones); switched-off keys and webhooks are hidden until asked, so the owner's real key isn't buried among test ones.
- **Live untouched:** the live service stayed up through every test deploy; the test copy uses about 100 MB of memory. Nothing has been pushed to `main`.

## 12. Your items 1–6

### 1. Domain `ordexago.com` (DNS)

**Cause found: BigRock's name servers refuse most questions at random.** Checked from the server on 3 Dec, asking each of `dns1`–`dns4.bigrock.in` directly, 3 times over UDP and once over TCP, for `ordexago.com`, `www` and `test` and the record types resolvers ask for (A, AAAA, CAA, HTTPS, TXT, MX, SOA): about **three answers in four were `REFUSED`**, on every server, for every name and type. No setting in the DNS records causes that; it is BigRock's service.

- Resolvers that give up quickly (Cloudflare `1.1.1.1`) return `SERVFAIL` with "No Reachable Authority"; Google and Quad9 retry until one server answers, so they usually work. That is why your table differed by resolver, and why `www` / `test` sometimes worked where the bare domain didn't — it's chance, not the name.
- The records themselves are right (A for `@`, `www`, `test`; Titan mail; Brevo and Titan email signing; DMARC). DNSSEC isn't switched on, so nothing else to fix.
- **Why it matters beyond the API:** the HTTPS certificate for `ordexago.com` renews automatically around **2 Jan 2027** and expires **1 Feb 2027**; renewal has to look the domain up, and with three in four lookups refused it can fail. Email checks (SPF / DKIM) on `help@ordexago.com` can fail the same way.

**What the owner should do (recommended): move the DNS hosting to Cloudflare (free), keep the domain registered at BigRock.**
1. Make a free Cloudflare account → *Add a site* → `ordexago.com` → Free plan. It imports the records it can see.
2. Check that **all** of these are there (compare with BigRock's DNS page; add any missing, copy values exactly): A `@`, A `www`, A `test` (the server's address); MX `mx1.titan.email` and `mx2.titan.email` (priority 100); TXT `brevo-code:…`; TXT `v=spf1 include:spf.titan.email ~all`; TXT `_dmarc`; TXT `titan1._domainkey`; CNAME `brevo1._domainkey` → `b1.ordexago-com.dkim.brevo.com`; CNAME `brevo2._domainkey` → `b2.ordexago-com.dkim.brevo.com`; and anything else on BigRock's page.
3. Set every A / CNAME record to **"DNS only" (grey cloud)**, not proxied — so HTTPS, uploads and the attendance device keep working exactly as now.
4. In BigRock → domain → *Name Servers*, replace `dns1`–`dns4.bigrock.in` with the two names Cloudflare shows.
5. Tell me; I re-run the same checks with 8.8.8.8, 1.1.1.1, 9.9.9.9 and the new name servers. The change can take up to a day to spread; both old and new answer the same records meanwhile, so there's no downtime.

(Alternative: send BigRock support the finding above and ask them to fix the refusals. That can work, but nothing is guaranteed and it would need re-checking over several days.)

### 2. Videos up to 300 MB

Done on test (§10). Storage for **live**, for the owner's decision before live:

- **How much:** the India store had about **450 orders with returns from 3,579 orders between 1 Sep and 3 Dec** — about **150 a month**. A phone unboxing video is roughly 100–130 MB a minute at 1080p (much more at 4K). At an average of 150 MB a request that is **about 22 GB a month (~260 GB a year)**; if most are near 300 MB, about 45 GB a month.
- **What the server has:** a 45 GB disk with **38 GB free** (the live app, test copy and test database use about 1.5 GB). **That isn't enough on its own** — it would fill in 1–2 months. The live database (Oracle Autonomous Database) is not used for files at all, so it isn't affected.
- **Safety already built in:** uploads stop (`507`) while the disk has less than 5 GB free, so videos can never fill the disk and stop live. Memory isn't a concern: files stream to disk (the test copy stayed at about 100 MB of memory while taking a 70 MB video).
- **Options for live:**
  - **A. Recommended to start: add a separate storage volume to the server for the videos.** Oracle's free allowance includes 200 GB of block storage in total; the server's own disk uses about 47 GB, so about 150 GB more is free — 6–7 months of videos. After that it's paid (roughly ₹2 per GB a month — check Oracle's price list), or old videos move to cheaper storage.
  - **B. Later, if volume grows: Oracle Object Storage with direct upload** — the app sends the video straight to storage through a one-time upload link, without passing through the server; old videos can go to the Archive tier, which is much cheaper. More work; not needed on day one.
  - **Keeping videos:** the owner decides how long videos are kept after a request is closed (e.g. 6 or 12 months, then moved to archive). Nothing is deleted automatically today.
- **On the app side:** use the resumable upload for videos; recording at 1080p rather than 4K keeps a 1–2 minute unboxing well under 300 MB. Compressing the file before upload doesn't edit what it shows, but it's the owner's call whether that still counts as "unedited".
- **Proxy:** on test, the web server accepts 310 MB with longer timeouts. Live still has 100 MB; resumable pieces (8 MB) already fit, and the larger single-request limit would be part of the live change.

### 3. Return window

Still **7 days after delivery** (the default); it's an admin setting (Rules → *Request within (days after delivery)*). Waiting for the owner to confirm the number.

### 4. Your questions

1. **Opswarex and other writers.** In the store's order history, Opswarex last marked an order fulfilled on **19 Nov 2026** (#201670); it did nothing in the 100 most recent shipped orders (28 Nov – 3 Dec), which were fulfilled by OrdexaGo and India staff. Opswarex stock changes don't show in order history, so **the owner must confirm** whether the Opswarex app is still installed with stock sync on, and the date it will be switched off. Other apps that changed India orders in the last two weeks: **Cashfree-OCC** (creates checkout orders), **Kwik COD & Checkout / GoKwik** (edits order details), **"AWB Delivery & Return Updater"** (marks COD orders paid after delivery — OrdexaGo still reads them as COD thanks to the `COD` tag), **Shopify Flow** (puts some new orders on hold until staff release them) and Velocity Insights. Also note: **Shopify's own self-serve returns are switched on** — a customer requested returns through Shopify's return page on 30 Nov and 3 Dec (staff declined them). That is a second way to ask for a return besides the app; the owner should decide whether to switch it off when the app goes live.
2. **WhatsApp for login codes:** OrdexaGo doesn't hold that account (its own WhatsApp order messages stay off, as decided). **Owner to answer:** which WhatsApp Business number / provider sends the codes, and whether its authentication template is approved.
3. **Store credit:** OrdexaGo never issues or changes store credit. The Shopify access available to me can't read store-credit accounts, so I can't see whether anything else issues it; in Shopify it can be issued by staff, by Shopify Flow, by apps given store-credit permission, or as a refund to store credit on a return. **Owner to confirm** whether any Opswarex or Flow rule issues credit. Reading balances from Shopify on the app side is right.

### 5. Testing the screens

Done — see §11 (40 / 40, with three fixes). The owner's test login is set up (the `TEST_ADMIN_PASSWORD` secret) and works.

### 6. Test API key

Not created by me, by design: the owner creates it in OrdexaGo → Store → **Customer App → API keys** (name e.g. "Customer app (India) — test", read + write), copies it from the screen (shown once) and gives it to you privately.
