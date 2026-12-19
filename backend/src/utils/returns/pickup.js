/**
 * R3 — the courier pickup on the return record (courier only, no driver screens).
 *
 * book(r)   : a reverse pickup for the return's own items (not the whole order), with one of the couriers that can
 *             book reverse pickups by API (Shiprocket, Delhivery, Blue Dart, DTDC, Shadowfax, Velocity), or an AWB
 *             booked on the courier's portal (any courier — Bigship included). The return moves to "pickup
 *             scheduled" (the app sees pickup_booked, webhook return.pickup_booked).
 * cancel(r) : cancels it with the courier while it hasn't been picked up; the return goes back to "accepted".
 * track(r)  : courier tracking moves the return to picked up → on the way back → received.
 * slip(r)   : the 4x6 pickup slip (barcode of the AWB, from the customer to the return address, the items) — the
 *             courier's own label when it gives one.
 * The return keeps every pickup it had: r.pickup is the current one, r.pickups the cancelled ones.
 */
const CourierAccount = require("../../models/CourierAccount");
const Organization = require("../../models/Organization");
const ShopifyOrder = require("../../models/ShopifyOrder");
const E = require("./engine");
const S = require("./service");

const err = S.err;
const NO_API = ["custom", "shiprocket_cargo", "bigship"];

// The order as the courier code expects it, carrying only this return's items.
async function orderView(r) {
  const order = await ShopifyOrder.findById(r.order);
  if (!order) throw err(404, "order_not_found", "The order is gone");
  if (order.channel && order.channel !== "shopify") throw err(409, "marketplace_order", "Amazon and Flipkart returns are picked up by the marketplace");
  const o = order.toObject();
  o.lines = (r.items || [])
    .map((i) => {
      const l = (order.lines || []).find((x) => x.lineId === i.lineId);
      return l ? { ...l, quantity: i.quantity } : null;
    })
    .filter(Boolean);
  if (!o.lines.length) throw err(409, "no_items", "None of the return's items are on the order any more");
  o.name = r.number; // the courier reference and the slip show the return number
  return { order, view: o };
}

async function shipment(ctx, r, pkg, returnTo = "") {
  const { CARRIERS, shipmentFrom, checkShipment } = require("../couriers");
  const { resolvePackage } = require("../shopify/package");
  const sellers = require("../sellers");
  const org = ctx.storeOrg || ctx.org;
  const { order, view } = await orderView(r);
  const Item = require("../../models/Item");
  const items = new Map((await Item.find({ _id: { $in: view.lines.map((l) => l.item).filter(Boolean) } }).lean()).map((i) => [String(i._id), i]));
  let p, s;
  try {
    p = await resolvePackage(view, pkg || {}, org, items);
    if (!p) throw err(400, "package_required", "Its products have no package type — choose a package or enter the weight and size");
    const orgDoc = await Organization.findById(ctx.org);
    s = shipmentFrom(view, orgDoc, p, items);
    checkShipment(s); // the customer's address: where it's picked up
  } catch (e) {
    throw e.status ? e : err(400, "shipment_details", e.message);
  }
  const seller = returnTo === "own" ? null : await sellers.pickupFor(org, view, returnTo || "");
  return { CARRIERS, sellers, order, view, s, seller, org };
}

async function book(ctx, r, { accountId, pkg = {}, manual = {}, returnTo = "", by = "" }) {
  const st = E.stageOf(r);
  if (r.type === "refund_only") throw err(409, "no_pickup", "A refund-only return has nothing to pick up");
  if (st !== "accepted") throw err(409, "stage_not_allowed", st === "requested" ? "Accept the request first" : `A return that is ${E.STAGES[st].label.toLowerCase()} can't get a pickup`);
  const { CARRIERS, sellers, s, seller, org } = await shipment(ctx, r, pkg, returnTo);
  const realAcc = await CourierAccount.findOne({ _id: accountId, organization: org, active: true });
  if (!realAcc) throw err(400, "courier_required", "Choose a courier");
  if (seller) {
    const miss = sellers.pickupProblems(seller);
    if (miss.length) throw err(400, "seller_address", `${seller.name}'s address is missing ${miss.join(", ")} (Store → Sellers)`);
    if (["shiprocket", "delhivery"].includes(realAcc.carrier) && !(seller.couriers || {})[String(realAcc._id)]?.pickupLocation) await sellers.registerPickup(seller, realAcc);
  }
  const acc = sellers.withPickup(realAcc, seller);
  const n = (r.pickups || []).length;
  const rs = { ...s, from: s.consignee, reference: `${r.number}${n ? `-${n + 1}` : ""}`, cod: false, codAmount: 0, reverse: true, reason: String(r.reason || "").replace(/_/g, " ") };
  let out;
  if (manual.awb) out = { awb: String(manual.awb).trim(), courierName: manual.courierName || acc.name, trackingUrl: acc.trackingUrl ? acc.trackingUrl.replace("{awb}", String(manual.awb).trim()) : "", refs: { manual: true } };
  else {
    const c = CARRIERS[acc.carrier];
    if (!c?.reverse || NO_API.includes(acc.carrier)) throw err(409, "no_reverse_api", `${acc.name}: reverse pickups can't be booked through this courier's API. Book it on the courier's portal and enter the AWB here.`);
    try {
      out = await c.reverse(acc, rs);
    } catch (e) {
      throw err(502, "courier_refused", `${acc.name}: ${e.message}`);
    }
  }
  const pickup = {
    account: realAcc._id,
    carrier: acc.carrier,
    courier: out.courierName,
    awb: out.awb,
    trackingUrl: out.trackingUrl || "",
    labelUrl: out.labelUrl || "",
    refs: out.refs || {},
    reference: rs.reference,
    weight: rs.weight,
    returnTo: seller ? `seller:${seller._id}` : "own",
    returnToName: seller ? seller.name : "you",
    bookedAt: new Date(),
    by,
  };
  await S.move(r, "pickup_scheduled", { by, note: `pickup booked: ${pickup.courier} ${pickup.awb}${manual.awb ? " (booked on the courier's portal)" : ""}`, set: { pickup } });
  return { pickup, warning: out.refs?.pickupError ? `Pickup not registered: ${out.refs.pickupError}` : "" };
}

async function cancel(r, { by = "", force = false } = {}) {
  const pk = r.pickup;
  if (E.stageOf(r) !== "pickup_scheduled" || !pk?.awb) throw err(409, "no_pickup", "No pickup to cancel");
  if (["in_transit", "out_for_delivery", "delivered", "picked_up"].includes(pk.trackStatus)) throw err(409, "picked_up", "The courier has already picked it up");
  const acc = pk.account ? await CourierAccount.findById(pk.account) : null;
  let note = "";
  if (acc && !pk.refs?.manual) {
    try {
      await require("../couriers").CARRIERS[acc.carrier].cancel(acc, pk);
    } catch (e) {
      if (!force) throw err(502, "courier_refused", `${acc.name} didn't cancel ${pk.awb}: ${e.message} — cancel it on the courier's portal, then cancel here with "already cancelled there"`);
      note = ` — not cancelled with ${pk.courier} (${e.message.slice(0, 100)}), cancel it there`;
    }
  } else if (pk.refs?.manual) note = " — booked on the courier's portal: cancel it there too";
  const prev = { ...(pk.toObject ? pk.toObject() : pk), cancelledAt: new Date(), cancelledBy: by };
  r.pickups = [...(r.pickups || []), prev];
  await S.move(r, "accepted", { by, note: `pickup ${pk.courier} ${pk.awb} cancelled${note}`, set: { pickup: undefined } });
  return { note };
}

// Courier tracking → the return's stage. Picked up, on the way back, received (QC follows in R4).
const STEP = { picked_up: "picked_up", in_transit: "in_transit", out_for_delivery: "in_transit", delivered: "received" };
async function track(r) {
  const pk = r.pickup;
  if (!pk?.awb || !pk.account || pk.refs?.manual) return null;
  const acc = await CourierAccount.findById(pk.account);
  if (!acc || NO_API.includes(acc.carrier)) return null;
  const t = await require("../couriers").CARRIERS[acc.carrier].track(acc, { ...pk, courierName: pk.courier, reverse: true });
  r.pickup.trackStatus = t.status;
  r.pickup.trackText = t.text || "";
  r.pickup.trackedAt = new Date();
  if (t.events?.length) r.pickup.events = t.events.filter((e) => e.at && !isNaN(e.at)).slice(0, 50);
  r.markModified("pickup");
  await advance(r, t.status, { by: `${pk.courier} tracking` });
  return t;
}
// Move the return along the stages the tracking (or a test) reports, one allowed step at a time.
async function advance(r, status, { by }) {
  const target = STEP[status];
  if (!target) return r.save();
  const path = { picked_up: ["picked_up"], in_transit: ["picked_up", "in_transit"], received: ["picked_up", "in_transit", "received"] }[target];
  let moved = false;
  for (const st of path) {
    const cur = E.stageOf(r);
    if (cur === st || !E.canMove(cur, st)) continue;
    await S.move(r, st, { by, note: st === "received" ? "delivered back (courier tracking)" : "" });
    moved = true;
  }
  if (!moved) await r.save();
  return r;
}
async function trackAll() {
  const { AppReturn } = require("../../models/Integration_App");
  const since = new Date(Date.now() - 45 * 86400000);
  const list = await AppReturn.find({ stage: { $in: ["pickup_scheduled", "picked_up", "in_transit"] }, "pickup.awb": { $exists: true }, "pickup.bookedAt": { $gte: since } }).limit(1000);
  for (const r of list) await track(r).catch(() => {});
}

// Charges for the pickup with each courier (the return's items only).
async function quotes(ctx, r, { pkg = {}, returnTo = "" } = {}) {
  const { view } = await orderView(r);
  return require("../shopify/reverse").quoteReverse(ctx, view, { pkg, returnTo });
}

// The pickup slip (4x6): the courier's label when it gives one, else OrdexaGo's, made for this return.
async function slip(ctx, r) {
  const pk = r.pickup;
  if (!pk?.awb) throw err(409, "no_pickup", "No pickup is booked for this return");
  if (pk.labelUrl) return { url: pk.labelUrl };
  const { view } = await orderView(r);
  const sellers = require("../sellers");
  const acc = pk.account ? await CourierAccount.findById(pk.account) : null;
  const org = ctx.storeOrg || ctx.org;
  const seller = pk.returnTo && pk.returnTo !== "own" ? await sellers.pickupFor(org, view, pk.returnTo).catch(() => null) : null;
  const back = acc ? sellers.withPickup(acc, seller).pickup || {} : seller?.pickup || {};
  const orgDoc = await Organization.findById(ctx.org).lean();
  view.reverse = { awb: pk.awb, courierName: pk.courier, weight: pk.weight, bookedAt: pk.bookedAt };
  const pdf = await require("../couriers/label").reverseLabelPdf(view, orgDoc, { ...back, name: back.name || (seller ? seller.name : orgDoc.name) });
  return { pdf };
}

module.exports = { book, cancel, track, advance, trackAll, quotes, slip, NO_API };
