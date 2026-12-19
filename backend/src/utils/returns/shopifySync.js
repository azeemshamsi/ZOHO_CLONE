/**
 * R5 — returns kept the same in OrdexaGo and Shopify (only while the owner's switch "New returns process" is on).
 *
 * OrdexaGo → Shopify (when a return changes stage):
 *   accepted      → a Shopify return for the same lines (their fulfilment lines, the reason mapped to Shopify's reason
 *                   list), or, for a return that came from Shopify as a request, Shopify's "approve".
 *   rejected      → Shopify "decline" (a requested Shopify return).
 *   cancelled     → Shopify "cancel" (an open Shopify return).
 *   QC done / refund / completed → Shopify "close".
 *   The customer is never notified by Shopify (OrdexaGo and the app tell them). Every failure is written on the
 *   return's timeline; nothing is retried blindly.
 * Shopify → OrdexaGo (webhooks returns/request, approve, decline, cancel, close, reopen, update):
 *   a return made in Shopify (customer account page or Shopify admin) becomes a return in the same list
 *   (source "shopify"), flagged "duplicate of RR-…" when the order already has an open return; a known return
 *   follows Shopify's approve / decline / cancel — never moved back once it is received or through QC (only a
 *   timeline line then).
 * Test copy (SANDBOX=1): Shopify is never called; the timeline says what would have been sent.
 */
const { AppReturn } = require("../../models/Integration_App");
const ShopifyOrder = require("../../models/ShopifyOrder");
const ShopifyStore = require("../../models/ShopifyStore");
const sandbox = require("../../config/sandbox");
const E = require("./engine");

const AFTER_RECEIPT = new Set(["received", "qc_completed", "refund_waiting", "refund_pending", "refunded", "completed"]);
// our reason codes ↔ Shopify's standard reason handles
const REASON_TO_SHOPIFY = { damaged_in_transit: /damag|defect/, defective: /defect|damag/, wrong_product: /wrong/, size_colour_exchange: /size|colou?r|fit/, other: /^other$|unwanted|unknown/ };
function reasonFromShopify(handle = "") {
  const h = String(handle).toLowerCase();
  if (/wrong/.test(h)) return "wrong_product";
  if (/defect/.test(h)) return "defective";
  if (/damag/.test(h)) return "damaged_in_transit";
  if (/size|colou?r|fit|style/.test(h)) return "size_colour_exchange";
  return "other";
}

async function storeOf(order) {
  if ((order.channel || "shopify") !== "shopify" || !String(order.shopifyId || "").startsWith("gid://shopify/Order/")) return null;
  const s = await ShopifyStore.findOne({ organization: order.organization });
  return s?.connected ? s : null;
}
const note = (r, text) => AppReturn.collection.updateOne({ _id: r._id }, { $push: { history: { status: r.status, stage: E.stageOf(r), at: new Date(), by: "Shopify sync", note: text.slice(0, 500) } } });
const setShopify = (r, patch) => AppReturn.collection.updateOne({ _id: r._id }, { $set: Object.fromEntries(Object.entries(patch).map(([k, v]) => [`shopify.${k}`, v])) });

async function on(org) {
  return require("../integration/switches").isOn(org, "newReturns");
}

/* ---------------- OrdexaGo → Shopify ---------------- */
async function reasonDefinitions(store) {
  const { gql } = require("../shopify/client");
  const d = await gql(store, `{ returnReasonDefinitions(first: 100) { nodes { id handle } } }`).catch(() => null);
  return d?.returnReasonDefinitions?.nodes || [];
}

async function createInShopify(store, order, r) {
  const { gql } = require("../shopify/client");
  const d = await gql(store, `query($id: ID!) { order(id: $id) { fulfillments(first: 20) { status fulfillmentLineItems(first: 100) { nodes { id quantity lineItem { id } } } } } }`, { id: order.shopifyId });
  const fl = (d.order?.fulfillments || []).filter((f) => f.status !== "CANCELLED").flatMap((f) => f.fulfillmentLineItems?.nodes || []);
  const defs = await reasonDefinitions(store);
  const def = defs.find((x) => REASON_TO_SHOPIFY[r.reason]?.test(x.handle)) || defs.find((x) => /^other$/.test(x.handle)) || defs[0];
  const lines = [];
  for (const it of r.items || []) {
    let left = it.quantity;
    for (const f of fl.filter((x) => x.lineItem?.id === it.lineId)) {
      if (left <= 0) break;
      const q = Math.min(left, f.quantity);
      lines.push({ fulfillmentLineItemId: f.id, quantity: q, returnReasonNote: `${r.number}: ${r.reason}${r.note ? ` — ${r.note}` : ""}`.slice(0, 250), ...(def ? { returnReasonDefinitionId: def.id } : {}) });
      left -= q;
    }
    if (left > 0) throw new Error(`${it.sku || it.title}: not fulfilled in Shopify, so Shopify has nothing to return`);
  }
  const m = await gql(store, `mutation($input: ReturnInput!) { returnCreate(returnInput: $input) { return { id status } userErrors { field message } } }`, { input: { orderId: order.shopifyId, notifyCustomer: false, returnLineItems: lines } });
  const ue = m.returnCreate?.userErrors || [];
  if (ue.length) throw new Error(ue.map((e) => e.message).join("; "));
  return m.returnCreate.return;
}

const MUTATION = {
  approve: [`mutation($input: ReturnApproveRequestInput!) { returnApproveRequest(input: $input) { return { id status } userErrors { message } } }`, (id) => ({ input: { id } }), "returnApproveRequest"],
  decline: [`mutation($input: ReturnDeclineRequestInput!) { returnDeclineRequest(input: $input) { return { id status } userErrors { message } } }`, (id, why) => ({ input: { id, declineReason: "OTHER", declineNote: String(why || "Declined").slice(0, 500), notifyCustomer: false } }), "returnDeclineRequest"],
  cancel: [`mutation($id: ID!) { returnCancel(id: $id) { return { id status } userErrors { message } } }`, (id) => ({ id }), "returnCancel"],
  close: [`mutation($id: ID!) { returnClose(id: $id) { return { id status } userErrors { message } } }`, (id) => ({ id }), "returnClose"],
};
async function run(store, action, id, why) {
  const { gql } = require("../shopify/client");
  const [q, vars, key] = MUTATION[action];
  const d = await gql(store, q, vars(id, why));
  const ue = d[key]?.userErrors || [];
  // already in that state in Shopify: fine
  if (ue.length && !/already|closed|cancel|declin/i.test(ue.map((e) => e.message).join(" "))) throw new Error(ue.map((e) => e.message).join("; "));
  return d[key]?.return?.status || "";
}

// What to do in Shopify for a stage change (null = nothing).
function plan(r, to) {
  const sid = r.shopify?.returnId;
  const st = r.shopify?.status || "";
  if (to === "accepted") return sid ? (st === "REQUESTED" ? "approve" : null) : "create";
  if (to === "rejected") return sid && st === "REQUESTED" ? "decline" : null;
  if (to === "cancelled") return sid && st === "OPEN" ? "cancel" : sid && st === "REQUESTED" ? "decline" : null;
  if (["qc_completed", "refund_pending", "refunded", "completed"].includes(to)) return sid && st === "OPEN" ? "close" : null;
  return null;
}

// Called after a return moved stage (service.move). Never throws.
async function onStage(r0, from, to) {
  try {
    if (r0.source === "import" || !(await on(r0.organization))) return { skipped: "switch off" };
    const r = (await AppReturn.findById(r0._id).lean()) || r0;
    const action = plan(r, to);
    if (!action) return { skipped: "nothing for Shopify" };
    const order = await ShopifyOrder.findById(r.order).lean();
    const shopifyOrder = order && (order.channel || "shopify") === "shopify" && String(order.shopifyId || "").startsWith("gid://shopify/Order/");
    if (!shopifyOrder) return { skipped: "not a Shopify order" };
    if (sandbox.on) return (await note(r, `Test copy: Shopify not called (would ${action} the Shopify return)`), { sandbox: action });
    const store = await storeOf(order);
    if (!store) return { skipped: "store not connected" };
    if (action === "create") {
      // marked first, so the returns/approve webhook of our own return doesn't make a second record
      await setShopify(r, { pending: true, at: new Date() });
      const ret = await createInShopify(store, order, r);
      await setShopify(r, { returnId: ret.id, status: ret.status, pending: false, error: "", at: new Date() });
      await note(r, `Shopify return made (${ret.status.toLowerCase()})`);
      return { done: action, id: ret.id };
    }
    const status = await run(store, action, r.shopify.returnId, r.history?.[r.history.length - 1]?.note);
    await setShopify(r, { status: status || { approve: "OPEN", decline: "DECLINED", cancel: "CANCELED", close: "CLOSED" }[action], error: "", at: new Date() });
    await note(r, `Shopify return ${{ approve: "approved", decline: "declined", cancel: "cancelled", close: "closed" }[action]}`);
    return { done: action };
  } catch (e) {
    await setShopify(r0, { error: e.message, pending: false, at: new Date() }).catch(() => {});
    await note(r0, `Shopify not updated: ${e.message}`).catch(() => {});
    return { error: e.message };
  }
}

/* ---------------- Shopify → OrdexaGo ---------------- */
async function fetchReturn(store, gid) {
  const { gql } = require("../shopify/client");
  const d = await gql(
    store,
    `query($id: ID!) { return(id: $id) { id name status order { id } returnLineItems(first: 50) { nodes { ... on ReturnLineItem { quantity returnReasonNote returnReasonDefinition { handle } fulfillmentLineItem { lineItem { id sku title } } } } } } }`,
    { id: gid },
  );
  return d.return;
}

/**
 * A returns/* webhook. payload = Shopify's body (admin_graphql_api_id, status, order / order_id). `lookup` lets
 * tests pass the return's details instead of asking Shopify.
 */
async function onWebhook(store, topic, payload, { lookup, wait = 2500 } = {}) {
  const org = store.organization;
  if (!(await on(org))) return { skipped: "switch off" };
  const gid = payload?.admin_graphql_api_id || (payload?.id ? `gid://shopify/Return/${payload.id}` : "");
  if (!gid) return { skipped: "no return id" };
  const event = String(topic || "").replace(/^returns\//, "");
  let r = await AppReturn.findOne({ organization: org, "shopify.returnId": gid });
  // our own new return: its id may not be saved yet
  if (!r && wait) {
    await new Promise((ok) => setTimeout(ok, wait));
    r = await AppReturn.findOne({ organization: org, "shopify.returnId": gid });
  }
  if (!r) {
    if (!["request", "approve"].includes(event)) return { skipped: `unknown return (${event})` };
    const info = lookup || (await fetchReturn(store, gid));
    const orderGid = info?.order?.id || payload?.order?.admin_graphql_api_id || (payload?.order_id ? `gid://shopify/Order/${payload.order_id}` : "");
    const order = await ShopifyOrder.findOne({ organization: org, shopifyId: orderGid });
    if (!order) return { skipped: "order not in OrdexaGo yet" };
    // our own return still being made (pending): attach the id, don't make another record
    const mine = await AppReturn.findOne({ order: order._id, "shopify.pending": true });
    if (mine) {
      await setShopify(mine, { returnId: gid, status: String(info?.status || payload.status || "").toUpperCase(), pending: false });
      return { attached: mine.number };
    }
    const lines = new Map((order.lines || []).map((l) => [l.lineId, l]));
    const items = [];
    for (const n of info?.returnLineItems?.nodes || []) {
      const li = n.fulfillmentLineItem?.lineItem;
      if (!li || !(n.quantity > 0)) continue;
      const l = lines.get(li.id) || {};
      const unit = Math.round(((Number(l.unitPrice) || 0) - (Number(l.discount) || 0) / Math.max(1, Number(l.quantity) || 1)) * 100) / 100;
      items.push({ lineId: li.id, sku: li.sku || l.sku || "", title: li.title || l.title || "", quantity: n.quantity, unitPrice: unit, value: Math.round(unit * n.quantity * 100) / 100 });
    }
    if (!items.length) return { skipped: "no lines" };
    const first = (info?.returnLineItems?.nodes || [])[0] || {};
    const open = await AppReturn.findOne({ order: order._id, stage: { $in: E.OPEN_STAGES } }, { number: 1 }).lean();
    const R = require("../integration/rules");
    const RS = require("./service");
    const created = await RS.create({ org, order, policy: await R.policyOf(org), source: "shopify", by: "Shopify", type: "return", reason: reasonFromShopify(first.returnReasonDefinition?.handle), items, note: String(first.returnReasonNote || "").slice(0, 1000), trusted: true, stage: event === "approve" ? "accepted" : "requested" });
    await AppReturn.collection.updateOne({ _id: created._id }, { $set: { shopify: { returnId: gid, status: String(info?.status || payload.status || "").toUpperCase(), name: info?.name || "", at: new Date() }, ...(open ? { duplicateOf: open.number } : {}) } });
    await note(created, `Made in Shopify${info?.name ? ` (${info.name})` : ""}${open ? ` — the order already has ${open.number} open: check it isn't the same return` : ""}`);
    return { created: created.number, duplicateOf: open?.number || "" };
  }
  // a return we know
  const status = String(payload.status || "").toUpperCase();
  if (status) await setShopify(r, { status, at: new Date() });
  const st = E.stageOf(r);
  const target = { approve: "accepted", decline: "rejected", cancel: "cancelled" }[event];
  if (!target || st === target) {
    if (event === "close" || event === "reopen" || event === "update") await note(r, `Shopify: return ${event === "update" ? "updated" : event === "close" ? "closed" : "reopened"}`);
    return { noted: event };
  }
  if (AFTER_RECEIPT.has(st) || !E.canMove(st, target)) {
    await note(r, `Shopify says ${event} — not applied: ${r.number} is ${E.STAGES[st]?.label.toLowerCase() || st}`);
    return { ignored: event };
  }
  await require("./service").move(r, target, { by: "Shopify", note: `${event} in Shopify` });
  return { moved: target };
}

module.exports = { onStage, onWebhook, plan, reasonFromShopify, AFTER_RECEIPT };
