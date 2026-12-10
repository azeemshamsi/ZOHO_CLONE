/**
 * Any IMAP/SMTP mailbox in the Inbox (Titan from GoDaddy/BigRock, Zoho Mail, Outlook, cPanel mail…).
 * Polled every 2 minutes over IMAP (new mail in INBOX, read without marking it read); replies go out over SMTP
 * with proper In-Reply-To / References so they thread in the customer's mail app, and a copy is saved to the
 * mailbox's Sent folder so it shows in webmail too.
 * Conversations are keyed "mail:<first Message-ID of the thread>".
 * Titan: imap.titan.email:993 (SSL), smtp.titan.email:465 (SSL); third-party app access must be on in Titan webmail.
 */
const Integration = require("../../models/Integration");

const PRESETS = {
  titan: { imapHost: "imap.titan.email", imapPort: 993, smtpHost: "smtp.titan.email", smtpPort: 465 },
  zoho: { imapHost: "imap.zoho.in", imapPort: 993, smtpHost: "smtp.zoho.in", smtpPort: 465 },
  outlook: { imapHost: "outlook.office365.com", imapPort: 993, smtpHost: "smtp.office365.com", smtpPort: 587 },
};

const clean = (e) => String(e || "").trim().toLowerCase();
const idOf = (v) => String(v || "").trim().replace(/^<|>$/g, "");
const refsOf = (r) => (Array.isArray(r) ? r : String(r || "").split(/\s+/)).map(idOf).filter(Boolean);

// Thread key: the first message of the thread (References lists it first), else the one replied to, else itself.
function threadKey({ references, inReplyTo, messageId }) {
  const root = refsOf(references)[0] || idOf(Array.isArray(inReplyTo) ? inReplyTo[0] : inReplyTo) || idOf(messageId);
  return `mail:${root || Date.now()}`;
}

function imapClient(m) {
  const { ImapFlow } = require("imapflow");
  return new ImapFlow({ host: m.imapHost, port: m.imapPort || 993, secure: (m.imapPort || 993) === 993, auth: { user: m.user || m.email, pass: m.pass }, logger: false, socketTimeout: 60000, emitLogs: false });
}
function smtpOf(m) {
  return require("nodemailer").createTransport({ host: m.smtpHost, port: m.smtpPort || 465, secure: (m.smtpPort || 465) === 465, requireTLS: (m.smtpPort || 465) !== 465, auth: { user: m.user || m.email, pass: m.pass }, connectionTimeout: 20000, greetingTimeout: 20000, socketTimeout: 60000 });
}

const why = (e) => {
  const t = `${e?.responseText || ""} ${e?.response || ""} ${e?.message || ""}`;
  if (/auth|credential|login|password|535|LOGIN failed/i.test(t)) return "The email or password was rejected. Check them, and in Titan webmail turn on Settings → Configure 3rd party apps (enable third-party access).";
  if (/ENOTFOUND|EAI_AGAIN/i.test(t)) return "Mail server not found — check the server name.";
  if (/ETIMEDOUT|ECONNREFUSED|timeout/i.test(t)) return "The mail server didn't answer — check the server name and port.";
  return String(e?.message || e).slice(0, 300);
};

// Log in over IMAP and SMTP. Throws a readable error.
async function test(m) {
  const c = imapClient(m);
  try {
    await c.connect();
    await c.mailboxOpen("INBOX", { readOnly: true });
  } catch (e) {
    throw new Error(`Receiving (IMAP): ${why(e)}`);
  } finally {
    await c.logout().catch(() => {});
  }
  try {
    await smtpOf(m).verify();
  } catch (e) {
    throw new Error(`Sending (SMTP): ${why(e)}`);
  }
  return true;
}

// One parsed email → an Inbox event (null for mail we shouldn't show: our own, bounces, auto-replies).
function toEvent(mail, ownEmail) {
  const from = mail.from?.value?.[0] || {};
  const replyTo = mail.replyTo?.value?.[0] || {};
  const fromEmail = clean(from.address);
  if (!fromEmail || fromEmail === clean(ownEmail)) return null;
  if (/^(mailer-daemon|postmaster)@/i.test(fromEmail)) return null;
  const auto = String(mail.headers?.get?.("auto-submitted") || "");
  if (auto && auto !== "no") return null;
  const { stripQuoted, stripHtml } = require("./gmail");
  const text = mail.text || stripHtml(mail.html || "");
  const messageId = idOf(mail.messageId) || `${fromEmail}:${mail.date?.getTime?.() || Date.now()}`;
  const references = refsOf(mail.references);
  const inReplyTo = idOf(mail.inReplyTo);
  const addr = (a) => (a?.text ? a.text : "");
  return {
    type: "message",
    channel: "email",
    externalId: `<${messageId}>`,
    from: threadKey({ references, inReplyTo, messageId }),
    contact: { name: from.name || fromEmail, email: clean(replyTo.address) || fromEmail },
    subject: mail.subject || "",
    kind: "email",
    text: (stripQuoted(text) || text).slice(0, 20000),
    html: typeof mail.html === "string" ? mail.html.slice(0, 200000) : "",
    media: [],
    attachments: (mail.attachments || []).filter((a) => a.contentDisposition !== "inline" || !a.cid).map((a) => ({ name: a.filename || "attachment", mime: a.contentType || "application/octet-stream", size: a.size || a.content?.length || 0, content: a.content })),
    email: { messageId: `<${messageId}>`, references: references.map((r) => `<${r}>`).join(" "), inReplyTo: inReplyTo ? `<${inReplyTo}>` : "", from: addr(mail.from), to: addr(mail.to), cc: addr(mail.cc), subject: mail.subject || "", date: mail.date ? mail.date.toUTCString() : "" },
    at: mail.date && !isNaN(mail.date) ? mail.date : new Date(),
  };
}

async function ingestMail(i, mail) {
  const ev = toEvent(mail, i.mail.email);
  if (!ev) return null;
  const { storeMedia } = require("./media");
  for (const a of ev.attachments.slice(0, 5)) {
    if (!a.content || a.size > 5 * 1024 * 1024) continue;
    try {
      ev.media.push(await storeMedia(i.organization, a.content, { name: a.name, mime: a.mime }));
    } catch {}
  }
  delete ev.attachments;
  // Join the conversation of any message this one refers to (some mail apps only keep In-Reply-To).
  const Conversation = require("../../models/Conversation");
  if (!(await Conversation.findOne({ organization: i.organization, channel: "email", externalId: ev.from }, { _id: 1 }).lean())) {
    const Message = require("../../models/Message");
    const ids = [...refsOf(ev.email.references), idOf(ev.email.inReplyTo)].filter(Boolean);
    const ref = ids.length ? await Message.findOne({ organization: i.organization, externalId: { $in: ids.flatMap((x) => [`<${x}>`, x]) } }, { conversation: 1 }).lean() : null;
    const conv = ref && (await Conversation.findOne({ _id: ref.conversation, channel: "email" }, { externalId: 1 }).lean());
    if (conv) ev.from = conv.externalId;
  }
  return require("./inbox").ingest(i.organization, ev, { integration: i });
}

const busy = new Set();
async function poll(i) {
  const m = i?.mail;
  if (!m?.pass || m.enabled === false) return { skipped: true };
  const key = String(i._id);
  if (busy.has(key)) return { busy: true };
  busy.add(key);
  const { simpleParser } = require("mailparser");
  const c = imapClient(m);
  let added = 0;
  try {
    await c.connect();
    const box = await c.mailboxOpen("INBOX", { readOnly: true });
    const validity = Number(box.uidValidity);
    let from = Number(m.lastUid || 0) + 1;
    let range;
    if (!m.lastUid || Number(m.uidValidity) !== validity) {
      // First run (or the mailbox was rebuilt): last 2 days only, then carry on from the newest.
      const uids = await c.search({ since: new Date(Date.now() - 2 * 86400000) }, { uid: true });
      range = uids.length ? uids.slice(-25).join(",") : null;
      from = 0;
    } else range = `${from}:*`;
    let last = Number(box.uidNext || 1) - 1;
    if (range) {
      const list = [];
      for await (const msg of c.fetch(range, { uid: true, source: true }, { uid: true })) {
        if (from && msg.uid < from) continue; // "n:*" returns the newest even when nothing is new
        list.push({ uid: msg.uid, source: msg.source });
        if (list.length >= 50) break;
      }
      for (const x of list) {
        try {
          if (await ingestMail(i, await simpleParser(x.source))) added++;
        } catch (e) {
          console.error(`[mailbox] ${m.email} uid ${x.uid}: ${e.message}`);
        }
        last = Math.max(last, x.uid);
      }
      if (list.length >= 50) last = list[list.length - 1].uid; // more next time
    }
    await Integration.updateOne({ _id: i._id }, { $set: { "mail.lastUid": last, "mail.uidValidity": validity, "mail.lastPollAt": new Date(), "mail.error": "" } });
  } catch (e) {
    await Integration.updateOne({ _id: i._id }, { $set: { "mail.error": why(e), "mail.lastPollAt": new Date() } });
    throw e;
  } finally {
    busy.delete(key);
    await c.logout().catch(() => {});
  }
  return { added };
}

async function pollAll() {
  for (const i of await Integration.find({})) if (i.mail?.pass && i.mail.enabled !== false) await poll(i).catch((e) => console.error(`[mailbox] poll failed: ${e.message}`));
}

// Save a copy in the mailbox's Sent folder (best effort).
async function saveSent(m, raw) {
  const c = imapClient(m);
  try {
    await c.connect();
    const boxes = await c.list();
    const sent = boxes.find((b) => b.specialUse === "\\Sent") || boxes.find((b) => /^(sent|sent items|sent messages|inbox\.sent)$/i.test(b.path));
    if (sent) await c.append(sent.path, raw, ["\\Seen"]);
  } catch (e) {
    console.error(`[mailbox] save to Sent: ${e.message}`);
  } finally {
    await c.logout().catch(() => {});
  }
}

async function compose(opts) {
  const MailComposer = require("nodemailer/lib/mail-composer");
  return new Promise((resolve, reject) => new MailComposer(opts).compile().build((e, buf) => (e ? reject(e) : resolve(buf))));
}

async function sendReply(i, conv, { text, html, quote = true, file }) {
  const m = i.mail;
  if (!m?.pass) throw new Error("Connect the mailbox in Marketing → Integrations first");
  const Message = require("../../models/Message");
  const last = (await Message.find({ conversation: conv._id, direction: "in", kind: "email" }).sort({ at: -1 }).limit(1).lean())[0];
  const em = last?.meta?.email || {};
  const { parseAddress } = require("./gmail");
  const to = conv.contact?.email || parseAddress(em.from).email;
  if (!to) throw new Error("No email address to reply to");
  const subj = em.subject || conv.subject || "";
  const subject = /^re:/i.test(subj) ? subj : `Re: ${subj}`;
  const when = em.date || (last?.at ? new Date(last.at).toUTCString() : "");
  const quoted = String(last?.text || "").split(/\r?\n/).map((l) => `> ${l}`).join("\n");
  const full = quote && last ? `${text}\n\nOn ${when}, ${em.from || to} wrote:\n${quoted}` : text;
  const domain = String(m.email).split("@")[1] || "ordexago.com";
  const messageId = `<${Date.now().toString(36)}.${require("crypto").randomBytes(6).toString("hex")}@${domain}>`;
  const opts = {
    from: m.name ? { name: m.name, address: m.email } : m.email,
    to,
    subject,
    text: full,
    ...(html ? { html } : {}),
    messageId,
    ...(em.messageId ? { inReplyTo: em.messageId, references: [em.references, em.messageId].filter(Boolean).join(" ").trim() } : {}),
    ...(file ? { attachments: [{ filename: file.name, content: file.buf, contentType: file.mime }] } : {}),
  };
  const raw = await compose(opts);
  try {
    await smtpOf(m).sendMail({ envelope: { from: m.email, to: [to] }, raw });
  } catch (e) {
    throw new Error(`Email not sent: ${why(e)}`);
  }
  saveSent(m, raw);
  return { id: messageId, email: { to, subject, inReplyTo: em.messageId || "", messageId } };
}

module.exports = { PRESETS, threadKey, toEvent, test, poll, pollAll, sendReply, why };
