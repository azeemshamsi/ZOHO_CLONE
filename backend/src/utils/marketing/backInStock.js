/**
 * H (app team, 27 Dec 2026): back in stock. The app sends back_in_stock_request; OrdexaGo keeps a StockAlert and
 * checks every 15 minutes whether the item has units for sale again (the same number GET /stock gives). When it
 * does, it records a "back_in_stock" event for each shopper who asked (once per request), which starts the
 * "Back in stock" journey (push, then WhatsApp if the push didn't reach them). Requests older than 60 days expire.
 * A person who already has a waiting request for the same SKU doesn't get a second one.
 */
const StockAlert = require("../../models/StockAlert");

const DAY = 86400000;
const KEEP_DAYS = 60;

async function fromRequest(ev) {
  if (!ev || ev.kind !== "back_in_stock_request" || ev.state !== "accepted") return null;
  const p = ev.props?.product || ev.props?.items?.[0] || {};
  const sku = String(p.sku || "").trim();
  if (!sku || (!ev.phone && !ev.deviceId)) return null;
  const who = ev.phone ? { phone: ev.phone } : { deviceId: ev.deviceId };
  if (await StockAlert.exists({ organization: ev.organization, sku, ...who, state: "waiting" })) return null;
  return StockAlert.create({ organization: ev.organization, sku, handle: p.handle || "", title: p.title || "", url: p.url || "", ...who, name: ev.name || "", event: ev._id, state: "waiting" });
}

// Units for sale per SKU (as GET /stock): { sku → number | null (no such item) }
async function availableOf(org, skus) {
  const Item = require("../../models/Item");
  const all = await Item.find({ organization: org }, { sku: 1, shopifyLinks: 1 }).lean();
  const want = new Map();
  for (const s of skus) {
    const it = all.find((i) => String(i.sku).toLowerCase() === s.toLowerCase() || (i.shopifyLinks || []).some((l) => String(l.sku).toLowerCase() === s.toLowerCase()));
    if (it) want.set(s, it._id);
  }
  const { stockView } = require("../stockview");
  const sv = want.size ? await stockView(org, { itemIds: [...want.values()] }) : { rows: [] };
  const byId = new Map(sv.rows.map((r) => [String(r._id), r]));
  return Object.fromEntries(skus.map((s) => [s, want.has(s) ? Math.max(0, Math.floor(byId.get(String(want.get(s)))?.shopifyIfOn ?? 0)) : null]));
}

async function tick(now = Date.now(), { availableOf: avail = availableOf } = {}) {
  await StockAlert.updateMany({ state: "waiting", createdAt: { $lt: new Date(now - KEEP_DAYS * DAY) } }, { $set: { state: "expired" } });
  const waiting = await StockAlert.find({ state: "waiting" }).limit(2000).lean();
  const byOrg = new Map();
  for (const a of waiting) byOrg.set(String(a.organization), [...(byOrg.get(String(a.organization)) || []), a]);
  const EV = require("./eventStore");
  let n = 0;
  for (const list of byOrg.values()) {
    const org = list[0].organization;
    const stock = await avail(org, [...new Set(list.map((a) => a.sku))]).catch(() => ({}));
    for (const a of list) {
      const units = stock[a.sku];
      if (units === null) {
        await StockAlert.updateOne({ _id: a._id, state: "waiting" }, { $set: { state: "no_item" } });
        continue;
      }
      if (!(units > 0)) continue;
      const u = await StockAlert.updateOne({ _id: a._id, state: "waiting" }, { $set: { state: "sent", sentAt: new Date(now), available: units } });
      if (!u.modifiedCount && u.modifiedCount !== undefined) continue;
      await EV.record(org, { kind: "back_in_stock", source: "stock", uniqueId: `bis:${a._id}`, phone: a.phone, deviceId: a.deviceId, name: a.name, props: { product: { sku: a.sku, handle: a.handle, title: a.title, url: a.url }, available: units }, at: new Date(now) }).catch((e) => console.error(`[back in stock] ${a.sku}: ${e.message}`));
      n++;
    }
  }
  return n;
}

module.exports = { KEEP_DAYS, fromRequest, availableOf, tick };
