const router = require("express").Router();
const Joi = require("joi");
const Invoice = require("../models/Invoice");
const Organization = require("../models/Organization");
const Payment = require("../models/Payment");
const CreditNote = require("../models/CreditNote");
const { ah, validate, HttpError } = require("../utils/http");
const { baseDocJoi, prepareDoc, peekNumber, settleInvoice, escapeRx, nextNumber } = require("../utils/salesDoc");

const schema = Joi.object({
  ...baseDocJoi,
  date: Joi.date().required().label("Invoice date"),
  invoiceNumber: Joi.string().trim().allow(""),
  orderNumber: Joi.string().allow(""),
  poNumber: Joi.string().allow("").max(100),
  poDate: Joi.date().allow(null, ""),
  // Typed on the invoice form: the e-way bill made on the portal, and the vehicle (stored with the e-way bill details).
  ewayBillNo: Joi.string().trim().allow("").pattern(/^\d{12}$/).message("E-way bill number is 12 digits"),
  vehicleNo: Joi.string().trim().uppercase().allow("").max(15),
  paymentTerms: Joi.number().min(0).max(365),
  dueDate: Joi.date().required().label("Due date"),
  status: Joi.string().valid("draft", "sent"),
});

// The invoice form's e-way bill number / vehicle number → the invoice's e-way bill details.
function applyEway(invoice, data) {
  if (data.ewayBillNo === undefined && data.vehicleNo === undefined) return;
  const w = invoice.eway || {};
  if (data.vehicleNo !== undefined) w.vehicleNo = data.vehicleNo;
  if (data.ewayBillNo !== undefined) {
    if (data.ewayBillNo) {
      if (w.ewbNo !== data.ewayBillNo) w.ewbDate = w.ewbDate || invoice.date;
      w.ewbNo = data.ewayBillNo;
      if (w.status !== "generated") w.status = "generated";
    } else if (w.status === "generated" && w.via !== "clear") {
      w.ewbNo = "";
      w.status = "none";
      w.ewbDate = undefined;
    }
  }
  invoice.eway = w;
  invoice.markModified("eway");
}

async function build(req, data) {
  const out = await prepareDoc(req, data);
  if (new Date(data.dueDate) < new Date(new Date(data.date).toDateString())) {
    throw new HttpError(400, "Due date can't be before the invoice date");
  }
  return out;
}

// Invoices with a live IRN can't be changed in OrdexaGo: cancel the e-invoice first.
const blockIfEInvoiced = (doc) => {
  if (doc.einvoice && doc.einvoice.status === "generated") throw new HttpError(400, "This document has an e-invoice (IRN). Cancel the e-invoice first, then edit or void it.");
};

router.get(
  "/",
  ah(async (req, res) => {
    const filter = { organization: req.org };
    if (req.query.customer) filter.customer = req.query.customer;
    if (req.query.open === "1") filter.status = { $in: ["draft", "sent", "partially_paid"] };
    if (req.query.q) {
      const rx = escapeRx(req.query.q);
      filter.$or = [{ invoiceNumber: rx }, { customerName: rx }, { orderNumber: rx }];
    }
    let invoices = await Invoice.find(filter, { lineItems: 0 }).sort({ date: -1, createdAt: -1 });
    const s = req.query.status;
    if (s && s !== "all") {
      invoices = invoices.filter((i) =>
        s === "unpaid" ? i.balance > 0 && !["void", "draft"].includes(i.status) : i.displayStatus === s
      );
    }
    res.send(invoices);
  })
);

// Match open invoices / credit notes to each customer's ledger balance (no entries; see utils/ledgerMatch).
const LM = require("../utils/ledgerMatch");
const partyList = (v) => (Array.isArray(v) ? v.map(String).filter((x) => /^[0-9a-f]{24}$/.test(x)) : null);
router.get(
  "/ledger-match",
  ah(async (req, res) => res.send(await LM.plan(req.org, null, "sales")))
);
router.post(
  "/ledger-match",
  ah(async (req, res) => {
    const ids = partyList(req.body?.vendors);
    if (!ids || !ids.length) throw new HttpError(400, "Choose the customers to match");
    const r = await LM.apply(req.org, ids, "sales");
    await require("../utils/audit").log(req, "invoices_matched_to_ledger", { meta: r }).catch(() => {});
    res.send(r);
  })
);
router.post(
  "/ledger-match/undo",
  ah(async (req, res) => {
    const r = await LM.undo(req.org, partyList(req.body?.vendors), "sales");
    await require("../utils/audit").log(req, "invoices_ledger_match_undone", { meta: r }).catch(() => {});
    res.send(r);
  })
);

router.get(
  "/next-number",
  ah(async (req, res) => {
    const org = await Organization.findById(req.org);
    const SD = require("../utils/salesDoc");
    res.send({ number: await peekNumber(req.org, ...SD.fySeries(await SD.branchSeries("invoice", org.invoicePrefix || "INV-", req.query.branch), req.query.date ? new Date(String(req.query.date)) : new Date())) });
  })
);

router.post(
  "/",
  ah(async (req, res) => res.status(201).send(await createInvoice(req, req.body)))
);

router.get(
  "/:id",
  ah(async (req, res) => {
    const invoice = await Invoice.findOne({ _id: req.params.id, organization: req.org });
    if (!invoice) throw new HttpError(404, "Invoice not found");
    const [payments, credits] = await Promise.all([
      Payment.find({ organization: req.org, "allocations.invoice": invoice._id }).lean(),
      CreditNote.find({ organization: req.org, "applications.invoice": invoice._id }).lean(),
    ]);
    const mine = (list) => list.filter((a) => String(a.invoice) === String(invoice._id)).reduce((s, a) => s + a.amount, 0);
    res.send({
      ...invoice.toJSON(),
      lineItems: await require("../utils/lineSkus").withSkus(invoice.lineItems),
      payments: payments.map((p) => ({
        _id: p._id,
        paymentNumber: p.paymentNumber,
        date: p.date,
        mode: p.mode,
        reference: p.reference,
        amount: mine(p.allocations),
      })),
      credits: credits.map((c) => ({ _id: c._id, number: c.number, date: c.date, amount: mine(c.applications) })),
    });
  })
);

router.put(
  "/:id",
  ah(async (req, res) => {
    const invoice = await Invoice.findOne({ _id: req.params.id, organization: req.org });
    if (invoice) blockIfEInvoiced(invoice);
    if (!invoice) throw new HttpError(404, "Invoice not found");
    if (invoice.status === "void") throw new HttpError(400, "A void invoice can't be edited");
    const data = validate(schema, req.body);
    const { fields } = await build(req, data);
    if (!fields.invoiceNumber) fields.invoiceNumber = invoice.invoiceNumber;
    // A buyer GSTIN kept on a document billed to a marketplace party (Amazon_SRE) survives edits from the form.
    if (data.customerGstin === undefined && invoice.customerGstin && String(fields.customer) === String(invoice.customer)) fields.customerGstin = invoice.customerGstin;
    if (fields.total < invoice.amountPaid + invoice.creditsApplied) {
      throw new HttpError(400, "The new total is less than the payments and credits already applied to this invoice");
    }
    // Another customer: the payments made only for this invoice go with it (e.g. a cash sale whose buyer is now
    // known), so Cash in hand stays as it was and neither customer is left with a balance from it.
    const Payment = require("../models/Payment");
    const newCustomer = fields.customer && String(fields.customer) !== String(invoice.customer);
    let pays = [];
    if (newCustomer) {
      pays = await Payment.find({ organization: req.org, "allocations.invoice": invoice._id });
      const shared = pays.find((p) => p.allocations.some((x) => String(x.invoice) !== String(invoice._id)) || (p.unusedAmount || 0) > 0);
      if (shared)
        throw new HttpError(400, `Payment ${shared.paymentNumber} also covers other invoices (or has an unused amount), so it can't move with this invoice — change that payment's customer first, or keep the customer`);
      const CreditNote = require("../models/CreditNote");
      if (await CreditNote.exists({ organization: req.org, invoice: invoice._id }))
        throw new HttpError(400, "This invoice has a credit note; change the customer there first");
    }
    const status = invoice.status === "draft" ? data.status || "draft" : invoice.status;
    delete fields.ewayBillNo;
    delete fields.vehicleNo;
    invoice.set({ ...fields, status });
    applyEway(invoice, data);
    settleInvoice(invoice);
    await invoice.save();
    if (newCustomer && pays.length)
      await Payment.updateMany(
        { _id: { $in: pays.map((p) => p._id) } },
        { $set: { customer: invoice.customer, customerName: invoice.customerName } },
      );
    res.send(invoice);
  })
);

// Put the sale in another customer's name (e.g. a cash sale whose buyer is now known). Amounts and accounts
// stay the same, so the trial balance doesn't change; payments made only for this invoice move with it.
router.post(
  "/:id/change-customer",
  ah(async (req, res) => {
    const d = validate(Joi.object({ customer: Joi.string().required().label("Customer") }), req.body);
    try {
      res.send(await require("../utils/cashSale").changeCustomer({ org: req.org, user: req.user }, req.params.id, d.customer));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);

router.post(
  "/:id/send",
  ah(async (req, res) => {
    const invoice = await Invoice.findOne({ _id: req.params.id, organization: req.org });
    if (!invoice) throw new HttpError(404, "Invoice not found");
    if (invoice.status === "draft") {
      invoice.status = "sent";
      settleInvoice(invoice);
      await invoice.save();
    }
    res.send(invoice);
  })
);

const blockIfMoneyApplied = (invoice, action) => {
  if (invoice.amountPaid > 0) throw new HttpError(400, `Delete the payments on this invoice before ${action} it`);
  if (invoice.creditsApplied > 0) throw new HttpError(400, `Remove the credits applied to this invoice before ${action} it`);
};

router.post(
  "/:id/void",
  ah(async (req, res) => {
    const invoice = await Invoice.findOne({ _id: req.params.id, organization: req.org });
    if (!invoice) throw new HttpError(404, "Invoice not found");
    blockIfMoneyApplied(invoice, "voiding");
    blockIfEInvoiced(invoice);
    invoice.status = "void";
    invoice.balance = 0;
    await invoice.save();
    res.send(invoice);
  })
);

router.delete(
  "/:id",
  ah(async (req, res) => {
    const invoice = await Invoice.findOne({ _id: req.params.id, organization: req.org });
    if (!invoice) throw new HttpError(404, "Invoice not found");
    blockIfMoneyApplied(invoice, "deleting");
    blockIfEInvoiced(invoice);
    // Free up the quote / sales order it came from.
    const Quote = require("../models/Quote");
    const SalesOrder = require("../models/SalesOrder");
    await Promise.all([
      Quote.updateMany(
        { organization: req.org, "convertedTo.id": invoice._id },
        { $set: { status: "accepted" }, $unset: { convertedTo: 1 } }
      ),
      SalesOrder.updateMany(
        { organization: req.org, invoice: invoice._id },
        { $set: { status: "confirmed", invoiceNumber: "" }, $unset: { invoice: 1 } }
      ),
    ]);
    await invoice.deleteOne();
    // A store order invoiced into this invoice can be invoiced again.
    await require("../models/ShopifyOrder").updateMany({ invoice: invoice._id }, { $unset: { invoice: 1, invoiceNumber: 1, invoiceOrg: 1, invoiceError: 1 } });
    res.send({ message: "Invoice deleted" });
  })
);

// Shared with recurring invoices.
async function createInvoice(req, body) {
  const data = validate(schema, body);
  const { org, fields } = await build(req, data);
  if (!fields.invoiceNumber) {
    const SD = require("../utils/salesDoc");
    fields.invoiceNumber = await nextNumber(req.org, ...SD.fySeries(await SD.branchSeries("invoice", org.invoicePrefix || "INV-", fields.branch), fields.date));
  }
  delete fields.ewayBillNo;
  delete fields.vehicleNo;
  const invoice = new Invoice({ ...fields, organization: req.org, status: data.status || "draft" });
  applyEway(invoice, data);
  settleInvoice(invoice);
  await invoice.save();
  return invoice;
}

module.exports = router;
module.exports.schema = schema;
module.exports.createInvoice = createInvoice;
module.exports.settle = settleInvoice;
