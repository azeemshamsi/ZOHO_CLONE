// Book, track and cancel shipments for Shopify orders; optionally mark them fulfilled in Shopify.
const ShopifyOrder = require("../../models/ShopifyOrder");
const ShopifyStore = require("../../models/ShopifyStore");
const CourierAccount = require("../../models/CourierAccount");
const Organization = require("../../models/Organization");
const { CARRIERS, shipmentFrom, checkShipment, codOf } = require("../couriers");
const { gql } = require("./client");
const { resolvePackage } = require("./package");
const { quoteAccount } = require("../couriers/rates");

const STATUS_FROM_TRACK = {
  delivered: "delivered",
  rto: "rto",
  in_transit: "shipped",
  out_for_delivery: "shipped",
};

/* ---------------- COD / prepaid accounts ---------------- */
// Does this account take this kind of order? options.codEnabled === false: prepaid only; options.codOnly: COD only.
const takesPayment = (acc, cod) =>
  cod ? acc.options?.codEnabled !== false : !acc.options?.codOnly;
const isCodOrder = (order) => codOf(order) > 0;
// The account to book with: the one chosen if it takes this order's payment type, else the same courier's account
// that does (e.g. chose "Blue Dart Prepaid" for a COD order → "Blue Dart COD").
async function accountForPayment(acc, order) {
  const cod = isCodOrder(order);
  if (takesPayment(acc, cod)) return acc;
  const other = (
    await CourierAccount.find({
      organization: acc.organization,
      carrier: acc.carrier,
      active: true,
    })
  ).find((a) => String(a._id) !== String(acc._id) && takesPayment(a, cod));
  if (other) return other;
  throw new Error(
    `${acc.name} is for ${cod ? "prepaid" : "COD"} orders only, and there's no ${acc.carrier === "bluedart" ? "Blue Dart" : acc.name} account for ${cod ? "COD" : "prepaid"} orders — add one in Settings → Couriers, or choose another courier`,
  );
}

/* ---------------- what's left to ship ---------------- */

// Units not yet fulfilled in Shopify, read live (a seller may have shipped their products themselves): lineId → n.
// null when it can't be known (not a Shopify order, no store) — then everything counts.
async function unfulfilledMap(store, order) {
  if (
    !store?.connected ||
    (order.channel && order.channel !== "shopify") ||
    !String(order.shopifyId || "").startsWith("gid://shopify/Order/")
  )
    return null;
  try {
    const d = await gql(
      store,
      `query($id: ID!) { order(id: $id) { lineItems(first: 100) { nodes { id unfulfilledQuantity } } } }`,
      { id: order.shopifyId },
    );
    const nodes = d.order?.lineItems?.nodes;
    return nodes
      ? new Map(nodes.map((n) => [n.id, n.unfulfilledQuantity]))
      : null;
  } catch {
    return null;
  }
}
// Stored per line by the sync when the live answer isn't asked for.
const storedUnfulfilled = (order) =>
  (order.lines || []).some((l) => l.unfulfilled != null)
    ? new Map(order.lines.map((l) => [l.lineId, l.unfulfilled ?? l.quantity]))
    : null;

// Units still free to book per line: Shopify's unfulfilled count (when known) and, on an order booked in parts,
// less what OrdexaGo's own shipments already carry. null = everything.
function availOf(order, unf) {
  if (!order.partBooked) return unf;
  const booked = new Map();
  for (const sh of [order.shipment, ...(order.extraShipments || [])].filter((x) => x?.awb))
    for (const l of sh.lines || [])
      booked.set(String(l.lineId), (booked.get(String(l.lineId)) || 0) + (Number(l.quantity) || 0) / (Number(l.of) || 1));
  const out = new Map();
  for (const l of order.lines || []) {
    const id = String(l.lineId);
    const fromShopify = unf && unf.has(l.lineId) ? unf.get(l.lineId) : l.quantity;
    out.set(l.lineId, Math.max(0, Math.min(fromShopify, Math.round((l.quantity - (booked.get(id) || 0)) * 1e6) / 1e6)));
  }
  return out;
}

// The lines still to ship: [{ line, quantity }] and the units already fulfilled elsewhere.
function remaining(order, unf) {
  const live = (order.lines || []).filter((l) => l.quantity > 0);
  const rows = live.map((l) => ({
    line: l,
    quantity:
      unf && unf.has(l.lineId)
        ? Math.max(0, Math.min(l.quantity, unf.get(l.lineId)))
        : l.quantity,
  }));
  return {
    rows: rows.filter((r) => r.quantity > 0),
    done: rows
      .filter((r) => r.quantity < r.line.quantity)
      .map((r) => ({
        lineId: r.line.lineId,
        title: r.line.variantTitle
          ? `${r.line.title} - ${r.line.variantTitle}`
          : r.line.title,
        sku: r.line.sku || "",
        quantity: r.line.quantity - r.quantity,
      })),
  };
}

// COD for only part of the order: the COD in proportion to the value still to ship (the rest went with the other shipment).
function codShare(order, rows) {
  const full = (order.lines || [])
    .filter((l) => l.quantity > 0)
    .reduce((t, l) => t + (l.total || 0), 0);
  const part = rows.reduce(
    (t, r) =>
      t + (r.line.quantity ? (r.line.total / r.line.quantity) * r.quantity : 0),
    0,
  );
  const cod = codOf(order);
  return full > 0 ? Math.round(((cod * part) / full) * 100) / 100 : cod;
}

// The order as it's left to ship: only the units not yet fulfilled (the whole order when nothing went yet).
function shippableView(order, unf) {
  const left = remaining(order, unf);
  if (!left.done.length) return order;
  return boxOrder(
    order,
    {
      lines: left.rows.map((r) => ({
        lineId: String(r.line.lineId),
        quantity: r.quantity,
        unit: r.line.quantity ? r.line.total / r.line.quantity : 0,
      })),
    },
    codShare(order, left.rows),
  );
}

// Save a booking. The order may have been changed meanwhile (the 15-minute sync saved it), which makes a normal
// save fail on its version — after the courier already made the AWBs. Then write just these fields directly, so a
// booked shipment is never lost.
async function saveBooking(order, paths) {
  try {
    await order.save();
  } catch (e) {
    if (!(
      e.name === "VersionError" || /No matching document/i.test(e.message || "")
    ))
      throw e;
    const plain = (v) =>
      v && typeof v.toObject === "function"
        ? v.toObject()
        : Array.isArray(v)
          ? v.map(plain)
          : v;
    const $set = {};
    const $unset = {};
    for (const p of paths) {
      const v = order.get(p);
      if (v === undefined) $unset[p] = 1;
      else $set[p] = plain(v);
    }
    await ShopifyOrder.updateOne(
      { _id: order._id },
      {
        ...(Object.keys($set).length ? { $set } : {}),
        ...(Object.keys($unset).length ? { $unset } : {}),
        $inc: { __v: 1 }, // a sync holding the old copy then fails instead of writing over the booking
      },
    );
  }
}

/* ---------------- several boxes ---------------- */

// Validate a box split → [{ lines: [{ lineId, title, sku, quantity, unit }], pkg }] or null for one box of everything.
function splitBoxes(order, boxes, avail = null, { leaveRest = false } = {}) {
  if (!Array.isArray(boxes) || !boxes.length) return null;
  const live = (order.lines || [])
    .filter((l) => l.quantity > 0)
    .map((l) =>
      avail && avail.has(l.lineId)
        ? {
            ...(l.toObject ? l.toObject() : l),
            quantity: Math.max(0, Math.min(l.quantity, avail.get(l.lineId))),
            total: l.quantity
              ? (l.total / l.quantity) *
                Math.max(0, Math.min(l.quantity, avail.get(l.lineId)))
              : 0,
          }
        : l,
    )
    .filter((l) => l.quantity > 0);
  const partial =
    avail &&
    (order.lines || []).some(
      (l) =>
        l.quantity > 0 &&
        avail.has(l.lineId) &&
        avail.get(l.lineId) < l.quantity,
    );
  const byId = new Map(live.map((l) => [String(l.lineId), l]));
  const used = new Map();
  const out = boxes
    .map((b) => ({
      pkg: b.pkg || {},
      lines: (b.lines || [])
        .filter((x) => Number(x.quantity) > 0)
        .map((x) => {
          const l = byId.get(String(x.lineId));
          if (!l) {
            const was = (order.lines || []).find(
              (o) => String(o.lineId) === String(x.lineId) && o.quantity > 0,
            );
            throw new Error(
              was
                ? `${was.title} is already fulfilled in Shopify — leave it out of the boxes`
                : "A box has a product that isn't on this order",
            );
          }
          // One unit packed in several boxes: each box holds part `part` of `of` (counts as 1/of of a unit).
          const of = Number(x.of) > 1 ? Number(x.of) : 1;
          const part =
            of > 1 ? Math.min(of, Math.max(1, Number(x.part) || 1)) : 1;
          if (of > 1 && Number(x.quantity) !== 1)
            throw new Error(
              "A product split over several boxes is one unit per part",
            );
          used.set(
            String(x.lineId),
            (used.get(String(x.lineId)) || 0) + Number(x.quantity) / of,
          );
          const title = l.variantTitle
            ? `${l.title} - ${l.variantTitle}`
            : l.title;
          return {
            lineId: String(l.lineId),
            title: of > 1 ? `${title} (part ${part} of ${of})` : title,
            sku: l.sku || "",
            quantity: Number(x.quantity),
            unit: l.quantity ? l.total / l.quantity : 0,
            ...(of > 1 ? { part, of } : {}),
          };
        }),
    }))
    .filter((b) => b.lines.length);
  for (const l of live) {
    const n = used.get(String(l.lineId)) || 0;
    // Booking only some products now (the rest later, maybe with another courier): none may be over.
    if (leaveRest ? n > l.quantity + 1e-6 : Math.abs(n - l.quantity) > 1e-6)
      throw new Error(
        leaveRest
          ? `${l.title}: ${Math.round(n * 100) / 100} put in boxes but only ${l.quantity} left to ship`
          : `${l.title}: ${Math.round(n * 100) / 100} of ${l.quantity} put in boxes — every unit (or every part of a unit packed in several boxes) must be in exactly one box`,
      );
  }
  if (leaveRest && !out.length) throw new Error("Put at least one product in a box to book now");
  // A box holding part of a split item: its package type would be the whole item's, so its size must be entered.
  out.forEach((b, i) => {
    const pk = b.pkg || {};
    if (
      b.lines.some((l) => l.of > 1) &&
      !["weight", "length", "breadth", "height"].every((k) => Number(pk[k]) > 0)
    )
      throw new Error(
        `Box ${i + 1} holds part of an item packed in several boxes — enter its weight and size`,
      );
  });
  if (out.length === 1 && !partial && !leaveRest) return null; // everything in one box: the usual booking
  if (out.length > 20) throw new Error("Up to 20 boxes per order");
  return out;
}

// The order as one box sees it: only its products, its value and its share of the COD.
function boxOrder(order, box, cod) {
  const o =
    typeof order.toObject === "function" ? order.toObject() : { ...order };
  const lines = box.lines.map((b) => {
    const l = (o.lines || []).find((x) => String(x.lineId) === b.lineId) || {};
    return {
      ...l,
      quantity: b.quantity,
      total: Math.round(((b.unit * b.quantity) / (b.of || 1)) * 100) / 100,
    };
  });
  const total =
    Math.round(lines.reduce((t, l) => t + (l.total || 0), 0) * 100) / 100;
  return {
    ...o,
    lines,
    total,
    codAmount: cod,
    outstanding: cod,
    paymentMode: cod > 0 ? (cod < total ? "partial" : "cod") : "prepaid",
    prepaidAmount: Math.max(0, total - cod),
  };
}

async function bookBoxes({
  ctx,
  order,
  acc,
  seller,
  store,
  org,
  items,
  boxes,
  manual,
  skipCheck,
  cod = null,
  rest = false, // the order already has shipments (booked in parts): add to them
  restLeft = false, // units stay unbooked after this booking
}) {
  const n = boxes.length;
  // COD shared by value; the last box takes the paise left over.
  const codTotal = cod ?? codOf(order);
  const values = boxes.map((b) =>
    b.lines.reduce((t, l) => t + (l.unit * l.quantity) / (l.of || 1), 0),
  );
  const sumV = values.reduce((t, v) => t + v, 0) || 1;
  let left = codTotal;
  const cods = values.map((v, i) => {
    if (i === n - 1) return Math.round(left * 100) / 100;
    const c = Math.round(((codTotal * v) / sumV) * 100) / 100;
    left -= c;
    return c;
  });
  const base = shipmentFrom(order, org, { weight: 1 }, items).reference;
  if (CARRIERS[acc.carrier]?.multiPackage)
    return bookOneDocket({ ctx, order, acc, seller, store, org, items, boxes, manual, skipCheck, codTotal, base, rest, restLeft });
  const prior = rest ? allShipments(order) : [];
  const offset = rest ? (order.boxes || []).length || prior.length : 0;
  const booked = [];
  const problems = [];
  for (let i = 0; i < n; i++) {
    const b = boxes[i];
    const view = boxOrder(order, b, cods[i]);
    try {
      const p = await resolvePackage(
        view,
        b.pkg,
        ctx.storeOrg || ctx.org,
        items,
      );
      if (!p)
        throw new Error(
          "no package type for its products — enter its weight and size",
        );
      const s = shipmentFrom(view, org, p, items);
      s.reference = offset + i === 0 ? base : `${base}-B${offset + i + 1}`;
      if (acc.carrier !== "custom") checkShipment(s);
      if (s.cod && acc.options?.codEnabled === false)
        throw new Error(`${acc.name} isn't set up for COD`);
      const q = await quoteAccount(acc, s);
      if (q.serviceable === false && !skipCheck)
        throw new Error(`not serviceable: ${q.note || s.consignee.pincode}`);
      const out = await CARRIERS[acc.carrier].book(
        acc,
        s,
        manual.awbs?.[i] ? { ...manual, awb: manual.awbs[i] } : manual,
      );
      const sh = {
        account: acc._id,
        carrier: acc.carrier,
        courierName: out.courierName,
        awb: out.awb,
        labelUrl: out.labelUrl || "",
        trackingUrl:
          out.trackingUrl ||
          (acc.trackingUrl ? acc.trackingUrl.replace("{awb}", out.awb) : ""),
        refs: out.refs || {},
        weight: s.weight,
        length: s.length,
        breadth: s.breadth,
        height: s.height,
        packageName: p.packageName || "",
        charge: q.charge ?? undefined,
        chargeSource: q.charge != null ? q.source : "",
        codAmount: s.cod ? s.codAmount : 0,
        bookedAt: new Date(),
        trackStatus: "pending",
        events: [],
        box: offset + i + 1,
        of: offset + n,
        lines: b.lines.map(({ lineId, title, sku, quantity, part, of }) => ({
          lineId,
          title,
          sku,
          quantity,
          ...(of ? { part, of } : {}),
        })),
        ...(seller
          ? {
              seller: seller._id,
              pickup: {
                ...acc.pickup,
                seller: String(seller._id),
                sellerName: seller.name,
              },
            }
          : {}),
      };
      if (out.labelPdf) sh.labelPdf = out.labelPdf;
      if (
        store?.fulfillInShopify &&
        (!order.channel || order.channel === "shopify")
      ) {
        try {
          // A unit packed in several boxes is fulfilled once, with the box holding its part 1.
          const fl = sh.lines.filter((l) => !(l.part > 1));
          sh.shopifyFulfilled = fl.length
            ? await fulfillInShopify(store, order, sh, fl)
            : false;
        } catch (e) {
          problems.push(
            `Box ${i + 1}: booked, but not marked fulfilled in Shopify (${e.message})`,
          );
        }
      }
      if (out.refs?.pickupError)
        problems.push(
          `Box ${i + 1}: pickup not registered (${out.refs.pickupError})`,
        );
      booked.push(sh);
    } catch (e) {
      problems.push(`Box ${i + 1} not booked: ${e.message}`);
      if (i === 0) break; // nothing booked yet: stop here
    }
  }
  if (!booked.length) throw new Error(problems.join(" · "));
  const all = [...prior, ...booked];
  order.shipment = all[0];
  order.extraShipments = all.length > 1 ? all.slice(1) : undefined;
  order.partBooked = restLeft || undefined;
  order.boxes = [...(rest ? order.boxes || [] : []), ...boxes.map((b, i) => ({
    box: offset + i + 1,
    lines: b.lines.map(({ lineId, title, sku, quantity, part, of }) => ({
      lineId,
      title,
      sku,
      quantity,
      ...(of ? { part, of } : {}),
    })),
    booked: booked.some((x) => x.box === offset + i + 1),
  }))];
  order.status = "ready_to_ship";
  order.statusChangedAt = new Date();
  order.markModified("shipment");
  order.markModified("extraShipments");
  order.markModified("boxes");
  await saveBooking(order, [
    "shipment",
    "extraShipments",
    "boxes",
    "status",
    "statusChangedAt",
    "partBooked",
  ]);
  return {
    awb: booked.map((x) => x.awb).join(", "),
    courierName: booked[0].courierName,
    boxes: booked.length,
    of: n,
    charge: booked.reduce((t, x) => t + (x.charge || 0), 0) || null,
    restLeft,
    warning: problems.join(" · "),
  };
}

// Carriers that take several packages on one docket (Shiprocket Cargo): every box in one booking.
// A courier charge typed at booking (manual AWBs, self-booked couriers) wins over the rate card / API quote.
const typedCharge = (manual) => (manual && manual.charge !== undefined && manual.charge !== null && manual.charge !== "" && Number.isFinite(Number(manual.charge)) ? Number(manual.charge) : null);
async function bookOneDocket({ ctx, order, acc, seller, store, org, items, boxes, manual, skipCheck, codTotal, base, rest = false, restLeft = false }) {
  const merged = new Map();
  for (const b of boxes)
    for (const l of b.lines) {
      const m = merged.get(l.lineId) || { lineId: l.lineId, title: l.title, sku: l.sku, unit: l.unit, quantity: 0 };
      m.quantity += l.quantity / (l.of || 1);
      merged.set(l.lineId, m);
    }
  const lines = [...merged.values()].map((l) => ({ ...l, quantity: Math.round(l.quantity * 1e6) / 1e6 }));
  const view = boxOrder(order, { lines }, codTotal);
  const pkgs = [];
  for (let i = 0; i < boxes.length; i++) {
    const p = await resolvePackage(boxOrder(order, boxes[i], 0), boxes[i].pkg, ctx.storeOrg || ctx.org, items);
    if (!p) throw new Error(`Box ${i + 1}: no package type for its products — enter its weight and size`);
    pkgs.push(p);
  }
  const weight = Math.round(pkgs.reduce((t, p) => t + (Number(p.weight) || 0), 0) * 1000) / 1000;
  const big = [...pkgs].sort((a, b) => b.weight - a.weight)[0];
  const s = shipmentFrom(view, org, { ...big, weight }, items);
  s.packages = pkgs.map((p) => ({ weight: p.weight, length: p.length, breadth: p.breadth, height: p.height }));
  s.reference = base;
  checkShipment(s);
  if (s.cod && acc.options?.codEnabled === false) throw new Error(`${acc.name} isn't set up for COD`);
  const q = await quoteAccount(acc, s);
  if (q.serviceable === false && !skipCheck) throw new Error(`Not serviceable: ${q.note || s.consignee.pincode}`);
  const opt = manual.courierId && (q.options || []).find((o) => o.courierId === String(manual.courierId));
  const typed = typedCharge(manual);
  const charge = typed ?? (opt ? opt.charge : q.charge);
  const out = await CARRIERS[acc.carrier].book(acc, s, manual);
  const sh = {
    account: acc._id,
    carrier: acc.carrier,
    courierName: out.courierName,
    awb: out.awb,
    labelUrl: out.labelUrl || "",
    trackingUrl: out.trackingUrl || "",
    refs: { ...(out.refs || {}), packages: boxes.length },
    weight: s.weight,
    length: s.length,
    breadth: s.breadth,
    height: s.height,
    packageName: `${boxes.length} boxes`,
    charge: charge ?? undefined,
    chargeSource: charge != null ? (typed != null ? "manual" : opt ? "api" : q.source) : "",
    codAmount: s.cod ? s.codAmount : 0,
    bookedAt: new Date(),
    trackStatus: "pending",
    events: [],
    lines: lines.map(({ lineId, title, sku, quantity }) => ({ lineId, title, sku, quantity })),
    ...(seller ? { seller: seller._id, pickup: { ...acc.pickup, seller: String(seller._id), sellerName: seller.name } } : {}),
  };
  let warning = "";
  if (store?.fulfillInShopify && (!order.channel || order.channel === "shopify")) {
    try {
      sh.shopifyFulfilled = await fulfillInShopify(store, order, sh, sh.lines);
    } catch (e) {
      warning = `Booked, but not marked fulfilled in Shopify (${e.message})`;
    }
  }
  if (out.refs?.awbPending)
    warning = [warning, "Shiprocket Cargo booked it; the docket number comes in a minute or two (Refresh tracking)"].filter(Boolean).join(" · ");
  const prior = rest ? allShipments(order) : [];
  const offset = rest ? (order.boxes || []).length || prior.length : 0;
  if (offset) Object.assign(sh, { box: offset + 1, of: offset + 1 });
  const all = [...prior, sh];
  order.shipment = all[0];
  order.extraShipments = all.length > 1 ? all.slice(1) : undefined;
  order.partBooked = restLeft || undefined;
  order.boxes = [
    ...(rest ? order.boxes || [] : []),
    ...boxes.map((b, i) => ({
      box: offset + i + 1,
      lines: b.lines.map(({ lineId, title, sku, quantity, part, of }) => ({ lineId, title, sku, quantity, ...(of ? { part, of } : {}) })),
      booked: true,
    })),
  ];
  order.status = "ready_to_ship";
  order.statusChangedAt = new Date();
  order.markModified("shipment");
  order.markModified("extraShipments");
  order.markModified("boxes");
  await saveBooking(order, ["shipment", "extraShipments", "boxes", "status", "statusChangedAt", "partBooked"]);
  return { awb: out.awb, courierName: out.courierName, boxes: boxes.length, of: boxes.length, charge: charge ?? null, restLeft, warning };
}

// One label view per box of a several-box (or partly shipped) order: only that box's products and COD.
// Box 1 booked before its lines/COD were kept: its products are the ones not in the other boxes, its COD the rest.
function boxViews(order) {
  const o = typeof order.toObject === "function" ? order.toObject() : order;
  const ships = allShipments(o);
  if (!(o.extraShipments || []).length && !(o.shipment?.lines || []).length)
    return null;
  const unitOf = (lineId) => {
    const l = (o.lines || []).find((x) => String(x.lineId) === String(lineId));
    return l?.quantity ? l.total / l.quantity : 0;
  };
  const extras = o.extraShipments || [];
  const of = ships.length;
  return ships.map((x, i) => {
    let lines = x.lines || [];
    let cod = x.codAmount;
    if (i === 0 && !lines.length) {
      const inOthers = new Map();
      for (const e of extras)
        for (const l of e.lines || [])
          inOthers.set(
            String(l.lineId),
            (inOthers.get(String(l.lineId)) || 0) + l.quantity / (l.of || 1),
          );
      lines = (o.lines || [])
        .filter((l) => l.quantity > 0)
        .map((l) => ({
          lineId: String(l.lineId),
          title: l.title,
          sku: l.sku,
          quantity: Math.round(
            l.quantity - (inOthers.get(String(l.lineId)) || 0),
          ),
        }))
        .filter((l) => l.quantity > 0);
    }
    if (i === 0 && cod == null)
      cod = Math.max(
        0,
        Math.round(
          (codOf(o) - extras.reduce((t, e) => t + (e.codAmount || 0), 0)) * 100,
        ) / 100,
      );
    const n = x.of || of;
    return {
      ...boxOrder(
        o,
        { lines: lines.map((l) => ({ ...l, unit: unitOf(l.lineId) })) },
        cod || 0,
      ),
      shipment: x,
      name: n > 1 ? `${o.name} box ${x.box || i + 1}/${n}` : o.name,
    };
  });
}

// Every shipment of an order: box 1 (`shipment`) and the other boxes.
const allShipments = (order) =>
  [order.shipment, ...(order.extraShipments || [])].filter((x) => x?.awb);

// Shopify takes only a full web address as the tracking link (GatiVia gives a relative one): anything else is left
// out, and Shopify shows the courier and AWB without a link.
const trackLink = (sh) => (/^https?:\/\/[^/\s]+/i.test(String(sh?.trackingUrl || "")) ? { url: String(sh.trackingUrl) } : {});

async function fulfillInShopify(store, order, sh, lines = null) {
  // Marketplace / manual orders (Urban Ladder, Pepperfry…) aren't Shopify orders: nothing to fulfil there.
  if (!/^gid:\/\/shopify\/Order\//.test(String(order.shopifyId || ""))) return false;
  if (lines?.length) return fulfillLines(store, order, sh, lines);
  const data = await gql(
    store,
    `query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 10) { nodes { id status } } } }`,
    { id: order.shopifyId },
  );
  const open = (data.order?.fulfillmentOrders?.nodes || []).filter((f) =>
    ["OPEN", "IN_PROGRESS", "SCHEDULED"].includes(f.status),
  );
  if (!open.length) return order.reshipAt ? retrackInShopify(store, order, sh) : false;
  const res = await gql(
    store,
    `mutation($f: FulfillmentInput!) { fulfillmentCreate(fulfillment: $f) { fulfillment { id status } userErrors { field message } } }`,
    {
      f: {
        lineItemsByFulfillmentOrder: open.map((f) => ({
          fulfillmentOrderId: f.id,
        })),
        notifyCustomer: store.notifyCustomer !== false,
        trackingInfo: {
          company: sh.courierName,
          number: sh.awb,
          ...trackLink(sh),
        },
      },
    },
  );
  const errs = res.fulfillmentCreate?.userErrors || [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
  return true;
}

// Shipped again after an RTO: Shopify's order is already fulfilled, so its latest fulfilment gets the new courier
// and AWB (the customer is told, as with a new shipment).
async function retrackInShopify(store, order, sh) {
  const d = await gql(store, `query($id: ID!) { order(id: $id) { fulfillments(first: 20) { id status createdAt } } }`, { id: order.shopifyId });
  const f = (d.order?.fulfillments || []).filter((x) => x.status !== "CANCELLED").sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))[0];
  if (!f) return false;
  const r = await gql(
    store,
    `mutation($id: ID!, $t: FulfillmentTrackingInput!, $n: Boolean) { fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $t, notifyCustomer: $n) { fulfillment { id } userErrors { message } } }`,
    { id: f.id, t: { company: sh.courierName, number: sh.awb, ...trackLink(sh) }, n: store.notifyCustomer !== false },
  );
  const errs = r.fulfillmentTrackingInfoUpdate?.userErrors || [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
  return true;
}

// Correct the courier name / tracking number of a shipment (owner, 25 Dec 2026): OrdexaGo and the order's
// fulfilment in Shopify, without telling the customer again (a small fix shouldn't look like a new shipment).
// The tracking link follows the new number when it contained the old one.
const newLink = (url, oldAwb, awb) => (url && oldAwb && String(url).includes(oldAwb) ? String(url).split(oldAwb).join(awb) : url || "");
async function editTracking(order, { courierName, awb }) {
  const sh = order.shipment || {};
  const oldAwb = sh.awb || "";
  awb = String(awb || "").trim();
  courierName = String(courierName ?? sh.courierName ?? "").trim();
  if (!awb) throw new Error("Enter the tracking number");
  if (awb === oldAwb && courierName === (sh.courierName || "")) return { changed: false };
  const next = { ...(sh.toObject?.() || sh), awb, courierName, trackingUrl: newLink(sh.trackingUrl, oldAwb, awb) };
  let shopify = "";
  if (/^gid:\/\/shopify\/Order\//.test(order.shopifyId || "")) {
    const store = await require("../../models/ShopifyStore").findOne({ organization: order.organization });
    if (store) {
      try {
        const d = await gql(store, `query($id: ID!) { order(id: $id) { fulfillments(first: 20) { id status createdAt trackingInfo { number } } } }`, { id: order.shopifyId });
        const live = (d.order?.fulfillments || []).filter((x) => x.status !== "CANCELLED").sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
        const f = live.find((x) => (x.trackingInfo || []).some((t) => t.number === oldAwb || t.number === awb)) || live[0];
        if (!f) shopify = "not fulfilled in Shopify";
        else {
          const r = await gql(
            store,
            `mutation($id: ID!, $t: FulfillmentTrackingInput!, $n: Boolean) { fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $t, notifyCustomer: $n) { fulfillment { id } userErrors { message } } }`,
            { id: f.id, t: { company: courierName, number: awb, ...trackLink(next) }, n: false },
          );
          const errs = r.fulfillmentTrackingInfoUpdate?.userErrors || [];
          shopify = errs.length ? `Shopify not updated: ${errs.map((e) => e.message).join("; ")}` : "updated in Shopify (customer not notified)";
        }
      } catch (e) {
        shopify = `Shopify not updated: ${e.message}`;
      }
    }
  }
  order.shipment = next;
  const when = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
  order.remarks = [order.remarks, `${when}: tracking changed ${sh.courierName || ""} ${oldAwb} → ${courierName} ${awb}`.replace(/\s+/g, " ")].filter(Boolean).join("\n");
  await order.save();
  require("./orderIndex").forget?.(order.organization);
  return { changed: true, shopify };
}

// Fulfil only some products (one box): their quantities, from whichever fulfilment orders still hold them.
async function fulfillLines(store, order, sh, lines) {
  const data = await gql(
    store,
    `query($id: ID!) { order(id: $id) { fulfillmentOrders(first: 10) { nodes { id status lineItems(first: 50) { nodes { id remainingQuantity lineItem { id } } } } } } }`,
    { id: order.shopifyId },
  );
  const open = (data.order?.fulfillmentOrders?.nodes || []).filter((f) =>
    ["OPEN", "IN_PROGRESS", "SCHEDULED"].includes(f.status),
  );
  const byFo = new Map();
  for (const l of lines) {
    let need = l.quantity;
    for (const fo of open)
      for (const li of fo.lineItems?.nodes || []) {
        if (
          need <= 0 ||
          li.lineItem?.id !== l.lineId ||
          li.remainingQuantity <= 0
        )
          continue;
        const q = Math.min(need, li.remainingQuantity);
        li.remainingQuantity -= q;
        need -= q;
        if (!byFo.has(fo.id)) byFo.set(fo.id, []);
        byFo.get(fo.id).push({ id: li.id, quantity: q });
      }
  }
  if (!byFo.size) return false;
  const res = await gql(
    store,
    `mutation($f: FulfillmentInput!) { fulfillmentCreate(fulfillment: $f) { fulfillment { id status } userErrors { field message } } }`,
    {
      f: {
        lineItemsByFulfillmentOrder: [...byFo].map(
          ([fulfillmentOrderId, fulfillmentOrderLineItems]) => ({
            fulfillmentOrderId,
            fulfillmentOrderLineItems,
          }),
        ),
        notifyCustomer: store.notifyCustomer !== false,
        trackingInfo: {
          company: sh.courierName,
          number: sh.awb,
          ...trackLink(sh),
        },
      },
    },
  );
  const errs = res.fulfillmentCreate?.userErrors || [];
  if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
  return true;
}

// boxes: ship in several boxes, each booked with its own AWB — [{ lines: [{ lineId, quantity }], pkg }].
// One box holding everything (or no boxes) is the usual single booking.
async function bookOrder(
  ctx,
  order,
  {
    accountId,
    pkg = {},
    manual = {},
    skipCheck = false,
    pickupFrom = "",
    boxes = null,
    leaveRest = false, // book only the boxes given now; the rest later (maybe another courier)
    together = [], // other orders (same customer and address) going in the same parcel, one AWB
  },
) {
  if (order.status === "cancelled") throw new Error("Order is cancelled");
  const others = together.length ? await togetherOrders(ctx, order, together) : [];
  if (others.length && ((boxes || []).length > 1 || leaveRest || order.partBooked)) throw new Error("Ship together books one parcel — don't split it into boxes");
  if (order.replacement?.hold) throw new Error(`On hold: ${order.replacement.hold.reason} — cancel this replacement order in Shopify`);
  // Part of the order is booked and the rest still to go: this booking adds to the shipments already made.
  const rest = !!(order.partBooked && order.shipment?.awb);
  if (order.channel === "amazon" && order.amazon?.easyShip)
    throw new Error(
      "Amazon Easy Ship order: Amazon picks it up — use Schedule Easy Ship pickup",
    );
  if (order.channel === "flipkart" && order.flipkart?.selfShip === false)
    throw new Error(
      "Flipkart's courier picks this one up: use Pack & label, then Ready to Dispatch",
    );
  if (order.amazon?.flex?.shipmentId)
    throw new Error("Seller Flex order: Amazon's courier takes it — use Pack & Amazon label");
  if (
    !rest &&
    order.shipment?.awb &&
    order.status !== "new" &&
    order.status !== "packed"
  )
    throw new Error(
      `Already booked: ${order.shipment.courierName} ${order.shipment.awb}`,
    );
  let realAcc = await CourierAccount.findOne({
    _id: accountId,
    organization: ctx.storeOrg || ctx.org,
    active: true,
  });
  if (!realAcc) throw new Error("Choose a courier");
  // COD and prepaid can have their own account with a courier (Blue Dart has separate customer codes): a COD
  // order goes to the COD account, a prepaid one to the prepaid account, whichever of the two was chosen.
  realAcc = await accountForPayment(realAcc, order);
  // Tell the sync a booking is under way, so it doesn't mark the order shipped from the fulfilments we're making.
  if (order._id)
    await ShopifyOrder.updateOne(
      { _id: order._id },
      { $set: { bookingAt: new Date() } },
    ).catch(() => {});
  // An earlier AWB still on the order (the courier cancelled it): clear it and its Shopify fulfilment first,
  // so Shopify gets the new AWB.
  if (order.shipment?.awb && !rest) {
    for (const old of allShipments(order)) {
      const note =
        order.channel && order.channel !== "shopify"
          ? ""
          : await cancelInShopify(order, old.awb, old);
      order.cancelledShipments = [
        ...(order.cancelledShipments || []),
        { courier: old.courierName || "", awb: old.awb, at: new Date() },
      ];
      order.remarks = `${order.remarks ? `${order.remarks}\n` : ""}Shipment ${`${old.courierName || ""} ${old.awb}`.trim()} replaced on ${new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}${note ? ` · ${note}` : ""}`;
    }
    order.shipment = {};
    order.extraShipments = undefined;
    order.boxes = undefined;
    await saveBooking(order, [
      "shipment",
      "extraShipments",
      "boxes",
      "cancelledShipments",
      "remarks",
    ]);
  }
  // Marketplace seller's products: picked up from the seller's address (registered with the courier if it keeps pickup locations).
  const sellers = require("../sellers");
  // Only what's still to ship decides it: a seller's products already fulfilled in Shopify don't count.
  const store = await ShopifyStore.findOne({
    organization: ctx.storeOrg || ctx.org,
  });
  const unf = availOf(order, await unfulfilledMap(store, order));
  const left = remaining(order, unf);
  if (unf && !left.rows.length)
    throw new Error(
      rest
        ? "Every product on this order is already booked — nothing left to book"
        : "Everything on this order is already fulfilled in Shopify — nothing left to book",
    );
  const seller = await sellers.pickupFor(
    ctx.storeOrg || ctx.org,
    {
      name: order.name,
      lines: left.rows.map((r) => ({
        ...(r.line.toObject ? r.line.toObject() : r.line),
        quantity: r.quantity,
      })),
    },
    pickupFrom,
  );
  if (seller) {
    const miss = sellers.pickupProblems(seller);
    if (miss.length)
      throw new Error(
        `${seller.name}'s pickup address is missing ${miss.join(", ")} (Store → Sellers)`,
      );
    if (
      ["shiprocket", "delhivery"].includes(realAcc.carrier) &&
      !(seller.couriers || {})[String(realAcc._id)]?.pickupLocation
    )
      await sellers.registerPickup(seller, realAcc);
  }
  const acc = sellers.withPickup(realAcc, seller);
  const org = await Organization.findById(ctx.org);
  // HSN and GST from the (checked) OrdexaGo items, not Shopify's.
  const Item = require("../../models/Item");
  const items = new Map(
    (
      await Item.find({
        _id: { $in: order.lines.map((l) => l.item).filter(Boolean) },
      }).lean()
    ).map((i) => [String(i._id), i]),
  );
  // Products already fulfilled in Shopify (e.g. a seller shipped theirs) aren't booked again.
  if (unf && left.done.length && !(boxes || []).length)
    boxes = [
      {
        lines: left.rows.map((r) => ({
          lineId: r.line.lineId,
          quantity: r.quantity,
        })),
        pkg,
      },
    ];
  if (others.length && unf && left.done.length) throw new Error(`Part of ${order.name} is already fulfilled in Shopify — ship it on its own`);
  const split = others.length ? null : splitBoxes(order, boxes, unf, { leaveRest });
  // Units still unbooked after this booking (booked in parts).
  const placed = new Map();
  for (const b of split || [])
    for (const l of b.lines) placed.set(String(l.lineId), (placed.get(String(l.lineId)) || 0) + l.quantity / (l.of || 1));
  const restLeft = !!split && left.rows.some((r) => (placed.get(String(r.line.lineId)) || 0) < r.quantity - 1e-6);
  if (split)
    return bookBoxes({
      ctx,
      order,
      acc,
      seller,
      store,
      org,
      items,
      boxes: split,
      manual,
      skipCheck,
      // COD for just the products booked now when some are left for later.
      cod: restLeft
        ? codShare(
            order,
            left.rows.map((r) => ({ line: r.line, quantity: placed.get(String(r.line.lineId)) || 0 })),
          )
        : left.done.length
          ? codShare(order, left.rows)
          : null,
      rest,
      restLeft,
    });
  if (rest) throw new Error("Choose the products to book (the rest of this order)");
  // Package: chosen / typed in, else from the products' package types.
  const p = await resolvePackage(order, pkg, ctx.storeOrg || ctx.org, items);
  if (!p)
    throw new Error(
      "Its products have no package type — choose a package or enter the weight and size",
    );
  const s = shipmentFrom(order, org, p, items);
  // Ship together: the other orders' products, value and COD go in the same parcel.
  if (others.length) {
    for (const o2 of others) {
      for (const i of await Item.find({ _id: { $in: o2.lines.map((l) => l.item).filter(Boolean) } }).lean()) items.set(String(i._id), i);
      const s2 = shipmentFrom(o2, org, p, items);
      s.items.push(...s2.items);
      s.value = Math.round((s.value + s2.value) * 100) / 100;
      s.codAmount = Math.round((s.codAmount + s2.codAmount) * 100) / 100;
      s.prepaidAmount = Math.round((s.prepaidAmount + s2.prepaidAmount) * 100) / 100;
      s.cod = s.codAmount > 0;
    }
    s.description = s.items.map((i) => i.name).join(", ").slice(0, 100) || "Goods";
  }
  if (acc.carrier !== "custom") checkShipment(s);
  if (s.cod && acc.options?.codEnabled === false)
    throw new Error(
      `${acc.name} isn't set up for COD; choose another courier for this ₹${s.codAmount} COD order`,
    );
  // Live pincode check: book only where the courier delivers.
  const q = await quoteAccount(acc, s);
  let charge = q.charge;
  let chargeSource = q.source;
  if (manual.courierId && q.options) {
    const opt = q.options.find((o) => o.courierId === String(manual.courierId));
    if (!opt && !skipCheck)
      throw new Error(
        `${acc.name}: that courier no longer serves ${s.consignee.pincode}; check the rates again`,
      );
    if (opt) [charge, chargeSource] = [opt.charge, "api"];
  } else if (q.serviceable === false && !skipCheck)
    throw new Error(
      `Not serviceable: ${q.note || `${acc.name} doesn't deliver to ${s.consignee.pincode}`}. Choose another courier.`,
    );
  if (typedCharge(manual) != null) [charge, chargeSource] = [typedCharge(manual), "manual"];
  const out = await CARRIERS[acc.carrier].book(acc, s, manual);
  order.shipment = {
    account: acc._id,
    carrier: acc.carrier,
    courierName: out.courierName,
    awb: out.awb,
    labelUrl: out.labelUrl || "",
    trackingUrl:
      out.trackingUrl ||
      (acc.trackingUrl ? acc.trackingUrl.replace("{awb}", out.awb) : ""),
    refs: out.refs || {},
    weight: s.weight,
    length: s.length,
    breadth: s.breadth,
    height: s.height,
    packageName: p.packageName || "",
    charge: charge ?? undefined,
    chargeSource: charge != null ? chargeSource : "",
    bookedAt: new Date(),
    trackStatus: "pending",
    events: [],
    ...(seller
      ? {
          seller: seller._id,
          pickup: {
            ...acc.pickup,
            seller: String(seller._id),
            sellerName: seller.name,
          },
        }
      : {}),
  };
  if (out.labelPdf) order.shipment.labelPdf = out.labelPdf;
  order.status = "ready_to_ship";
  order.statusChangedAt = new Date();
  let warning = out.refs?.pickupError
    ? `Booked, but the pickup isn't registered with Blue Dart: ${out.refs.pickupError}. Open the order and click Register pickup.`
    : "";
  if (order.channel === "amazon") {
    // Amazon order: tell Amazon the courier and AWB, and invoice it if OrdexaGo invoices Amazon orders.
    await order.save();
    warning = [warning, await require("../amazon/ship").afterBooked(order)]
      .filter(Boolean)
      .join(" · ");
  } else if (order.channel === "flipkart") {
    // Flipkart self-ship: tell Flipkart the courier and AWB.
    order.flipkart = { ...(order.flipkart || {}), selfShip: true };
    order.markModified("flipkart");
    await order.save();
    warning = [
      warning,
      await require("../flipkart/orders").afterSelfShipBooked(order),
    ]
      .filter(Boolean)
      .join(" · ");
  } else if (store?.fulfillInShopify) {
    try {
      order.shipment.shopifyFulfilled = await fulfillInShopify(
        store,
        order,
        order.shipment,
      );
    } catch (e) {
      warning = [
        warning,
        `Booked, but couldn't mark it fulfilled in Shopify: ${e.message}`,
      ]
        .filter(Boolean)
        .join(" · ");
      order.shipment.error = warning;
    }
  }
  if (others.length) order.shipment.together = others.map((o2) => o2.name);
  await saveBooking(order, [
    "shipment",
    "status",
    "statusChangedAt",
    "flipkart",
  ]);
  // The other orders: the same AWB (no charge of their own), Ready to ship, fulfilled in Shopify with that tracking.
  for (const o2 of others) {
    const sh = order.shipment.toObject ? order.shipment.toObject() : { ...order.shipment };
    delete sh.labelPdf;
    delete sh.together;
    delete sh.shopifyFulfilled;
    delete sh.error;
    o2.shipment = { ...sh, charge: undefined, chargeSource: "", togetherWith: order.name, events: [] };
    o2.status = "ready_to_ship";
    o2.statusChangedAt = new Date();
    o2.remarks = [o2.remarks, `${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}: shipped together with ${order.name} — ${out.courierName} ${out.awb}`].filter(Boolean).join("\n");
    if (store?.fulfillInShopify) {
      try {
        o2.shipment.shopifyFulfilled = await fulfillInShopify(store, o2, o2.shipment);
      } catch (e) {
        o2.shipment.error = `Couldn't mark it fulfilled in Shopify: ${e.message}`;
        warning = [warning, `${o2.name}: ${o2.shipment.error}`].filter(Boolean).join(" · ");
      }
    }
    await saveBooking(o2, ["shipment", "status", "statusChangedAt", "remarks"]);
  }
  return {
    awb: out.awb,
    courierName: out.courierName,
    charge: charge ?? null,
    warning,
    ...(others.length ? { together: others.map((o2) => o2.name) } : {}),
  };
}

// Ship together: the other orders must be open store orders of the same customer at the same address.
const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);
async function togetherOrders(ctx, order, ids) {
  if (order.channel && order.channel !== "shopify" && order.channel !== "other") throw new Error("Ship together is for store orders");
  const list = await ShopifyOrder.find({ _id: { $in: ids.filter((x) => String(x) !== String(order._id)) }, organization: order.organization });
  if (list.length !== new Set(ids.map(String).filter((x) => x !== String(order._id))).size) throw new Error("One of the orders to ship together wasn't found");
  for (const o2 of list) {
    if ((o2.channel || "shopify") !== (order.channel || "shopify")) throw new Error(`${o2.name} is from another channel`);
    if (!["new", "packed"].includes(o2.status) || o2.shipment?.awb || o2.partBooked) throw new Error(`${o2.name} is already booked or not open (${o2.status})`);
    if (o2.replacement?.hold) throw new Error(`${o2.name} is on hold`);
    if (zipOf(o2) !== zipOf(order)) throw new Error(`${o2.name} goes to pincode ${zipOf(o2) || "?"}, not ${zipOf(order)} — ship together only to the same address`);
    if (!sameCustomer(order, o2)) throw new Error(`${o2.name} has another phone number — ship together only for the same customer`);
  }
  return list;
}

// Orders that can go in the same parcel as this one: open, same pincode and phone.
// Same customer at the same address: the same pincode (digits only) and the same phone (last 10 digits); when
// one of them has no phone, the same name instead.
const zipOf = (o) => String(o.shippingAddress?.zip || "").replace(/\D/g, "");
const phoneOf = (o) => last10(o.shippingAddress?.phone || o.customer?.phone || o.billingAddress?.phone);
const nameOf = (o) => String(o.shippingAddress?.name || `${o.shippingAddress?.firstName || ""} ${o.shippingAddress?.lastName || ""}` || "").toLowerCase().replace(/[^a-z]/g, "");
const sameCustomer = (a, b) => {
  if (!zipOf(a) || zipOf(a) !== zipOf(b)) return false;
  const pa = phoneOf(a), pb = phoneOf(b);
  return pa && pb ? pa === pb : !!nameOf(a) && nameOf(a) === nameOf(b);
};
async function togetherCandidates(order) {
  if (!zipOf(order)) return [];
  // all open orders (no exact-match query on the pincode: "411 021" and "411021" are the same)
  const list = await ShopifyOrder.find({ organization: order.organization, _id: { $ne: order._id }, status: { $in: ["new", "packed"] } }, { name: 1, total: 1, codAmount: 1, paymentMode: 1, orderDate: 1, shippingAddress: 1, billingAddress: 1, customer: 1, channel: 1, lines: 1, partBooked: 1, "shipment.awb": 1 })
    .sort({ orderDate: -1 })
    .limit(3000)
    .lean();
  return list
    .filter((o) => !o.shipment?.awb && (o.channel || "shopify") === (order.channel || "shopify") && !o.partBooked && sameCustomer(order, o))
    .slice(0, 20)
    .map((o) => ({ id: String(o._id), name: o.name, total: o.total, codAmount: o.codAmount || 0, paymentMode: o.paymentMode, orderDate: o.orderDate, items: (o.lines || []).reduce((t, l) => t + (l.quantity || 0), 0) }));
}

// A shipment entered without a courier account (marketplace orders like Urban Ladder, "Add courier & AWB", a
// custom courier): tracked through the company's own account of that courier when it has one — Shadowfax,
// Delhivery, Blue Dart, DTDC… (owner, 2 Jan 2027). Only couriers that track by AWB alone.
const BY_NAME = [["shadowfax", /shadow\s*fax/i], ["delhivery", /delhivery/i], ["bluedart", /blue\s*dart/i], ["dtdc", /dtdc/i]];
async function trackingAccount(order, sh) {
  const acc = sh.account ? await CourierAccount.findById(sh.account) : null;
  // a custom courier without a tracking account: the company's account of the courier it names, if any
  if (acc && (acc.carrier !== "custom" || acc.options?.trackWith)) return acc;
  const name = `${sh.courierName || ""} ${sh.carrier === "custom" ? "" : sh.carrier || ""}`;
  const hit = BY_NAME.find(([, re]) => re.test(name));
  if (!hit) return acc;
  const main = await ShopifyStore.findOne({ sharedWith: order.organization }, { organization: 1 }).lean().catch(() => null);
  return (await CourierAccount.findOne({ organization: { $in: [order.organization, ...(main ? [main.organization] : [])] }, carrier: hit[0] })) || acc;
}

async function trackOrder(order) {
  const sh = order.shipment;
  if (sh?.carrier === "amazon_easyship")
    return require("../amazon/ship").trackEasyShip(order);
  if (!sh?.awb) return null;
  const acc = await trackingAccount(order, sh);
  if (!acc) return null;
  if (!sh.account || String(sh.account) !== String(acc._id)) sh.trackVia = acc.name;
  const t = await CARRIERS[acc.carrier].track(acc, sh);
  if (t.status === "pending" && require("../couriers").handedOver(t.events))
    t.status = "in_transit";
  // A docket number that came after booking (Shiprocket Cargo's async bookings).
  if (t.awb && t.awb !== sh.awb) {
    sh.awb = t.awb;
    if (t.labelUrl) sh.labelUrl = t.labelUrl;
    if (t.trackingUrl) sh.trackingUrl = t.trackingUrl;
    if (t.refs) sh.refs = t.refs;
    order.markModified("shipment");
  }
  sh.trackStatus = t.status;
  sh.trackedAt = new Date();
  sh.trackError = undefined;
  if (t.events?.length)
    sh.events = t.events.filter((e) => e.at && !isNaN(e.at)).slice(0, 50);
  // Several boxes: track each; the order is delivered when every box is, shipped once any has left.
  let overall = t.status;
  const extras = (order.extraShipments || []).filter(
    (x) => x?.awb && x.account,
  );
  if (extras.length && t.status !== "cancelled") {
    for (const x of extras) {
      try {
        const xa = await CourierAccount.findById(x.account);
        if (!xa) continue;
        const xt = await CARRIERS[xa.carrier].track(xa, x);
        if (
          xt.status === "pending" &&
          require("../couriers").handedOver(xt.events)
        )
          xt.status = "in_transit";
        x.trackStatus = xt.status;
        x.trackedAt = new Date();
        if (xt.events?.length)
          x.events = xt.events.filter((e) => e.at && !isNaN(e.at)).slice(0, 50);
      } catch {
        /* one box's tracking failing doesn't stop the others */
      }
    }
    order.markModified("extraShipments");
    const all = [
      t.status,
      ...extras.map((x) => x.trackStatus || "pending"),
    ].filter((x) => x !== "cancelled");
    overall = all.every((x) => x === "delivered")
      ? "delivered"
      : all.some((x) => x === "rto")
        ? "rto"
        : all.some((x) =>
              ["in_transit", "out_for_delivery", "delivered"].includes(x),
            )
          ? all.some((x) => x === "out_for_delivery")
            ? "out_for_delivery"
            : "in_transit"
          : "pending";
    if (overall === "delivered" || overall === "rto")
      overall = all.every((x) => ["delivered", "rto"].includes(x))
        ? overall
        : "in_transit";
  }
  let next = STATUS_FROM_TRACK[overall];
  // Booked in parts with products still to book: the order isn't delivered (or returned) as a whole yet.
  if (order.partBooked && ["delivered", "rto"].includes(next)) next = "shipped";
  if (
    t.status === "cancelled" &&
    ["ready_to_ship", "packed", "new"].includes(order.status)
  ) {
    // Courier cancelled the AWB: clear it (and the Shopify fulfilment) so the order can be booked again.
    order.markModified("shipment");
    await order.save();
    await cancelShipment(order, {
      courierDone: `cancelled by ${sh.courierName || "the courier"}${t.text ? ` (${t.text})` : ""}`,
    });
    return t;
  } else if (
    t.status !== "cancelled" &&
    ["packed", "new"].includes(order.status) &&
    sh.account
  ) {
    // Still booked (an earlier status said cancelled, e.g. only the pickup was): back to Ready to Ship.
    order.status = next || "ready_to_ship";
    order.statusChangedAt = new Date();
  } else if (
    next &&
    next !== order.status &&
    !["delivered", "rto", "cancelled"].includes(order.status)
  ) {
    order.status = next;
    order.statusChangedAt = new Date();
  } else if (next === "rto" && order.status === "delivered") {
    order.status = "rto";
  } else if (
    overall === "pending" &&
    order.status === "shipped" &&
    sh.account
  ) {
    // Marked shipped too early (booked, but the courier hasn't picked it up): back to Ready to Ship.
    order.status = "ready_to_ship";
    order.statusChangedAt = new Date();
  }
  // Booked, but marking it fulfilled in Shopify failed then: try again now (Refresh Tracking).
  if (
    /fulfilled in Shopify/.test(sh.error || "") &&
    sh.shopifyFulfilled !== true &&
    (!order.channel || order.channel === "shopify") &&
    !(order.extraShipments || []).length &&
    !["cancelled", "rto"].includes(order.status)
  ) {
    const store = await ShopifyStore.findOne({ organization: order.organization });
    if (store?.fulfillInShopify) {
      try {
        const fl = (sh.lines || []).filter((l) => !(l.part > 1));
        sh.shopifyFulfilled = await fulfillInShopify(store, order, sh, fl.length ? fl : null);
        sh.error = String(sh.error || "").split(" · ").filter((x) => !/fulfilled in Shopify/.test(x)).join(" · ");
      } catch (e) {
        console.error(`[shopify] fulfil retry for ${order.name}: ${e.message}`);
      }
    }
  }
  order.markModified("shipment");
  await order.save();
  // The customer sees it in Shopify too: In transit / Out for delivery / Delivered on each box's fulfilment.
  await pushShopifyEvents(order).catch((e) =>
    console.error(`[shopify] tracking events for ${order.name}: ${e.message}`),
  );
  if (order.channel === "flipkart") {
    await require("../flipkart/invoice").invoiceIfDue(order).catch((e) => console.error(`[flipkart] invoice ${order.name}: ${e.message}`));
    if (order.flipkart?.inventoryOnly) {
      const acc = await require("../../models/FlipkartAccount").findById(order.flipkart.account);
      await require("../flipkart/stockOut").stockOutIfDue(order, acc).catch((e) => console.error(`[flipkart] stock out ${order.name}: ${e.message}`));
    }
  }
  if (order.channel === "flipkart" && order.status === "delivered")
    await require("../flipkart/orders")
      .reportDelivered(order)
      .catch((e) =>
        console.error(`[flipkart] delivery of ${order.name}: ${e.message}`),
      );
  return t;
}

// Courier status → Shopify fulfilment event (shown to the customer on the order status page).
const SHOPIFY_EVENT = {
  in_transit: "IN_TRANSIT",
  out_for_delivery: "OUT_FOR_DELIVERY",
  delivered: "DELIVERED",
  rto: "FAILURE",
};
async function pushShopifyEvents(order) {
  if (order.channel && order.channel !== "shopify") return;
  if (!String(order.shopifyId || "").startsWith("gid://shopify/Order/")) return;
  const ships = [order.shipment, ...(order.extraShipments || [])].filter(
    (x) => x?.awb && SHOPIFY_EVENT[x.trackStatus] && x.shopifyEvent !== SHOPIFY_EVENT[x.trackStatus],
  );
  if (!ships.length) return;
  const store = await ShopifyStore.findOne({ organization: order.organization });
  if (!store?.connected) return;
  const d = await gql(
    store,
    `query($id: ID!) { order(id: $id) { fulfillments(first: 30) { id status displayStatus trackingInfo { number } } } }`,
    { id: order.shopifyId },
  );
  const fls = d.order?.fulfillments || [];
  let changed = false;
  for (const x of ships) {
    const f = fls.find(
      (y) => y.status !== "CANCELLED" && (y.trackingInfo || []).some((t) => String(t.number) === String(x.awb)),
    );
    if (!f) continue;
    const want = SHOPIFY_EVENT[x.trackStatus];
    const last = [...(x.events || [])].sort((a, b) => new Date(b.at) - new Date(a.at))[0];
    const r = await gql(
      store,
      `mutation($e: FulfillmentEventInput!) { fulfillmentEventCreate(fulfillmentEvent: $e) { fulfillmentEvent { id } userErrors { field message } } }`,
      {
        e: {
          fulfillmentId: f.id,
          status: want,
          ...(last?.at && !isNaN(new Date(last.at)) ? { happenedAt: new Date(last.at).toISOString() } : {}),
          ...(last?.status ? { message: String(last.status).slice(0, 250) } : {}),
          ...(last?.location ? { city: String(last.location).slice(0, 100) } : {}),
        },
      },
    );
    const errs = r.fulfillmentEventCreate?.userErrors || [];
    if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
    x.shopifyEvent = want;
    changed = true;
  }
  if (changed) {
    const set = { "shipment.shopifyEvent": order.shipment?.shopifyEvent };
    if ((order.extraShipments || []).length) set.extraShipments = order.extraShipments;
    await ShopifyOrder.updateOne({ _id: order._id }, { $set: set });
  }
}

/**
 * A status set by hand in OrdexaGo → Shopify: RTO adds a "Delivery failed" event ("RTO initiated by courier") on the
 * order's fulfilment(s) and the tag "RTO"; Delivered adds a "Delivered" event. Returns a short note.
 */
async function pushManualStatus(order, status) {
  const want = { rto: "FAILURE", delivered: "DELIVERED" }[status];
  if (!want) return "";
  if (order.channel && order.channel !== "shopify") return "";
  if (!String(order.shopifyId || "").startsWith("gid://shopify/Order/")) return "";
  const store = await ShopifyStore.findOne({ organization: order.organization });
  if (!store?.connected) return "";
  const d = await gql(store, `query($id: ID!) { order(id: $id) { tags fulfillments(first: 30) { id status trackingInfo { number } } } }`, { id: order.shopifyId });
  const fls = (d.order?.fulfillments || []).filter((f) => f.status !== "CANCELLED");
  const ships = [order.shipment, ...(order.extraShipments || [])].filter((x) => x?.awb);
  let events = 0;
  for (const f of fls) {
    const x = ships.find((y) => (f.trackingInfo || []).some((t) => String(t.number) === String(y.awb)));
    if (ships.length && !x && fls.length > 1) continue; // another seller's / box's fulfilment
    if (x && x.shopifyEvent === want) continue;
    const r = await gql(
      store,
      `mutation($e: FulfillmentEventInput!) { fulfillmentEventCreate(fulfillmentEvent: $e) { fulfillmentEvent { id } userErrors { field message } } }`,
      { e: { fulfillmentId: f.id, status: want, happenedAt: new Date().toISOString(), message: status === "rto" ? "RTO initiated by courier — returning to seller" : "Delivered" } },
    );
    const errs = r.fulfillmentEventCreate?.userErrors || [];
    if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
    if (x) x.shopifyEvent = want;
    events++;
  }
  if (status === "rto" && !(d.order?.tags || []).some((t) => /^rto$/i.test(t))) {
    const r = await gql(store, `mutation($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { message } } }`, { id: order.shopifyId, tags: ["RTO"] });
    const errs = r.tagsAdd?.userErrors || [];
    if (errs.length) throw new Error(errs.map((e) => e.message).join("; "));
  }
  if (events) {
    const set = { "shipment.shopifyEvent": order.shipment?.shopifyEvent };
    if ((order.extraShipments || []).length) set.extraShipments = order.extraShipments;
    await ShopifyOrder.updateOne({ _id: order._id }, { $set: set });
  }
  return status === "rto" ? "Shopify: marked delivery failed (RTO) and tagged RTO" : "Shopify: marked delivered";
}

// Cancel the order's Shopify fulfilment that carries this AWB. Returns a note for the remarks ("" when nothing to do).
async function cancelInShopify(order, awb, sh = null) {
  // A box that made no Shopify fulfilment of its own: match by AWB only, never guess (it could be a seller's).
  const guess = !(sh && sh.shopifyFulfilled === false);
  try {
    const store = await ShopifyStore.findOne({
      organization: order.organization,
    });
    if (!store || !order.shopifyId?.startsWith("gid://shopify/Order/"))
      return "";
    const d = await gql(
      store,
      `query($id: ID!) { order(id: $id) { fulfillments(first: 20) { id status trackingInfo { number } } } }`,
      { id: order.shopifyId },
    );
    const live = (d.order?.fulfillments || []).filter(
      (f) =>
        f.status === "SUCCESS" || f.status === "OPEN" || f.status === "PENDING",
    );
    let mine = live.filter((f) =>
      (f.trackingInfo || []).some(
        (t) => String(t.number || "").trim() === String(awb).trim(),
      ),
    );
    // No fulfilment with this AWB: one made without a tracking number (or the order's only one) is this shipment's.
    if (!mine.length && guess) {
      const untracked = live.filter(
        (f) =>
          !(f.trackingInfo || []).some((t) => String(t.number || "").trim()),
      );
      mine = untracked.length ? untracked : live.length === 1 ? live : [];
    }
    if (!mine.length)
      return live.length
        ? "Shopify fulfilment has other tracking numbers — check it in Shopify"
        : "";
    for (const f of mine) {
      const r = await gql(
        store,
        `mutation($id: ID!) { fulfillmentCancel(id: $id) { fulfillment { id status } userErrors { field message } } }`,
        { id: f.id },
      );
      const errs = r.fulfillmentCancel?.userErrors || [];
      if (errs.length)
        return `Shopify fulfilment not cancelled (${errs.map((e) => e.message).join("; ")}) — mark it unfulfilled in Shopify`;
    }
    return "Shopify fulfilment cancelled";
  } catch (e) {
    return `Shopify fulfilment not cancelled (${e.message.slice(0, 120)}) — mark it unfulfilled in Shopify`;
  }
}

// force: the courier wouldn't cancel (already cancelled on its portal, manifested…) — cancel here and in Shopify anyway.
// courierDone: the courier has cancelled it already (seen in tracking) — only clear it here and in Shopify.
async function cancelShipment(order, { force = false, courierDone = "", withPrimary = false } = {}) {
  const sh = order.shipment;
  if (!sh?.awb) throw new Error("No shipment to cancel");
  if (sh.togetherWith && !withPrimary) throw new Error(`Shipped together with ${sh.togetherWith} — cancel the shipment on ${sh.togetherWith} (it cancels both)`);
  if (sh.carrier === "amazon_easyship")
    throw new Error(
      "Easy Ship pickups are cancelled or rescheduled in Seller Central",
    );
  if (sh.carrier === "amazon_flex")
    throw new Error("Seller Flex labels are cancelled in Seller Flex (sellerflex.amazon.in)");
  // A fulfilment made outside OrdexaGo (in Shopify, e.g. by a seller with their own AWB) can be undone while it's
  // Shipped; a shipment booked here with a courier only before it leaves.
  const outside = !sh.account && !["amazon_easyship", "amazon_flex"].includes(sh.carrier);
  if (["delivered", "rto"].includes(order.status) || (order.status === "shipped" && !outside))
    throw new Error("The shipment has already left; raise it with the courier");
  const acc = sh.account ? await CourierAccount.findById(sh.account) : null;
  const was = `${sh.courierName || ""} ${sh.awb}`.trim();
  if (!courierDone && sh.trackStatus === "cancelled")
    courierDone = `already cancelled by ${sh.courierName || "the courier"}`;
  let courierNote = courierDone;
  if (acc && !courierDone) {
    try {
      await CARRIERS[acc.carrier].cancel(acc, sh);
    } catch (e) {
      if (!force) {
        const err = new Error(
          `${acc.name || sh.courierName} didn't cancel ${sh.awb}: ${e.message}`,
        );
        err.courierRefused = true;
        throw err;
      }
      courierNote = `not cancelled with ${sh.courierName || "the courier"} (${e.message.slice(0, 120)}) — cancel it there`;
    }
  }
  // The other boxes (several-box orders): cancelled with the courier too.
  const extras = (order.extraShipments || []).filter((x) => x?.awb);
  for (const x of extras) {
    if (x.trackStatus === "cancelled") continue;
    const xa = x.account ? await CourierAccount.findById(x.account) : null;
    if (!xa) continue;
    try {
      await CARRIERS[xa.carrier].cancel(xa, x);
    } catch (e) {
      if (!force) {
        const err = new Error(
          `${xa.name || x.courierName} didn't cancel box ${x.box} (${x.awb}): ${e.message}`,
        );
        err.courierRefused = true;
        throw err;
      }
      courierNote = [
        courierNote,
        `box ${x.box} ${x.awb} not cancelled with the courier — cancel it there`,
      ]
        .filter(Boolean)
        .join("; ");
    }
  }
  // Undo the Shopify fulfilment with this AWB too, so Shopify shows the order unfulfilled and it can be booked again.
  const shop = !(order.channel !== "shopify" && order.channel);
  let shopifyNote = shop ? await cancelInShopify(order, sh.awb, sh) : "";
  for (const x of extras)
    if (shop)
      shopifyNote = (await cancelInShopify(order, x.awb, x)) || shopifyNote;
  order.cancelledShipments = [
    ...(order.cancelledShipments || []),
    { courier: sh.courierName || "", awb: sh.awb, at: new Date() },
    ...extras.map((x) => ({
      courier: x.courierName || "",
      awb: x.awb,
      at: new Date(),
    })),
  ];
  const was2 = extras.length
    ? ` and ${extras.length} more box${extras.length === 1 ? "" : "es"} (${extras.map((x) => x.awb).join(", ")})`
    : "";
  order.shipment = {};
  order.extraShipments = undefined;
  order.boxes = undefined;
  order.awbScannedAt = undefined; // the scan belonged to the cancelled AWB (it stays in awbScans)
  order.awbScannedBy = undefined;
  order.remarks = `${order.remarks ? `${order.remarks}\n` : ""}Shipment ${was}${was2} cancelled on ${new Date().toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata" })}${courierNote ? ` · ${courierNote}` : ""}${shopifyNote ? ` · ${shopifyNote}` : ""}`;
  order.status = "packed";
  order.statusChangedAt = new Date();
  const mates = sh.together?.length ? await ShopifyOrder.find({ organization: order.organization, name: { $in: sh.together }, "shipment.awb": sh.awb }) : [];
  await order.save();
  // Ship together: the orders in the same parcel go back to Packed too (the courier was cancelled once, above).
  for (const o2 of mates) await cancelShipment(o2, { force: true, courierDone: `cancelled with ${order.name}`, withPrimary: true }).catch((e) => console.error(`Cancel ${o2.name} (with ${order.name}): ${e.message}`));
  return { shopify: shopifyNote, courier: courierNote, ...(mates.length ? { together: mates.map((x) => x.name) } : {}) };
}

// Every couple of hours: shipments that are on the way, booked in the last 45 days.
async function trackAll() {
  const since = new Date(Date.now() - 45 * 86400000);
  // With or without a courier account: one entered without (marketplace / outside) is tracked through the
  // company's own account of that courier when there is one (trackingAccount).
  const orders = (
    await ShopifyOrder.find({
      status: { $in: ["ready_to_ship", "shipped"] },
      "shipment.awb": { $ne: "" },
      $or: [{ "shipment.bookedAt": { $gte: since } }, { orderDate: { $gte: since } }],
    }).limit(3000)
  ).filter((o) => o.shipment?.awb);
  // Every courier, custom ones too when they're set to track through an API account; errors on one order never stop the rest.
  const customs = new Map(
    (await CourierAccount.find({ carrier: "custom" }, { options: 1 }).lean()).map((a) => [String(a._id), !!a.options?.trackWith]),
  );
  let ok = 0;
  let failed = 0;
  const skipped = [];
  for (const o of orders) {
    if (o.shipment?.carrier === "custom" && !customs.get(String(o.shipment.account)) && !BY_NAME.some(([, re]) => re.test(o.shipment?.courierName || ""))) {
      skipped.push(`${o.name} (${o.shipment?.courierName || "custom"} ${o.shipment?.awb || ""})`);
      continue;
    }
    await trackOrder(o)
      .then((r) => (r === null ? skipped.push(`${o.name} (${o.shipment?.courierName || o.shipment?.carrier || "?"}: no account to track with)`) : ok++))
      .catch(async (e) => {
        failed++;
        console.error(`[tracking] ${o.name} (${o.shipment?.carrier} ${o.shipment?.awb}): ${e.message}`);
        // shown on the order, so a shipment that stopped updating says why
        await ShopifyOrder.updateOne({ _id: o._id, "shipment.awb": o.shipment.awb }, { $set: { "shipment.trackError": `${new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" })}: ${String(e.message).slice(0, 200)}${/invalid awb|not found|does not exist|no such/i.test(e.message) ? " — this AWB isn't in your courier account (e.g. made by the marketplace's own account), so it can't be tracked automatically: mark the status from the order list" : ""}` } }).catch(() => {});
      });
  }
  console.log(`[tracking] run: ${orders.length} order(s) — ${ok} checked, ${failed} failed${skipped.length ? `; not tracked (custom courier, no tracking account): ${skipped.join(", ")}` : ""}`);
  await require("./reverse")
    .trackAllReverse()
    .catch(() => {});
  // R3: pickups booked on return records
  await require("../returns/pickup")
    .trackAll()
    .catch(() => {});
}

/**
 * Ship an RTO'd / returned order again: the old shipment(s) go to pastShipments, the order goes back to Packed to
 * book with any courier. If the return was closed with a credit note (stock back, invoice cancelled out), the order
 * is unlinked from that invoice so a fresh invoice is made when it goes out again; otherwise the invoice stays.
 */
async function reshipOrder(order, user) {
  if (!["rto", "returned"].includes(order.status)) throw new Error("Only an RTO or returned order can be shipped again");
  const old = allShipments(order).map((s) => ({ ...(s.toObject?.() || s), endedAs: order.status, endedAt: order.returnedAt || order.statusChangedAt || new Date() }));
  const past = [...(order.pastShipments || []), ...old];
  const note = [`Shipped again after ${order.status === "rto" ? "RTO" : "return"}${old[0]?.awb ? ` (earlier ${old[0].courierName || ""} ${old[0].awb})` : ""}`];
  if (order.returnCreditNote && order.invoice) {
    past[past.length - 1] = { ...past[past.length - 1], invoice: order.invoice, invoiceNumber: order.invoiceNumber, creditNote: order.returnCreditNote };
    note.push(`invoice ${order.invoiceNumber} was cancelled by its credit note — create a new invoice`);
    order.invoice = undefined;
    order.invoiceNumber = undefined;
    order.returnCreditNote = undefined;
  }
  order.pastShipments = past;
  order.shipment = undefined;
  order.extraShipments = undefined;
  order.boxes = undefined;
  order.partBooked = false;
  order.awbScannedAt = undefined;
  order.awbScans = [];
  order.status = "packed";
  order.statusChangedAt = new Date();
  order.reshipAt = new Date();
  order.deliveredAt = undefined;
  order.remarks = [order.remarks, `${note.join(" — ")} · ${new Date().toLocaleDateString("en-IN")}${user?.name ? ` by ${user.name}` : ""}`].filter(Boolean).join("\n");
  await order.save();
  return order;
}

module.exports = {
  togetherCandidates,
  togetherOrders,
  editTracking,
  reshipOrder,
  pushManualStatus,
  takesPayment,
  isCodOrder,
  accountForPayment,
  unfulfilledMap,
  storedUnfulfilled,
  remaining,
  availOf,
  shippableView,
  boxViews,
  allShipments,
  splitBoxes,
  boxOrder,
  bookOrder,
  trackOrder,
  cancelShipment,
  trackAll,
  fulfillInShopify,
};
