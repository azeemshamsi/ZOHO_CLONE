const router = require("express").Router();
const Joi = require("joi");
const Organization = require("../models/Organization");
const { ah, validate, HttpError } = require("../utils/http");

const address = Joi.object({
  street: Joi.string().allow(""),
  city: Joi.string().allow(""),
  state: Joi.string().allow(""),
  pincode: Joi.string().allow(""),
  country: Joi.string().allow(""),
});

router.get(
  "/",
  ah(async (req, res) => res.send(await Organization.findById(req.org))),
);

router.put(
  "/",
  ah(async (req, res) => {
    const data = validate(
      Joi.object({
        name: Joi.string().trim().min(2).required().label("Organization name"),
        gstin: Joi.string()
          .allow("")
          .uppercase()
          .pattern(/^[0-9]{2}[A-Z0-9]{13}$/)
          .messages({ "string.pattern.base": "GSTIN must be 15 characters" }),
        state: Joi.string().required().label("State"),
        address,
        email: Joi.string().allow(""),
        phone: Joi.string().allow(""),
        website: Joi.string().allow(""),
        invoicePrefix: Joi.string().allow("").max(10),
        paymentPrefix: Joi.string().allow("").max(10),
        quotePrefix: Joi.string().allow("").max(10),
        salesOrderPrefix: Joi.string().allow("").max(10),
        creditNotePrefix: Joi.string().allow("").max(10),
        vendorPaymentPrefix: Joi.string().allow("").max(10),
        journalPrefix: Joi.string().allow("").max(10),
        purchaseOrderPrefix: Joi.string().allow("").max(10),
        vendorCreditPrefix: Joi.string().allow("").max(10),
        defaultPaymentTerms: Joi.number().min(0).max(365),
        defaultNotes: Joi.string().allow(""),
        defaultTerms: Joi.string().allow(""),
      }),
      req.body,
    );
    const org = await Organization.findByIdAndUpdate(req.org, data, {
      returnDocument: "after",
      runValidators: true,
    });
    res.send(org);
  }),
);

// Stock Room tab on / off.
// Signature / stamp printed above "Authorised Signatory" on documents.
router.get(
  "/signature",
  ah(async (req, res) => {
    const o = await Organization.findById(req.org).select("+signatureImage signatoryLabel").lean();
    res.send({ image: o?.signatureImage || "", label: o?.signatoryLabel || "Authorised Signatory" });
  }),
);
router.put(
  "/signature",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        image: Joi.string()
          .allow("")
          .max(400000)
          .pattern(/^data:image\/(png|jpe?g);base64,[A-Za-z0-9+/=]+$/)
          .messages({ "string.max": "The image is too big — use one under 300 KB", "string.pattern.base": "Use a PNG or JPG image" }),
        label: Joi.string().trim().allow("").max(60),
      }),
      req.body,
    );
    const set = {};
    if (d.image !== undefined) Object.assign(set, { signatureImage: d.image, hasSignature: !!d.image });
    if (d.label !== undefined) set.signatoryLabel = d.label || "Authorised Signatory";
    await Organization.updateOne({ _id: req.org }, { $set: set });
    res.send({ ok: true, hasSignature: set.hasSignature });
  }),
);

router.put(
  "/stock-room",
  ah(async (req, res) => {
    const d = validate(Joi.object({ stockRoom: Joi.boolean().required() }), req.body);
    await Organization.updateOne({ _id: req.org }, { $set: { stockRoom: d.stockRoom } });
    res.send({ stockRoom: d.stockRoom });
  }),
);

// Stock valuation: FIFO, or Average Cost like Tally (closing stock and cost of goods sold follow it).
router.put(
  "/costing",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        inventoryCosting: Joi.string().valid("fifo", "average").required(),
      }),
      req.body,
    );
    await Organization.updateOne(
      { _id: req.org },
      { $set: { inventoryCosting: d.inventoryCosting } },
    );
    res.send({ inventoryCosting: d.inventoryCosting });
  }),
);

// Stock values for P&L, Balance Sheet and Trial Balance (like Tally): opening stock as per books, closing stock by date.
router.get(
  "/stock-values",
  ah(async (req, res) => {
    const { openingStockInfo } = require("../utils/openingStock");
    const i = await openingStockInfo(req.org);
    res.send({
      itemsOpening: i.itemsTotal,
      openingDate: i.date,
      openingStock: i.target,
      closingStock: i.closingStock,
    });
  }),
);
router.put(
  "/stock-values",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        openingStock: Joi.number().min(0).allow(null),
        closingStock: Joi.array()
          .items(
            Joi.object({
              date: Joi.date().required(),
              amount: Joi.number().min(0).required(),
            }),
          )
          .max(60),
      }),
      req.body,
    );
    let opening = null;
    if (d.openingStock !== undefined) {
      const before = (await require("../utils/openingStock").openingStockInfo(req.org)).target;
      opening = await require("../utils/openingStock").setOpeningStock(
        req.org,
        d.openingStock,
      );
      // a record of every change (as Tally's edit log): what it was, what it is now
      if (before !== (d.openingStock ?? null))
        await require("../utils/audit")
          .log(req, "opening_stock_as_per_books", { meta: { from: before, to: d.openingStock ?? null, itemsTotal: opening.itemsTotal, difference: opening.diff } })
          .catch(() => {});
    }
    if (d.closingStock) {
      const list = d.closingStock.map((c) => ({
        date: new Date(new Date(c.date).setUTCHours(18, 29, 59, 999)),
        amount: c.amount,
      }));
      await Organization.updateOne(
        { _id: req.org },
        list.length
          ? { $set: { closingStock: list } }
          : { $unset: { closingStock: 1 } },
      );
    }
    res.send({ ok: true, opening });
  }),
);

// Outgoing email account: a mailbox over SMTP, or Brevo / Resend over HTTPS (works where SMTP ports are blocked).
router.put(
  "/email",
  ah(async (req, res) => {
    const data = validate(
      Joi.object({
        provider: Joi.string().valid("smtp", "brevo", "resend").default("smtp"),
        host: Joi.string().allow("").trim(),
        port: Joi.number().integer().min(1).max(65535).default(587),
        secure: Joi.boolean().default(false),
        user: Joi.string().allow("").trim(),
        pass: Joi.string().allow(""), // blank = keep the saved password
        apiKey: Joi.string().allow("").trim(), // blank = keep the saved key
        fromName: Joi.string().allow("").trim(),
      }),
      req.body,
    );
    const org = await Organization.findById(req.org);
    const old = org.smtp || {};
    const api = data.provider !== "smtp";
    if (
      api &&
      data.user &&
      !data.apiKey &&
      !(old.apiKey && old.provider === data.provider)
    )
      throw new HttpError(400, "Enter the API key");
    const pass = data.pass ? data.pass.replace(/\s+/g, "") : old.pass || "";
    const apiKey =
      (data.apiKey || "").replace(/\s+/g, "") ||
      (old.provider === data.provider ? old.apiKey : "") ||
      "";
    org.smtp = api
      ? {
          provider: data.provider,
          host: "",
          port: 587,
          secure: false,
          user: data.user,
          pass: "",
          apiKey: data.user ? apiKey : "",
          fromName: data.fromName,
        }
      : {
          provider: "smtp",
          host: data.host,
          port: data.port,
          secure: data.secure,
          user: data.user,
          pass: data.host ? pass : "",
          apiKey: "",
          fromName: data.fromName,
        };
    await org.save();
    res.send(org);
  }),
);

router.post(
  "/email/test",
  ah(async (req, res) => {
    const org = await Organization.findById(req.org);
    await require("../utils/mailer").sendOrgMail(org, {
      to: [req.user.email],
      subject: `OrdexaGo test email for ${org.name}`,
      text: `Hi ${req.user.name},\n\nYour email settings work. Invoices, quotes and reminders will be sent from this account.\n\nMGI`,
    });
    res.send({ message: `Test email sent to ${req.user.email}` });
  }),
);

router.put(
  "/reminders",
  ah(async (req, res) => {
    const data = validate(
      Joi.object({
        enabled: Joi.boolean().required(),
        days: Joi.array()
          .items(Joi.number().integer().min(0).max(365))
          .max(6)
          .default([]),
      }),
      req.body,
    );
    const org = await Organization.findByIdAndUpdate(
      req.org,
      {
        reminders: {
          enabled: data.enabled,
          days: [...new Set(data.days)].sort((a, b) => a - b),
        },
      },
      { returnDocument: "after" },
    );
    res.send(org);
  }),
);

// Google Gemini key for reading scanned bills and photos (blank key = keep the saved one).
router.put(
  "/ai",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        geminiKey: Joi.string().allow("").trim(),
        model: Joi.string().allow("").trim().max(60),
        remove: Joi.boolean().default(false),
      }),
      req.body,
    );
    const org = await Organization.findById(req.org);
    const old = org.ai || {};
    const key = d.remove
      ? ""
      : (d.geminiKey || "").replace(/\s+/g, "") || old.geminiKey || "";
    const model = d.remove ? "" : (d.model ?? old.model ?? "");
    let resolvedModel = old.resolvedModel || "";
    let warning = "";
    if (key && (d.geminiKey || d.model !== undefined)) {
      try {
        resolvedModel = await require("../utils/aiBill").testKey(key, model);
      } catch (e) {
        if (!e.unreachable) throw e;
        // Google didn't answer in time: keep the key anyway; reading bills will try again.
        warning = `${e.message}. The key was saved; use Test to check it again.`;
      }
    }
    org.ai = { ...(org.ai?.toObject?.() || org.ai || {}), geminiKey: key, model, resolvedModel: key ? resolvedModel : "" };
    await org.save();
    if (warning) return res.send({ ...org.toJSON(), warning });
    res.send(org);
  }),
);

router.post(
  "/ai/test",
  ah(async (req, res) => {
    const org = await Organization.findById(req.org);
    const key = org.ai?.geminiKey || process.env.GEMINI_API_KEY;
    if (!key) throw new HttpError(400, "Add a Gemini API key first");
    const model = await require("../utils/aiBill").testKey(key, org.ai?.model);
    if (org.ai?.geminiKey && org.ai.resolvedModel !== model) {
      org.ai.resolvedModel = model;
      org.markModified("ai");
      await org.save();
    }
    res.send({ message: `Gemini is connected (model ${model})` });
  }),
);

// Groq (free hosted Llama / GPT-OSS models) for Inbox AI replies, and which AI goes first. Blank key = keep it.
router.put(
  "/ai/groq",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        groqKey: Joi.string().allow("").trim(),
        model: Joi.string().allow("").trim().max(80),
        provider: Joi.string().valid("gemini", "groq"),
        remove: Joi.boolean().default(false),
      }),
      req.body,
    );
    const org = await Organization.findById(req.org);
    const old = org.ai?.toObject?.() || org.ai || {};
    const key = d.remove ? "" : (d.groqKey || "").replace(/\s+/g, "") || old.groqKey || "";
    const model = d.remove ? "" : (d.model ?? old.groqModel ?? "");
    if (key && (d.groqKey || d.model !== undefined)) {
      try {
        const picked = await require("../utils/marketing/ai").testGroq(key, model);
        if (!model) d.pickedModel = picked;
      } catch (e) {
        throw new HttpError(400, e.message);
      }
    }
    org.ai = { ...old, groqKey: key, groqModel: d.pickedModel || model, provider: d.remove ? "gemini" : d.provider || old.provider || "gemini" };
    await org.save();
    res.send(org);
  }),
);

module.exports = router;
