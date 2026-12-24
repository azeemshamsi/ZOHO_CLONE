const router = require("express").Router();
const Joi = require("joi");
const Item = require("../models/Item");
const Invoice = require("../models/Invoice");
const { ah, validate, HttpError } = require("../utils/http");
const { textMatch } = require("../utils/textMatch");

const GST_RATES = [0, 0.25, 3, 5, 12, 18, 28, 40];

const schema = Joi.object({
  type: Joi.string().valid("goods", "service"),
  name: Joi.string().trim().min(1).max(200).required().label("Name"),
  sku: Joi.string().allow(""),
  unit: Joi.string().allow(""),
  hsnSac: Joi.string().allow("").label("HSN/SAC"),
  rate: Joi.number().min(0).required().label("Selling price"),
  purchaseRate: Joi.number().min(0),
  taxRate: Joi.number()
    .valid(...GST_RATES)
    .label("GST rate"),
  description: Joi.string().allow(""),
  active: Joi.boolean(),
  trackInventory: Joi.boolean(),
  openingStock: Joi.number().min(0),
  openingStockRate: Joi.number().min(0),
  openingStockDate: Joi.date().allow(null, ""),
  reorderLevel: Joi.number().min(0),
  openingWarehouse: Joi.string().allow(null, ""),
  packageType: Joi.string().allow(null, ""),
});

// Services never carry stock.
const clean = (data) => {
  if (!data.openingWarehouse) data.openingWarehouse = null;
  if (data.packageType === "") data.packageType = null;
  if (data.type === "service") data.trackInventory = false;
  if (data.openingStockDate === "") data.openingStockDate = null;
  return data;
};

// Attach stock on hand / committed / available to each item.
async function withStock(org, items) {
  const { loadStock, committedStock } = require("../utils/inventory");
  const [stock, committed] = await Promise.all([loadStock(org), committedStock(org)]);
  return items.map((i) => {
    const o = i.toObject ? i.toObject() : i;
    if (!o.trackInventory) return o;
    const st = stock.items[String(o._id)] || { qty: 0, value: 0, avgCost: 0 };
    const c = committed[String(o._id)] || 0;
    return { ...o, stockOnHand: st.qty, stockValue: st.value, avgCost: st.avgCost, committed: c, available: Math.round((st.qty - c) * 100) / 100, byWarehouse: st.byWarehouse || {} };
  });
}

router.get(
  "/",
  ah(async (req, res) => {
    const filter = { organization: req.org };
    if (req.query.status === "active") filter.active = true;
    if (req.query.status === "inactive") filter.active = false;
    if (req.query.inventory === "tracked") filter.trackInventory = true;
    let items = await Item.find(filter).sort({ name: 1 }).lean();
    // Store items: on the Shopify store (created from its orders, or linked to a listing) vs the rest.
    const SRC = require("../utils/itemSource").SOURCE_FILTERS;
    if (SRC[req.query.source]) items = items.filter(SRC[req.query.source]);
    if (req.query.q) items = items.filter((i) => textMatch(req.query.q, [i.name, i.sku, i.hsnSac, (i.shopifyLinks || []).map((l) => [l.sku, l.title])]));
    res.send(await withStock(req.org, items));
  })
);

router.post(
  "/",
  ah(async (req, res) => {
    const data = clean(validate(schema, req.body));
    res.status(201).send(await Item.create({ ...data, source: "ordexago", organization: req.org }));
  })
);

// Duplicates (e.g. a Tally item named "AFR1449" beside the Shopify item with SKU AFR1449) and merging them. Admins.
const adminOnly = (req) => {
  if (!(req.user?.superadmin || req.user?.role === "admin")) throw new HttpError(403, "Only an admin can merge items");
};
router.get(
  "/duplicates",
  ah(async (req, res) => {
    adminOnly(req);
    res.send(await require("../utils/mergeItems").suggestions(req.org));
  })
);
// Codes linked to another item but still showing (e.g. made from a Shopify listing again later): GET lists them,
// POST hides them (inactive, "Linked to …"; open orders move over). Items with stock of their own are only listed.
router.get(
  "/linked-duplicates",
  ah(async (req, res) => res.send(await require("../utils/retireLinked").retireLinked(req.org, { dryRun: true })))
);
router.post(
  "/linked-duplicates",
  ah(async (req, res) => {
    if (!(req.user?.superadmin || req.user?.role === "admin")) throw new HttpError(403, "Only an admin can do this");
    const r = await require("../utils/retireLinked").retireLinked(req.org);
    await require("../utils/audit").log(req, "items_linked_hidden", { meta: { hidden: r.retired.length, names: r.retired.slice(0, 50).map((x) => x.sku || x.name) } }).catch(() => {});
    res.send(r);
  })
);

router.post(
  "/merge",
  ah(async (req, res) => {
    adminOnly(req);
    const d = validate(Joi.object({ pairs: Joi.array().items(Joi.object({ from: Joi.string().hex().length(24).required(), into: Joi.string().hex().length(24).required() })).min(1).max(2000).required() }), req.body);
    const M = require("../utils/mergeItems");
    const done = [];
    const failed = [];
    for (const p of d.pairs) {
      try {
        done.push(await M.merge(req.org, p.from, p.into));
      } catch (e) {
        failed.push({ ...p, error: e.message });
      }
    }
    await require("../utils/audit").log(req, "items_merged", { meta: { merged: done.length, failed: failed.length, pairs: done.slice(0, 50).map((x) => `${x.from}→${x.into}`) } }).catch(() => {});
    res.send({ merged: done.length, failed });
  })
);

router.get(
  "/:id",
  ah(async (req, res) => {
    const item = await Item.findOne({ _id: req.params.id, organization: req.org });
    if (!item) throw new HttpError(404, "Item not found");
    const [full] = await withStock(req.org, [item.toObject()]);
    res.send(full);
  })
);

// Every stock movement of an item, with running quantity and value.
router.get(
  "/:id/stock",
  ah(async (req, res) => {
    const item = await Item.findOne({ _id: req.params.id, organization: req.org }).lean();
    if (!item) throw new HttpError(404, "Item not found");
    const { loadStock } = require("../utils/inventory");
    const st = (await loadStock(req.org)).items[String(item._id)];
    res.send(st ? { qty: st.qty, value: st.value, avgCost: st.avgCost, moves: st.moves } : { qty: 0, value: 0, avgCost: 0, moves: [] });
  })
);

// Virtual stock only (made to order / supplier stock shown on Shopify): no stock entry and nothing in the books,
// so someone with only the Items tab can set it.
router.put(
  "/:id/virtual-stock",
  ah(async (req, res) => {
    const d = validate(Joi.object({ virtualStock: Joi.number().integer().min(0).max(1000000).required().label("Virtual stock") }), req.body);
    const item = await Item.findOneAndUpdate({ _id: req.params.id, organization: req.org }, { $set: { virtualStock: d.virtualStock } }, { returnDocument: "after" });
    if (!item) throw new HttpError(404, "Item not found");
    res.send({ _id: item._id, virtualStock: item.virtualStock });
  })
);

router.put(
  "/:id",
  ah(async (req, res) => {
    const data = clean(validate(schema, req.body));
    const item = await Item.findOneAndUpdate({ _id: req.params.id, organization: req.org }, data, {
      returnDocument: "after",
      runValidators: true,
    });
    if (!item) throw new HttpError(404, "Item not found");
    res.send(item);
  })
);

router.delete(
  "/:id",
  ah(async (req, res) => {
    const q = { organization: req.org, "lineItems.item": req.params.id };
    const used =
      (await Invoice.exists(q)) ||
      (await require("../models/Quote").exists(q)) ||
      (await require("../models/SalesOrder").exists(q)) ||
      (await require("../models/CreditNote").exists(q)) ||
      (await require("../models/Bill").exists(q)) ||
      (await require("../models/PurchaseOrder").exists(q)) ||
      (await require("../models/VendorCredit").exists(q)) ||
      (await require("../models/InventoryAdjustment").exists({ organization: req.org, "lines.item": req.params.id }));
    if (used) throw new HttpError(400, "This item is used in transactions. Mark it inactive instead of deleting.");
    const r = await Item.deleteOne({ _id: req.params.id, organization: req.org });
    if (!r.deletedCount) throw new HttpError(404, "Item not found");
    res.send({ message: "Item deleted" });
  })
);

module.exports = router;
module.exports.GST_RATES = GST_RATES;
