/**
 * Stock to Amazon: every 15 minutes, each self-ship (MFN) Amazon listing whose SKU matches an OrdexaGo item of the
 * Amazon account's company gets the same quantity OrdexaGo sends to Shopify for that item (items with Shopify sync on,
 * stock-tracked or not: stock + virtual stock − reserved), else — a stock-tracked item without Shopify sync — its
 * available stock (on hand − reserved − the item's buffer); then less the Amazon
 * buffer). FBA listings, SKUs without a matching item and items that don't track stock are never touched.
 * The list of Amazon listings (SKU, product type, Amazon's quantity) is read once a day with the Listings Items
 * API; only quantities that differ from the last one sent are sent. Nothing is sent while the sync is off; the
 * preview shows what would be sent.
 */
const AmazonAccount = require("../../models/AmazonAccount");
const { call } = require("./client");

const LISTINGS = "/listings/2021-08-01/items";
const DAY = 86400000;

// Every listing of the seller on the marketplace: { sku: { productType, mfn, amazonQty, title } }.
async function readListings(acc) {
  if (!acc.sellerId) throw new Error("Enter the Seller ID (Merchant Token) — Seller Central → Settings → Account Info");
  const out = {};
  let pageToken = "";
  for (let page = 0; page < 500; page++) {
    const r = await call(acc, "GET", `${LISTINGS}/${encodeURIComponent(acc.sellerId.trim())}`, {
      query: { marketplaceIds: acc.marketplaceId, includedData: "summaries,fulfillmentAvailability", pageSize: 20, ...(pageToken ? { pageToken } : {}) },
    });
    for (const it of r.items || []) {
      const s = (it.summaries || [])[0] || {};
      const fa = (it.fulfillmentAvailability || []).find((f) => f.fulfillmentChannelCode === "DEFAULT");
      out[it.sku] = { productType: s.productType || "", title: s.itemName || "", mfn: !!fa, amazonQty: fa ? Number(fa.quantity) || 0 : null };
    }
    pageToken = r.pagination?.nextToken || "";
    if (!pageToken) break;
  }
  return out;
}

// SKU → what OrdexaGo would send, for the account's company.
async function plan(acc, listings, { withItems = false } = {}) {
  const { stockView } = require("../stockview");
  const { skuMatcher } = require("../import/amazonImport");
  const { rows } = await stockView(acc.organization);
  const match = skuMatcher(rows.filter((r) => r.active));
  const buffer = Math.max(0, Number(acc.stockSync?.buffer) || 0);
  const out = [];
  for (const [sku, l] of Object.entries(listings || {})) {
    const it = match(sku);
    const linked = !!it && (it.amazonSkus || []).some((x) => String(x).trim().toLowerCase() === sku.trim().toLowerCase());
    const row = { sku, title: l?.title || "", amazonQty: l?.amazonQty ?? null, item: it ? it.name : "", itemId: it ? String(it._id) : "", itemSku: it ? it.sku : "", linked, mfn: !!l?.mfn };
    if (!l?.mfn) out.push({ ...row, skip: "FBA (Amazon ships it)" });
    else if (!it) out.push({ ...row, skip: "No OrdexaGo item with this SKU" });
    else if (!it.trackInventory && !it.shopifySync) out.push({ ...row, skip: "Item doesn't track stock (and doesn't sync to Shopify)" });
    else if (!l.productType) out.push({ ...row, skip: "Amazon gave no product type" });
    else {
      // what Shopify gets (same as the website), else the stock available
      const base = it.shopifySync ? it.shopify ?? 0 : it.available;
      out.push({ ...row, available: base, from: it.shopifySync ? "shopify" : "stock", send: Math.max(0, Math.floor(base - buffer)) });
    }
  }
  out.sort((a, b) => (a.skip ? 1 : 0) - (b.skip ? 1 : 0) || a.sku.localeCompare(b.sku));
  if (!withItems) return out;
  // items that can be linked to an Amazon SKU (active, stock-tracked)
  const items = rows.filter((r) => r.active).map((r) => ({ _id: String(r._id), name: r.name, sku: r.sku || "", available: r.shopifySync ? r.shopify ?? 0 : r.trackInventory ? r.available : null, sync: r.shopifySync, tracked: r.trackInventory }));
  return { rows: out, items };
}

async function listingsFor(acc, { fresh = false } = {}) {
  const st = acc.stockSync || {};
  if (!fresh && st.listings && st.listingsAt && Date.now() - new Date(st.listingsAt) < DAY) return st.listings;
  const l = await readListings(acc);
  // a fresh list carries Amazon's own quantities, so compare with those again
  acc.stockSync = { ...plain(acc.stockSync), listings: l, listingsAt: new Date(), pushed: {} };
  return l;
}
const plain = (x) => (x?.toObject ? x.toObject() : { ...(x || {}) });

async function preview(acc, { fresh = true } = {}) {
  const listings = await listingsFor(acc, { fresh });
  const r = await plan(acc, listings, { withItems: true });
  acc.markModified?.("stockSync");
  await acc.save();
  return r;
}

async function patchQty(acc, sku, productType, quantity) {
  const r = await call(acc, "PATCH", `${LISTINGS}/${encodeURIComponent(acc.sellerId.trim())}/${encodeURIComponent(sku)}`, {
    query: { marketplaceIds: acc.marketplaceId, issueLocale: "en_US" },
    body: { productType, patches: [{ op: "replace", path: "/attributes/fulfillment_availability", value: [{ fulfillment_channel_code: "DEFAULT", quantity }] }] },
  });
  const errs = (r.issues || []).filter((i) => i.severity === "ERROR");
  if (r.status && r.status !== "ACCEPTED") throw new Error(errs.map((i) => i.message).join("; ") || r.status);
}

async function syncStock(acc) {
  const st = plain(acc.stockSync);
  acc.stockSync = { ...st, running: true, startedAt: new Date(), updated: 0, failed: 0, error: "", errors: [] };
  acc.markModified?.("stockSync");
  await acc.save();
  const res = { updated: 0, failed: 0, errors: [], error: "" };
  let pushed = { ...(st.pushed || {}) };
  try {
    const listings = await listingsFor(acc);
    pushed = { ...(acc.stockSync.pushed || {}) };
    for (const r of await plan(acc, listings)) {
      if (r.skip) continue;
      const last = pushed[r.sku] ?? listings[r.sku]?.amazonQty;
      if (last === r.send) continue;
      try {
        await patchQty(acc, r.sku, listings[r.sku].productType, r.send);
        pushed[r.sku] = r.send;
        res.updated++;
      } catch (e) {
        res.failed++;
        if (res.errors.length < 20) res.errors.push(`${r.sku}: ${e.message}`);
      }
    }
  } catch (e) {
    res.error = e.message;
  }
  acc.stockSync = { ...plain(acc.stockSync), ...res, pushed, running: false, finishedAt: new Date() };
  acc.markModified?.("stockSync");
  await acc.save();
  return acc.stockSync;
}

async function syncAllStock() {
  for (const acc of await AmazonAccount.find({ connected: true, "stockSync.on": true })) {
    if (acc.stockSync?.running && acc.stockSync.startedAt > new Date(Date.now() - 60 * 60000)) continue;
    await syncStock(acc).catch((e) => console.error("Amazon stock sync failed:", e.message));
  }
}

module.exports = { readListings, plan, preview, syncStock, syncAllStock, patchQty };
