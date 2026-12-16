/**
 * Returns whose stock never came back. Until 16 Dec 2026 a scanned return put stock back only for products with
 * "push stock to Shopify" on (and the store's inventory sync on); for other stock-tracked products the credit note
 * was made without stock. This finds those returns and, on the owner's OK, puts the stock back with an inventory
 * adjustment dated the day the parcel came back (reason "Sales return", valued at the product's cost by the stock
 * engine). Posted credit notes are not changed; each order is fixed once (order.returnRestock).
 * Also: orders scanned back before they were invoiced, and invoiced afterwards, have no return credit note at all —
 * the sale stands and the stock went out. Those get their return credit note (with stock back).
 */
const ShopifyOrder = require("../../models/ShopifyOrder");
const CreditNote = require("../../models/CreditNote");
const Invoice = require("../../models/Invoice");
const Item = require("../../models/Item");

const istDate = (d) => new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10);

// The returned orders (of this store) with stock-tracked products their credit note didn't put back.
async function missing(storeOrg) {
  const orders = await ShopifyOrder.find({ organization: storeOrg, status: "returned" }, { name: 1, returnCreditNote: 1, invoice: 1, invoiceOrg: 1, returnedAt: 1, returnRestock: 1, statusChangedAt: 1 }).lean();
  const out = [];
  for (const o of orders) {
    // invoiced after it came back: no return credit note at all
    if (o.invoice && !o.returnCreditNote) {
      const inv = await Invoice.findById(o.invoice, { lineItems: 1, status: 1, invoiceNumber: 1 }).lean();
      if (inv && !["void", "draft"].includes(inv.status))
        out.push({ id: String(o._id), kind: "no_credit_note", order: o.name, org: String(o.invoiceOrg || storeOrg), creditNote: "", invoiceNumber: inv.invoiceNumber, date: istDate(o.returnedAt || o.statusChangedAt || new Date()), lines: inv.lineItems.filter((l) => l.item).map((l) => ({ item: String(l.item), name: l.name, sku: "", quantity: l.quantity })) });
      continue;
    }
    if (o.returnRestock?.adjustment || !o.returnCreditNote) continue;
    const cn = await CreditNote.findById(o.returnCreditNote, { lineItems: 1, status: 1, number: 1, organization: 1 }).lean();
    if (!cn || cn.status === "void" || cn.status === "draft") continue;
    const inv = o.invoice ? await Invoice.findById(o.invoice, { lineItems: 1 }).lean() : null;
    if (!inv) continue;
    // invoice lines with a product, whose matching credit-note line has no product (= no stock back)
    const want = new Map();
    inv.lineItems.forEach((l, i) => {
      const c = cn.lineItems[i];
      if (!l.item || !c || c.item) return;
      want.set(String(l.item), (want.get(String(l.item)) || 0) + (Number(c.quantity) || 0));
    });
    if (!want.size) continue;
    const items = await Item.find({ _id: { $in: [...want.keys()] }, trackInventory: true }, { name: 1, sku: 1, seller: 1 }).lean();
    const lines = items.filter((i) => !i.seller).map((i) => ({ item: String(i._id), name: i.name, sku: i.sku || "", quantity: want.get(String(i._id)) })).filter((l) => l.quantity > 0);
    if (!lines.length) continue;
    out.push({ id: String(o._id), kind: "no_stock", order: o.name, org: String(cn.organization), creditNote: cn.number, date: istDate(o.returnedAt || o.statusChangedAt || new Date()), lines });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

// Put the stock back for the listed orders (ids), one inventory adjustment each. Returns what was done.
async function fix(storeOrg, ids, user) {
  const list = (await missing(storeOrg)).filter((x) => ids.includes(x.id));
  const { call } = require("../import/commit");
  const done = [];
  for (const x of list) {
    if (x.kind === "no_credit_note") {
      const order = await ShopifyOrder.findById(x.id);
      if (!order || order.returnCreditNote) continue;
      const store = await require("../../models/ShopifyStore").findOne({ organization: storeOrg });
      try {
        const cn = await require("./returns").creditNoteFor({ org: x.org, user }, order, store);
        if (cn) {
          order.returnCreditNote = cn._id;
          await order.save();
          done.push({ order: x.order, creditNote: cn.number });
        }
      } catch (e) {
        done.push({ order: x.order, error: e.message });
      }
      continue;
    }
    // claim first, so two clicks never add the stock twice
    const claim = await ShopifyOrder.updateOne({ _id: x.id, "returnRestock.adjustment": { $exists: false } }, { $set: { returnRestock: { claimedAt: new Date() } } });
    if (!claim.modifiedCount) continue;
    try {
      const adj = await call(require("../../routes/inventoryAdjustments"), "POST", "/", { org: x.org, user }, { mode: "quantity", date: x.date, reason: "Sales return", account: "cogs", status: "adjusted", reference: `Return ${x.order} (${x.creditNote}) — stock not put back at the scan`, lines: x.lines.map((l) => ({ item: l.item, quantityAdjusted: l.quantity })) });
      await ShopifyOrder.updateOne({ _id: x.id }, { $set: { returnRestock: { adjustment: String(adj._id), number: adj.referenceNumber || adj.number || "", at: new Date(), by: user?.name || "" } } });
      done.push({ order: x.order, lines: x.lines.length });
    } catch (e) {
      await ShopifyOrder.updateOne({ _id: x.id }, { $unset: { returnRestock: 1 } });
      done.push({ order: x.order, error: e.message });
    }
  }
  return done;
}

module.exports = { missing, fix };
