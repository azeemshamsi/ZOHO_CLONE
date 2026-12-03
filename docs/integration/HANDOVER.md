# HANDOVER — OrdexaGo customer-app API (India)

For the app side. **No keys in this file.** Everything below was run against the test copy with made-up data on 3 Dec 2026.

| | |
|---|---|
| **Test base URL** | `https://test.ordexago.com/api/integration/v1` |
| **Live base URL** | Not yet — live needs the owner's written approval. It will be `https://ordexago.com/api/integration/v1`. |
| **OpenAPI 3** | `https://test.ordexago.com/api/integration/v1/openapi.json` (public, no key) |
| **Test company in OrdexaGo** | "Wooden Twist India — TEST" at https://test.ordexago.com (made-up data only) |

## 1. Basics

- **Auth:** `Authorization: Bearer <key>`. Test keys start `oxk_test_`, live keys `oxk_live_`; a test key is refused on live and the other way round. The owner creates the key in OrdexaGo → Store → **Customer App → API keys** and gives it to you privately. OrdexaGo stores only a SHA-256 fingerprint. Keys can be read-only or read + write.
- **JSON** in and out (uploads: the file's raw bytes). Times are ISO 8601 UTC. Money in ₹ (numbers).
- **Errors:** `{ "error": { "code": "phone_mismatch", "message": "…", "details": [...] } }` with 400 invalid · 401 key missing / wrong / off · 403 read-only key or phone doesn't match · 404 · 409 not allowed now (rules) · 413 too large · 415 file type · 422 Idempotency-Key reused / Shopify refused · 429 rate limit (`Retry-After` seconds).
- **Idempotency:** send `Idempotency-Key: <8–100 chars>` on every write. The same key + same body within 24 h returns the first answer (header `Idempotent-Replayed: true`); same key + different body → 422; while the first is still running → 409.
- **Rate limits per key:** 600 reads and 60 writes a minute. `X-RateLimit-Remaining` on every answer.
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
- **Uploads:** photos JPEG / PNG / WEBP / HEIC up to **10 MB**, videos MP4 / MOV up to **50 MB**, up to 6 files a request; checked by the file's actual bytes. Upload first (`POST /uploads`), then send the ids in `media_ids`. A file can be attached once.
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
| POST | `/uploads` | One photo / video (raw bytes) → id |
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

**Upload example:** `POST /api/integration/v1/uploads` with `Content-Type: video/mp4` and the file as the body → `201 {"data":{"id":"6b11…","kind":"video","type":"video/mp4","size":5016}}`. Wrong bytes → `415 unsupported_type`; too big → `413 too_large`.

## 5. Example requests and responses (real answers from the test copy)

Ids, AWBs and links are made-up test data; signed links in the examples have expired. **Lists in these examples are cut to their first 2 items** (e.g. `tags` really also has `COD` on COD orders).

### Key check

**GET /api/integration/v1/me** → `401`

Response:
```json
{
  "error": {
    "code": "unauthorized",
    "message": "Send the API key as: Authorization: ***"
  }
}
```

**GET /api/integration/v1/me** → `200`

Response:
```json
{
  "key": {
    "name": "Self-test (temporary)",
    "prefix": "oxk_test_51YCAO",
    "scopes": [
      "read",
      "write"
    ],
    "environment": "test"
  },
  "sandbox": true,
  "limits": {
    "reads_per_minute": 600,
    "writes_per_minute": 60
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
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_name": "#900163",
    "gateways": [
      "manual"
    ],
    "refunds": [
      {
        "source": "return",
        "return_id": "6b11861f82f8043866a945fa",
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
  "phone": "9140323973",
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
  "phone": "9140323973",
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
    "id": "6b1185e182f8043866a944a1",
    "shopify_order_id": "5550000900159",
    "shopify_order_gid": "gid://shopify/Order/5550000900159",
    "name": "#900159",
    "number": 900159,
    "created_at": "2026-12-03T15:03:17.366Z",
    "updated_at": "2026-12-03T15:08:17.470Z",
    "phone": "+919140323973",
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
      "name": "Run 6ae386b1",
      "email": "",
      "phone": "9140323973"
    },
    "shipping_address": {
      "name": "Run 6ae386b1",
      "company": "",
      "address1": "5 New Road",
      "address2": "",
      "city": "New Delhi",
      "province": "Uttar Pradesh",
      "zip": "110001",
      "country": "India",
      "phone": "9140323973"
    },
    "billing_address": {
      "name": "Run 6ae386b1",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9140323973"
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
  "phone": "9140323973",
  "reason": "changed mind"
}
```
Response:
```json
{
  "data": {
    "order": {
      "id": "6b1185e182f8043866a944a1",
      "shopify_order_id": "5550000900159",
      "shopify_order_gid": "gid://shopify/Order/5550000900159",
      "name": "#900159",
      "number": 900159,
      "created_at": "2026-12-03T15:03:17.366Z",
      "updated_at": "2026-12-03T15:08:17.548Z",
      "phone": "+919140323973",
      "status": "cancelled",
      "status_label": "Cancelled",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": "2026-12-03T15:08:17.547Z",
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
        "name": "Run 6ae386b1",
        "email": "",
        "phone": "9140323973"
      },
      "shipping_address": {
        "name": "Run 6ae386b1",
        "company": "",
        "address1": "5 New Road",
        "address2": "",
        "city": "New Delhi",
        "province": "Uttar Pradesh",
        "zip": "110001",
        "country": "India",
        "phone": "9140323973"
      },
      "billing_address": {
        "name": "Run 6ae386b1",
        "company": "",
        "address1": "12 Test Lane",
        "address2": "",
        "city": "Saharanpur",
        "province": "Uttar Pradesh",
        "zip": "247001",
        "country": "India",
        "phone": "9140323973"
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
  "phone": "9140323973",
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
  "phone": "9140323973"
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
  "phone": "9140323976"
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
      "video_max_mb": 50,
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

**GET /api/integration/v1/orders/{id}/returns/eligibility?phone=9140323977** → `200`

Response:
```json
{
  "data": {
    "eligible": true,
    "reason": "",
    "deadline": "2026-12-09T15:09:19.179Z",
    "lines": [
      {
        "line_id": "gid://shopify/LineItem/9001631",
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
        "line_id": "gid://shopify/LineItem/9001632",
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
  "phone": "9140323977",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9001631",
      "quantity": 1
    }
  ],
  "media_ids": [
    "6b1185e282f8043866a94584"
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
  "phone": "9140323977",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9001632",
      "quantity": 1
    }
  ],
  "media_ids": [
    "6b1185e282f8043866a9458a"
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
  "phone": "9140323977",
  "type": "return",
  "reason": "other",
  "items": [
    {
      "line_id": "gid://shopify/LineItem/9001631",
      "quantity": 1
    }
  ],
  "note": "doesn't fit",
  "media_ids": [
    "6b1185e282f8043866a9458a",
    "6b1185e282f8043866a94584"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b11861f82f8043866a945fa",
    "number": "RR-00015",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9001631",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b1185e282f8043866a9458a",
        "kind": "video",
        "type": "video/mp4",
        "size": 5012,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NThhIiwiZSI6MTc5NjMxNDE1OX0.kWAwUFJ8IMqK8gD9sJhiWowUUAInNsOcWJMn81vSWPc",
        "expires_at": "2026-12-03T16:09:19.000Z"
      },
      {
        "id": "6b1185e282f8043866a94584",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NTg0IiwiZSI6MTc5NjMxNDE1OX0.Kwh9FYDnRZc2GrwUmdT0jDpow_lnr_8GvlnBTzpf450",
        "expires_at": "2026-12-03T16:09:19.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T15:09:19.305Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-03T15:09:19.308Z",
    "updated_at": "2026-12-03T15:09:19.308Z"
  }
}
```

**GET /api/integration/v1/returns?phone=9140323977** → `200`

Response:
```json
{
  "data": [
    {
      "id": "6b11861f82f8043866a94614",
      "number": "RR-00016",
      "order_id": "6b11861f82f8043866a945b4",
      "shopify_order_id": "5550000900163",
      "shopify_order_name": "#900163",
      "phone": "+919140323977",
      "type": "replacement",
      "reason": "damaged_in_transit",
      "items": [
        {
          "line_id": "gid://shopify/LineItem/9001632",
          "sku": "TEST-SALE-05",
          "title": "TEST-SALE-05",
          "quantity": 1
        }
      ],
      "note": "",
      "exchange_for": "",
      "media": [
        {
          "id": "6b1185e282f8043866a94590",
          "kind": "video",
          "type": "video/mp4",
          "size": 5012,
          "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NTkwIiwiZSI6MTc5NjMxNDE1OX0.egeAQ5yesjhwAdyFrKW_U8kxNlMtSYaNvRhkIyzUUmw",
          "expires_at": "2026-12-03T16:09:19.000Z"
        }
      ],
      "status": "requested",
      "decision": null,
      "pickup": null,
      "history": [
        {
          "status": "requested",
          "at": "2026-12-03T15:09:19.369Z",
          "note": ""
        }
      ],
      "created_at": "2026-12-03T15:09:19.371Z",
      "updated_at": "2026-12-03T15:09:19.371Z"
    },
    {
      "id": "6b11861f82f8043866a945fa",
      "number": "RR-00015",
      "order_id": "6b11861f82f8043866a945b4",
      "shopify_order_id": "5550000900163",
      "shopify_order_name": "#900163",
      "phone": "+919140323977",
      "type": "return",
      "reason": "other",
      "items": [
        {
          "line_id": "gid://shopify/LineItem/9001631",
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
    "id": "6b11861f82f8043866a945fa",
    "number": "RR-00015",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9001631",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "doesn't fit",
    "exchange_for": "",
    "media": [
      {
        "id": "6b1185e282f8043866a9458a",
        "kind": "video",
        "type": "video/mp4",
        "size": 5012,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NThhIiwiZSI6MTc5NjMxNDE1OX0.kWAwUFJ8IMqK8gD9sJhiWowUUAInNsOcWJMn81vSWPc",
        "expires_at": "2026-12-03T16:09:19.000Z"
      },
      {
        "id": "6b1185e282f8043866a94584",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NTg0IiwiZSI6MTc5NjMxNDE1OX0.Kwh9FYDnRZc2GrwUmdT0jDpow_lnr_8GvlnBTzpf450",
        "expires_at": "2026-12-03T16:09:19.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T15:09:19.305Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-03T15:09:19.308Z",
    "updated_at": "2026-12-03T15:09:19.308Z"
  }
}
```

**PATCH /api/integration/v1/returns/{id}** → `200`

Request body:
```json
{
  "phone": "9140323977",
  "note": "too big for the room"
}
```
Response:
```json
{
  "data": {
    "id": "6b11861f82f8043866a945fa",
    "number": "RR-00015",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "type": "return",
    "reason": "other",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9001631",
        "sku": "TEST-CHAIR-01",
        "title": "TEST-CHAIR-01",
        "quantity": 1
      }
    ],
    "note": "too big for the room",
    "exchange_for": "",
    "media": [
      {
        "id": "6b1185e282f8043866a9458a",
        "kind": "video",
        "type": "video/mp4",
        "size": 5012,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NThhIiwiZSI6MTc5NjMxNDE1OX0.kWAwUFJ8IMqK8gD9sJhiWowUUAInNsOcWJMn81vSWPc",
        "expires_at": "2026-12-03T16:09:19.000Z"
      },
      {
        "id": "6b1185e282f8043866a94584",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NTg0IiwiZSI6MTc5NjMxNDE1OX0.Kwh9FYDnRZc2GrwUmdT0jDpow_lnr_8GvlnBTzpf450",
        "expires_at": "2026-12-03T16:09:19.000Z"
      }
    ],
    "status": "requested",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T15:09:19.305Z",
        "note": ""
      },
      {
        "status": "requested",
        "at": "2026-12-03T15:09:19.456Z",
        "note": "updated by the customer"
      }
    ],
    "created_at": "2026-12-03T15:09:19.308Z",
    "updated_at": "2026-12-03T15:09:19.457Z"
  }
}
```

**POST /api/integration/v1/returns/{id}/cancel** → `200`

Request body:
```json
{
  "phone": "9140323977"
}
```
Response:
```json
{
  "data": {
    "id": "6b11861f82f8043866a94614",
    "number": "RR-00016",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "type": "replacement",
    "reason": "damaged_in_transit",
    "items": [
      {
        "line_id": "gid://shopify/LineItem/9001632",
        "sku": "TEST-SALE-05",
        "title": "TEST-SALE-05",
        "quantity": 1
      }
    ],
    "note": "",
    "exchange_for": "",
    "media": [
      {
        "id": "6b1185e282f8043866a94590",
        "kind": "video",
        "type": "video/mp4",
        "size": 5012,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg1ZTI4MmY4MDQzODY2YTk0NTkwIiwiZSI6MTc5NjMxNDE1OX0.egeAQ5yesjhwAdyFrKW_U8kxNlMtSYaNvRhkIyzUUmw",
        "expires_at": "2026-12-03T16:09:19.000Z"
      }
    ],
    "status": "cancelled",
    "decision": null,
    "pickup": null,
    "history": [
      {
        "status": "requested",
        "at": "2026-12-03T15:09:19.369Z",
        "note": ""
      },
      {
        "status": "cancelled",
        "at": "2026-12-03T15:09:19.467Z",
        "note": ""
      }
    ],
    "created_at": "2026-12-03T15:09:19.371Z",
    "updated_at": "2026-12-03T15:09:19.467Z"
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
  "phone": "9140323977",
  "delivery_rating": 4,
  "product_rating": 5,
  "text": "Lovely chair",
  "media_ids": [
    "6b11861f82f8043866a9464c"
  ]
}
```
Response:
```json
{
  "data": {
    "id": "6b11861f82f8043866a94656",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "pending",
    "customer_name": "Run 6ae386b1",
    "skus": [
      "TEST-CHAIR-01",
      "TEST-SALE-05"
    ],
    "delivery_rating": 4,
    "product_rating": 5,
    "text": "Lovely chair",
    "media": [
      {
        "id": "6b11861f82f8043866a9464c",
        "kind": "image",
        "type": "image/jpeg",
        "size": 2004,
        "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg2MWY4MmY4MDQzODY2YTk0NjRjIiwiZSI6MTc5NjMxNDE1OX0.58x_zJ5VsN20B22Ys3qaMhOW3qvJDAowVNTS_nEC5qc",
        "expires_at": "2026-12-03T16:09:19.000Z"
      }
    ],
    "created_at": "2026-12-03T15:09:19.522Z"
  }
}
```

**POST /api/integration/v1/orders/{id}/reviews** → `409`

Request body:
```json
{
  "phone": "9140323977",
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
      "id": "6b11861f82f8043866a94656",
      "order_id": "6b11861f82f8043866a945b4",
      "shopify_order_id": "5550000900163",
      "shopify_order_name": "#900163",
      "phone": "+919140323977",
      "status": "pending",
      "customer_name": "Run 6ae386b1",
      "skus": [
        "TEST-CHAIR-01",
        "TEST-SALE-05"
      ],
      "delivery_rating": 4,
      "product_rating": 5,
      "text": "Lovely chair",
      "media": [
        {
          "id": "6b11861f82f8043866a9464c",
          "kind": "image",
          "type": "image/jpeg",
          "size": 2004,
          "url": "https://test.ordexago.com/api/integration/v1/files/eyJrIjoibWVkaWEiLCJpIjoiNmIxMTg2MWY4MmY4MDQzODY2YTk0NjRjIiwiZSI6MTc5NjMxNDE1OX0.58x_zJ5VsN20B22Ys3qaMhOW3qvJDAowVNTS_nEC5qc",
          "expires_at": "2026-12-03T16:09:19.000Z"
        }
      ],
      "created_at": "2026-12-03T15:09:19.522Z"
    }
  ]
}
```

**GET /api/integration/v1/reviews?sku=TEST-CHAIR-01** → `200`

Response:
```json
{
  "data": []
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
    "id": "6b1185e082f8043866a9446d",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": true,
    "failures": 0,
    "last_ok_at": null,
    "last_error": null,
    "created_at": "2026-12-03T15:08:16.993Z",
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
      "id": "6b1185e082f8043866a9446d",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": true,
      "failures": 0,
      "last_ok_at": null,
      "last_error": null,
      "created_at": "2026-12-03T15:08:16.993Z"
    },
    {
      "id": "6b118514036159c4e97d30f0",
      "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
      "events": [
        "*"
      ],
      "active": false,
      "failures": 0,
      "last_ok_at": "2026-12-03T15:06:10.659Z",
      "last_error": null,
      "created_at": "2026-12-03T15:04:52.371Z"
    }
  ]
}
```

**POST /api/integration/v1/webhooks/{id}/test** → `200`

Response:
```json
{
  "data": {
    "delivery_id": "6b1185e182f8043866a94475",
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
      "id": "6b11862082f8043866a94711",
      "event_id": "evt_7a092a3cc052ad89eef850dc",
      "event": "order.delivered",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-03T15:09:20.032Z",
      "next_attempt_at": null
    },
    {
      "id": "6b11862082f8043866a94708",
      "event_id": "evt_83cd456417182bb1acb01df5",
      "event": "order.updated",
      "state": "ok",
      "attempts": 1,
      "http_status": 200,
      "error": null,
      "at": "2026-12-03T15:09:20.006Z",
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
    "id": "6b1185e082f8043866a9446d",
    "url": "https://test.ordexago.com/api/integration/v1/sandbox/webhook-echo",
    "events": [
      "*"
    ],
    "active": false,
    "failures": 0,
    "last_ok_at": "2026-12-03T15:09:35.302Z",
    "last_error": null,
    "created_at": "2026-12-03T15:08:16.993Z"
  }
}
```

### Test copy only (sandbox)

**POST /api/integration/v1/sandbox/orders** → `201`

Request body:
```json
{
  "phone": "9140323973",
  "name": "Run 6ae386b1",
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
    "id": "6b1185e182f8043866a944a1",
    "shopify_order_id": "5550000900159",
    "shopify_order_gid": "gid://shopify/Order/5550000900159",
    "name": "#900159",
    "number": 900159,
    "created_at": "2026-12-03T15:03:17.366Z",
    "updated_at": "2026-12-03T15:08:17.377Z",
    "phone": "+919140323973",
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
      "name": "Run 6ae386b1",
      "email": "",
      "phone": "9140323973"
    },
    "shipping_address": {
      "name": "Run 6ae386b1",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9140323973"
    },
    "billing_address": {
      "name": "Run 6ae386b1",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9140323973"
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
    "id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_gid": "gid://shopify/Order/5550000900163",
    "name": "#900163",
    "number": 900163,
    "created_at": "2026-11-30T15:09:19.116Z",
    "updated_at": "2026-12-03T15:09:19.154Z",
    "phone": "+919140323977",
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
      "name": "Run 6ae386b1",
      "email": "",
      "phone": "9140323977"
    },
    "shipping_address": {
      "name": "Run 6ae386b1",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9140323977"
    },
    "billing_address": {
      "name": "Run 6ae386b1",
      "company": "",
      "address1": "12 Test Lane",
      "address2": "",
      "city": "Saharanpur",
      "province": "Uttar Pradesh",
      "zip": "247001",
      "country": "India",
      "phone": "9140323977"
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
  "id": "evt_544b3e558b592ab87772dadd",
  "event": "order.created",
  "created_at": "2026-12-03T15:09:19.915Z",
  "data": {
    "order_id": "6b11861f82f8043866a946c8",
    "shopify_order_id": "5550000900164",
    "shopify_order_name": "#900164",
    "phone": "+919140323978",
    "status": "new",
    "status_at": "2026-12-03T15:09:19.903Z",
    "previous_status": null,
    "order": {
      "id": "6b11861f82f8043866a946c8",
      "shopify_order_id": "5550000900164",
      "shopify_order_gid": "gid://shopify/Order/5550000900164",
      "name": "#900164",
      "number": 900164,
      "created_at": "2026-12-03T15:08:19.902Z",
      "updated_at": "2026-12-03T15:09:19.906Z",
      "phone": "+919140323978",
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
  "id": "evt_83cd456417182bb1acb01df5",
  "event": "order.updated",
  "created_at": "2026-12-03T15:09:20.006Z",
  "data": {
    "order_id": "6b11861f82f8043866a946c8",
    "shopify_order_id": "5550000900164",
    "shopify_order_name": "#900164",
    "phone": "+919140323978",
    "status": "delivered",
    "status_at": "2026-12-03T15:09:19.993Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b11861f82f8043866a946c8",
      "shopify_order_id": "5550000900164",
      "shopify_order_gid": "gid://shopify/Order/5550000900164",
      "name": "#900164",
      "number": 900164,
      "created_at": "2026-12-03T15:08:19.902Z",
      "updated_at": "2026-12-03T15:09:19.995Z",
      "phone": "+919140323978",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-03T15:09:19.993Z",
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
  "id": "evt_889923bb2ad96642c1221e31",
  "event": "order.shipped",
  "created_at": "2026-12-03T15:09:19.971Z",
  "data": {
    "order_id": "6b11861f82f8043866a946c8",
    "shopify_order_id": "5550000900164",
    "shopify_order_name": "#900164",
    "phone": "+919140323978",
    "status": "shipped",
    "status_at": "2026-12-03T15:09:19.953Z",
    "previous_status": "ready_to_ship",
    "order": {
      "id": "6b11861f82f8043866a946c8",
      "shopify_order_id": "5550000900164",
      "shopify_order_gid": "gid://shopify/Order/5550000900164",
      "name": "#900164",
      "number": 900164,
      "created_at": "2026-12-03T15:08:19.902Z",
      "updated_at": "2026-12-03T15:09:19.955Z",
      "phone": "+919140323978",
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
  "id": "evt_cfaeaa36278414306fbca2f4",
  "event": "order.out_for_delivery",
  "created_at": "2026-12-03T15:09:19.986Z",
  "data": {
    "order_id": "6b11861f82f8043866a946c8",
    "shopify_order_id": "5550000900164",
    "shopify_order_name": "#900164",
    "phone": "+919140323978",
    "status": "out_for_delivery",
    "status_at": "2026-12-03T15:09:19.982Z",
    "previous_status": "in_transit",
    "order": {
      "id": "6b11861f82f8043866a946c8",
      "shopify_order_id": "5550000900164",
      "shopify_order_gid": "gid://shopify/Order/5550000900164",
      "name": "#900164",
      "number": 900164,
      "created_at": "2026-12-03T15:08:19.902Z",
      "updated_at": "2026-12-03T15:09:19.975Z",
      "phone": "+919140323978",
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
  "id": "evt_7a092a3cc052ad89eef850dc",
  "event": "order.delivered",
  "created_at": "2026-12-03T15:09:20.032Z",
  "data": {
    "order_id": "6b11861f82f8043866a946c8",
    "shopify_order_id": "5550000900164",
    "shopify_order_name": "#900164",
    "phone": "+919140323978",
    "status": "delivered",
    "status_at": "2026-12-03T15:09:19.993Z",
    "previous_status": "shipped",
    "order": {
      "id": "6b11861f82f8043866a946c8",
      "shopify_order_id": "5550000900164",
      "shopify_order_gid": "gid://shopify/Order/5550000900164",
      "name": "#900164",
      "number": 900164,
      "created_at": "2026-12-03T15:08:19.902Z",
      "updated_at": "2026-12-03T15:09:19.995Z",
      "phone": "+919140323978",
      "status": "delivered",
      "status_label": "Delivered",
      "tracking_status": "delivered",
      "tracking_label": "Delivered",
      "delivered_at": "2026-12-03T15:09:19.993Z",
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
  "id": "evt_ed178d24447abe84d6375b1b",
  "event": "order.cancelled",
  "created_at": "2026-12-03T15:08:17.693Z",
  "data": {
    "order_id": "6b1185e182f8043866a944e9",
    "shopify_order_id": "5550000900160",
    "shopify_order_name": "#900160",
    "phone": "+919140323974",
    "status": "cancelled",
    "status_at": "2026-12-03T15:08:17.675Z",
    "previous_status": "new",
    "order": {
      "id": "6b1185e182f8043866a944e9",
      "shopify_order_id": "5550000900160",
      "shopify_order_gid": "gid://shopify/Order/5550000900160",
      "name": "#900160",
      "number": 900160,
      "created_at": "2026-12-03T14:58:17.646Z",
      "updated_at": "2026-12-03T15:08:17.676Z",
      "phone": "+919140323974",
      "status": "cancelled",
      "status_label": "Cancelled",
      "tracking_status": null,
      "tracking_label": null,
      "delivered_at": null,
      "cancelled_at": "2026-12-03T15:08:17.675Z",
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
  "id": "evt_7983b83063d739ebffc16143",
  "event": "return.requested",
  "created_at": "2026-12-03T15:09:19.376Z",
  "data": {
    "return_id": "6b11861f82f8043866a94614",
    "return_number": "RR-00016",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "requested",
    "status_at": "2026-12-03T15:09:19.369Z",
    "type": "replacement",
    "note": "",
    "refund": null
  }
}
```
**return.approved**
```json
{
  "id": "evt_31f5416f81155d24da791cb3",
  "event": "return.approved",
  "created_at": "2026-12-03T15:09:19.771Z",
  "data": {
    "return_id": "6b11861f82f8043866a945fa",
    "return_number": "RR-00015",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "approved",
    "status_at": "2026-12-03T15:09:19.767Z",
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
  "id": "evt_dc04199ee3c9c2acd5a27550",
  "event": "return.pickup_booked",
  "created_at": "2026-12-03T15:09:19.796Z",
  "data": {
    "return_id": "6b11861f82f8043866a945fa",
    "return_number": "RR-00015",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "pickup_booked",
    "status_at": "2026-12-03T15:09:19.791Z",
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
  "id": "evt_7516c7b33078ead295e991bc",
  "event": "return.picked_up",
  "created_at": "2026-12-03T15:09:19.819Z",
  "data": {
    "return_id": "6b11861f82f8043866a945fa",
    "return_number": "RR-00015",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "picked_up",
    "status_at": "2026-12-03T15:09:19.814Z",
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
  "id": "evt_f848dc39c271783497c68d8e",
  "event": "return.closed",
  "created_at": "2026-12-03T15:09:19.842Z",
  "data": {
    "return_id": "6b11861f82f8043866a945fa",
    "return_number": "RR-00015",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "closed",
    "status_at": "2026-12-03T15:09:19.837Z",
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
  "id": "evt_761791d066851b6e52d97298",
  "event": "return.cancelled",
  "created_at": "2026-12-03T15:09:19.471Z",
  "data": {
    "return_id": "6b11861f82f8043866a94614",
    "return_number": "RR-00016",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "cancelled",
    "status_at": "2026-12-03T15:09:19.467Z",
    "type": "replacement",
    "note": "",
    "refund": null
  }
}
```
**review.created**
```json
{
  "id": "evt_76b6155068cfec64045d4879",
  "event": "review.created",
  "created_at": "2026-12-03T15:09:19.530Z",
  "data": {
    "review_id": "6b11861f82f8043866a94656",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "pending",
    "status_at": "2026-12-03T15:09:19.522Z",
    "note": ""
  }
}
```
**review.approved**
```json
{
  "id": "evt_baf74cd04daeaf3a88d7b2f7",
  "event": "review.approved",
  "created_at": "2026-12-03T15:09:19.873Z",
  "data": {
    "review_id": "6b11861f82f8043866a94656",
    "order_id": "6b11861f82f8043866a945b4",
    "shopify_order_id": "5550000900163",
    "shopify_order_name": "#900163",
    "phone": "+919140323977",
    "status": "approved",
    "status_at": "2026-12-03T15:09:19.870Z",
    "note": ""
  }
}
```
**ping**
```json
{
  "id": "evt_6019f168a2a4004f2d7c68ee",
  "event": "ping",
  "created_at": "2026-12-03T15:08:17.018Z",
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
- **Test copy:** nothing leaves the server except webhooks; "Shopify" steps (cancel, address change) are recorded as `"shopify": {"done": false, "note": "sandbox: …"}`. The test copy runs on the same server as live but is capped (1 CPU core at low priority, 1 GB memory; its own MongoDB ≤ 1.5 GB) and has its own database, database user and secrets.

## 9. Switching a key off (owner)

OrdexaGo → Store → **Customer App → API keys** → **Switch off** on the key. It stops working on the next request (401 `key_disabled`). To rotate without downtime: **Replace** creates a new key (shown once) and switches the old one off at the same moment — give the new one to the app side first if you need overlap, by creating a second key, then switch the old one off. Webhooks can be switched off in the **Webhooks** tab.

## 10. Test results (test copy, 3 Dec 2026, 20:48 IST) — 98 passed, 0 failed

Run by `backend/scripts/apiSelfTest.js` on the server after every test deploy (temporary keys, switched off at the end). Plus 11 automated unit tests (phone rules, the four app payment cases, cancel / return rules, signatures, keys, signed links, events, OpenAPI) in `backend/tests/integrationApi.test.js` — all pass.

- PASS  openapi.json is public  — HTTP 200
- PASS  no key → 401  — HTTP 401 unauthorized
- PASS  live-format key on test → 401 wrong_environment  — HTTP 401 wrong_environment
- PASS  unknown key → 401  — HTTP 401 key_disabled
- PASS  GET /me  — HTTP 200
- PASS  webhook: http URL refused → 400  — HTTP 400 invalid_url
- PASS  webhook: private address refused → 400  — HTTP 400 invalid_url
- PASS  register webhook (secret shown once)  — HTTP 201
- PASS  list webhooks hides the secret  — HTTP 200
- PASS  webhook test ping delivered  — HTTP 200
- PASS  list orders needs a filter → 400  — HTTP 400 filter_required
- PASS  list by phone (any format)  — HTTP 200
- PASS  partial phone matches nothing  — HTTP 200
- PASS  list by order number  — HTTP 200
- PASS  list updated since + paging  — HTTP 200
- PASS  get order by name  — HTTP 200
- PASS  get order by Shopify id  — HTTP 200
- PASS  unknown order → 404  — HTTP 404 order_not_found
- PASS  tracking: AWB, link, events  — HTTP 200
- PASS  payment: COD marked paid with COD tag stays COD  — HTTP 200
- PASS  payment: store credit + COD = partial, COD = rest  — HTTP 200
- PASS  payment: store credit + online = prepaid  — HTTP 200
- PASS  invoice: none yet → data null  — HTTP 200
- PASS  change address: wrong phone → 403  — HTTP 403 phone_mismatch
- PASS  change address: bad PIN → 400  — HTTP 400 invalid_request
- PASS  change address before booking  — HTTP 200
- PASS  change address after courier booked → 409  — HTTP 409 courier_booked
- PASS  cancel (COD, within 1 h)  — HTTP 200
- PASS  same Idempotency-Key → same answer, replayed  — HTTP 200
- PASS  same Idempotency-Key, different body → 422  — HTTP 422 idempotency_key_reused
- PASS  cancel again → 409 already_cancelled  — HTTP 409 already_cancelled
- PASS  cancel prepaid → refund flagged for staff  — HTTP 200
- PASS  cancel after 1 h → 409 window_passed  — HTTP 409 window_passed
- PASS  cancel sale item → 409 sale_item  — HTTP 409 sale_item
- PASS  cancel after courier booked → 409  — HTTP 409 courier_booked
- PASS  read-only key can't write → 403  — HTTP 403 read_only_key
- PASS  customer by phone (from orders)  — HTTP 200
- PASS  customer with no orders → null  — HTTP 200
- PASS  products  — HTTP 200
- PASS  product by SKU with stock  — HTTP 200
- PASS  stock for SKUs  — HTTP 200
- PASS  delivery estimate  — HTTP 200
- PASS  delivery estimate bad PIN → 400  — HTTP 400 invalid_request
- PASS  upload photo  — HTTP 201
- PASS  upload video  — HTTP 201
- PASS  upload video 2  — HTTP 201
- PASS  upload text file → 415  — HTTP 415 unsupported_type
- PASS  upload too large photo → 413  — HTTP 413 too_large
- PASS  returns policy  — HTTP 200
- PASS  eligibility per line  — HTTP 200
- PASS  eligibility wrong phone → 403  — HTTP 403 phone_mismatch
- PASS  eligibility after 7 days → not eligible  — HTTP 200
- PASS  return without video → 400 video_required  — HTTP 400 video_required
- PASS  change-of-mind return on sale line → 409  — HTTP 409 type_not_allowed
- PASS  return request with video + photo  — HTTP 201
- PASS  same upload can't be attached twice → 400  — HTTP 400 upload_used
- PASS  replacement for damaged sale line  — HTTP 201
- PASS  quantity already requested → 409  — HTTP 409 not_eligible
- PASS  list returns by phone  — HTTP 200
- PASS  get return  — HTTP 200
- PASS  signed media link serves the file  — HTTP 200
- PASS  altered media link → 404  — HTTP 404
- PASS  update return note  — HTTP 200
- PASS  cancel return (customer)  — HTTP 200
- PASS  cancel return wrong phone → 403  — HTTP 403 phone_mismatch
- PASS  review before delivery → 409  — HTTP 409 not_delivered
- PASS  review with photo  — HTTP 201
- PASS  second review on same order → 409  — HTTP 409 already_reviewed
- PASS  rating out of range → 400  — HTTP 400 invalid_request
- PASS  order's reviews  — HTTP 200
- PASS  approved reviews (public) — none until staff approve  — HTTP 200
- PASS  staff approve return (store credit decided)  — HTTP 200 
- PASS  staff: pickup booked  — HTTP 200
- PASS  staff: picked up  — HTTP 200
- PASS  staff: closed  — HTTP 200
- PASS  staff: can't reject a closed request → 409  — HTTP 409
- PASS  staff approve review  — HTTP 200
- PASS  approved review now public, first name only  — HTTP 200
- PASS  payment shows the decided refund  — HTTP 200
- PASS  COD paid on delivery (COD tag) still COD  — HTTP 200
- PASS  webhook order.created received  — order.delivered, order.updated, order.out_for_delivery, order.shipped, order.updated, order.updated, order.created
- PASS  webhook order.shipped received  — order.delivered, order.updated, order.out_for_delivery, order.shipped, order.updated, order.updated, order.created
- PASS  webhook order.out_for_delivery received  — order.delivered, order.updated, order.out_for_delivery, order.shipped, order.updated, order.updated, order.created
- PASS  webhook order.delivered received  — order.delivered, order.updated, order.out_for_delivery, order.shipped, order.updated, order.updated, order.created
- PASS  webhook signature verifies (HMAC-SHA256 over t.body)
- PASS  webhook carries Shopify id + name + phone + status + time  — {"id":"5550000900164","name":"#900164","phone":"+919140323978","status":"delivered"}
- PASS  webhook return.requested received  — return.closed, return.picked_up, return.pickup_booked, return.approved, return.requested
- PASS  webhook return.approved received  — return.closed, return.picked_up, return.pickup_booked, return.approved, return.requested
- PASS  webhook return.pickup_booked received  — return.closed, return.picked_up, return.pickup_booked, return.approved, return.requested
- PASS  webhook return.picked_up received  — return.closed, return.picked_up, return.pickup_booked, return.approved, return.requested
- PASS  webhook return.closed received  — return.closed, return.picked_up, return.pickup_booked, return.approved, return.requested
- PASS  webhook review.approved received  — review.approved, review.created
- PASS  webhook deliveries log  — HTTP 200
- PASS  switch webhook off (never deleted)  — HTTP 200
- PASS  write rate limit (60 / min) → 429 with Retry-After
- PASS  every write is in the audit log  — 436 rows in the last 15 min
- PASS  audit log keeps no phone numbers
- PASS  switched-off key → 401 immediately  — HTTP 401 key_disabled


**Not finished / not tested yet**
- **Owner's test login:** waiting for a valid `TEST_ADMIN_PASSWORD` secret (12+ characters with upper- and lower-case letters, a number and a symbol). The staff checks above used a temporary test login instead.
- **Shopify writes on live** (cancel, address change) are checked against Shopify's current API schema but have only run in sandbox mode; the first live uses should be watched.
- **The Customer App screens in OrdexaGo** (requests, cancellations, reviews, rules, keys, webhooks) are built and compile, and their back end is covered above, but they haven't been clicked through in a browser yet.
- **Live:** nothing is on live. Going live needs: the owner's written approval, a backup, a one-time fill of the phone field on existing live orders (status history starts from then), and merging the `test` branch into `main`.
