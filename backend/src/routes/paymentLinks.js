/**
 * Sales → Payment links (admins): make a Cashfree payment link for any client and send it by email, by WhatsApp
 * (the business number when the chat is open, otherwise the admin's own WhatsApp with the message ready) or copy it
 * to paste anywhere. Uses the same Cashfree keys and webhook as the Inbox links (Marketing → Integrations).
 */
const router = require("express").Router();
const Joi = require("joi");
const { ah, HttpError, validate } = require("../utils/http");
const PaymentLink = require("../models/PaymentLink");
const audit = require("../utils/audit");

router.use((req, res, next) => (req.user?.superadmin || req.membership?.role === "admin" || req.role === "admin" ? next() : next(new HttpError(403, "Only admins make payment links here"))));

const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const last10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const urlOf = (l) => l.shortUrl || l.url;
async function textOf(req, l, custom) {
  const store = (await require("../utils/marketing/abandoned").storeNameOf(req.org).catch(() => "")) || "us";
  const till = l.expiresAt ? new Date(l.expiresAt).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric" }) : "";
  const first = String(l.name || "").trim().split(/\s+/)[0];
  const head = String(custom || "").trim() || `Hi${first ? ` ${first}` : ""}, please pay ${inr(l.amount)} to ${store}${l.purpose ? ` for ${l.purpose}` : ""}. Secure payment page by Cashfree, our payment partner:`;
  return { store, text: `${head}\n${urlOf(l)}${till ? `\n(Valid till ${till})` : ""}` };
}
const linkOf = async (req) => {
  const l = await PaymentLink.findOne({ organization: req.org, linkId: String(req.params.linkId) });
  if (!l) throw new HttpError(404, "Payment link not found");
  return l;
};
const mark = (l, via, to, req) => PaymentLink.updateOne({ _id: l._id }, { $push: { sent: { via, to: String(to || "").slice(0, 200), at: new Date(), by: req.user?.name || "" } } });

router.get(
  "/",
  ah(async (req, res) => {
    const f = { organization: req.org };
    const st = String(req.query.status || "");
    if (st && st !== "all") f.status = st;
    const q = String(req.query.q || "").trim().toLowerCase();
    const rows = (await PaymentLink.find(f).sort({ createdAt: -1 }).limit(q ? 2000 : 300).lean()).filter((l) => !q || [l.name, l.phone, l.email, l.purpose, l.linkId].some((x) => String(x || "").toLowerCase().includes(q)));
    res.send(rows.slice(0, 300));
  })
);

router.post(
  "/",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        amount: Joi.number().min(1).max(500000).required(),
        purpose: Joi.string().trim().min(2).max(200).required(),
        name: Joi.string().trim().allow("").max(100),
        phone: Joi.string().trim().required().max(20),
        email: Joi.string().trim().allow("").email({ tlds: { allow: false } }).max(100),
        days: Joi.number().integer().min(1).max(30).default(3),
      }),
      req.body
    );
    let link;
    try {
      link = await require("../utils/marketing/payLinks").create(req.org, null, { ...d, user: req.user, source: "admin" });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    await audit.log(req, "payment_link_created", { target: `payment_link:${link.linkId}`, meta: { amount: d.amount } }).catch(() => {});
    const { text } = await textOf(req, link);
    res.status(201).send({ link, text, shortError: link.shortError || "" });
  })
);

// The message to send (for copy / own WhatsApp).
router.get(
  "/:linkId/message",
  ah(async (req, res) => {
    const l = await linkOf(req);
    res.send({ text: (await textOf(req, l, req.query.message)).text, phone: l.phone, email: l.email });
  })
);

router.post(
  "/:linkId/email",
  ah(async (req, res) => {
    const d = validate(Joi.object({ to: Joi.string().trim().email({ tlds: { allow: false } }).required(), message: Joi.string().allow("").max(1000) }), req.body);
    const l = await linkOf(req);
    if (l.status !== "ACTIVE" && l.status !== "PARTIALLY_PAID") throw new HttpError(400, `This link is ${l.status.toLowerCase()} — make a new one`);
    const org = await require("../models/Organization").findById(req.org);
    const { store, text } = await textOf(req, l, d.message);
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
    const lines = text.split("\n");
    const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">
<p>${esc(lines[0])}</p>
<p><a href="${esc(urlOf(l))}" style="display:inline-block;background:#1a7f5a;color:#fff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:bold">Pay ${esc(inr(l.amount))}</a></p>
<p style="color:#666;font-size:13px">Or open: <a href="${esc(urlOf(l))}">${esc(urlOf(l))}</a>${lines[2] ? `<br>${esc(lines[2].replace(/[()]/g, ""))}` : ""}</p>
<p>Thank you,<br>${esc(org?.name || store)}</p></div>`;
    await require("../utils/mailer").sendOrgMail(org, { to: [d.to], subject: `Payment request: ${inr(l.amount)}${l.purpose ? ` — ${l.purpose}` : ""}`, text: `${text}\n\nThank you,\n${org?.name || store}`, html });
    await mark(l, "email", d.to, req);
    if (!l.email) await PaymentLink.updateOne({ _id: l._id }, { $set: { email: d.to } });
    res.send({ message: `Emailed to ${d.to}` });
  })
);

// Business WhatsApp when the customer's chat is open (they messaged in the last 24 hours); otherwise the reply says
// so and the page opens the admin's own WhatsApp with the message ready.
router.post(
  "/:linkId/whatsapp",
  ah(async (req, res) => {
    const d = validate(Joi.object({ message: Joi.string().allow("").max(1000) }), req.body);
    const l = await linkOf(req);
    if (l.status !== "ACTIVE" && l.status !== "PARTIALLY_PAID") throw new HttpError(400, `This link is ${l.status.toLowerCase()} — make a new one`);
    const { text } = await textOf(req, l, d.message);
    const ph = last10(l.phone);
    const Conversation = require("../models/Conversation");
    const inbox = require("../utils/marketing/inbox");
    const conv = await Conversation.findOne({ organization: req.org, channel: "whatsapp", externalId: { $in: [`91${ph}`, ph, `+91${ph}`] } }).sort({ lastMessageAt: -1 });
    if (!conv || !inbox.inWindow(conv)) return res.send({ sent: false, reason: conv ? "The customer hasn't messaged your business WhatsApp in the last 24 hours" : "No business WhatsApp chat with this number", text, phone: ph });
    await inbox.sendReply(req.org, conv, { text, user: req.user, byName: req.user.name });
    await PaymentLink.updateOne({ _id: l._id }, { $set: { conversation: l.conversation || conv._id } });
    await mark(l, "whatsapp", `business ${ph}`, req);
    res.send({ sent: true, message: `Sent on your business WhatsApp to ${ph}` });
  })
);

// Copied / opened own WhatsApp: just recorded.
router.post(
  "/:linkId/sent",
  ah(async (req, res) => {
    const d = validate(Joi.object({ via: Joi.string().valid("copy", "own_whatsapp").required() }), req.body);
    const l = await linkOf(req);
    await mark(l, d.via, d.via === "own_whatsapp" ? l.phone : "", req);
    res.send({ ok: true });
  })
);

router.post(
  "/:linkId/:action(refresh|cancel)",
  ah(async (req, res) => {
    const l = await linkOf(req);
    const pl = require("../utils/marketing/payLinks");
    try {
      res.send(await (req.params.action === "cancel" ? pl.cancel(req.org, l) : pl.refresh(req.org, l)));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);

module.exports = router;
