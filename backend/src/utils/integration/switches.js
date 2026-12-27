/**
 * The owner's on/off switches for the customer app and the new returns process (Customer App → Switches).
 * Every switch is OFF on live until the owner turns it on; while off, OrdexaGo works exactly as before:
 *   api          — the app's API keys work at all (off: every call → 503 api_switched_off)
 *   orderChanges — the app may cancel an order or change its address (off: 403 order_changes_off)
 *   newReturns   — the new returns process: app return requests, return records with steps, quality check.
 *                  Off: a scanned return closes the order, makes the credit note and puts stock back, as today.
 *   eventMarketing — app events may start messages (journeys, Milestone 2). Off: events are only stored.
 *   storeCredit  — M5 store credit rules may give credit (Marketing → Store credit). Off: no rule gives credit.
 *   marketReturns — marketplace returns (Amazon / Flipkart / Pepperfry / Urban Ladder… not OrdexaGo orders) scanned at
 *                  Scan Returns become return requests; their stock comes back at the quality check, not the scan.
 *   orderPush    — app push to the buyer's phone when an order is placed, shipped, out for delivery, delivered.
 *   pushDeliveryFailed / pushCancelled / pushReturns / pushStoreCredit — more app pushes, one switch each
 *                  (utils/marketing/orderPush.js).
 * On the test copy (SANDBOX=1) a switch that was never set counts as on, so everything can be tried there.
 */
const sandbox = require("../../config/sandbox");

const NAMES = ["api", "orderChanges", "newReturns", "eventMarketing", "storeCredit", "orderPush", "marketReturns", "pushDeliveryFailed", "pushCancelled", "pushReturns", "pushStoreCredit"];
const LABELS = {
  api: "Customer app can connect (API keys work)",
  orderChanges: "Customer app can cancel orders and change addresses",
  newReturns: "New returns process (requests, steps, quality check)",
  eventMarketing: "App events can start messages (journeys)",
  storeCredit: "Store credit rules can give credit (Marketing → Store credit)",
  orderPush: "App push for order updates (placed, shipped, out for delivery, delivered)",
  marketReturns: "Marketplace returns go through Customer App QC (Amazon, Flipkart, Pepperfry, Urban Ladder…)",
  pushDeliveryFailed: "App push when a delivery attempt fails",
  pushCancelled: "App push when an order is cancelled",
  pushReturns: "App push for returns (accepted, picked up, refunded)",
  pushStoreCredit: "App push for store credit (added, expiring in 3 days)",
};
const cache = new Map(); // org → { at, value }
const TTL = 30000;

async function all(org) {
  const k = String(org);
  const c = cache.get(k);
  if (c && Date.now() - c.at < TTL) return c.value;
  const { AppPolicy } = require("../../models/Integration_App");
  // No database connection (unit tests): nothing stored → the defaults.
  const connected = require("mongoose").connection.readyState === 1 || Object.prototype.hasOwnProperty.call(AppPolicy, "findOne");
  const p = connected ? await AppPolicy.findOne({ organization: org }, { switches: 1 }).lean() : null;
  const s = p?.switches || {};
  const value = Object.fromEntries(NAMES.map((n) => [n, typeof s[n] === "boolean" ? s[n] : sandbox.on]));
  cache.set(k, { at: Date.now(), value });
  return value;
}
const isOn = async (org, name) => !!(await all(org))[name];
const forget = (org) => cache.delete(String(org));

module.exports = { NAMES, LABELS, all, isOn, forget };
