/**
 * M2 starters: ready-made journeys the owner copies and then fills in (template, wording). Launch starters first,
 * as agreed: order confirmation, shipped, out for delivery, delivered, COD confirmation (tag only), post-purchase
 * follow-up, welcome. Then the rest. A starter makes a DRAFT; nothing sends until the owner switches it on.
 * Order-update starters are "transactional" (no frequency cap, any hour) and replace the matching Automations
 * order update while switched on, so a buyer never gets both.
 */
const H = 60;
const D = 24 * H;
const wa = (label, params = ["customer_name", "order_no"]) => ({ type: "whatsapp", label, template: "", language: "en", params });

const STARTERS = {
  order_confirmation: {
    launch: true,
    name: "Order confirmation",
    about: "As soon as an order is placed: a WhatsApp confirmation.",
    trigger: { kind: "order_placed", entry: "once_per_order" },
    exits: ["order_cancelled"],
    transactional: true,
    quietHours: false,
    replaces: "order_placed",
    steps: [wa("Order confirmed", ["customer_name", "order_no", "amount"])],
  },
  shipped: {
    launch: true,
    name: "Shipped",
    about: "When the courier picks it up: tracking link on WhatsApp, and a push to the app.",
    trigger: { kind: "order_shipped", entry: "once_per_order" },
    exits: ["order_cancelled", "order_rto"],
    transactional: true,
    quietHours: false,
    replaces: "shipped",
    steps: [wa("Shipped", ["customer_name", "order_no", "courier", "awb"]), { type: "push", label: "App push", title: "Your order {{order_no}} is on its way", body: "Track it in the app", screen: "order" }],
  },
  out_for_delivery: {
    launch: true,
    name: "Out for delivery",
    about: "On the delivery day: keep the phone close (and the cash ready for COD).",
    trigger: { kind: "out_for_delivery", entry: "every_time", reentryDays: 0 },
    exits: ["order_delivered", "order_rto", "order_cancelled"],
    transactional: true,
    quietHours: false,
    replaces: "out_for_delivery",
    steps: [wa("Out for delivery", ["customer_name", "order_no", "cod_amount"]), { type: "push", label: "App push", title: "Out for delivery today", body: "{{order_no}} arrives today", screen: "order" }],
  },
  delivered: {
    launch: true,
    name: "Delivered",
    about: "When the courier delivers: a thank-you.",
    trigger: { kind: "order_delivered", entry: "once_per_order" },
    exits: [],
    transactional: true,
    quietHours: false,
    replaces: "delivered",
    steps: [wa("Delivered", ["customer_name", "order_no"])],
  },
  cod_confirmation: {
    launch: true,
    name: "COD confirmation (tag only)",
    about: "A cash-on-delivery order gets the tag COD-Pending on the order — staff confirm by call. No message is sent.",
    trigger: { kind: "order_placed", payment: "cod", entry: "once_per_order" },
    exits: ["order_cancelled"],
    transactional: true,
    quietHours: false,
    steps: [{ type: "tag", label: "Tag the order", tag: "COD-Pending" }],
  },
  post_purchase: {
    launch: true,
    name: "Post-purchase follow-up",
    about: "3 days after delivery: how was it? An app push asking for a review (opens the order), then WhatsApp with your Google review link only if the push didn't reach them. Not if it came back.",
    trigger: { kind: "order_delivered", entry: "once_per_order" },
    exits: ["order_rto", "return_event"],
    steps: [{ type: "wait", label: "Wait 3 days", minutes: 3 * D }, { type: "branch", label: "Returned?", test: "returned", yes: 0, no: 3 }, { type: "push", label: "Review push", title: "How do you like your order?", body: "Tap to rate it — it takes 10 seconds", screen: "order" }, { ...wa("How was it? (review link)", ["customer_name", "order_no"]), onlyIfNotReached: true }],
  },
  welcome: {
    launch: true,
    name: "Welcome (first order)",
    about: "A buyer's first order: welcome now, and a tip about the app 2 days later if they don't have it.",
    trigger: { kind: "order_placed", firstOrder: true, entry: "once_per_contact" },
    exits: ["order_cancelled"],
    steps: [{ type: "wait", label: "Wait 1 hour", minutes: H }, wa("Welcome", ["customer_name"]), { type: "wait", label: "Wait 2 days", minutes: 2 * D }, { type: "branch", label: "Has the app?", test: "has_app", yes: 0, no: 5 }, wa("Get the app", ["customer_name"])],
  },
  // the rest
  winback: {
    name: "Winback (60 days)",
    about: "No order for 60 days after the last one: a nudge, then an offer 15 days later. Ends when they order again.",
    trigger: { kind: "order_placed", entry: "every_time" },
    exits: ["order_placed"],
    steps: [{ type: "wait", label: "Wait 60 days", minutes: 60 * D }, wa("We miss you", ["customer_name"]), { type: "wait", label: "Wait 15 days", minutes: 15 * D }, wa("Offer", ["customer_name"])],
  },
  delivery_attempted: {
    name: "Delivery attempt failed",
    about: "The courier couldn't deliver: ask the buyer to be available or reschedule.",
    trigger: { kind: "delivery_attempted", entry: "every_time" },
    exits: ["order_delivered", "order_rto"],
    transactional: true,
    quietHours: false,
    replaces: "delivery_attempted",
    steps: [wa("Delivery attempted", ["customer_name", "order_no", "attempt_reason"])],
  },
  app_welcome: {
    name: "App sign-up welcome",
    about: "Someone signs up in the app: a welcome push now, WhatsApp the next day if they haven't ordered. Needs the switch “App events can start messages”.",
    trigger: { kind: "signed_up", entry: "once_per_contact" },
    exits: ["order_placed"],
    steps: [{ type: "push", label: "Welcome push", title: "Welcome to {{store_name}}", body: "Have a look at what's new", screen: "home" }, { type: "wait", label: "Wait 1 day", minutes: D }, wa("Welcome offer", ["customer_name"])],
  },
  // M3: app cart and checkout reminders (website checkouts keep the Cashfree reminders, Marketing → Abandoned carts).
  app_cart: {
    name: "App cart reminder",
    about: "Items left in the app cart: a push after 10 minutes, WhatsApp the next day. Ends when they start checkout, pay, empty the cart or order. Needs the switch “App events can start messages”.",
    trigger: { kind: "cart_abandoned", entry: "every_time", reentryDays: 2 },
    exits: ["checkout_abandoned", "payment_failed", "cart_cleared", "order_placed"],
    steps: [{ type: "wait", label: "Wait 10 minutes", minutes: 10 }, { type: "push", label: "Cart push", title: "Still thinking it over?", body: "Your cart is waiting for you", screen: "bag" }, { type: "wait", label: "Wait 1 day", minutes: D }, wa("Cart reminder", ["customer_name"])],
  },
  app_checkout: {
    name: "App checkout reminder",
    about: "Started checkout in the app but didn't finish: a push after 10 minutes, WhatsApp 2 hours later. Stops the cart reminder; ends when a payment fails (that reminder takes over), the cart is emptied or they order.",
    trigger: { kind: "checkout_abandoned", entry: "every_time", reentryDays: 2 },
    exits: ["payment_failed", "cart_cleared", "order_placed"],
    steps: [{ type: "wait", label: "Wait 10 minutes", minutes: 10 }, { type: "push", label: "Checkout push", title: "Your order isn't placed yet", body: "Finish checkout in one tap", screen: "bag" }, { type: "wait", label: "Wait 2 hours", minutes: 2 * H }, wa("Checkout reminder", ["customer_name"])],
  },
  app_payment_failed: {
    name: "App payment not completed",
    about: "An online payment (card / UPI) started in the app didn't complete: a push at once, WhatsApp an hour later. Stops the cart and checkout reminders; ends when they order or empty the cart.",
    trigger: { kind: "payment_failed", entry: "every_time", reentryDays: 2 },
    exits: ["cart_cleared", "order_placed"],
    steps: [{ type: "push", label: "Payment push", title: "Your payment didn't go through", body: "Your order is saved — tap to pay again", screen: "bag" }, { type: "wait", label: "Wait 1 hour", minutes: H }, wa("Payment reminder", ["customer_name"])],
  },
  back_in_stock: {
    name: "Back in stock",
    about: "When a product a shopper asked about has stock again (OrdexaGo checks every 15 minutes): a push to the product page, then WhatsApp only if the push didn't reach them.",
    trigger: { kind: "back_in_stock", entry: "every_time" },
    exits: [],
    steps: [{ type: "push", label: "Back in stock", title: "It's back!", body: "The product you wanted is back in stock", screen: "product" }, { ...wa("Back in stock", ["customer_name"]), onlyIfNotReached: true }],
  },
};

function draftOf(key) {
  const s = STARTERS[key];
  if (!s) return null;
  const { launch, about, ...rest } = s;
  return JSON.parse(JSON.stringify({ ...rest, starter: key, trigger: { payment: "any", firstOrder: false, minValue: 0, entry: "once_per_order", reentryDays: 0, ...rest.trigger }, quietHours: rest.quietHours !== false, transactional: !!rest.transactional, replaces: rest.replaces || "" }));
}

module.exports = { STARTERS, draftOf };
