const router = require("express").Router();
const Joi = require("joi");
const Customer = require("../models/Customer");
const Invoice = require("../models/Invoice");
const Payment = require("../models/Payment");
const CreditNote = require("../models/CreditNote");
const { ah, validate, HttpError, round2 } = require("../utils/http");
const { textMatch } = require("../utils/textMatch");
const { journalNet, journalsOf, split } = require("../utils/partyJournals");

const address = Joi.object({
  street: Joi.string().allow(""),
  city: Joi.string().allow(""),
  state: Joi.string().allow(""),
  pincode: Joi.string().allow(""),
  country: Joi.string().allow(""),
});

const schema = Joi.object({
  customerType: Joi.string().valid("business", "individual"),
  displayName: Joi.string().trim().min(1).max(200).required().label("Display name"),
  companyName: Joi.string().allow(""),
  firstName: Joi.string().allow(""),
  lastName: Joi.string().allow(""),
  email: Joi.string().email().allow("").label("Email"),
  phone: Joi.string().allow(""),
  gstTreatment: Joi.string().valid("registered", "unregistered", "consumer", "overseas", "sez"),
  gstin: Joi.string()
    .allow("")
    .uppercase()
    .pattern(/^[0-9]{2}[A-Z0-9]{13}$/)
    .messages({ "string.pattern.base": "GSTIN must be 15 characters" }),
  placeOfSupply: Joi.string().allow(""),
  currency: Joi.string().uppercase().length(3),
  billingAddress: address,
  shippingAddress: address,
  paymentTerms: Joi.number().min(0).max(365),
  notes: Joi.string().allow(""),
  active: Joi.boolean(),
});

// Outstanding receivable per customer.
async function receivablesByCustomer(org) {
  const invoices = await Invoice.find(
    { organization: org, status: { $in: ["sent", "partially_paid"] } },
    { customer: 1, balance: 1 }
  ).lean();
  const map = {};
  for (const inv of invoices) {
    const k = String(inv.customer);
    map[k] = round2((map[k] || 0) + inv.balance);
  }
  // Journal debits to a customer are owed too.
  for (const [k, net] of Object.entries(await journalNet(org, "customer"))) if (net > 0) map[k] = round2((map[k] || 0) + net);
  return map;
}

// A new customer's details from a store order (Shopify / marketplace order number): name, phone, email,
// addresses, GSTIN for a B2B order. Nothing is saved; an existing customer with the same GSTIN / email / phone is
// pointed out so it isn't created twice.
router.get(
  "/from-order",
  ah(async (req, res) => {
    const raw = String(req.query.order || "").trim().replace(/^#/, "");
    if (!raw) throw new HttpError(400, "Enter the order number");
    const ShopifyStore = require("../models/ShopifyStore");
    const ShopifyOrder = require("../models/ShopifyOrder");
    const shared = (await ShopifyStore.exists({ organization: req.org, shop: { $nin: ["", null] } }))
      ? null
      : await ShopifyStore.findOne({ sharedWith: req.org, connected: true }, { organization: 1 }).lean();
    const storeOrg = shared ? shared.organization : req.org;
    const o =
      (await ShopifyOrder.findOne({ organization: storeOrg, name: `#${raw}` }).lean()) ||
      (await ShopifyOrder.findOne({ organization: storeOrg, name: raw }).lean()) ||
      (/^\d+$/.test(raw) ? await ShopifyOrder.findOne({ organization: storeOrg, orderNumber: Number(raw) }).lean() : null);
    if (!o) throw new HttpError(404, `No store order ${raw} in OrdexaGo — sync the store first if it's new`);
    const digits = (p) => String(p || "").replace(/\D/g, "").slice(-10);
    const ship = o.shippingAddress || {};
    const bill = o.billingAddress?.address1 ? o.billingAddress : ship;
    const addr = (a) => ({ street: [a.address1, a.address2].filter(Boolean).join(", "), city: a.city || "", state: a.state || "", pincode: a.zip || "", country: a.country || "India" });
    const gstin = (o.b2b?.gstin || "").toUpperCase();
    const phone = digits(o.customer?.phone || ship.phone || bill.phone);
    const email = (o.customer?.email || "").toLowerCase();
    const company = o.b2b?.name || bill.company || ship.company || "";
    const name = (company || o.customer?.name || ship.name || bill.name || "").trim();
    const existing = (await Customer.find({ organization: req.org }, { displayName: 1, gstin: 1, email: 1, phone: 1 }).lean()).find(
      (c) => (gstin && (c.gstin || "").toUpperCase() === gstin) || (email && (c.email || "").toLowerCase() === email) || (phone.length === 10 && digits(c.phone) === phone),
    );
    const [first, ...rest] = String(o.customer?.name || ship.name || "").trim().split(/\s+/);
    res.send({
      order: o.name,
      existing: existing ? { _id: existing._id, displayName: existing.displayName } : null,
      customer: {
        customerType: company ? "business" : "individual",
        displayName: name,
        companyName: company,
        firstName: first || "",
        lastName: rest.join(" "),
        email,
        phone: phone || o.customer?.phone || "",
        gstTreatment: gstin ? "registered" : "consumer",
        gstin,
        placeOfSupply: gstin ? gstin.slice(0, 2) : ship.state || bill.state || "",
        billingAddress: addr(bill),
        shippingAddress: addr(ship),
        notes: `Created from store order ${o.name}`,
      },
    });
  })
);

router.get(
  "/",
  ah(async (req, res) => {
    const filter = { organization: req.org };
    if (req.query.status === "active") filter.active = true;
    if (req.query.status === "inactive") filter.active = false;
    const [customers, recv] = await Promise.all([
      Customer.find(filter).sort({ displayName: 1 }).lean(),
      receivablesByCustomer(req.org),
    ]);
    const list = req.query.q ? customers.filter((c) => textMatch(req.query.q, [c.displayName, c.companyName, c.email, c.phone, c.gstin])) : customers;
    res.send(list.map((c) => ({ ...c, receivables: recv[String(c._id)] || 0 })));
  })
);

router.post(
  "/",
  ah(async (req, res) => {
    const data = validate(schema, req.body);
    const customer = await Customer.create({ ...data, organization: req.org });
    res.status(201).send(customer);
  })
);

router.get(
  "/:id",
  ah(async (req, res) => {
    const customer = await Customer.findOne({ _id: req.params.id, organization: req.org }).lean();
    if (!customer) throw new HttpError(404, "Customer not found");
    const [invoices, payments, creditNotes, journals] = await Promise.all([
      Invoice.find({ organization: req.org, customer: customer._id }, { lineItems: 0 }).sort({ date: -1 }),
      Payment.find({ organization: req.org, customer: customer._id }).sort({ date: -1 }).lean(),
      CreditNote.find({ organization: req.org, customer: customer._id }, { lineItems: 0 }).sort({ date: -1 }),
      journalsOf(req.org, "customer", customer._id),
    ]);
    const j = split(round2(journals.reduce((s, x) => s + x.amount, 0)));
    const receivables = round2(
      invoices.filter((i) => ["sent", "partially_paid"].includes(i.status)).reduce((s, i) => s + i.balance, 0) + j.due
    );
    const unusedCredits = round2(
      payments.reduce((s, p) => s + (p.unusedAmount || 0), 0) +
        creditNotes.filter((c) => c.status === "open").reduce((s, c) => s + c.balance, 0) +
        j.credit
    );
    res.send({ ...customer, receivables, unusedCredits, invoices, payments, creditNotes, journals });
  })
);

router.put(
  "/:id",
  ah(async (req, res) => {
    const data = validate(schema, req.body);
    const customer = await Customer.findOneAndUpdate({ _id: req.params.id, organization: req.org }, data, {
      returnDocument: "after",
      runValidators: true,
    });
    if (!customer) throw new HttpError(404, "Customer not found");
    res.send(customer);
  })
);

router.delete(
  "/:id",
  ah(async (req, res) => {
    const used =
      (await Invoice.exists({ organization: req.org, customer: req.params.id })) ||
      (await CreditNote.exists({ organization: req.org, customer: req.params.id })) ||
      (await require("../models/Quote").exists({ organization: req.org, customer: req.params.id })) ||
      (await require("../models/SalesOrder").exists({ organization: req.org, customer: req.params.id })) ||
      (await require("../models/Journal").exists({ organization: req.org, "lines.customer": req.params.id }));
    if (used) throw new HttpError(400, "This customer has transactions. Mark them inactive instead of deleting.");
    const r = await Customer.deleteOne({ _id: req.params.id, organization: req.org });
    if (!r.deletedCount) throw new HttpError(404, "Customer not found");
    res.send({ message: "Customer deleted" });
  })
);

module.exports = router;
