/**
 * Returns: "return created" (customer return opened) and "return closed" (parcel back in the warehouse,
 * scanned by AWB or order number). Both are mirrored in Shopify when the order was fulfilled there.
 * Closing a return on an invoiced order makes a credit note. The returned stock comes back into OrdexaGo
 * only when inventory sync to Shopify is on and the item's own Shopify sync is on; otherwise the credit
 * note carries the amount but no stock. Returns never restock Shopify directly: with sync on, Shopify
 * simply gets OrdexaGo's new quantity. An order that was never invoiced just stops reserving stock.
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const Invoice = require("../../models/Invoice");
const { gql } = require("./client");

async function shopifyOrderInfo(store, order) {
  const d = await gql(
    store,
    `query($id: ID!) { order(id: $id) { returns(first: 5) { nodes { id status } } fulfillments(first: 10) { status fulfillmentLineItems(first: 50) { nodes { id quantity } } } } }`,
    { id: order.shopifyId }
  );
  return d.order;
}

async function reasonId(store) {
  const d = await gql(store, `{ returnReasonDefinitions(first: 100) { nodes { id handle } } }`).catch(() => null);
  const list = d?.returnReasonDefinitions?.nodes || [];
  return (list.find((r) => /^other$|unwanted|unknown|no-longer|not-needed/i.test(r.handle)) || list[0])?.id || null;
}

async function createInShopify(store, order, note) {
  const info = await shopifyOrderInfo(store, order);
  const open = (info?.returns?.nodes || []).find((r) => ["OPEN", "REQUESTED"].includes(r.status));
  if (open) return open.id;
  const lines = (info?.fulfillments || []).filter((f) => f.status !== "CANCELLED").flatMap((f) => f.fulfillmentLineItems?.nodes || []).filter((l) => l.quantity > 0);
  if (!lines.length) throw new Error("not fulfilled in Shopify, so Shopify has nothing to return");
  const make = async (rid) => {
    const r = await gql(
      store,
      `mutation($input: ReturnInput!) { returnCreate(returnInput: $input) { return { id status } userErrors { field message } } }`,
      { input: { orderId: order.shopifyId, notifyCustomer: false, returnLineItems: lines.map((l) => ({ fulfillmentLineItemId: l.id, quantity: l.quantity, returnReasonNote: (note || "Returned").slice(0, 250), ...(rid ? { returnReasonDefinitionId: rid } : {}) })) } }
    );
    return r.returnCreate;
  };
  let r = await make(null);
  if (r?.userErrors?.length && /reason/i.test(JSON.stringify(r.userErrors))) r = await make(await reasonId(store));
  if (r?.userErrors?.length) throw new Error(r.userErrors.map((e) => e.message).join("; "));
  return r.return.id;
}

// The reverse pickup's AWB in Shopify: as the return's tracking (Order → Returns, with the tracking link), and in
// the order's "Return AWB" metafield (courier + AWB) for searching later. Updated if the AWB changes.
async function returnTrackingToShopify(store, order) {
  const rv = order.reverse || {};
  if (!rv.awb || !String(order.shopifyId || "").startsWith("gid://shopify/Order/")) return { skipped: true }; // not a Shopify order
  const tracking = { number: String(rv.awb), ...(/^https?:\/\//.test(rv.trackingUrl || "") ? { url: rv.trackingUrl } : {}) };
  const errs = [];
  if (order.shopifyReturnId) {
    const d = await gql(
      store,
      `query($id: ID!) { return(id: $id) { reverseFulfillmentOrders(first: 5) { nodes { id reverseDeliveries(first: 5) { nodes { id } } } } } }`,
      { id: order.shopifyReturnId },
    );
    const rfo = d.return?.reverseFulfillmentOrders?.nodes?.[0];
    if (rfo) {
      const existing = rfo.reverseDeliveries?.nodes?.[0];
      const r = existing
        ? await gql(store, `mutation($id: ID!, $t: ReverseDeliveryTrackingInput) { reverseDeliveryShippingUpdate(reverseDeliveryId: $id, trackingInput: $t, notifyCustomer: false) { userErrors { message } } }`, { id: existing.id, t: tracking })
        : await gql(store, `mutation($id: ID!, $t: ReverseDeliveryTrackingInput) { reverseDeliveryCreateWithShipping(reverseFulfillmentOrderId: $id, reverseDeliveryLineItems: [], trackingInput: $t, notifyCustomer: false) { userErrors { message } } }`, { id: rfo.id, t: tracking });
      const ue = (r.reverseDeliveryShippingUpdate || r.reverseDeliveryCreateWithShipping)?.userErrors || [];
      if (ue.length) errs.push(ue.map((e) => e.message).join("; "));
    } else errs.push("the Shopify return has nothing to ship back");
  }
  const m = await gql(
    store,
    `mutation($m: [MetafieldsSetInput!]!) { metafieldsSet(metafields: $m) { userErrors { message } } }`,
    { m: [{ ownerId: order.shopifyId, namespace: "ordexago", key: "return_awb", type: "single_line_text_field", value: `${rv.courierName || ""} ${rv.awb}`.trim() }] },
  );
  if (m.metafieldsSet?.userErrors?.length) errs.push(m.metafieldsSet.userErrors.map((e) => e.message).join("; "));
  if (errs.length) throw new Error(errs.join(" · "));
  return { ok: true };
}

async function closeInShopify(store, id) {
  const r = await gql(store, `mutation($id: ID!) { returnClose(id: $id) { return { id status } userErrors { field message } } }`, { id });
  const errs = r.returnClose?.userErrors || [];
  if (errs.length && !/closed/i.test(errs.map((e) => e.message).join(" "))) throw new Error(errs.map((e) => e.message).join("; "));
}

async function markReturnCreated(ctx, order, store, note = "") {
  if (!["shipped", "delivered", "ready_to_ship"].includes(order.status)) throw new Error(`Order is ${order.status.replace(/_/g, " ")}; only shipped or delivered orders can have a return`);
  let warning = "";
  if ((order.channel || "shopify") === "shopify" && store?.connected)
    try {
      order.shopifyReturnId = await createInShopify(store, order, note);
    } catch (e) {
      warning = `Not created in Shopify: ${e.message}`;
    }
  order.returnFrom = order.status;
  order.status = "return_created";
  order.statusChangedAt = new Date();
  if (note) order.returnNote = note;
  await order.save();
  // One return list (R1): the whole-order return is also a return record (unless one is already open) —
  // only with the new returns process switched on.
  if (await require("../integration/switches").isOn(order.organization, "newReturns"))
    await require("../returns/service")
      .fromOrderReturn(order, { by: ctx.user?.name || "staff", note })
      .catch((e) => console.error(`[returns] record for ${order.name}: ${e.message}`));
  return { warning };
}

// What a credit note for the order may cover when some items went out as a replacement / exchange (those items
// aren't a sale reversed, so they aren't credited): per invoice line, the quantity to credit. Lines are matched
// to the returns by SKU (through the line's item). `unsure` = some item line couldn't be matched while
// replacements exist — then nothing is credited automatically and staff get the exact list.
async function creditPlan(order, inv) {
  const { AppReturn } = require("../../models/Integration_App");
  const swaps = order._id ? await AppReturn.find({ order: order._id, type: { $in: ["replacement", "exchange"] }, stage: { $nin: ["rejected", "cancelled"] } }, { items: 1, number: 1 }).lean() : [];
  const left = new Map(); // SKU → quantity sent as replacement
  for (const r of swaps) for (const i of r.items || []) left.set(String(i.sku || "").toUpperCase(), (left.get(String(i.sku || "").toUpperCase()) || 0) + (i.quantity || 0));
  // R4: items a return already credited on its own (after QC, or "Refund instead") aren't credited again
  const done = order._id ? await AppReturn.find({ order: order._id, "credit.lines.0": { $exists: true } }, { credit: 1 }).lean() : [];
  for (const r of done) for (const i of r.credit.lines || []) left.set(String(i.sku || "").toUpperCase(), (left.get(String(i.sku || "").toUpperCase()) || 0) + (i.quantity || 0));
  const Item = require("../../models/Item");
  const ids = inv.lineItems.filter((l) => l.item).map((l) => l.item);
  const skuOf = new Map((ids.length ? await Item.find({ _id: { $in: ids } }, { sku: 1 }).lean() : []).map((i) => [String(i._id), String(i.sku || "").toUpperCase()]));
  const gross = (l, q) => Math.round(q * (l.rate || 0) * (1 - (l.discount || 0) / 100) * (1 + (l.taxRate || 0) / 100) * 100) / 100;
  const plan = [];
  const skipped = [];
  let unsure = false;
  for (const l of inv.lineItems) {
    const shipping = !l.item && /shipping/i.test(l.name || "");
    if (shipping) {
      plan.push({ line: l, qty: swaps.length ? 0 : l.quantity, shipping: true });
      if (swaps.length) skipped.push({ name: l.name, quantity: l.quantity, amount: gross(l, l.quantity), shipping: true });
      continue;
    }
    const sku = l.item ? skuOf.get(String(l.item)) : "";
    if ((swaps.length || done.length) && !sku) unsure = true;
    const out = Math.min(l.quantity, left.get(sku) || 0);
    if (out) left.set(sku, (left.get(sku) || 0) - out);
    plan.push({ line: l, qty: l.quantity - out });
    if (out) skipped.push({ name: l.name, sku, quantity: out, amount: gross(l, out) });
  }
  return { swaps: swaps.length + done.length, plan, skipped, unsure, partial: plan.some((p) => p.qty !== p.line.quantity) };
}

async function creditNoteFor(ctx, order, store, { plan, restock: putBack = true, reason = "Sales Return", note = "", notes = "" } = {}) {
  const inv = await Invoice.findById(order.invoice).lean();
  if (!inv || ["void", "draft"].includes(inv.status)) return null;
  // Stock comes back for every stock-tracked product (not a marketplace seller's), whatever its Shopify setting.
  const Item = require("../../models/Item");
  const ids = inv.lineItems.filter((l) => l.item).map((l) => l.item);
  const restock = new Set(
    putBack && ids.length ? (await Item.find({ _id: { $in: ids }, trackInventory: true }, { _id: 1, seller: 1 }).lean()).filter((i) => !i.seller).map((i) => String(i._id)) : []
  );
  const { call } = require("../import/commit");
  const iso = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const cn = await call(require("../../routes/creditNotes"), "POST", "/", ctx, {
    customer: String(inv.customer),
    invoice: String(inv._id),
    date: iso,
    status: "open",
    reason,
    placeOfSupply: inv.placeOfSupply,
    ...(inv.warehouse ? { warehouse: String(inv.warehouse) } : {}),
    ...(inv.branch ? { branch: String(inv.branch) } : {}),
    // part credit (some items replaced): no rounding adjustment — it belonged to the whole invoice
    adjustment: plan?.partial ? 0 : inv.adjustment || 0,
    ...(inv.ledger ? { ledger: String(inv.ledger) } : {}),
    lineItems: (plan ? plan.plan.filter((p) => p.qty > 0).map((p) => ({ ...p.line, quantity: p.qty })) : inv.lineItems).map((l) => ({ item: l.item && restock.has(String(l.item)) ? String(l.item) : null, name: l.name, description: l.description || "", hsnSac: l.hsnSac || "", unit: l.unit || "", quantity: l.quantity, rate: l.rate, discount: l.discount || 0, taxRate: l.taxRate || 0, ...(l.account ? { account: l.account } : {}) })),
    customerNotes: notes || `Return of ${order.channel === "amazon" ? "Amazon" : order.channel === "flipkart" ? "Flipkart" : "Shopify"} order ${order.name}${order.shipment?.awb ? ` (AWB ${order.shipment.awb})` : ""}${note ? ` — ${note}` : ""}`,
  });
  return cn;
}

// The part that talks to Shopify and makes the credit note (slow: several network calls).
async function finishReturn(ctx, order, store, was, { shopifyDone = false, credit = true } = {}) {
  const out = { warning: "" };
  // Inventory-only Flipkart channel (Flipkart 2): no invoice / credit note — the units come off the day's stock-out
  // adjustment they went out on.
  if (require("../flipkart/stockOut").isInventoryOnly(order)) {
    try {
      const no = await require("../flipkart/stockOut").reverseStockOut(order);
      if (no) out.warning = `Stock back: taken off adjustment ${no}`;
    } catch (e) {
      out.error = `Stock not put back: ${e.message}`;
    }
    return out;
  }
  if (!shopifyDone && (order.channel || "shopify") === "shopify" && store?.connected && was !== "ready_to_ship")
    try {
      const id = order.shopifyReturnId || (await createInShopify(store, order, was === "rto" ? "RTO — returned by courier" : "Returned"));
      order.shopifyReturnId = id;
      await closeInShopify(store, id);
    } catch (e) {
      out.warning = `Closed in OrdexaGo; Shopify: ${e.message}`;
    }
  // Items that went out as a replacement / exchange are not a sale reversed: they aren't credited. The other
  // items of the order (e.g. a refund return on another line) still get their credit note (India, 5 Dec 2026).
  if (!credit) {
    out.warning = [out.warning, "Stock and the credit note follow the quality check (Customer App → Inwarding & QC)"].filter(Boolean).join(" · ");
    return out;
  }
  // Flipkart order whose refund came in with the monthly import first (money-only credit note): the scan puts the
  // stock back with a "Sales return" adjustment, once.
  if (order.channel === "flipkart" && order.returnCreditNote && order.flipkart?.importedCn && !order.returnRestock?.adjustment) {
    try {
      const inv = order.invoice ? await Invoice.findById(order.invoice, { lineItems: 1, invoiceNumber: 1, organization: 1 }).lean() : null;
      const lines = (inv?.lineItems || []).filter((l) => l.item).map((l) => ({ item: String(l.item), quantityAdjusted: l.quantity }));
      if (lines.length) {
        const claim = await ShopifyOrder.updateOne({ _id: order._id, "returnRestock.adjustment": { $exists: false } }, { $set: { returnRestock: { claimedAt: new Date() } } });
        if (claim.modifiedCount) {
          const { call } = require("../import/commit");
          const day = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
          const adj = await call(require("../../routes/inventoryAdjustments"), "POST", "/", { ...ctx, org: inv.organization }, { mode: "quantity", date: day, reason: "Sales return", account: "cogs", status: "adjusted", reference: `Return ${order.name} (invoice ${inv.invoiceNumber}; credit note from the Flipkart import)`, lines });
          order.returnRestock = { adjustment: String(adj._id), number: adj.referenceNumber || adj.number || "", at: new Date(), by: ctx.user?.name || "" };
          out.warning = [out.warning, "Credit note came with the Flipkart import — stock put back now"].filter(Boolean).join(" · ");
        }
      }
    } catch (e) {
      out.error = `Stock not put back: ${e.message}`;
    }
    return out;
  }
  let plan = null;
  if (order.invoice && !order.returnCreditNote) {
    const inv = await Invoice.findById(order.invoice).lean();
    if (inv) plan = await creditPlan(order, inv);
    if (plan?.swaps) {
      const money = (n) => `₹${Number(n).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const list = plan.skipped.map((x) => `${x.quantity} × ${x.sku || x.name} (${money(x.amount)})`).join(", ");
      if (plan.unsure) {
        // some invoice line has no item to match — don't guess: list every line for staff
        const all = plan.plan.map((p) => `${p.line.quantity} × ${p.line.name}`).join(", ");
        out.warning = [out.warning, `Replacement on this order and some invoice lines couldn't be matched to items: no credit note made. Credit by hand only the refunded items — invoice lines: ${all}; replaced: ${list || "see the return"}`].filter(Boolean).join(" · ");
        return out;
      }
      if (list) out.warning = [out.warning, `Not credited (sent as replacement / exchange, or already credited by its return): ${list}`].filter(Boolean).join(" · ");
      if (!plan.plan.some((p) => p.qty > 0)) return out;
    }
  }
  if (order.invoice && store?.returnCreditNote !== false && !order.returnCreditNote) {
    try {
      const cn = await creditNoteFor({ ...ctx, org: order.invoiceOrg || ctx.org }, order, store, plan?.swaps ? { plan } : {});
      if (cn) {
        order.returnCreditNote = cn._id;
        out.creditNote = cn.number;
        if (!cn.lineItems?.some((l) => l.item)) out.warning = [out.warning, "No stock put back (the products don't track stock)"].filter(Boolean).join(" · ");
      }
    } catch (e) {
      out.error = `Credit note not made: ${e.message}`;
    }
  }
  return out;
}

/**
 * Close a return. With { background: true } the order is marked returned straight away and the
 * Shopify return + credit note are finished afterwards (result saved in order.returnSync).
 */
async function markReturnClosed(ctx, order, store, { background = false, shopifyDone = false } = {}) {
  const retry = order.status === "returned" && order.returnSync?.state === "error";
  if (order.status === "returned" && !retry) return { already: true };
  if (!retry && !["shipped", "delivered", "rto", "return_created", "ready_to_ship"].includes(order.status)) throw new Error(`Order is ${order.status.replace(/_/g, " ")}, not out for delivery or returned`);
  const was = retry ? order.returnSync?.was || "returned" : order.status;
  order.status = "returned";
  if (!retry) order.returnedAt = new Date();
  order.statusChangedAt = new Date();
  // New returns process on: the scan receives the return record and stock + credit note follow the quality check.
  // Off (as before): the scan itself makes the credit note and puts the stock back.
  const qcFlow = await require("../integration/switches").isOn(order.organization, "newReturns");
  if (qcFlow)
    await require("../returns/service")
      .closeOrderReturn(order, { by: ctx.user?.name || "staff", was })
      .catch((e) => console.error(`[returns] close records for ${order.name}: ${e.message}`));
  const run = async () => {
    const r = await finishReturn(ctx, order, store, was, { shopifyDone, credit: !qcFlow });
    // new returns process + "scan closes the return": stock back and credit note now, like today's scan
    if (qcFlow) {
      const done = await require("../returns/service").scanClose(order, { by: ctx.user?.name || "staff" });
      const bad = done.filter((x) => !x.ok);
      if (done.length && !bad.length) r.warning = String(r.warning || "").replace(/ ?·? ?Stock and the credit note follow the quality check \(Customer App → Inwarding & QC\)/, "").replace(/^ · /, "");
      if (bad.length) r.warning = [r.warning, ...bad.map((x) => `${x.number}: ${x.error}`)].filter(Boolean).join(" · ");
      const cn = (await require("../../models/ShopifyOrder").findById(order._id, { returnCreditNote: 1 }).lean())?.returnCreditNote;
      if (cn && !r.creditNote) {
        const c = await require("../../models/CreditNote").findById(cn, { number: 1 }).lean();
        if (c) r.creditNote = c.number;
      }
    }
    order.returnSync = { state: r.error ? "error" : "done", message: [r.warning, r.error].filter(Boolean).join(" · "), creditNoteNumber: r.creditNote || order.returnSync?.creditNoteNumber || "", at: new Date(), was };
    order.markModified("returnSync");
    await order.save();
    return r;
  };
  if (background) {
    order.returnSync = { state: "pending", message: "", at: new Date(), was };
    order.markModified("returnSync");
    await order.save();
    setImmediate(() => run().catch(async (e) => {
      console.error(`Return ${order.name} sync failed:`, e.message);
      await ShopifyOrder.updateOne({ _id: order._id }, { returnSync: { state: "error", message: e.message, at: new Date(), was } }).catch(() => {});
    }));
    return { was, pending: true };
  }
  const r = await run();
  if (r.error) throw new Error(r.error);
  return { ...r, was };
}

// Find an order from scanned AWB / order numbers, in one query (a label can hold several barcodes).
// The AWB among the codes the camera read from one label (a label also carries 2-D codes such as Amazon's
// "SE8XhHOV1z_001_v", which aren't AWBs): the first that looks like an AWB, numbers-only ones first. "" if none.
function awbOf(codes) {
  const ok = (Array.isArray(codes) ? codes : [codes]).map((c) => String(c || "").trim().toUpperCase().replace(/^#/, "")).filter((c) => /^[A-Z0-9-]{6,40}$/.test(c));
  return ok.find((c) => /^\d{8,20}$/.test(c)) || ok.find((c) => /\d/.test(c)) || ok[0] || "";
}

async function findByCode(org, codes) {
  const list = (Array.isArray(codes) ? codes : [codes]).map((c) => String(c || "").trim()).filter(Boolean).slice(0, 10);
  if (!list.length) return null;
  const awbs = new Set();
  const names = new Set();
  const nums = new Set();
  for (const c of list) {
    const bare = c.replace(/^#/, "");
    [c, bare, bare.toUpperCase(), bare.toLowerCase()].forEach((x) => awbs.add(x));
    [`#${bare}`, bare].forEach((x) => names.add(x));
    if (/^\d{1,12}$/.test(bare)) nums.add(Number(bare));
  }
  const found = await ShopifyOrder.find({
    organization: org,
    $or: [{ "shipment.awb": { $in: [...awbs] } }, { "reverse.awb": { $in: [...awbs] } }, { "extraShipments.awb": { $in: [...awbs] } }, { "cancelledShipments.awb": { $in: [...awbs] } }, { "pastShipments.awb": { $in: [...awbs] } }, { name: { $in: [...names] } }, ...(nums.size ? [{ orderNumber: { $in: [...nums] } }] : [])],
  }).limit(10);
  if (!found.length) return null;
  // Prefer an AWB match (in the order the codes were given), then an order number.
  for (const c of list) {
    const bare = c.replace(/^#/, "").toUpperCase();
    const byAwb = found.find((o) => String(o.shipment?.awb || "").toUpperCase() === bare);
    if (byAwb) return byAwb;
  }
  return found[0];
}

module.exports = {
  returnTrackingToShopify, markReturnCreated, markReturnClosed, findByCode, awbOf, creditPlan, creditNoteFor };
