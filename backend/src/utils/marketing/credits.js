/**
 * M5 — store credit rules: earning, waiting, approval, giving (Shopify store credit), cancelling and reversing.
 *   earn     — an accepted order event (eventStore) offered to the active rules: trigger, payment, first order,
 *              minimum value. One award per rule + order (unique index; a second event changes nothing).
 *   wait     — given `delayDays` after the event; the order cancelled / RTO / returned meanwhile → cancelled.
 *   approve  — manual rules wait for staff (approve / reject). Nothing money-like happens automatically unless the
 *              rule says "auto" AND the owner's switch "Store credit rules can give credit" is on.
 *   give     — claimed first (status issuing), then Shopify storeCreditAccountCredit. A clear "no" → failed (staff
 *              may try again); no clear answer (timeout, network) → needs_attention: staff check Shopify and mark
 *              it given or try again — never retried by itself, so credit is never given twice.
 *   reverse  — the order came back after the credit was given → reverse_needed; staff take it back (debit) or keep it.
 *   test copy (SANDBOX=1): Shopify is never called; given credit gets txId "sandbox".
 */
const CreditRule = require("../../models/CreditRule");
const CreditAward = require("../../models/CreditAward");
const sandbox = require("../../config/sandbox");

const DAY = 86400000;
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const BACK = new Set(["order_cancelled", "order_rto", "return_event"]);

function amountOf(rule, value) {
  const rw = rule.reward || {};
  const tiers = [...(rw.tiers || [])].filter((t) => Number(t.value) > 0).sort((a, b) => b.minValue - a.minValue);
  const tier = tiers.find((t) => value >= (Number(t.minValue) || 0));
  const v = tier ? Number(tier.value) : Number(rw.value) || 0;
  if (!(v > 0)) return 0;
  let amt = rw.type === "fixed" ? v : value * (v / 100);
  if (rw.type !== "fixed" && Number(rw.max) > 0) amt = Math.min(amt, Number(rw.max));
  return r2(amt);
}

function problems(rule) {
  const out = [];
  const rw = rule.reward || {};
  if (!(Number(rw.value) > 0) && !(rw.tiers || []).some((t) => Number(t.value) > 0)) out.push("Set how much credit");
  if (rw.type === "percent" && (Number(rw.value) > 50 || (rw.tiers || []).some((t) => Number(t.value) > 50))) out.push("A percentage over 50% looks like a mistake");
  if (rw.type === "percent" && !(Number(rw.max) > 0)) out.push("Set the most a percentage credit can be (₹)");
  return out;
}

const hist = (status, by, note = "") => ({ status, at: new Date(), by, note });
async function setStatus(a, status, by, note = "", extra = {}, from = null) {
  const q = { _id: a._id, ...(from ? { status: { $in: [].concat(from) } } : {}) };
  const u = await CreditAward.updateOne(q, { $set: { status, ...extra }, $push: { history: hist(status, by, note) } });
  return u.modifiedCount === 1;
}

async function isFirstOrder(ev) {
  const MarketingEvent = require("../../models/MarketingEvent");
  return (await MarketingEvent.countDocuments({ organization: ev.organization, kind: "order_placed", phone: ev.phone, state: "accepted" })) <= 1;
}

// Every accepted event (eventStore.record).
async function onEvent(ev, now = Date.now()) {
  if (!ev || ev.state !== "accepted" || !ev.order) return { earned: 0, cancelled: 0 };
  const connected = require("mongoose").connection.readyState === 1 || Object.prototype.hasOwnProperty.call(CreditRule, "find");
  if (!connected) return { earned: 0, cancelled: 0 };
  const org = ev.organization;
  let cancelled = 0;
  // a return counts only once the parcel is back and it's a refund-type return (a replacement keeps the credit)
  const back = BACK.has(ev.kind) && (ev.kind !== "return_event" || (ev.props?.event === "return.closed" && ["return", "refund_only"].includes(ev.props?.type)));
  if (ev.kind === "return_event" && !back) return { earned: 0, cancelled: 0 };
  if (back) {
    for (const a of await CreditAward.find({ organization: org, order: ev.order }).lean()) {
      if (["waiting", "awaiting_approval", "failed"].includes(a.status)) {
        if (await setStatus(a, "cancelled", "OrdexaGo", `order ${ev.kind.replace(/_/g, " ")}`, {}, a.status)) cancelled++;
      } else if (a.status === "issued") await setStatus(a, "reverse_needed", "OrdexaGo", `order ${ev.kind.replace(/_/g, " ")} after the credit was given`, {}, "issued");
    }
    return { earned: 0, cancelled };
  }
  const rules = await CreditRule.find({ organization: org, status: "active", trigger: ev.kind }).lean();
  if (!rules.length) return { earned: 0, cancelled };
  if (now - new Date(ev.at).getTime() > 3 * DAY) return { earned: 0, cancelled, held: "event too old" };
  const ShopifyOrder = require("../../models/ShopifyOrder");
  const o = await ShopifyOrder.findById(ev.order).lean();
  if (!o || !String(o.shopifyId || "").startsWith("gid://shopify/Order/")) return { earned: 0, cancelled };
  const value = r2(o.total);
  let earned = 0;
  for (const rule of rules) {
    if (rule.payment === "cod" && o.paymentMode !== "cod") continue;
    if (rule.payment === "prepaid" && o.paymentMode === "cod") continue;
    if (rule.minValue && value < rule.minValue) continue;
    if (rule.firstOrderOnly && !(await isFirstOrder(ev))) continue;
    const amount = amountOf(rule, value);
    if (!(amount > 0)) continue;
    try {
      await CreditAward.create({
        organization: org,
        rule: rule._id,
        ruleName: rule.name,
        order: o._id,
        orderName: o.name || "",
        orderValue: value,
        phone: ev.phone || "",
        name: ev.name || o.customer?.name || "",
        amount,
        status: "waiting",
        dueAt: new Date(now + (Number(rule.delayDays) || 0) * DAY),
        history: [hist("waiting", "OrdexaGo", `earned: ${ev.kind.replace(/_/g, " ")}`)],
      });
      earned++;
    } catch (e) {
      if (e.code !== 11000 && !/duplicate/i.test(e.message)) throw e; // already earned under this rule
    }
  }
  return { earned, cancelled };
}

const UNCLEAR = /timeout|timed out|ECONNRESET|ETIMEDOUT|socket|network|5\d\d|unavailable/i;
// Shopify store credit for the order's customer; debit = take it back.
async function shopifyCredit(a, { debit = false } = {}) {
  if (sandbox.on) return { txId: "sandbox" };
  const ShopifyOrder = require("../../models/ShopifyOrder");
  const o = await ShopifyOrder.findById(a.order).lean();
  if (debit) {
    const ShopifyStore = require("../../models/ShopifyStore");
    const { gql } = require("../shopify/client");
    const store = await ShopifyStore.findOne({ organization: o.organization });
    if (!store?.connected) throw new Error("The Shopify store isn't connected");
    const d = await gql(store, `query($id: ID!) { order(id: $id) { customer { id } } }`, { id: o.shopifyId });
    const r = await gql(store, `mutation($id: ID!, $d: StoreCreditAccountDebitInput!) { storeCreditAccountDebit(id: $id, debitInput: $d) { storeCreditAccountTransaction { id } userErrors { message } } }`, { id: d.order?.customer?.id, d: { debitAmount: { amount: String(a.amount), currencyCode: "INR" } } });
    const errs = r.storeCreditAccountDebit?.userErrors || [];
    if (errs.length) throw Object.assign(new Error(errs.map((x) => x.message).join("; ")), { clear: true });
    return { txId: r.storeCreditAccountDebit?.storeCreditAccountTransaction?.id || "" };
  }
  const { addStoreCredit } = require("./journeys");
  const rule = await CreditRule.findById(a.rule).lean();
  const r = await addStoreCredit(o.organization, o, a.amount, rule?.expiryDays || 0);
  return { txId: r.txId, expiresAt: r.expiresAt };
}

async function give(a, by) {
  // claim: only one giver
  if (!(await setStatus(a, "issuing", by, "", { error: "" }, ["waiting", "awaiting_approval", "failed"]))) return { skipped: "already handled" };
  try {
    const r = await shopifyCredit(a);
    await setStatus(a, "issued", by, sandbox.on ? "test copy: Shopify not called" : "", { txId: r.txId || "", ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}) }, "issuing");
    await require("./orderPush").creditPush({ ...a, ...(r.expiresAt ? { expiresAt: r.expiresAt } : {}) }, "added").catch(() => {});
    return { issued: true };
  } catch (e) {
    const unclear = !/permission|scope|access|connected|customer account|userErrors|invalid|not found/i.test(e.message) && UNCLEAR.test(e.message);
    await setStatus(a, unclear ? "needs_attention" : "failed", by, e.message.slice(0, 300), { error: e.message.slice(0, 300) }, "issuing");
    return { [unclear ? "unclear" : "failed"]: e.message };
  }
}

// Every 5 minutes: due awards — manual rules go to approval, auto rules are given (switch on).
async function tick(now = Date.now()) {
  const due = await CreditAward.find({ status: "waiting", dueAt: { $lte: new Date(now) } }).limit(200).lean();
  const rules = new Map();
  let n = 0;
  for (const a of due) {
    const k = String(a.rule);
    if (!rules.has(k)) rules.set(k, await CreditRule.findById(a.rule).lean());
    const rule = rules.get(k);
    if (!rule || rule.status === "archived") {
      await setStatus(a, "cancelled", "OrdexaGo", "rule archived", {}, "waiting");
      continue;
    }
    if (rule.status !== "active") continue; // paused: waits
    if (rule.approval === "manual") {
      await setStatus(a, "awaiting_approval", "OrdexaGo", "due — waiting for staff approval", {}, "waiting");
      continue;
    }
    if (!(await require("../integration/switches").isOn(a.organization, "storeCredit"))) continue; // switch off: waits
    await give(a, "OrdexaGo (auto)");
    n++;
  }
  // App push 3 days before given credit expires (once each; switch pushStoreCredit)
  const soon = await CreditAward.find({ status: "issued", expiresAt: { $gt: new Date(now), $lte: new Date(now + 3 * 86400000) } }).limit(200).lean();
  for (const a of soon) await require("./orderPush").creditPush(a, "expiring").catch(() => {});
  return n;
}

// Staff actions on one award.
async function act(a, action, { by, note = "" } = {}) {
  const SW = require("../integration/switches");
  if (["approve", "retry"].includes(action) && !(await SW.isOn(a.organization, "storeCredit"))) throw Object.assign(new Error("The switch “Store credit rules can give credit” is off (Customer App → Switches)"), { status: 409 });
  switch (action) {
    case "approve":
      if (a.status !== "awaiting_approval") throw Object.assign(new Error("Only credit waiting for approval can be approved"), { status: 409 });
      return give(a, by);
    case "retry":
      if (!["failed", "needs_attention"].includes(a.status)) throw Object.assign(new Error("Only failed credit can be tried again"), { status: 409 });
      if (a.status === "needs_attention") {
        if (!note) throw Object.assign(new Error("Say that you checked Shopify and it wasn't given"), { status: 400 });
        await setStatus(a, "failed", by, `checked Shopify: not given — ${note}`, {}, "needs_attention");
      }
      return give({ ...a, status: "failed" }, by);
    case "reject":
      if (!["waiting", "awaiting_approval", "failed", "needs_attention"].includes(a.status)) throw Object.assign(new Error("This credit can't be rejected now"), { status: 409 });
      if (!note) throw Object.assign(new Error("Say why"), { status: 400 });
      return { ok: await setStatus(a, "rejected", by, note, {}, a.status) };
    case "mark_issued":
      if (a.status !== "needs_attention") throw Object.assign(new Error("Only credit with no clear answer can be marked as given"), { status: 409 });
      return { ok: await setStatus(a, "issued", by, `checked Shopify: given${note ? ` — ${note}` : ""}`, {}, "needs_attention") };
    case "reverse": {
      if (a.status !== "reverse_needed") throw Object.assign(new Error("Only credit marked 'take back' can be reversed"), { status: 409 });
      if (!(await setStatus(a, "reversing", by, note, {}, "reverse_needed"))) return { skipped: "already handled" };
      try {
        const r = await shopifyCredit(a, { debit: true });
        return { ok: await setStatus(a, "reversed", by, sandbox.on ? "test copy: Shopify not called" : "", { reverseTxId: r.txId || "" }, "reversing") };
      } catch (e) {
        await setStatus(a, "reverse_needed", by, `not taken back: ${e.message}`.slice(0, 300), { error: e.message.slice(0, 300) }, "reversing");
        throw Object.assign(new Error(`Shopify didn't take it back: ${e.message}`), { status: 502 });
      }
    }
    case "keep":
      if (a.status !== "reverse_needed") throw Object.assign(new Error("Nothing to keep"), { status: 409 });
      return { ok: await setStatus(a, "issued", by, `kept: ${note || "staff decided"}`, {}, "reverse_needed") };
    default:
      throw Object.assign(new Error("Unknown action"), { status: 400 });
  }
}

module.exports = { amountOf, problems, onEvent, tick, give, act, BACK };
