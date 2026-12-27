/**
 * OpenAPI 3.0 description of the customer-app API (served at /api/integration/v1/openapi.json).
 */
const env = require("../../config/env");
const sandbox = require("../../config/sandbox");

const ref = (n) => ({ $ref: `#/components/schemas/${n}` });
const ok = (schema, description = "OK") => ({ description, content: { "application/json": { schema: { type: "object", properties: { data: schema } } } } });
const errs = (...codes) => Object.fromEntries(codes.map((c) => [c, { $ref: `#/components/responses/E${c}` }]));
const q = (name, schema, description, required = false) => ({ name, in: "query", required, schema, description });
const orderRef = { name: "ref", in: "path", required: true, schema: { type: "string" }, description: "OrdexaGo order id, Shopify order id (number or gid) or order name (#200128 / 200128)" };
const idPath = (name = "id") => ({ name, in: "path", required: true, schema: { type: "string" } });
const idem = { name: "Idempotency-Key", in: "header", required: false, schema: { type: "string", minLength: 8, maxLength: 100 }, description: "Retry-safe writes: the same key and body returns the first result (kept 24 h)" };
const body = (schema, required = true) => ({ required, content: { "application/json": { schema } } });
const phone = { type: "string", example: "+919876543210", description: "Customer phone; must be the order's own number" };

function spec() {
  const S = {
    EventResult: { type: "object", properties: { id: { type: "string" }, event_id: { type: "string", nullable: true }, kind: { type: "string" }, status: { type: "string", enum: ["accepted", "duplicate", "suppressed", "too_old"] }, reason: { type: "string", nullable: true }, received_at: { type: "string", format: "date-time", nullable: true } } },
    PushDevice: { type: "object", properties: { id: { type: "string" }, phone: { type: "string" }, platform: { type: "string", nullable: true }, device_id: { type: "string", nullable: true }, app_version: { type: "string", nullable: true }, language: { type: "string", nullable: true }, active: { type: "boolean" }, off_reason: { type: "string", nullable: true, description: "app_disabled (enabled: false) or DeviceNotRegistered (Expo says the app is gone / notifications off)" }, last_seen_at: { type: "string", format: "date-time", nullable: true }, last_sent_at: { type: "string", format: "date-time", nullable: true }, created_at: { type: "string", format: "date-time" }, moved_from_other_phone: { type: "boolean" } } },
    Error: { type: "object", properties: { error: { type: "object", properties: { code: { type: "string" }, message: { type: "string" }, details: { type: "array", items: { type: "object" } } } } } },
    Address: { type: "object", properties: { name: { type: "string" }, company: { type: "string" }, address1: { type: "string" }, address2: { type: "string" }, city: { type: "string" }, province: { type: "string" }, zip: { type: "string" }, country: { type: "string" }, phone: { type: "string" } } },
    Payment: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["cod", "prepaid", "partial"] },
        financial_status: { type: "string" },
        total: { type: "number" },
        paid: { type: "number" },
        cod_amount: { type: "number", description: "Still to collect on delivery (partial: the rest only)" },
        cod_status: { type: "string", enum: ["not_cod", "to_collect", "with_courier", "received", "not_collected", "cancelled"] },
        currency: { type: "string" },
      },
    },
    Shipment: {
      type: "object",
      properties: {
        box: { type: "integer" },
        boxes: { type: "integer" },
        courier: { type: "string" },
        awb: { type: "string" },
        tracking_url: { type: "string", nullable: true },
        tracking_status: { type: "string", nullable: true, enum: ["pending", "in_transit", "out_for_delivery", "delivered", "rto", "cancelled", null] },
        booked_at: { type: "string", format: "date-time", nullable: true },
        events: { type: "array", items: { type: "object", properties: { at: { type: "string", format: "date-time" }, status: { type: "string" }, location: { type: "string" } } } },
      },
    },
    OrderSummary: {
      type: "object",
      properties: {
        id: { type: "string" },
        replacement_for: { type: "object", nullable: true, description: "Added in R2: this order is a free replacement (100 % discount, never COD, nothing to collect) for a return on another order", properties: { order_name: { type: "string", example: "#201563" }, return_number: { type: "string", example: "RR-00012" }, label: { type: "string", example: "#201563-R1" } } },
        shopify_order_id: { type: "string" },
        shopify_order_gid: { type: "string" },
        name: { type: "string", example: "#200128" },
        number: { type: "integer" },
        created_at: { type: "string", format: "date-time" },
        updated_at: { type: "string", format: "date-time" },
        phone: { type: "string" },
        status: { type: "string", enum: ["new", "packed", "ready_to_ship", "shipped", "delivered", "rto", "return_created", "returned", "cancelled"] },
        status_label: { type: "string" },
        tracking_status: { type: "string", nullable: true },
        tracking_label: { type: "string", nullable: true },
        delivered_at: { type: "string", format: "date-time", nullable: true },
        cancelled_at: { type: "string", format: "date-time", nullable: true },
        payment: ref("Payment"),
        tags: { type: "array", items: { type: "string" } },
      },
    },
    Order: {
      allOf: [
        ref("OrderSummary"),
        {
          type: "object",
          properties: {
            customer: { type: "object", properties: { name: { type: "string" }, email: { type: "string" }, phone: { type: "string" } } },
            shipping_address: ref("Address"),
            billing_address: ref("Address"),
            totals: { type: "object", properties: { subtotal: { type: "number" }, discount: { type: "number" }, shipping: { type: "number" }, tax: { type: "number" }, total: { type: "number" } } },
            lines: { type: "array", items: { type: "object", properties: { line_id: { type: "string" }, shopify_variant_id: { type: "string" }, sku: { type: "string" }, title: { type: "string" }, variant: { type: "string" }, quantity: { type: "integer" }, unit_price: { type: "number" }, discount: { type: "number" }, total: { type: "number" }, image: { type: "string", nullable: true } } } },
            shipments: { type: "array", items: ref("Shipment") },
            status_history: { type: "array", items: { type: "object", properties: { status: { type: "string" }, label: { type: "string" }, at: { type: "string", format: "date-time" } } } },
            invoice: { type: "object", nullable: true, properties: { number: { type: "string" } } },
            can_cancel: { type: "boolean" },
            cancel_until: { type: "string", format: "date-time", nullable: true },
            cancel_blocked_reason: { type: "string", nullable: true },
          },
        },
      ],
    },
    UploadSession: { type: "object", properties: { id: { type: "string", description: "Also the media id once complete" }, state: { type: "string", enum: ["uploading", "complete", "expired"] }, size: { type: "integer" }, received: { type: "integer" }, chunk_size: { type: "integer", example: 8388608 }, expires_at: { type: "string", format: "date-time", nullable: true }, media: ref("Media") } },
    Media: { type: "object", properties: { id: { type: "string" }, kind: { type: "string", enum: ["image", "video"] }, type: { type: "string" }, size: { type: "integer" }, url: { type: "string", description: "Signed link, valid 60 minutes" }, expires_at: { type: "string", format: "date-time" } } },
    Return: {
      type: "object",
      properties: {
        id: { type: "string" },
        number: { type: "string", example: "RR-00001" },
        order_id: { type: "string" },
        shopify_order_id: { type: "string" },
        shopify_order_name: { type: "string" },
        phone: { type: "string" },
        type: { type: "string", enum: ["return", "replacement", "exchange", "refund_only"], description: "refund_only: made by staff only" },
        reason: { type: "string" },
        items: { type: "array", items: { type: "object", properties: { line_id: { type: "string" }, sku: { type: "string" }, title: { type: "string" }, quantity: { type: "integer" } } } },
        note: { type: "string" },
        exchange_for: { type: "string" },
        media: { type: "array", items: ref("Media") },
        status: { type: "string", enum: ["requested", "approved", "rejected", "pickup_booked", "picked_up", "closed", "cancelled"], description: "Unchanged. Follows the stage: requested→requested, accepted / refund_waiting→approved, pickup_scheduled→pickup_booked, picked_up / in_transit / rto_in_transit→picked_up, received / qc_completed / refund_pending / refunded / completed→closed" },
        stage: { type: "string", enum: ["requested", "accepted", "rejected", "pickup_scheduled", "picked_up", "in_transit", "rto_in_transit", "received", "qc_completed", "refund_waiting", "refund_pending", "refunded", "completed", "cancelled"], description: "Added in R1: the detailed stage. R4: received waits for the warehouse quality check; refund_waiting = a staff 'refund instead' of a failed replacement, waiting until the replacement is cancelled or comes back" },
        stage_label: { type: "string", example: "Pickup scheduled" },
        replacement_order: { type: "object", nullable: true, description: "Added in R2: the free replacement order staff made for this return", properties: { name: { type: "string", description: "Shopify's order name" }, label: { type: "string", example: "#201563-R1" } } },
        source: { type: "string", enum: ["app", "staff", "order", "portal", "shopify", "rto", "import"], description: "Where the return came from (order = Store → Returns in OrdexaGo; import = handled in Opswarex)" },
        money: { type: "object", nullable: true, description: "Added in R1: the refund worked out from the rules", properties: { items_value: { type: "number", description: "What the customer paid for these items (order discounts spread over lines)" }, shipping: { type: "number" }, restocking_fee: { type: "number" }, charges: { type: "number" }, store_credit_bonus: { type: "number" }, bank_deduction: { type: "number" }, refund_amount: { type: "number" }, method: { type: "string", nullable: true } } },
        decision: { type: "object", nullable: true, properties: { at: { type: "string" }, note: { type: "string" }, refund_method: { type: "string", enum: ["store_credit", "bank", "none"], nullable: true }, refund_amount: { type: "number", nullable: true }, deduction_pct: { type: "number", nullable: true }, refund_issued: { type: "boolean" } } },
        pickup: { type: "object", nullable: true, properties: { courier: { type: "string" }, awb: { type: "string" }, tracking_url: { type: "string" }, booked_at: { type: "string", format: "date-time", nullable: true, description: "Added in R3" }, tracking_status: { type: "string", nullable: true, description: "Added in R3: the courier's latest status for the pickup (picked_up, in_transit, out_for_delivery, delivered…)" } } },
        history: { type: "array", items: { type: "object", properties: { status: { type: "string" }, stage: { type: "string", description: "Added in R1" }, at: { type: "string" }, note: { type: "string" } } } },
        created_at: { type: "string" },
        updated_at: { type: "string" },
      },
    },
    Eligibility: {
      type: "object",
      properties: {
        eligible: { type: "boolean" },
        reason: { type: "string" },
        deadline: { type: "string", format: "date-time", nullable: true },
        video_required: { type: "boolean", description: "India: false" },
        video_allowed: { type: "boolean", description: "India: false — video uploads are refused (415 video_not_allowed)" },
        photos_allowed: { type: "boolean" },
        photo_required: { type: "boolean", description: "India: true" },
        min_photos: { type: "integer", description: "Photos needed on every request (India: 1)" },
        reasons: { type: "array", items: { type: "object", properties: { code: { type: "string" }, label: { type: "string" } } } },
        lines: { type: "array", items: { type: "object", properties: { line_id: { type: "string" }, sku: { type: "string" }, title: { type: "string" }, quantity: { type: "integer" }, available_quantity: { type: "integer" }, sale: { type: "boolean" }, non_returnable: { type: "boolean" }, allowed_types: { type: "array", items: { type: "string" } }, allowed_reasons: { type: "array", items: { type: "string" }, description: "Reasons whose window is still open for this line" }, note: { type: "string" }, unit_paid: { type: "number", description: "Added in R1" }, rule: { type: "object", nullable: true, description: "Added in R1: the product rule that applies", properties: { name: { type: "string" }, action: { type: "string", enum: ["normal", "replacement_only", "exclude"] } } }, deadline: { type: "string", nullable: true, description: "Added in R1: the last day any reason is open for this line" }, reasons: { type: "array", description: "Added in R1: every reason offered for this line, with its own window and types", items: { type: "object", properties: { code: { type: "string" }, label: { type: "string" }, help_text: { type: "string" }, window_days: { type: "integer" }, window_ends: { type: "string", nullable: true }, open: { type: "boolean" }, types: { type: "array", items: { type: "string" } } } } } } } },
      },
    },
    Review: { type: "object", properties: { id: { type: "string" }, order_id: { type: "string" }, shopify_order_id: { type: "string" }, shopify_order_name: { type: "string" }, phone: { type: "string" }, status: { type: "string", enum: ["pending", "approved", "rejected"] }, customer_name: { type: "string" }, skus: { type: "array", items: { type: "string" } }, delivery_rating: { type: "integer" }, product_rating: { type: "integer", nullable: true }, text: { type: "string" }, media: { type: "array", items: ref("Media") }, created_at: { type: "string" } } },
    Webhook: { type: "object", properties: { id: { type: "string" }, url: { type: "string" }, events: { type: "array", items: { type: "string" } }, active: { type: "boolean" }, failures: { type: "integer" }, last_ok_at: { type: "string", nullable: true }, last_error: { type: "string", nullable: true }, created_at: { type: "string" } } },
    Product: { type: "object", properties: { id: { type: "string" }, sku: { type: "string" }, name: { type: "string" }, image: { type: "string", nullable: true }, shopify_variant_ids: { type: "array", items: { type: "string" } }, shopify_status: { type: "string", nullable: true }, available: { type: "integer", description: "Units the store can sell now (what Shopify is given)" } } },
    WebhookEvent: {
      type: "object",
      description: "Body POSTed to your URL. Headers: X-OrdexaGo-Event, X-OrdexaGo-Event-Id, X-OrdexaGo-Delivery, X-OrdexaGo-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, \"<t>.<raw body>\")>. Reply 2xx within 10 s.",
      properties: {
        id: { type: "string" },
        event: { type: "string" },
        created_at: { type: "string" },
        data: { type: "object", description: "return.* events also carry return_id, return_number, type, note, refund and (R1) stage", properties: { order_id: { type: "string" }, shopify_order_id: { type: "string" }, shopify_order_name: { type: "string" }, phone: { type: "string" }, status: { type: "string" }, stage: { type: "string", description: "return.* only, added in R1" }, status_at: { type: "string" }, previous_status: { type: "string", nullable: true } } },
      },
    },
  };
  const responses = Object.fromEntries(
    [
      [400, "Invalid request"],
      [401, "Missing, wrong or switched-off API key"],
      [403, "Not allowed (read-only key, or the phone number doesn't match)"],
      [404, "Not found"],
      [409, "Not possible in the current state (rules, window, already done; for a chunk: wrong offset)"],
      [410, "Gone (a resumable upload that expired)"],
      [413, "Too large"],
      [415, "Unsupported file type"],
      [422, "Rejected (Idempotency-Key reused with a different body, or Shopify refused)"],
      [429, "Rate limit — see Retry-After"],
      [507, "Uploads paused: the server is short of space — try later"],
    ].map(([c, d]) => [`E${c}`, { description: d, content: { "application/json": { schema: ref("Error") } } }])
  );
  const paths = {
    "/me": { get: { summary: "The key in use and the limits", responses: { 200: { description: "OK" }, ...errs(401) } } },
    "/orders": {
      get: {
        summary: "List orders (filter by phone, order number or updated since)",
        parameters: [q("phone", { type: "string" }, "Exact number (normalised to +91…)"), q("order_number", { type: "string" }, "e.g. 200128"), q("updated_since", { type: "string", format: "date-time" }), q("status", { type: "string" }), q("limit", { type: "integer", maximum: 100, default: 25 }), q("cursor", { type: "string" }, "next_cursor from the previous page")],
        responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { data: { type: "array", items: ref("OrderSummary") }, next_cursor: { type: "string", nullable: true } } } } } }, ...errs(400, 401, 429) },
      },
    },
    "/orders/{ref}": {
      get: { summary: "One order", parameters: [orderRef], responses: { 200: ok(ref("Order")), ...errs(401, 404) } },
      patch: {
        summary: "Change the delivery address before the courier is booked (also written to Shopify)",
        parameters: [orderRef, idem],
        requestBody: body({ type: "object", required: ["phone", "shipping_address"], properties: { phone, shipping_address: { type: "object", properties: { name: { type: "string" }, address1: { type: "string" }, address2: { type: "string" }, city: { type: "string" }, province: { type: "string" }, zip: { type: "string", pattern: "^[1-9][0-9]{5}$" }, phone: { type: "string" } } } } }),
        responses: { 200: ok(ref("Order")), ...errs(400, 401, 403, 404, 409, 422) },
      },
    },
    "/orders/{ref}/cancel": {
      post: {
        summary: "Cancel (within the cancel window, before the courier is booked, no sale products). Cancels in Shopify; prepaid orders are flagged for staff to refund — no money moves automatically.",
        parameters: [orderRef, idem],
        requestBody: body({ type: "object", required: ["phone"], properties: { phone, reason: { type: "string" } } }),
        responses: { 200: ok({ type: "object", properties: { order: ref("Order"), refund_needed: { type: "boolean" }, refund_amount: { type: "number" }, refund_note: { type: "string", nullable: true }, cancellation_id: { type: "string" } } }), ...errs(400, 401, 403, 404, 409, 422) },
      },
    },
    "/orders/{ref}/tracking": { get: { summary: "Status, history, shipments (courier, AWB, tracking link, events), delivery date", parameters: [orderRef], responses: { 200: { description: "OK" }, ...errs(401, 404) } } },
    "/orders/{ref}/payment": { get: { summary: "Payment mode, paid / COD amounts, COD status, refunds decided by staff", parameters: [orderRef], responses: { 200: { description: "OK" }, ...errs(401, 404) } } },
    "/orders/{ref}/invoice": { get: { summary: "Invoice number and a signed PDF link (valid 15 minutes); null until invoiced", parameters: [orderRef], responses: { 200: ok({ type: "object", nullable: true, properties: { number: { type: "string" }, date: { type: "string" }, total: { type: "number" }, pdf: { type: "object", properties: { url: { type: "string" }, expires_at: { type: "string" } } } } }), ...errs(401, 404) } } },
    "/orders/{ref}/returns/eligibility": { get: { summary: "What can be requested on this order, per line", parameters: [orderRef, q("phone", { type: "string" }, "The order's phone", true)], responses: { 200: ok(ref("Eligibility")), ...errs(400, 401, 403, 404) } } },
    "/orders/{ref}/returns": {
      post: {
        summary: "Request a return, replacement or exchange (waits for staff approval)",
        parameters: [orderRef, idem],
        requestBody: body({ type: "object", required: ["phone", "type", "reason", "items"], properties: { phone, type: { type: "string", enum: ["return", "replacement", "exchange"] }, reason: { type: "string", example: "damaged_in_transit" }, items: { type: "array", items: { type: "object", required: ["line_id", "quantity"], properties: { line_id: { type: "string" }, quantity: { type: "integer" } } } }, note: { type: "string" }, exchange_for: { type: "string", description: "Required for exchange" }, media_ids: { type: "array", items: { type: "string" }, description: "From POST /uploads. Photos only for India: at least min_photos (1) required (400 photo_required); videos refused unless the policy allows them (400 video_not_allowed)." } } }),
        responses: { 201: ok(ref("Return"), "Created"), ...errs(400, 401, 403, 404, 409) },
      },
    },
    "/orders/{ref}/reviews": {
      get: { summary: "Reviews on this order", parameters: [orderRef], responses: { 200: ok({ type: "array", items: ref("Review") }), ...errs(401, 404) } },
      post: {
        summary: "Delivery rating and photo review (delivered orders, one per order; staff approve)",
        parameters: [orderRef, idem],
        requestBody: body({ type: "object", required: ["phone", "delivery_rating"], properties: { phone, delivery_rating: { type: "integer", minimum: 1, maximum: 5 }, product_rating: { type: "integer", minimum: 1, maximum: 5 }, text: { type: "string" }, media_ids: { type: "array", items: { type: "string" } } } }),
        responses: { 201: ok(ref("Review"), "Created"), ...errs(400, 401, 403, 404, 409) },
      },
    },
    "/returns/policy": { get: { summary: "Return / cancel rules, reasons and upload limits (all set by admins). R1 adds reason_policies (per reason: help_text, window_days, types, refund_methods, refund_shipping, restocking_fee, store_credit_bonus_pct) and product_rules (name, applies_to, action, message)", responses: { 200: { description: "OK" }, ...errs(401) } } },
    "/returns": { get: { summary: "Requests by phone or order", parameters: [q("phone", { type: "string" }), q("order", { type: "string" }), q("status", { type: "string" }), q("stage", { type: "string", description: "Added in R1" }), q("limit", { type: "integer" })], responses: { 200: ok({ type: "array", items: ref("Return") }), ...errs(400, 401) } } },
    "/returns/{id}": {
      get: { summary: "One request", parameters: [idPath()], responses: { 200: ok(ref("Return")), ...errs(401, 404) } },
      patch: { summary: "Add a note / more photos while it waits for staff", parameters: [idPath(), idem], requestBody: body({ type: "object", required: ["phone"], properties: { phone, note: { type: "string" }, exchange_for: { type: "string" }, add_media_ids: { type: "array", items: { type: "string" } } } }), responses: { 200: ok(ref("Return")), ...errs(400, 401, 403, 404, 409) } },
    },
    "/returns/{id}/cancel": { post: { summary: "Customer withdraws the request (requested / approved only)", parameters: [idPath(), idem], requestBody: body({ type: "object", required: ["phone"], properties: { phone, reason: { type: "string" } } }), responses: { 200: ok(ref("Return")), ...errs(401, 403, 404, 409) } } },
    "/uploads": {
      post: {
        summary: "Upload one photo in a single request (raw bytes as the body, streamed to disk). Photos JPEG/PNG/WEBP/HEIC up to 10 MB. Videos (MP4/MOV, up to 300 MB) only while the admin allows them — India has them off, so a video gets 415 video_not_allowed (see /returns/policy). Returns an id for media_ids. For videos over ~50 MB on mobile data, use a resumable upload (/uploads/sessions).",
        parameters: [idem],
        requestBody: { required: true, content: { "image/jpeg": { schema: { type: "string", format: "binary" } }, "image/png": { schema: { type: "string", format: "binary" } }, "video/mp4": { schema: { type: "string", format: "binary" } }, "video/quicktime": { schema: { type: "string", format: "binary" } } } },
        responses: { 201: ok(ref("Media"), "Created"), ...errs(400, 401, 413, 415, 507) },
      },
    },
    "/uploads/sessions": {
      post: {
        summary: "Start a resumable upload. Then PUT the bytes to /uploads/sessions/{id} in chunks of up to chunk_size (8 MB) with Content-Range. Unfinished uploads expire after 24 h.",
        parameters: [idem],
        requestBody: body({ type: "object", required: ["size", "content_type"], properties: { size: { type: "integer", description: "Total bytes" }, content_type: { type: "string", enum: ["image/jpeg", "image/png", "image/webp", "image/heic", "video/mp4", "video/quicktime"] } } }),
        responses: { 201: ok(ref("UploadSession"), "Created"), ...errs(400, 401, 413, 415, 507) },
      },
    },
    "/uploads/sessions/{id}": {
      get: { summary: "Where a resumable upload stands (received bytes) — use it to carry on after a dropped connection", parameters: [idPath()], responses: { 200: ok(ref("UploadSession")), ...errs(401, 404) } },
      put: {
        summary: "Send the next chunk: raw bytes, header Content-Range: bytes <start>-<end>/<total>. <start> must equal received. 200 while more is needed; 201 with media when the last chunk completes it. 409 wrong_offset says where to carry on.",
        parameters: [idPath(), { name: "Content-Range", in: "header", required: true, schema: { type: "string", example: "bytes 0-8388607/157286400" } }],
        requestBody: { required: true, content: { "application/octet-stream": { schema: { type: "string", format: "binary" } } } },
        responses: { 200: ok(ref("UploadSession")), 201: ok(ref("UploadSession"), "Complete (includes media)"), ...errs(400, 401, 404, 409, 410, 413, 415) },
      },
    },
    "/customers": { get: { summary: "What OrdexaGo knows of a customer from their orders (Shopify holds the customer record)", parameters: [q("phone", { type: "string" }, "", true)], responses: { 200: { description: "OK (data null if no orders). orders_count leaves out free replacement orders; replacement_orders_count (added in R3) counts them." }, ...errs(400, 401) } } },
    "/products": { get: { summary: "Products with stock available to sell", parameters: [q("sku", { type: "string" }), q("q", { type: "string" }, "Search name / SKU"), q("limit", { type: "integer" }), q("cursor", { type: "string" })], responses: { 200: { description: "OK", content: { "application/json": { schema: { type: "object", properties: { data: { type: "array", items: ref("Product") }, next_cursor: { type: "string", nullable: true } } } } } }, ...errs(401) } } },
    "/stock": { get: { summary: "Available units for up to 100 SKUs", parameters: [q("skus", { type: "string" }, "Comma separated", true)], responses: { 200: { description: "OK" }, ...errs(400, 401) } } },
    "/delivery-estimate": { get: { summary: "City / state, serviceability and estimated delivery days for a PIN code", parameters: [q("pincode", { type: "string" }, "", true), q("sku", { type: "string" })], responses: { 200: { description: "OK" }, ...errs(400, 401) } } },
    "/reviews": { get: { summary: "Approved reviews (first names only), optionally for one SKU", parameters: [q("sku", { type: "string" }), q("limit", { type: "integer" })], responses: { 200: ok({ type: "array", items: ref("Review") }), ...errs(401) } } },
    "/webhooks": {
      get: { summary: "Your webhooks", responses: { 200: ok({ type: "array", items: ref("Webhook") }), ...errs(401) } },
      post: { summary: "Register a webhook (public https URL). The signing secret is returned once.", parameters: [idem], requestBody: body({ type: "object", required: ["url", "events"], properties: { url: { type: "string" }, events: { type: "array", items: { type: "string" }, description: "Event names or *" } } }), responses: { 201: ok(ref("Webhook"), "Created (includes secret, once)"), ...errs(400, 401, 409) } },
    },
    "/webhooks/events": { get: { summary: "Event names", responses: { 200: { description: "OK" } } } },
    "/events": {
      post: {
        summary: "Added in v8 (M1): something a shopper did in the app — signed up, left a cart, started checkout, asked for back-in-stock. Same id twice → duplicate; older than 3 days → too_old (not stored); the same kind for the same phone within 48 h → suppressed (stored, never starts messages). Only accepted events can start journeys.",
        parameters: [idem],
        requestBody: body({
          type: "object",
          required: ["id", "kind", "occurred_at"],
          description: "phone, or (v8.3) device_id for an app user who hasn't given a phone yet. With both, that device's earlier events and waiting journeys get the phone.",
          properties: {
            id: { type: "string", minLength: 8, maxLength: 100, description: "Your unique id for this event (letters, digits, - _ : .)" },
            device_id: { type: "string", maxLength: 200, description: "v8.3: the app install id (when there's no phone, journeys send app push only)" },
            kind: { type: "string", enum: ["signed_up", "cart_abandoned", "checkout_abandoned", "back_in_stock_request", "payment_failed", "cart_cleared", "push_opened"], description: "v8.2: payment_failed (data: order_number, items, value, currency, payment_method, url), cart_cleared (stops waiting cart / checkout reminders; never held by the 48 h rule), push_opened (data: push_id from the push's data, kind, journey_id / campaign_id; never held)" },
            phone: { type: "string", example: "+919876543210", description: "The app user's Indian mobile number" },
            email: { type: "string" },
            name: { type: "string" },
            occurred_at: { type: "string", format: "date-time", description: "When it happened in the app (not more than 10 minutes in the future)" },
            consent: { type: "object", description: "signed_up only: the user's marketing answers per channel", properties: { whatsapp: { type: "boolean" }, email: { type: "boolean" }, sms: { type: "boolean" } } },
            data: {
              type: "object",
              properties: {
                value: { type: "number", description: "Cart / checkout value in rupees" },
                currency: { type: "string", example: "INR" },
                cart_id: { type: "string" },
                url: { type: "string", description: "https link back to the cart / checkout" },
                items: { type: "array", maxItems: 50, items: { type: "object", properties: { sku: { type: "string" }, product_id: { type: "string" }, variant_id: { type: "string" }, title: { type: "string" }, quantity: { type: "integer" }, price: { type: "number" }, image: { type: "string" } } } },
                product: { type: "object", description: "back_in_stock_request: the product asked about", properties: { handle: { type: "string" }, sku: { type: "string" }, product_id: { type: "string" }, variant_id: { type: "string" }, title: { type: "string" }, url: { type: "string" } } },
              },
            },
          },
        }),
        responses: {
          201: ok(ref("EventResult"), "Accepted (stored; can start journeys)"),
          200: ok(ref("EventResult"), "duplicate, suppressed or too_old (see status)"),
          ...errs(400, 401, 403, 429),
        },
      },
    },
    "/push-devices": {
      post: { summary: "Added in v8 (M1): register the signed-in user's Expo push token (again on every app start is fine). enabled: false switches it off. A token sent with another phone moves to that phone. Never deleted. Order updates (25 Dec 2026): OrdexaGo pushes order placed / shipped / out for delivery / delivered to this phone's devices, with data { screen: \"order\", order_id, order_number, order_name, kind, push_id } (kind = order_placed | shipped | out_for_delivery | delivered | delivery_attempted | cancelled). v8.2: language en | hi picks the Hindi or English words of journey pushes.", parameters: [idem], requestBody: body({ type: "object", required: ["token", "platform"], description: "phone, or (v8.3) device_id alone for an app user with no phone yet; the phone is attached when the same device_id registers with one", properties: { phone: { type: "string", example: "+919876543210" }, token: { type: "string", example: "ExponentPushToken[xxxxxxxxxxxxxxxxxxxxxx]" }, platform: { type: "string", enum: ["ios", "android"] }, device_id: { type: "string" }, app_version: { type: "string" }, language: { type: "string", enum: ["en", "hi"] }, enabled: { type: "boolean", default: true } } }), responses: { 201: ok(ref("PushDevice"), "Registered"), 200: ok(ref("PushDevice"), "Updated"), ...errs(400, 401, 403, 429) } },
      get: { summary: "Added in v8 (M1): the devices of one phone, or (v8.3) of one device_id (tokens are never returned)", parameters: [q("phone", { type: "string" }), q("device_id", { type: "string" })], responses: { 200: ok({ type: "array", items: ref("PushDevice") }), ...errs(400, 401) } },
    },
    "/webhooks/{id}": { delete: { summary: "Switch a webhook off (kept with its delivery log; never deleted)", parameters: [idPath(), idem], responses: { 200: ok(ref("Webhook")), ...errs(401, 404) } } },
    "/webhooks/{id}/test": { post: { summary: "Send a signed ping now", parameters: [idPath(), idem], responses: { 200: { description: "OK" }, ...errs(401, 404) } } },
    "/webhooks/{id}/deliveries": { get: { summary: "Last 50 deliveries", parameters: [idPath()], responses: { 200: { description: "OK" }, ...errs(401, 404) } } },
  };
  if (sandbox.on) {
    paths["/sandbox/orders"] = { post: { summary: "TEST ONLY: create a made-up order through the real Shopify intake code", parameters: [idem], requestBody: body({ type: "object", required: ["phone", "lines"], properties: { phone, name: { type: "string" }, payment: { type: "string", enum: ["cod", "cod_tagged", "prepaid_cashfree", "store_credit_cod", "store_credit_online"] }, tags: { type: "array", items: { type: "string" } }, minutes_ago: { type: "number" }, lines: { type: "array", items: { type: "object", properties: { sku: { type: "string" }, title: { type: "string" }, quantity: { type: "integer" }, price: { type: "number" }, discount: { type: "number" }, tags: { type: "array", items: { type: "string" } } } } } } }), responses: { 201: ok(ref("Order")) } } };
    paths["/sandbox/orders/{ref}/advance"] = { post: { summary: "TEST ONLY: move an order along (fires webhooks)", parameters: [orderRef, idem], requestBody: body({ type: "object", required: ["to"], properties: { to: { type: "string", enum: ["packed", "ready_to_ship", "shipped", "out_for_delivery", "delivered", "rto", "cod_paid"] }, days_ago: { type: "number" } } }), responses: { 200: ok(ref("Order")) } } };
  }
  return {
    openapi: "3.0.3",
    info: { title: "OrdexaGo customer-app API", version: "1.0.0", description: `${sandbox.on ? "TEST copy — made-up data, nothing leaves the server except webhooks. " : ""}Authorization: Bearer <API key>. JSON. Writes accept Idempotency-Key. Limits per key: 600 reads and 60 writes a minute. Errors: { error: { code, message } }. Nothing is ever deleted — cancel or switch off.` },
    servers: [{ url: `${env.APP_URL}/api/integration/v1` }],
    security: [{ bearer: [] }],
    components: { securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "oxk_test_… on the test server, oxk_live_… on live" } }, schemas: S, responses },
    paths,
    "x-webhook-events": require("./webhooks").EVENTS.filter((e) => e !== "ping"),
  };
}

module.exports = { spec };
