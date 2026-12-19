/**
 * Inbox (module "inbox"): conversations from WhatsApp, Messenger, Instagram, Facebook / Instagram comments and
 * Gmail, with replies, notes, templates, assignment and the customer's matched store orders.
 */
const router = require("express").Router();
const Joi = require("joi");
const mongoose = require("mongoose");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const { ah, validate, HttpError } = require("../utils/http");
const inbox = require("../utils/marketing/inbox");
const { integrationOf, channelsOf } = require("../utils/marketing/integration");
const audit = require("../utils/audit");

const convOf = async (req) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, "Conversation not found");
  const c = await Conversation.findOne({ _id: req.params.id, organization: req.org });
  if (!c) throw new HttpError(404, "Conversation not found");
  return c;
};

const LIST_FIELDS = { channel: 1, externalId: 1, contact: 1, status: 1, assignedTo: 1, unread: 1, lastMessageAt: 1, lastMessagePreview: 1, windowEndsAt: 1, tags: 1, subject: 1, post: 1, customer: 1, important: 1, deliveryAlert: 1, intent: 1, followUp: 1 };

router.get(
  "/conversations",
  ah(async (req, res) => {
    const { channel = "", status = "", filter = "", q = "", limit = 60, before = "", label = "", intent = "" } = req.query;
    let all = await Conversation.find({ organization: req.org }, LIST_FIELDS).lean();
    const words = String(q).toLowerCase().split(/\s+/).filter(Boolean);
    const me = String(req.user._id);
    all = all.filter(
      (c) =>
        (!channel || c.channel === channel || (channel === "comments" && c.channel.endsWith("_comment"))) &&
        (!status || c.status === status) &&
        (filter !== "unread" || c.unread > 0) &&
        (filter !== "mine" || String(c.assignedTo || "") === me) &&
        (filter !== "unassigned" || !c.assignedTo) &&
        (filter !== "important" || c.important) &&
        (filter !== "delivery" || c.deliveryAlert?.kind) &&
        (filter !== "followups" || (c.followUp?.at && !c.followUp?.done)) &&
        (!intent || c.intent === intent) &&
        (!label || (c.tags || []).includes(label)) &&
        (!before || new Date(c.lastMessageAt || 0) < new Date(before)) &&
        (!words.length || words.every((w) => [c.contact?.name, c.contact?.phone, c.contact?.email, c.contact?.handle, c.lastMessagePreview, c.subject, ...(c.tags || [])].filter(Boolean).join(" ").toLowerCase().includes(w)))
    );
    if (filter === "followups") all.sort((a, b) => new Date(a.followUp.at) - new Date(b.followUp.at));
    else all.sort((a, b) => new Date(b.lastMessageAt || 0) - new Date(a.lastMessageAt || 0));
    res.send({ items: all.slice(0, Math.min(200, Number(limit) || 60)), total: all.length });
  })
);

router.get(
  "/summary",
  ah(async (req, res) => {
    const all = await Conversation.find({ organization: req.org }, { channel: 1, unread: 1, status: 1, assignedTo: 1, important: 1, deliveryAlert: 1, followUp: 1 }).lean();
    const counts = { open: 0, pending: 0, resolved: 0, closed: 0, important: 0, delivery: 0, followups: 0, followupsDue: 0 };
    const perAgent = {}; // unread chats per assigned person (open ones)
    const now = Date.now();
    for (const c of all) {
      counts[c.status] = (counts[c.status] || 0) + 1;
      if (c.important) counts.important++;
      if (c.deliveryAlert?.kind) counts.delivery++;
      if (c.followUp?.at && !c.followUp.done) {
        counts.followups++;
        if (new Date(c.followUp.at).getTime() <= now) counts.followupsDue++;
      }
      if (c.unread > 0 && c.assignedTo && !["closed", "resolved"].includes(c.status)) perAgent[String(c.assignedTo)] = (perAgent[String(c.assignedTo)] || 0) + 1;
    }
    const unread = {};
    for (const c of all) if (c.unread > 0 && !["closed", "resolved"].includes(c.status)) unread[c.channel] = (unread[c.channel] || 0) + 1;
    const i = await integrationOf(req.org);
    res.send({ unread, totalUnread: Object.values(unread).reduce((s, n) => s + n, 0), channels: channelsOf(i), mine: all.filter((c) => String(c.assignedTo || "") === String(req.user._id) && !["closed", "resolved"].includes(c.status)).length, counts, perAgent });
  })
);

router.get(
  "/conversations/:id",
  ah(async (req, res) => {
    const c = await convOf(req);
    const msgs = await Message.find({ organization: req.org, conversation: c._id }).sort({ at: -1 }).limit(300).lean();
    msgs.reverse();
    if (c.unread) {
      await Conversation.updateOne({ _id: c._id }, { $set: { unread: 0 } });
      // WhatsApp: blue ticks for the customer's latest message.
      const lastIn = [...msgs].reverse().find((m) => m.direction === "in" && m.externalId);
      if (c.channel === "whatsapp" && lastIn) integrationOf(req.org).then((i) => i && channelsOf(i).whatsapp && require("../utils/marketing/whatsapp").markRead(i, lastIn.externalId)).catch(() => {});
    }
    const out = c.toObject();
    out.unread = 0;
    out.inWindow = inbox.inWindow(c);
    if (c.assignedTo) {
      const User = require("../models/User");
      out.assignedName = (await User.findById(c.assignedTo, { name: 1 }).lean())?.name || "";
    }
    res.send({ conversation: out, messages: msgs });
  })
);

router.get(
  "/conversations/:id/orders",
  ah(async (req, res) => {
    const c = await convOf(req);
    const { ordersFor } = require("../utils/marketing/match");
    const orders = await ordersFor(req.org, c.contact || {}, { limit: 20 });
    let customer = null;
    if (c.customer) customer = await require("../models/Customer").findOne({ _id: c.customer, organization: req.org }, { displayName: 1, email: 1, phone: 1 }).lean();
    const OrderMessage = require("../models/OrderMessage");
    const logs = orders.length ? await OrderMessage.find({ order: { $in: orders.map((o) => o._id) } }, { order: 1, event: 1, status: 1, at: 1, reply: 1 }).lean() : [];
    for (const o of orders) o.updates = logs.filter((l) => String(l.order) === String(o._id));
    const totals = { orders: orders.length, spend: Math.round(orders.filter((o) => o.status !== "cancelled").reduce((s, o) => s + (o.total || 0), 0)), rto: orders.filter((o) => o.status === "rto").length };
    res.send({ orders, customer, totals, canSeeOrders: (req.perms.store_orders || "none") !== "none" || (req.perms.store_shipping || "none") !== "none" });
  })
);

const fileJoi = Joi.object({ name: Joi.string().max(200).required(), type: Joi.string().allow("").max(120), data: Joi.string().required() });
router.post(
  "/conversations/:id/messages",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        text: Joi.string().allow("").max(20000),
        note: Joi.boolean(),
        template: Joi.object({ name: Joi.string().required(), language: Joi.string().default("en"), body: Joi.array().items(Joi.string().allow("")).default([]), header: Joi.string().allow("") }),
        file: fileJoi,
        privateReply: Joi.boolean(),
        commentId: Joi.string().allow(""),
        humanAgent: Joi.boolean(),
        quote: Joi.boolean(),
        replyTo: Joi.string().allow(""),
        fromDraft: Joi.boolean(),
      }),
      req.body
    );
    const c = await convOf(req);
    if (!d.text && !d.template && !d.file) throw new HttpError(400, "Type a message");
    let file;
    if (d.file) {
      const buf = Buffer.from(d.file.data.replace(/^data:.*?;base64,/, ""), "base64");
      if (!buf.length) throw new HttpError(400, "The file is empty");
      if (buf.length > 16 * 1024 * 1024) throw new HttpError(400, "Files can be up to 16 MB");
      file = { buf, mime: d.file.type || "application/octet-stream", name: d.file.name };
    }
    const tpl = d.template ? { ...d.template, header: d.template.header || undefined } : undefined;
    const msg = await inbox.sendReply(req.org, c, { text: d.text || (tpl ? `[template ${tpl.name}] ${(tpl.body || []).join(" · ")}` : ""), note: d.note, template: tpl, file, privateReply: d.privateReply, commentId: d.commentId, humanAgent: d.humanAgent, quote: d.quote, replyTo: d.replyTo, user: req.user, byName: d.fromDraft ? `AI draft, approved by ${req.user.name}` : undefined });
    if (d.fromDraft) {
      await Conversation.updateOne({ _id: c._id }, { $unset: { aiDraft: 1 } });
      // Edited before sending → suggest the sent text as the answer (AI training → Suggestions).
      if (msg.status !== "failed" && c.aiDraft?.text) await require("../utils/marketing/aiLearn").suggestCorrection(req.org, c, c.aiDraft.text, d.text, req.user).catch(() => {});
    }
    if (!d.note) await audit.log(req, "inbox_message_sent", { target: `conversation:${c._id}`, meta: { channel: c.channel, kind: msg.kind, status: msg.status, template: tpl?.name || "", privateReply: !!d.privateReply } });
    res.status(msg.status === "failed" ? 502 : 201).send(msg.status === "failed" ? { message: msg.error, msg } : msg);
  })
);

router.post(
  "/conversations/:id/hide",
  ah(async (req, res) => {
    const d = validate(Joi.object({ messageId: Joi.string().required(), hide: Joi.boolean().default(true) }), req.body);
    const c = await convOf(req);
    if (!c.channel.endsWith("_comment")) throw new HttpError(400, "Only comments can be hidden");
    const m = await Message.findOne({ _id: d.messageId, conversation: c._id });
    if (!m?.externalId) throw new HttpError(404, "Comment not found");
    const i = await integrationOf(req.org);
    await require("../utils/marketing/meta").hideComment(i, c.channel, m.externalId, d.hide);
    m.meta = { ...(m.meta || {}), hidden: d.hide };
    m.markModified("meta");
    await m.save();
    await audit.log(req, d.hide ? "comment_hidden" : "comment_unhidden", { target: `conversation:${c._id}`, meta: { channel: c.channel } });
    res.send(m);
  })
);

router.put(
  "/conversations/:id",
  ah(async (req, res) => {
    const d = validate(Joi.object({ status: Joi.string().valid("open", "pending", "resolved", "closed"), important: Joi.boolean(), clearDelivery: Joi.boolean(), assignedTo: Joi.string().allow("", null), tags: Joi.array().items(Joi.string().trim().max(40)).max(20), contactName: Joi.string().allow("").max(120), intent: Joi.string().valid("", ...Object.keys(require("../utils/marketing/inboxTeam").INTENTS)), followUp: Joi.object({ at: Joi.date().required(), note: Joi.string().allow("").max(300).default("") }).allow(null), followUpDone: Joi.boolean() }), req.body);
    const c = await convOf(req);
    if (d.status) c.status = d.status;
    if (d.assignedTo !== undefined) {
      if (d.assignedTo) {
        const Membership = require("../models/Membership");
        if (!(await Membership.exists({ organization: req.org, user: d.assignedTo, status: "active" }))) throw new HttpError(400, "That user isn't in this company");
        if (String(c.assignedTo || "") !== String(d.assignedTo)) {
          c.assignedAt = new Date();
          c.assignedBy = req.user.name || "Staff";
        }
        c.assignedTo = d.assignedTo;
      } else c.assignedTo = undefined;
    }
    if (d.intent !== undefined) c.intent = d.intent;
    if (d.followUp !== undefined) c.followUp = d.followUp ? { at: d.followUp.at, note: d.followUp.note, by: req.user.name || "Staff", done: false } : undefined;
    if (d.followUpDone && c.followUp?.at) c.followUp = { ...(c.followUp.toObject?.() || c.followUp), done: true };
    if (d.tags) c.tags = [...new Set(d.tags.filter(Boolean))];
    if (d.important !== undefined) c.important = d.important;
    if (d.clearDelivery) c.deliveryAlert = undefined;
    if (d.contactName !== undefined) c.contact = { ...(c.contact?.toObject?.() || c.contact || {}), name: d.contactName };
    await c.save();
    res.send(c);
  })
);

router.post(
  "/conversations/:id/ai-draft",
  ah(async (req, res) => {
    const c = await convOf(req);
    let text;
    try {
      text = await require("../utils/marketing/autoReply").aiDraft(req.org, c);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    if (!text) throw new HttpError(400, "Add a Google Gemini or Groq API key in Settings → Integrations to get AI drafts");
    res.send({ text });
  })
);

// M9: a short AI summary of the chat (and what the customer wants)
router.post(
  "/conversations/:id/ai-summary",
  ah(async (req, res) => {
    const c = await convOf(req);
    try {
      res.send(await require("../utils/marketing/inboxTeam").aiSummary(req.org, c));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);

/* ---------- M9: team — auto-assign, working hours, statistics, weekly report, Meta data requests ---------- */
const teamAdmin = (req) => {
  if ((req.perms?.marketing || "none") !== "full") throw new HttpError(403, "Only admins and Marketing can change inbox team settings");
};
const hhmm = Joi.string().pattern(/^([01]?\d|2[0-3]):[0-5]\d$/).allow("");
router.get(
  "/team",
  ah(async (req, res) => {
    const T = require("../utils/marketing/inboxTeam");
    const days = [1, 7, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
    const [settings, stats] = await Promise.all([T.settingsOf(req.org), T.stats(req.org, days)]);
    const MetaDataRequest = require("../models/MetaDataRequest");
    const privacy = await MetaDataRequest.find({ organizations: req.org }).sort({ at: -1 }).limit(50).lean();
    res.send({ settings, stats, intents: T.INTENTS, privacy: privacy.map((r) => ({ id: r._id, kind: r.kind, code: r.code, conversations: r.conversations, status: r.status, at: r.at, doneAt: r.doneAt, doneBy: r.doneBy })) });
  })
);
router.put(
  "/team",
  ah(async (req, res) => {
    teamAdmin(req);
    const d = validate(
      Joi.object({
        autoAssign: Joi.boolean(),
        members: Joi.array().items(Joi.string().hex().length(24)).max(50),
        hours: Joi.object().pattern(Joi.string().hex().length(24), Joi.object({ days: Joi.array().items(Joi.number().integer().min(0).max(6)).max(7), from: hhmm, to: hhmm })),
        weeklyReport: Joi.object({ on: Joi.boolean(), to: Joi.array().items(Joi.string().email()).max(10) }),
      }),
      req.body || {}
    );
    if (d.members?.length) {
      const Membership = require("../models/Membership");
      const ok = (await Membership.find({ organization: req.org, user: { $in: d.members }, status: "active" }, { user: 1 }).lean()).map((m) => String(m.user));
      if (ok.length !== new Set(d.members).size) throw new HttpError(400, "Someone in the list isn't in this company");
    }
    const MarketingConfig = require("../models/MarketingConfig");
    const set = {};
    for (const [k, v] of Object.entries(d)) set[`inboxTeam.${k}`] = v;
    await MarketingConfig.updateOne({ organization: req.org }, { $set: set }, { upsert: true });
    await audit.log(req, "inbox_team_changed", { target: "Inbox team", meta: { autoAssign: d.autoAssign, members: d.members?.length } });
    res.send({ settings: await require("../utils/marketing/inboxTeam").settingsOf(req.org) });
  })
);
router.post(
  "/team/privacy/:id/done",
  ah(async (req, res) => {
    teamAdmin(req);
    if (!mongoose.isValidObjectId(req.params.id)) throw new HttpError(404, "Not found");
    const MetaDataRequest = require("../models/MetaDataRequest");
    const u = await MetaDataRequest.updateOne({ _id: req.params.id, organizations: req.org, status: "received" }, { $set: { status: "done", doneAt: new Date(), doneBy: req.user.name || "Staff" } });
    if (!u.modifiedCount) throw new HttpError(409, "Already completed or not found");
    await audit.log(req, "meta_data_request_done", { target: req.params.id });
    res.send({ ok: true });
  })
);

router.delete(
  "/conversations/:id/ai-draft",
  ah(async (req, res) => {
    const c = await convOf(req);
    await Conversation.updateOne({ _id: c._id }, { $unset: { aiDraft: 1 } });
    res.send({ ok: true });
  })
);

// Start a WhatsApp chat with a number (e.g. from an order): opens with a template.
router.post(
  "/start",
  ah(async (req, res) => {
    const d = validate(Joi.object({ phone: Joi.string().required(), name: Joi.string().allow("").max(120) }), req.body);
    const wa = require("../utils/marketing/phone").toWa(d.phone);
    if (!wa) throw new HttpError(400, "Enter a valid phone number");
    const c = await inbox.conversationForPhone(req.org, wa, d.name || "");
    res.send(c);
  })
);

router.get(
  "/media/:id",
  ah(async (req, res) => {
    const { fileOf, streamOf } = require("../utils/marketing/media");
    const f = await fileOf(req.org, req.params.id);
    if (!f) throw new HttpError(404, "File not found (media is kept for 180 days)");
    res.set("Content-Type", f.metadata?.type || "application/octet-stream");
    res.set("Content-Disposition", `inline; filename="${String(f.filename || "file").replace(/[^\w.\- ]/g, "_")}"`);
    res.set("Cache-Control", "private, max-age=3600");
    streamOf(f._id).on("error", () => res.end()).pipe(res);
  })
);

router.get(
  "/users",
  ah(async (req, res) => {
    const Membership = require("../models/Membership");
    const User = require("../models/User");
    const ms = await Membership.find({ organization: req.org, status: "active" }, { user: 1 }).lean();
    const users = await User.find({ _id: { $in: ms.map((m) => m.user).filter(Boolean) } }, { name: 1, email: 1 }).lean();
    res.send(users.map((u) => ({ _id: u._id, name: u.name || u.email })));
  })
);

router.get(
  "/templates",
  ah(async (req, res) => {
    const WaTemplate = require("../models/WaTemplate");
    res.send((await WaTemplate.find({ organization: req.org }).lean()).filter((t) => t.status === "APPROVED").sort((a, b) => a.name.localeCompare(b.name)));
  })
);

router.get(
  "/quick-replies",
  ah(async (req, res) => {
    const QuickReply = require("../models/QuickReply");
    res.send((await QuickReply.find({ organization: req.org }).lean()).sort((a, b) => a.title.localeCompare(b.title)));
  })
);

/* ---------- Cashfree payment links ---------- */
const PaymentLink = require("../models/PaymentLink");
router.get(
  "/conversations/:id/payment-links",
  ah(async (req, res) => {
    const c = await convOf(req);
    res.send(await PaymentLink.find({ organization: req.org, conversation: c._id }).sort({ createdAt: -1 }).limit(20).lean());
  })
);

// Make a link and send it in the chat.
router.post(
  "/conversations/:id/payment-links",
  ah(async (req, res) => {
    const d = validate(Joi.object({ amount: Joi.number().min(1).max(500000).required(), purpose: Joi.string().trim().min(2).max(200).required(), phone: Joi.string().allow("").max(20), days: Joi.number().integer().min(1).max(30).default(3), message: Joi.string().allow("").max(1000) }), req.body);
    const c = await convOf(req);
    if (/_comment$/.test(c.channel)) throw new HttpError(400, "Payment links go in a private chat, not under a public comment — reply privately first.");
    if (["whatsapp", "messenger", "instagram"].includes(c.channel) && !inbox.inWindow(c)) throw new HttpError(400, "More than 24 hours since the customer's last message — send a template first; once they reply you can send the link.");
    const pl = require("../utils/marketing/payLinks");
    let link;
    try {
      link = await pl.create(req.org, c, { ...d, user: req.user });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    const amt = `₹${Number(d.amount).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
    const store = (await require("../utils/marketing/abandoned").storeNameOf(req.org).catch(() => "")) || "us";
    const text = `${(d.message || "").trim() || `Please pay ${amt} to ${store} for ${d.purpose}. Secure payment page by Cashfree, our payment partner:`}\n${link.shortUrl || link.url}\n(Valid till ${link.expiresAt.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" })})`;
    const msg = await inbox.sendReply(req.org, c, { text, user: req.user, byName: req.user.name });
    await audit.log(req, "payment_link_sent", { target: `conversation:${c._id}`, meta: { amount: d.amount, linkId: link.linkId } });
    res.status(201).send({ link, message: msg, shortError: link.shortError || "" });
  })
);

router.post(
  "/payment-links/:linkId/:action(refresh|cancel)",
  ah(async (req, res) => {
    const link = await PaymentLink.findOne({ organization: req.org, linkId: String(req.params.linkId) });
    if (!link) throw new HttpError(404, "Payment link not found");
    const pl = require("../utils/marketing/payLinks");
    try {
      res.send(await (req.params.action === "cancel" ? pl.cancel(req.org, link) : pl.refresh(req.org, link)));
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);

/* ---------- chat labels (Lead, Status enquiry, Return request…) ---------- */
const COLORS = ["grey", "green", "blue", "amber", "red", "purple"];
router.get(
  "/labels",
  ah(async (req, res) => res.send((await require("../utils/marketing/integration").configOf(req.org)).inboxLabels || []))
);
// Changing the list needs Marketing "full" (staff can still put any label on a chat).
router.put(
  "/labels",
  ah(async (req, res) => {
    if ((req.perms || require("../utils/roles").permsOf(req.user.role)).marketing !== "full") throw new HttpError(403, "Ask an admin to change the label list");
    const d = validate(Joi.object({ labels: Joi.array().items(Joi.object({ name: Joi.string().trim().min(1).max(40).required(), color: Joi.string().valid(...COLORS).default("grey") })).max(40).required() }), req.body);
    const seen = new Set();
    const labels = d.labels.filter((l) => !seen.has(l.name.toLowerCase()) && seen.add(l.name.toLowerCase()));
    const cfg = await require("../utils/marketing/integration").configOf(req.org);
    cfg.inboxLabels = labels;
    await cfg.save();
    await audit.log(req, "inbox_labels_changed", { target: "inbox", meta: { count: labels.length } });
    res.send(cfg.inboxLabels);
  })
);

module.exports = router;
