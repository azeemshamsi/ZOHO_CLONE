/**
 * M6 — Marketing → Email: designed emails (blocks), preview with a real order, test send, the suppression list
 * (who never gets marketing email: bounced, complained, unsubscribed, opted out), and the sender domain check
 * (SPF / DKIM / DMARC for Brevo). Mounted at /api/marketing/email.
 */
const router = require("express").Router();
const Joi = require("joi");
const { ah, validate, HttpError } = require("../utils/http");
const EmailTemplate = require("../models/EmailTemplate");
const audit = require("../utils/audit");
const D = require("../utils/marketing/emailDesign");

const idOk = (id) => {
  if (!/^[a-f0-9]{24}$/i.test(String(id))) throw new HttpError(404, "Not found");
  return id;
};
const tplOf = async (req) => {
  const t = await EmailTemplate.findOne({ _id: idOk(req.params.id), organization: req.org });
  if (!t) throw new HttpError(404, "Email design not found");
  return t;
};
const col = Joi.object({ text: Joi.string().allow("").max(2000), image: Joi.string().allow("").max(1000), label: Joi.string().allow("").max(80), url: Joi.string().allow("").max(1000) });
const blockJoi = Joi.object({
  type: Joi.string().valid(...Object.keys(D.BLOCKS)).required(),
  text: Joi.string().allow("").max(5000),
  level: Joi.number().valid(1, 2),
  align: Joi.string().valid("left", "center", "right"),
  url: Joi.string().allow("").max(1000),
  link: Joi.string().allow("").max(1000),
  alt: Joi.string().allow("").max(200),
  width: Joi.number().min(50).max(600),
  label: Joi.string().allow("").max(80),
  color: Joi.string().allow("").pattern(/^#[0-9a-f]{6}$/i),
  height: Joi.number().min(4).max(80),
  sku: Joi.string().allow("").max(80),
  title: Joi.string().allow("").max(200),
  price: Joi.number().min(0),
  image: Joi.string().allow("").max(1000),
  left: col,
  right: col,
});
const tplJoi = Joi.object({
  name: Joi.string().trim().min(1).max(100),
  subject: Joi.string().allow("").max(200),
  preheader: Joi.string().allow("").max(200),
  style: Joi.object({ accent: Joi.string().pattern(/^#[0-9a-f]{6}$/i), background: Joi.string().pattern(/^#[0-9a-f]{6}$/i), logoUrl: Joi.string().allow("").max(1000) }),
  blocks: Joi.array().items(blockJoi).max(40),
});

// Product blocks: the store's items by SKU (image, title, price, product link).
async function productsFor(org, blocks) {
  const skus = [...new Set((blocks || []).filter((b) => b.type === "product" && b.sku).map((b) => String(b.sku).toUpperCase()))];
  if (!skus.length) return {};
  const Item = require("../models/Item");
  const items = (await Item.find({ organization: org, active: { $ne: false } }, { sku: 1, name: 1, rate: 1, image: 1 }).lean()).filter((i) => skus.includes(String(i.sku || "").toUpperCase()));
  // the product link is typed on the block (the store's own address); image, name and price come from the item
  return Object.fromEntries(items.map((i) => [String(i.sku).toUpperCase(), { title: i.name, price: i.rate, image: /^https?:\/\//.test(i.image || "") ? i.image : "" }]));
}

router.get(
  "/meta",
  ah(async (req, res) => {
    const vars = { first_name: "First name", name: "First name (broadcasts)", customer_name: "Customer first name", order_no: "Order number", amount: "Order amount", store_name: "Company name", tracking_url: "Courier tracking link", track_page: "Tracking page link", orders: "Orders so far (broadcasts)", city: "City (broadcasts)" };
    res.send({ blocks: D.BLOCKS, starters: Object.entries(D.STARTERS).map(([key, s]) => ({ key, name: s.name, subject: s.subject })), vars });
  }),
);
router.get(
  "/templates",
  ah(async (req, res) => res.send(await EmailTemplate.find({ organization: req.org, ...(req.query.archived === "1" ? {} : { archived: { $ne: true } }) }).sort({ updatedAt: -1 }).lean())),
);
router.post(
  "/templates",
  ah(async (req, res) => {
    const d = validate(Joi.object({ starter: Joi.string().allow("").default(""), name: Joi.string().trim().allow("").max(100).default(""), copyOf: Joi.string().hex().length(24).allow("") }), req.body);
    let base;
    if (d.copyOf) {
      const src = await EmailTemplate.findOne({ _id: d.copyOf, organization: req.org }).lean();
      if (!src) throw new HttpError(404, "Not found");
      base = { name: `${src.name} (copy)`, subject: src.subject, preheader: src.preheader, style: src.style, blocks: src.blocks, starter: src.starter };
    } else base = d.starter ? JSON.parse(JSON.stringify({ ...D.STARTERS[d.starter], starter: d.starter })) : { name: "New email", subject: "", preheader: "", blocks: [{ type: "heading", text: "" }, { type: "text", text: "" }] };
    if (!base?.name) throw new HttpError(400, "Unknown starter");
    const t = await EmailTemplate.create({ ...base, ...(d.name ? { name: d.name } : {}), organization: req.org, updatedByName: req.user?.name || "" });
    await audit.log(req, "email_design_created", { target: t.name });
    res.status(201).send(t);
  }),
);
router.get("/templates/:id", ah(async (req, res) => res.send(await tplOf(req))));
router.put(
  "/templates/:id",
  ah(async (req, res) => {
    const t = await tplOf(req);
    if (t.archived) throw new HttpError(400, "This email design is archived");
    Object.assign(t, validate(tplJoi, req.body), { updatedByName: req.user?.name || "" });
    t.markModified("blocks");
    await t.save();
    res.send(t);
  }),
);
router.post(
  "/templates/:id/archive",
  ah(async (req, res) => {
    const t = await tplOf(req);
    t.archived = true;
    await t.save();
    await audit.log(req, "email_design_archived", { target: t.name });
    res.send({ ok: true });
  }),
);

// Preview: the design as it would arrive, optionally filled from one real store order (by its number).
async function previewData(req, body) {
  const t = body.template ? { ...body.template } : (await tplOf({ ...req, params: { id: body.id } })).toObject();
  const Organization = require("../models/Organization");
  const org = await Organization.findById(req.org).lean();
  let order = null;
  if (body.orderName) {
    const ShopifyOrder = require("../models/ShopifyOrder");
    const { storeOrgFor } = require("../utils/marketing/match");
    const want = String(body.orderName).trim().replace(/^#?/, "#");
    order = await ShopifyOrder.findOne({ organization: await storeOrgFor(req.org), name: want }).lean();
    if (!order) throw new HttpError(404, `Order ${want} not found`);
  }
  const OU = require("../utils/marketing/orderUpdates");
  const vars = order ? { ...OU.varsOf(order, org?.name || "") } : { customer_name: (req.user?.name || "there").split(/\s+/)[0], order_no: "#1001", amount: "₹2,499", track_page: "https://ordexago.com/t/sample", orders: 3, city: "Mumbai" };
  vars.first_name = vars.customer_name;
  vars.name = vars.customer_name;
  const data = { order: order || { name: "#1001", total: 2499, lines: [{ title: "Sample product", quantity: 1, unitPrice: 2499 }] }, cart: { items: [{ name: "Sample product", quantity: 1, price: 2499 }], url: "https://" }, credit: { amount: 150 }, products: await productsFor(req.org, t.blocks) };
  return { t, org, vars, data };
}
router.post(
  "/preview",
  ah(async (req, res) => {
    const d = validate(Joi.object({ id: Joi.string().hex().length(24), template: tplJoi, orderName: Joi.string().allow("").max(40) }).or("id", "template"), req.body);
    const { t, org, vars, data } = await previewData(req, d);
    res.send({ subject: D.fill(t.subject, { store_name: org?.name || "", ...vars }), html: D.render(t, { vars, data, org: org || {}, unsubscribe: "https://ordexago.com/api/unsubscribe/sample" }) });
  }),
);
router.post(
  "/templates/:id/test",
  ah(async (req, res) => {
    const d = validate(Joi.object({ to: Joi.string().email().required(), orderName: Joi.string().allow("").max(40) }), req.body);
    const { t, org, vars, data } = await previewData(req, { id: req.params.id, orderName: d.orderName });
    const { sendOrgMail, canEmail } = require("../utils/mailer");
    const Organization = require("../models/Organization");
    const orgDoc = await Organization.findById(req.org);
    if (!canEmail(orgDoc)) throw new HttpError(400, "Email isn't set up (Settings → Email)");
    const html = D.render(t, { vars, data, org: org || {} });
    try {
      await sendOrgMail(orgDoc, { to: d.to, subject: `[Test] ${D.fill(t.subject, { store_name: org?.name || "", ...vars })}`, html, text: D.text(t, { vars, data }) });
    } catch (e) {
      throw new HttpError(e.status && e.status < 500 ? e.status : 502, e.message);
    }
    await audit.log(req, "email_design_test", { target: t.name });
    res.send({ ok: true });
  }),
);

// Who never gets marketing email (opt-out list, email channel): bounced, complained, unsubscribed, staff.
router.get(
  "/suppression",
  ah(async (req, res) => {
    const OptOut = require("../models/OptOut");
    const list = await OptOut.find({ organization: req.org, channel: "email" }).sort({ at: -1 }).limit(2000).lean();
    const by = {};
    for (const x of list) by[x.source || "other"] = (by[x.source || "other"] || 0) + 1;
    res.send({ list: list.slice(0, 500).map((x) => ({ value: x.value, source: x.source, note: x.note, at: x.at })), total: list.length, bySource: by });
  }),
);
router.post(
  "/suppression",
  ah(async (req, res) => {
    const d = validate(Joi.object({ email: Joi.string().email().required(), note: Joi.string().allow("").max(200).default("") }), req.body);
    await require("../utils/marketing/contacts").setConsent(req.org, { channel: "email", value: d.email, state: "revoked", source: "staff", note: d.note, by: req.user?.name || "" });
    await audit.log(req, "email_suppressed", { target: "email", meta: { note: d.note } });
    res.send({ ok: true });
  }),
);

// The sender domain: SPF includes Brevo, Brevo DKIM keys, DMARC present.
router.get(
  "/sender-check",
  ah(async (req, res) => {
    const Organization = require("../models/Organization");
    const org = await Organization.findById(req.org, { smtp: 1, email: 1 }).lean();
    const from = String(org?.smtp?.user || org?.email || "");
    const domain = from.split("@")[1] || String(req.query.domain || "");
    if (!domain) throw new HttpError(400, "No sender address set (Settings → Email)");
    const dns = require("dns").promises;
    const txt = async (name) => (await dns.resolveTxt(name).catch(() => [])).map((r) => r.join(""));
    const cname = async (name) => (await dns.resolveCname(name).catch(() => []))[0] || "";
    const spf = (await txt(domain)).find((t) => /^v=spf1/i.test(t)) || "";
    const dmarc = (await txt(`_dmarc.${domain}`)).find((t) => /^v=DMARC1/i.test(t)) || "";
    const dkim1 = (await cname(`brevo1._domainkey.${domain}`)) || ((await txt(`brevo1._domainkey.${domain}`))[0] || "");
    const dkim2 = (await cname(`brevo2._domainkey.${domain}`)) || ((await txt(`brevo2._domainkey.${domain}`))[0] || "");
    const brevoCode = (await txt(domain)).find((t) => /^brevo-code:/i.test(t)) || "";
    res.send({
      from,
      domain,
      checks: [
        { name: "SPF allows Brevo", ok: /include:(spf\.)?brevo\.com|include:spf\.sendinblue\.com/i.test(spf), value: spf || "none" },
        { name: "Brevo DKIM key 1", ok: !!dkim1, value: dkim1 || "none" },
        { name: "Brevo DKIM key 2", ok: !!dkim2, value: dkim2 || "none" },
        { name: "DMARC policy", ok: !!dmarc, value: dmarc || "none" },
        { name: "Domain verified in Brevo", ok: !!brevoCode, value: brevoCode ? "yes" : "no brevo-code record" },
      ],
    });
  }),
);

module.exports = router;
