# HANDOVER — OrdexaGo customer-app API (India)

For the app side. **No keys in this file.** Everything below was run against the test copy with made-up data (last run 4 Dec 2026).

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
    "prefix": "oxk_test_EbgKvp",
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
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_name": "#900259",
    "gateways": [
      "manual"
    ],
    "refunds": [
      {
        "source": "return",
        "return_id": "6b125d5573243d16488d9c1c",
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
  "phone": "9121497731",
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
  "phone": "9121497731",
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
    "id": "6b125d1773243d16488d9a84",
    "shopify_order_id": "5550000900255",
    "shopify_order_gid": "gid://shopify/Order/5550000900255",
    "name": "#900255",
    "number": 900255,
    "created_at": "2026-12-04T06:21:31.502Z",
    "updated_at": "2026-12-04T06:26:31.623Z",
    "phone": "+919121497731",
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
      "name": "Run 6a4e0163",
      "email": "",
      "phone": "9121497731"
    },
    "shipping_address": {
      "name": "Run 6a4e0163",
      "company": "",
      "address1": "5 New Road",
      "address2": "",
      "city": "New Delhi",
      "province": "Uttar Pradesh",
      "zip": "110001",
      "country": "India",
      "phone": "9121497731"
    },
    "billing_address": {
      "name": "Run 6a4e0163",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9121497731"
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
  "phone": "9121497731",
  "reason": "changed mind"
}
```
Response:
```json
{
  "data": {
    "order": {
      "id": "6b125d1773243d16488d9a84",
      "shopify_order_id": "5550000900255",
      "shopify_order_gid": "gid://shopify/Order/5550000900255",
      "name": "#900255",
      "number": 900255,
      "created_at": "2026-12-04T06:21:31.502Z",
      "updated_at": "2026-12-04T06:26:31.684Z",
      "phone": "+919121497731",
      "status": "cancelled",
      "status_label": "Cancelled",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": "2026-12-04T06:26:31.683Z",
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
        "name": "Run 6a4e0163",
        "email": "",
        "phone": "9121497731"
      },
      "shipping_address": {
        "name": "Run 6a4e0163",
        "company": "",
        "address1": "5 New Road",
        "address2": "",
        "city": "New Delhi",
        "province": "Uttar Pradesh",
        "zip": "110001",
        "country": "India",
        "phone": "9121497731"
      },
      "billing_address": {
        "name": "Run 6a4e0163",
        "company": "",
        "address1": "12 Test Lane",
        "address2": "",
        "city": "Saharanpur",
        "province": "Uttar Pradesh",
        "zip": "247001",
        "country": "India",
        "phone": "9121497731"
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
  "phone": "9121497731",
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
  "phone": "9121497731"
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
  "phone": "9121497734"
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
    "id": "6b125d1873243d16488d9b91",
    "state": "uploading",
    "size": 9437188,
    "received": 0,
    "chunk_size": 8388608,
    "expires_at": "2026-12-05T06:26:32.299Z"
  }
}
```

**GET /api/integration/v1/uploads/sessions/{id}** → `200`

Response:
```json
{
  "data": {
    "id": "6b125d1873243d16488d9b91",
    "state": "uploading",
    "size": 9437188,
    "received": 8388608,
    "chunk_size": 8388608,
    "expires_at": "2026-12-05T06:26:32.299Z"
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

**GET /api/integration/v1/orders/{id}/returns/eligibility?phone=9121497735** → `200`

Response:
```json
{
  "data": {
    "eligible": true,
    "reason": "",
    "deadline": "2026-12-10T06:27:33.609Z",
    "lines": [
      {
        "line_id": "gid://shopify/LineItem/9002591",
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
        "line_id": "gid://shopify/LineItem/9002592",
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
    "video_required": false,
    "video_allowed": false,
    "photos_allowed": true,
    "photo_required": true,
    "min_photos": 1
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
    "video_required": false,
    "video_allowed": false,
    "photos_allowed": true,
    "photo_required": true,
    "min_photos": 1
  }
}
```

**POST /api/integration/v1/orders/{id}/returns** → `400`

Request body:
```json
{
  "phone": "9121497735",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002591",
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
  "phone": "9121497735",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002592",
      "quantity": 1
    }
  ],
  "media_ids": [
    "6b125d1873243d16488d9b6d"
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
  "phone": "9121497735",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9002591",
      "quantity": 1
    }
  ],
  "note": "doesn't fit",
  "media_ids": [
    "6b125d1873243d16488d9b6d",
    "6b125d1873243d16488d9b67"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b125d5573243d16488d9c1c",
    "number": "RR-00059",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002591",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b125d1873243d16488d9b6d",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2014,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      },
      {
        "id": "6b125d1873243d16488d9b67",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-04T06:27:33.746Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-04T06:27:33.748Z",
    "updated_at": "2026-12-04T06:27:33.748Z"
  }
}
```

**GET /api/integration/v1/returns?phone=9121497735** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b125d5573243d16488d9c38",
      "number": "RR-00060",
      "order_id": "6b125d5573243d16488d9bd4",
      "shopify_order_id": "5550000900259",
      "shopify_order_name": "#900259",
      "phone": "+919121497735",
      "type": "replacement",
      "reason": "damaged_in_transit",
      "items": [
        {
          "line_id": "gid://shopify/LineItem/9002592",
          "sku": "TEST-SALE-05",
          "title": "TEST-SALE-05",
          "quantity": 1
        }
      ],
      "note": "",
      "exchange_for": "",
      "media": [
        {
          "id": "6b125d1873243d16488d9b91",
          "kind": "image",
          "type": "image/jpeg",
          "size": 9437188,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T07:27:33.000Z"
        }
      ],
      "status": "requested",
      "decision": null,
      "pickup": null,
      "history": [
        {
          "status": "requested",
          "at": "2026-12-04T06:27:33.800Z",
          "note": ""
        }
      ],
      "created_at": "2026-12-04T06:27:33.802Z",
      "updated_at": "2026-12-04T06:27:33.802Z"
    },
    {
      "id": "6b125d5573243d16488d9c1c",
      "number": "RR-00059",
      "order_id": "6b125d5573243d16488d9bd4",
      "shopify_order_id": "5550000900259",
      "shopify_order_name": "#900259",
      "phone": "+919121497735",
      "type": "return",
      "reason": "other",
      "items": [
        {
          "line_id": "gid://shopify/LineItem/9002591",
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
    "id": "6b125d5573243d16488d9c1c",
    "number": "RR-00059",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002591",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b125d1873243d16488d9b6d",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2014,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      },
      {
        "id": "6b125d1873243d16488d9b67",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-04T06:27:33.746Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-04T06:27:33.748Z",
    "updated_at": "2026-12-04T06:27:33.748Z"
  }
}
```

**PATCH /api/integration/v1/returns/{id}** → `200`

Request body:
```json
{
  "phone": "9121497735",
  "note": "too big for the room"
}
```
Response:
```json
{
  "data": {
    "id": "6b125d5573243d16488d9c1c",
    "number": "RR-00059",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002591",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "too big for the room",
    "exchange_for": "",
    "media": [
      {
        "id": "6b125d1873243d16488d9b6d",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2014,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      },
      {
        "id": "6b125d1873243d16488d9b67",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-04T06:27:33.746Z",
        "note": ""
      },
      {
        "status": "requested",
        "at": "2026-12-04T06:27:33.888Z",
        "note": "updated by the customer"
      }
    ],
    "created_at": "2026-12-04T06:27:33.748Z",
    "updated_at": "2026-12-04T06:27:33.889Z"
  }
}
```

**POST /api/integration/v1/returns/{id}/cancel** → `200`

Request body:
```json
{
  "phone": "9121497735"
}
```
Response:
```json
{
  "data": {
    "id": "6b125d5573243d16488d9c38",
    "number": "RR-00060",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "type": "replacement",
    "reason": "damaged_in_transit",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9002592",
        "sku": "TEST-SALE-05",
        "title": "TEST-SALE-05",
        "quantity": 1
      }
    ],
    "note": "",
    "exchange_for": "",
    "media": [
      {
        "id": "6b125d1873243d16488d9b91",
        "kind": "image",
        "type": "image/jpeg",
        "size": 9437188,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      }
    ],
    "status": "cancelled",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-04T06:27:33.800Z",
        "note": ""
      },
      {
        "status": "cancelled",
        "at": "2026-12-04T06:27:33.901Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-04T06:27:33.802Z",
    "updated_at": "2026-12-04T06:27:33.902Z"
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
  "phone": "9121497735",
  "delivery_rating": 4,
  "product_rating": 5,
  "text": "Lovely chair",
  "media_ids": [
    "6b125d5573243d16488d9c75"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b125d5573243d16488d9c80",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "pending",
    "customer_name": "Run 6a4e0163",
    "skus": [
      "TEST-CHAIR-01",
      "TEST-SALE-05"
    ],
    "delivery_rating": 4,
    "product_rating": 5,
    "text": "Lovely chair",
    "media": [
      {
        "id": "6b125d5573243d16488d9c75",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
        "expires_at": "2026-12-04T07:27:33.000Z"
      }
    ],
    "created_at": "2026-12-04T06:27:33.957Z"
  }
}
```

**POST /api/integration/v1/orders/{id}/reviews** → `409`

Request body:
```json
{
  "phone": "9121497735",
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
      "id": "6b125d5573243d16488d9c80",
      "order_id": "6b125d5573243d16488d9bd4",
      "shopify_order_id": "5550000900259",
      "shopify_order_name": "#900259",
      "phone": "+919121497735",
      "status": "pending",
      "customer_name": "Run 6a4e0163",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-SALE-05"
      ],
      "delivery_rating": 4,
      "product_rating": 5,
      "text": "Lovely chair",
      "media": [
        {
          "id": "6b125d5573243d16488d9c75",
          "kind": "image",
          "type": "image/jpeg",
          "size": 2004,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T07:27:34.000Z"
        }
      ],
      "created_at": "2026-12-04T06:27:33.957Z"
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
      "id": "6b1253620c5b4930fec27e4e",
      "customer_name": "UI",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-LAMP-04"
      ],
      "delivery_rating": 5,
      "product_rating": 4,
      "text": "UI check review 88e62d",
      "media": [
        {
          "id": "6b1253620c5b4930fec27e45",
          "kind": "image",
          "type": "image/jpeg",
          "size": 9516,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T07:27:34.000Z"
        }
      ],
      "created_at": "2026-12-04T05:45:06.917Z"
    },
    {
      "id": "6b1253080c5b4930fec27c16",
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
          "id": "6b1253080c5b4930fec27c0b",
          "kind": "image",
          "type": "image/jpeg",
          "size": 2004,
          "url": "https://test.ordexago.com/api/integration/v1/files/<signed-token>",
          "expires_at": "2026-12-04T07:27:34.000Z"
        }
      ],
      "created_at": "2026-12-04T05:43:36.104Z"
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
    "id": "6b125d1773243d16488d9a50",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": true,
    "failures": 0,
    "last_ok_at": null,
    "last_error": null,
    "created_at": "2026-12-04T06:26:31.152Z",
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
      "id": "6b125d1773243d16488d9a50",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": true,
      "failures": 0,
      "last_ok_at": null,
      "last_error": null,
      "created_at": "2026-12-04T06:26:31.152Z"
    },
    {
      "id": "6b1252c80c5b4930fec279eb",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": false,
      "failures": 0,
      "last_ok_at": "2026-12-04T05:43:50.458Z",
      "last_error": null,
      "created_at": "2026-12-04T05:42:32.342Z"
    }
  ]
}
```

**POST /api/integration/v1/webhooks/{id}/test** → `200`

Response:
```json
{
  "data": {
    "delivery_id": "6b125d1773243d16488d9a58",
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
      "id": "6b125d5673243d16488d9d3a",
      "event_id": "evt_b4385cd875c0f63b9c2368b1",
      "event": "order.delivered",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-04T06:27:34.398Z",
      "next_attempt_at": null
    },
    {
      "id": "6b125d5673243d16488d9d31",
      "event_id": "evt_fbdb46bf982b405566d09eb6",
      "event": "order.updated",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-04T06:27:34.379Z",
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
    "id": "6b125d1773243d16488d9a50",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": false,
    "failures": 0,
    "last_ok_at": "2026-12-04T06:27:49.273Z",
    "last_error": null,
    "created_at": "2026-12-04T06:26:31.152Z"
  }
}
```

### Test copy only (sandbox)

**POST /api/integration/v1/sandbox/orders** → `201`

Request body:
```json
{
  "phone": "9121497731",
  "name": "Run 6a4e0163",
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
    "id": "6b125d1773243d16488d9a84",
    "shopify_order_id": "5550000900255",
    "shopify_order_gid": "gid://shopify/Order/5550000900255",
    "name": "#900255",
    "number": 900255,
    "created_at": "2026-12-04T06:21:31.502Z",
    "updated_at": "2026-12-04T06:26:31.513Z",
    "phone": "+919121497731",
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
      "name": "Run 6a4e0163",
      "email": "",
      "phone": "9121497731"
    },
    "shipping_address": {
      "name": "Run 6a4e0163",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9121497731"
    },
    "billing_address": {
      "name": "Run 6a4e0163",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9121497731"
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
    "id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_gid": "gid://shopify/Order/5550000900259",
    "name": "#900259",
    "number": 900259,
    "created_at": "2026-12-01T06:27:33.550Z",
    "updated_at": "2026-12-04T06:27:33.582Z",
    "phone": "+919121497735",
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
      "name": "Run 6a4e0163",
      "email": "",
      "phone": "9121497735"
    },
    "shipping_address": {
      "name": "Run 6a4e0163",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9121497735"
    },
    "billing_address": {
      "name": "Run 6a4e0163",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9121497735"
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
  "id": "evt_4a1b1f056f43be3e8158ad68",
  "event": "order.created",
  "created_at": "2026-12-04T06:27:34.261Z",
  "data": {
    "order_id": "6b125d5673243d16488d9cf2",
    "shopify_order_id": "5550000900260",
    "shopify_order_name": "#900260",
    "phone": "+919121497736",
    "status": "new",
    "status_at": "2026-12-04T06:27:34.250Z",
    "previous_status": null,
    "order": {
      "id": "6b125d5673243d16488d9cf2",
      "shopify_order_id": "5550000900260",
      "shopify_order_gid": "gid://shopify/Order/5550000900260",
      "name": "#900260",
      "number": 900260,
      "created_at": "2026-12-04T06:26:34.246Z",
      "updated_at": "2026-12-04T06:27:34.252Z",
      "phone": "+919121497736",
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
  "id": "evt_fbdb46bf982b405566d09eb6",
  "event": "order.updated",
  "created_at": "2026-12-04T06:27:34.379Z",
  "data": {
    "order_id": "6b125d5673243d16488d9cf2",
    "shopify_order_id": "5550000900260",
    "shopify_order_name": "#900260",
    "phone": "+919121497736",
    "status": "delivered",
    "status_at": "2026-12-04T06:27:34.333Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b125d5673243d16488d9cf2",
      "shopify_order_id": "5550000900260",
      "shopify_order_gid": "gid://shopify/Order/5550000900260",
      "name": "#900260",
      "number": 900260,
      "created_at": "2026-12-04T06:26:34.246Z",
      "updated_at": "2026-12-04T06:27:34.335Z",
      "phone": "+919121497736",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-04T06:27:34.333Z",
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
  "id": "evt_d111b30b0da9d214ce6ce081",
  "event": "order.shipped",
  "created_at": "2026-12-04T06:27:34.325Z",
  "data": {
    "order_id": "6b125d5673243d16488d9cf2",
    "shopify_order_id": "5550000900260",
    "shopify_order_name": "#900260",
    "phone": "+919121497736",
    "status": "shipped",
    "status_at": "2026-12-04T06:27:34.292Z",
    "previous_status": "ready_to_ship",
    "order": {
      "id": "6b125d5673243d16488d9cf2",
      "shopify_order_id": "5550000900260",
      "shopify_order_gid": "gid://shopify/Order/5550000900260",
      "name": "#900260",
      "number": 900260,
      "created_at": "2026-12-04T06:26:34.246Z",
      "updated_at": "2026-12-04T06:27:34.294Z",
      "phone": "+919121497736",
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
  "id": "evt_0ee37e80d8f96a49941ce567",
  "event": "order.out_for_delivery",
  "created_at": "2026-12-04T06:27:34.327Z",
  "data": {
    "order_id": "6b125d5673243d16488d9cf2",
    "shopify_order_id": "5550000900260",
    "shopify_order_name": "#900260",
    "phone": "+919121497736",
    "status": "out_for_delivery",
    "status_at": "2026-12-04T06:27:34.321Z",
    "previous_status": "in_transit",
    "order": {
      "id": "6b125d5673243d16488d9cf2",
      "shopify_order_id": "5550000900260",
      "shopify_order_gid": "gid://shopify/Order/5550000900260",
      "name": "#900260",
      "number": 900260,
      "created_at": "2026-12-04T06:26:34.246Z",
      "updated_at": "2026-12-04T06:27:34.314Z",
      "phone": "+919121497736",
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
  "id": "evt_b4385cd875c0f63b9c2368b1",
  "event": "order.delivered",
  "created_at": "2026-12-04T06:27:34.397Z",
  "data": {
    "order_id": "6b125d5673243d16488d9cf2",
    "shopify_order_id": "5550000900260",
    "shopify_order_name": "#900260",
    "phone": "+919121497736",
    "status": "delivered",
    "status_at": "2026-12-04T06:27:34.333Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b125d5673243d16488d9cf2",
      "shopify_order_id": "5550000900260",
      "shopify_order_gid": "gid://shopify/Order/5550000900260",
      "name": "#900260",
      "number": 900260,
      "created_at": "2026-12-04T06:26:34.246Z",
      "updated_at": "2026-12-04T06:27:34.335Z",
      "phone": "+919121497736",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-04T06:27:34.333Z",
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
  "id": "evt_269edb5e9be3dfbdc5863299",
  "event": "order.cancelled",
  "created_at": "2026-12-04T06:26:31.821Z",
  "data": {
    "order_id": "6b125d1773243d16488d9acc",
    "shopify_order_id": "5550000900256",
    "shopify_order_name": "#900256",
    "phone": "+919121497732",
    "status": "cancelled",
    "status_at": "2026-12-04T06:26:31.803Z",
    "previous_status": "new",
    "order": {
      "id": "6b125d1773243d16488d9acc",
      "shopify_order_id": "5550000900256",
      "shopify_order_gid": "gid://shopify/Order/5550000900256",
      "name": "#900256",
      "number": 900256,
      "created_at": "2026-12-04T06:16:31.775Z",
      "updated_at": "2026-12-04T06:26:31.804Z",
      "phone": "+919121497732",
      "status": "cancelled",
      "status_label": "Cancelled",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": "2026-12-04T06:26:31.803Z",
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
  "id": "evt_ebe8169cee9eb3366b3a04ee",
  "event": "return.requested",
  "created_at": "2026-12-04T06:27:33.809Z",
  "data": {
    "return_id": "6b125d5573243d16488d9c38",
    "return_number": "RR-00060",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "requested",
    "status_at": "2026-12-04T06:27:33.800Z",
    "type": "replacement",
    "note": "",
    "refund": null
  }
}
```
**return.approved**
```json
{
  "id": "evt_0aa9062a44e0958c1f12f6c6",
  "event": "return.approved",
  "created_at": "2026-12-04T06:27:34.101Z",
  "data": {
    "return_id": "6b125d5573243d16488d9c1c",
    "return_number": "RR-00059",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "approved",
    "status_at": "2026-12-04T06:27:34.095Z",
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
  "id": "evt_85614bfbb2a9ddc70d37029f",
  "event": "return.pickup_booked",
  "created_at": "2026-12-04T06:27:34.129Z",
  "data": {
    "return_id": "6b125d5573243d16488d9c1c",
    "return_number": "RR-00059",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "pickup_booked",
    "status_at": "2026-12-04T06:27:34.124Z",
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
  "id": "evt_635f40b9d3969373cdfddb61",
  "event": "return.picked_up",
  "created_at": "2026-12-04T06:27:34.152Z",
  "data": {
    "return_id": "6b125d5573243d16488d9c1c",
    "return_number": "RR-00059",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "picked_up",
    "status_at": "2026-12-04T06:27:34.147Z",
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
  "id": "evt_6e194d905e1875dc5c17429a",
  "event": "return.closed",
  "created_at": "2026-12-04T06:27:34.184Z",
  "data": {
    "return_id": "6b125d5573243d16488d9c1c",
    "return_number": "RR-00059",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "closed",
    "status_at": "2026-12-04T06:27:34.177Z",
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
  "id": "evt_f3b547cf5290377ff4b07695",
  "event": "return.cancelled",
  "created_at": "2026-12-04T06:27:33.905Z",
  "data": {
    "return_id": "6b125d5573243d16488d9c38",
    "return_number": "RR-00060",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "cancelled",
    "status_at": "2026-12-04T06:27:33.901Z",
    "type": "replacement",
    "note": "",
    "refund": null
  }
}
```
**review.created**
```json
{
  "id": "evt_d524097716be8c8b53ac72cc",
  "event": "review.created",
  "created_at": "2026-12-04T06:27:33.975Z",
  "data": {
    "review_id": "6b125d5573243d16488d9c80",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "pending",
    "status_at": "2026-12-04T06:27:33.957Z",
    "note": ""
  }
}
```
**review.approved**
```json
{
  "id": "evt_462b2581b18da4b475f5406d",
  "event": "review.approved",
  "created_at": "2026-12-04T06:27:34.213Z",
  "data": {
    "review_id": "6b125d5573243d16488d9c80",
    "order_id": "6b125d5573243d16488d9bd4",
    "shopify_order_id": "5550000900259",
    "shopify_order_name": "#900259",
    "phone": "+919121497735",
    "status": "approved",
    "status_at": "2026-12-04T06:27:34.209Z",
    "note": ""
  }
}
```
**ping**
```json
{
  "id": "evt_c1b7c582fdddf8a20b7f4b46",
  "event": "ping",
  "created_at": "2026-12-04T06:26:31.179Z",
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
- **Photos on live** go to the server's disk (about 1.5 GB a month in the usual case, §12 item 2); uploads pause at 5 GB free. The test copy keeps files in its own folder.
- **Test copy:** nothing leaves the server except webhooks; "Shopify" steps (cancel, address change) are recorded as `"shopify": {"done": false, "note": "sandbox: …"}`. The test copy runs on the same server as live but is capped (1 CPU core at low priority, 1 GB memory; its own MongoDB ≤ 1.5 GB) and has its own database, database user and secrets.

## 9. Switching a key off (owner)

OrdexaGo → Store → **Customer App → API keys** → **Switch off** on the key. It stops working on the next request (401 `key_disabled`). To rotate without downtime: **Replace** creates a new key (shown once) and switches the old one off at the same moment — give the new one to the app side first if you need overlap, by creating a second key, then switch the old one off. Webhooks can be switched off in the **Webhooks** tab.

## 10. What changed in the API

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

- **API self-test: 110 passed, 0 failed.** Everything from versions 1–2, now with photos: photo uploads (one request and resumable in 8 MB pieces, repeated piece `409`, resume), video upload refused (`415 video_not_allowed`, also video bytes sent as a photo), resumable video refused, too-large photo `413`, request without a photo `400 photo_required`, policy and eligibility show `video_allowed: false`, `photo_required: true`, `min_photos: 1`.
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
