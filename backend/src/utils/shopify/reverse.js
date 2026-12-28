/**
 * Reverse pickup: the courier collects a delivered order back from the customer (damaged, wrong item, a return
 * you approved) and brings it to you — or to the seller, for a seller's product.
 * Booking also marks the return created (and creates it in Shopify, as Mark Return Created does). When the
 * parcel is back, close the return as usual (Scan Returns takes the reverse AWB too): stock and credit note.
 * order.reverse = { account, carrier, courierName, awb, trackingUrl, refs, reason, note, returnTo, returnToName,
 *                   bookedAt, by, trackStatus, trackedAt, events, deliveredAt, cancelled: [] }
 */
const CourierAccount = require("../../models/CourierAccount");
const Organization = require("../../models/Organization");
const { CARRIERS, shipmentFrom, checkShipment } = require("../couriers");
const { resolvePackage } = require("./package");

const REASONS = ["Damaged in transit", "Wrong product sent", "Defective / not working", "Customer return (approved)", "Size / colour exchange", "Other"];
const NO_API = { shadowfax: "Shadowfax", custom: "" };

async function bookReverse(ctx, order, { accountId, reason = "", note = "", pkg = {}, returnTo = "", manual = {}, by = "" }) {
  const org = ctx.storeOrg || ctx.org;
  if (order.reverse?.awb && !order.reverse.deliveredAt) {
    // The courier cancelled the old pickup: keep it in the history and book a new one.
    if (order.reverse.trackStatus === "cancelled") order.reverse = { cancelled: [...(order.reverse.cancelled || []), { awb: order.reverse.awb, courier: order.reverse.courierName, at: new Date(), byCourier: true }] };
    else throw new Error(`A reverse pickup is already booked: ${order.reverse.courierName} ${order.reverse.awb}`);
  }
  if (!["shipped", "delivered", "return_created"].includes(order.status)) throw new Error(`${order.name} is ${String(order.status).replace(/_/g, " ")}: a reverse pickup is for orders that reached the customer`);
  // Amazon self-ship orders can be collected by your own courier; Easy Ship and Flipkart returns come back through
  // the marketplace's own pickup.
  if (order.channel === "amazon" ? order.amazon?.easyShip : order.channel && order.channel !== "shopify")
    throw new Error(order.channel === "amazon" ? "Easy Ship returns are picked up by Amazon" : "Flipkart returns are picked up by Flipkart");
  const realAcc = await CourierAccount.findOne({ _id: accountId, organization: org, active: true });
  if (!realAcc) throw new Error("Choose a courier");
  // Back to where it was shipped from: the seller (their products) or you.
  const sellers = require("../sellers");
  const seller = returnTo === "own" ? null : await sellers.pickupFor(org, order, returnTo || "");
  if (seller) {
    const miss = sellers.pickupProblems(seller);
    if (miss.length) throw new Error(`${seller.name}'s address is missing ${miss.join(", ")} (Store → Sellers)`);
    if (["shiprocket", "delhivery"].includes(realAcc.carrier) && !(seller.couriers || {})[String(realAcc._id)]?.pickupLocation) await sellers.registerPickup(seller, realAcc);
  }
  const acc = sellers.withPickup(realAcc, seller);
  const Item = require("../../models/Item");
  const items = new Map((await Item.find({ _id: { $in: order.lines.map((l) => l.item).filter(Boolean) } }).lean()).map((i) => [String(i._id), i]));
  const p = await resolvePackage(order, pkg, org, items);
  if (!p) throw new Error("Its products have no package type — choose a package or enter the weight and size");
  const orgDoc = await Organization.findById(ctx.org);
  const s = shipmentFrom(order, orgDoc, p, items);
  checkShipment(s); // the customer's address: where it's picked up
  const n = (order.reverse?.cancelled || []).length;
  const rs = { ...s, from: s.consignee, reference: `${s.reference.replace(/-\d+$/, "")}-RT${n ? n + 1 : ""}`, cod: false, codAmount: 0, reverse: true, reason };

  let out;
  if (manual.awb) out = { awb: String(manual.awb).trim(), courierName: manual.courierName || acc.name, trackingUrl: acc.trackingUrl ? acc.trackingUrl.replace("{awb}", String(manual.awb).trim()) : "", refs: {} };
  else {
    const c = CARRIERS[acc.carrier];
    if (!c?.reverse) throw new Error(`${acc.name}: reverse pickups can't be booked through ${NO_API[acc.carrier] || "this courier"}'s API. Book it on the courier's portal and enter the AWB here.`);
    out = await c.reverse(acc, rs);
  }
  order.reverse = {
    account: realAcc._id,
    carrier: acc.carrier,
    courierName: out.courierName,
    awb: out.awb,
    trackingUrl: out.trackingUrl || "",
    labelUrl: out.labelUrl || "",
    refs: out.refs || {},
    reason,
    note,
    returnTo: seller ? `seller:${seller._id}` : "own",
    returnToName: seller ? seller.name : "you",
    bookedAt: new Date(),
    by,
    reference: rs.reference,
    weight: rs.weight,
    cancelled: order.reverse?.cancelled || [],
  };
  // The return: created here and in Shopify (like Mark Return Created), unless it already is.
  let warning = out.refs?.pickupError ? `Pickup not registered: ${out.refs.pickupError}` : "";
  if (order.status !== "return_created") {
    const ShopifyStore = require("../../models/ShopifyStore");
    const store = await ShopifyStore.findOne({ organization: org });
    const r = await require("./returns").markReturnCreated(ctx, order, store, [reason, note].filter(Boolean).join(" — "));
    if (r.warning) warning = [warning, r.warning].filter(Boolean).join(" · ");
  }
  order.remarks = `${order.remarks ? `${order.remarks}\n` : ""}Reverse pickup ${out.courierName} ${out.awb} booked ${new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}${reason ? ` (${reason})` : ""}`;
  order.markModified("reverse");
  await order.save();
  const sw = await awbToShopify(order);
  if (sw) warning = [warning, sw].filter(Boolean).join(" · ");
  return { reverse: order.reverse, warning };
}

// Puts the reverse AWB on the Shopify return (and the order's Return AWB metafield). Returns a warning, or "".
async function awbToShopify(order) {
  const rv = order.reverse;
  if (!rv?.awb || rv.shopifyAwb === rv.awb || (order.channel && order.channel !== "shopify")) return "";
  const ShopifyStore = require("../../models/ShopifyStore");
  const store = await ShopifyStore.findOne({ organization: order.organization });
  if (!store?.connected) return "";
  try {
    await require("./returns").returnTrackingToShopify(store, order);
    rv.shopifyAwb = rv.awb;
    rv.shopifyAwbError = "";
  } catch (e) {
    rv.shopifyAwbError = e.message;
  }
  const ShopifyOrder = require("../../models/ShopifyOrder");
  if (order.isNew) {
    order.markModified("reverse");
    await order.save();
  } else await ShopifyOrder.updateOne({ _id: order._id, "reverse.awb": rv.awb }, { $set: { "reverse.shopifyAwb": rv.shopifyAwb || "", "reverse.shopifyAwbError": rv.shopifyAwbError || "" } });
  return rv.shopifyAwbError ? `AWB not saved in Shopify: ${rv.shopifyAwbError}` : "";
}

async function cancelReverse(order, { force = false } = {}) {
  const rv = order.reverse;
  if (!rv?.awb) throw new Error("No reverse pickup to cancel");
  if (rv.deliveredAt || ["in_transit", "out_for_delivery", "delivered"].includes(rv.trackStatus)) throw new Error("The courier has already picked it up");
  const acc = rv.account ? await CourierAccount.findById(rv.account) : null;
  let note = "";
  if (acc && rv.trackStatus !== "cancelled") {
    try {
      await CARRIERS[acc.carrier].cancel(acc, rv);
    } catch (e) {
      if (!force) {
        const err = new Error(`${acc.name} didn't cancel ${rv.awb}: ${e.message}`);
        err.courierRefused = true;
        throw err;
      }
      note = ` — not cancelled with ${rv.courierName} (${e.message.slice(0, 100)}), cancel it there`;
    }
  }
  const ShopifyOrder = require("../../models/ShopifyOrder");
  const next = { cancelled: [...(rv.cancelled || []), { awb: rv.awb, courier: rv.courierName, at: new Date() }] };
  const remarks = `${order.remarks ? `${order.remarks}\n` : ""}Reverse pickup ${rv.courierName} ${rv.awb} cancelled ${new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}${note}`;
  // Written directly (not order.save): a tracking run holding an older copy of the order can't bring it back.
  await ShopifyOrder.updateOne({ _id: order._id }, { $set: { reverse: next, remarks } });
  const check = await ShopifyOrder.findById(order._id, { "reverse.awb": 1 }).lean();
  if (check?.reverse?.awb === rv.awb) throw new Error("The cancellation didn't save — try again");
  order.reverse = next;
  order.remarks = remarks;
  return { note };
}

async function trackReverse(order) {
  const rv = order.reverse;
  if (!rv?.awb || !rv.account || rv.deliveredAt) return null;
  if (rv.shopifyAwb !== rv.awb) await awbToShopify(order); // booked before this was added, or it failed then
  const acc = await CourierAccount.findById(rv.account);
  if (!acc || acc.carrier === "custom") return null;
  const t = await CARRIERS[acc.carrier].track(acc, rv);
  // The courier cancelled the pickup (e.g. "PICKUP CANCELLED BY CALL", or told to return it before any pickup scan):
  // marked cancelled so a new one can be booked.
  const picked = ["in_transit", "out_for_delivery", "delivered"].includes(t.status) || (t.events || []).some((e) => /picked up|pickup (done|completed)|in transit/i.test(String(e.status || "")));
  if (!picked && (/cancel/i.test(String(t.text || "")) || /instructed to rto/i.test(String(t.text || "")))) t.status = "cancelled";
  const set = { "reverse.trackStatus": t.status, "reverse.trackText": t.text || "", "reverse.trackedAt": new Date() };
  if (t.events?.length) set["reverse.events"] = t.events.filter((e) => e.at && !isNaN(e.at)).slice(0, 50);
  if (t.status === "delivered") set["reverse.deliveredAt"] = new Date(); // back with you / the seller: close the return
  // Only onto the same pickup: if it was cancelled meanwhile, nothing is written back.
  const ShopifyOrder = require("../../models/ShopifyOrder");
  await ShopifyOrder.updateOne({ _id: order._id, "reverse.awb": rv.awb }, { $set: set });
  Object.assign(rv, { trackStatus: set["reverse.trackStatus"], trackText: set["reverse.trackText"], trackedAt: set["reverse.trackedAt"], ...(set["reverse.events"] ? { events: set["reverse.events"] } : {}), ...(set["reverse.deliveredAt"] ? { deliveredAt: set["reverse.deliveredAt"] } : {}) });
  return t;
}

// Every couple of hours with the other tracking: reverse pickups on the way.
async function trackAllReverse() {
  const ShopifyOrder = require("../../models/ShopifyOrder");
  const since = new Date(Date.now() - 45 * 86400000);
  const list = await ShopifyOrder.find({ status: "return_created", "reverse.awb": { $exists: true }, "reverse.bookedAt": { $gte: since } }).limit(1000);
  for (const x of list) {
    const o = await ShopifyOrder.findById(x._id); // fresh: it may have been cancelled since the list was read
    if (o?.reverse?.awb && !o.reverse.deliveredAt && o.reverse.trackStatus !== "cancelled") await trackReverse(o).catch(() => {});
  }
}

// Charges for a reverse pickup with each courier: from the customer's pincode to where it goes back (you, or
// the seller). Shiprocket quotes its return rates; the others quote that lane (their reverse charge may differ).
async function quoteReverse(ctx, order, { pkg = {}, returnTo = "" } = {}) {
  const org = ctx.storeOrg || ctx.org;
  const sellers = require("../sellers");
  const { quoteAccount, sortQuotes } = require("../couriers/rates");
  const accs = await CourierAccount.find({ organization: org, active: true });
  const seller = returnTo === "own" ? null : await sellers.pickupFor(org, order, returnTo || "");
  const Item = require("../../models/Item");
  const items = new Map((await Item.find({ _id: { $in: order.lines.map((l) => l.item).filter(Boolean) } }).lean()).map((i) => [String(i._id), i]));
  const p = await resolvePackage(order, pkg, org, items);
  if (!p) return { rows: [], note: "Its products have no package type — enter the weight and size to see charges" };
  const orgDoc = await Organization.findById(ctx.org);
  const s = shipmentFrom(order, orgDoc, p, items);
  const cust = s.consignee || {};
  const rows = await Promise.all(
    accs.map(async (real) => {
      const acc = sellers.withPickup(real, seller);
      const back = acc.pickup || {};
      // The lane reversed: picked up at the customer, delivered to the return address.
      const lane = new Proxy(acc, { get: (t, k) => (k === "pickup" ? { ...back, pincode: cust.pincode, city: cust.city, state: cust.stateName || cust.state } : Reflect.get(t, k, t)) });
      const rs = { ...s, cod: false, codAmount: 0, reverse: true, consignee: { ...cust, pincode: back.pincode || "", city: back.city || "", stateName: back.state || "" } };
      const r = /^\d{6}$/.test(String(back.pincode || "")) ? await quoteAccount(lane, rs) : { account: String(real._id), name: real.name, carrier: real.carrier, test: !!real.test, isDefault: !!real.isDefault, serviceable: false, charge: null, note: `Add the pickup address (with PIN code) to ${real.name} in Store settings → Couriers — returns go back there` };
      r.api = !!CARRIERS[real.carrier]?.reverse && !["custom", "shiprocket_cargo", "bigship", "gativia", "shipway"].includes(real.carrier);
      r.returnRate = real.carrier === "shiprocket";
      return r;
    }),
  );
  return { rows: sortQuotes(rows), weight: s.weight, to: seller ? seller.name : "you" };
}

// The reverse pickup's label: the courier's own when it gives one, otherwise OrdexaGo's 4x6 return label.
async function reverseLabel(ctx, order) {
  const rv = order.reverse;
  if (!rv?.awb) throw new Error("No reverse pickup is booked on this order");
  const org = ctx.storeOrg || ctx.org;
  const acc = rv.account ? await CourierAccount.findById(rv.account) : null;
  if (rv.labelUrl) return { url: rv.labelUrl };
  const c = acc && CARRIERS[acc.carrier];
  if (c?.label && !["velocity", "custom", "bigship", "shiprocket_cargo", "gativia", "shipway"].includes(acc.carrier)) {
    try {
      const l = await c.label(acc, { ...rv, reverse: true });
      if (l?.url || l?.pdf) return l;
    } catch {
      /* fall back to OrdexaGo's label */
    }
  }
  const sellers = require("../sellers");
  const seller = rv.returnTo && rv.returnTo !== "own" ? await sellers.pickupFor(org, order, rv.returnTo).catch(() => null) : null;
  const back = acc ? sellers.withPickup(acc, seller).pickup || {} : seller?.pickup || {};
  const orgDoc = await Organization.findById(ctx.org).lean();
  const pdf = await require("../couriers/label").reverseLabelPdf(order, orgDoc, { ...back, name: back.name || (seller ? seller.name : orgDoc.name) });
  return { pdf };
}

module.exports = { REASONS, reverseLabel, quoteReverse, bookReverse, cancelReverse, trackReverse, trackAllReverse };
