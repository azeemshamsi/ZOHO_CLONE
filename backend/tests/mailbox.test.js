// IMAP/SMTP mailbox (Titan etc.) in the Inbox: threading, parsing, polling from the last seen mail, replies.
const test = require("node:test");
const assert = require("node:assert");
const { simpleParser } = require("mailparser");
const imapflow = require("imapflow");
const nodemailer = require("nodemailer");
const Integration = require("../src/models/Integration");
const Conversation = require("../src/models/Conversation");
const Message = require("../src/models/Message");
const INBOX = require("../src/utils/marketing/inbox");
const MB = require("../src/utils/marketing/mailbox");

const raw = (o = {}) =>
  [
    `From: ${o.from || "Rahul Sharma <rahul@example.com>"}`,
    "To: help@woodentwist.com",
    `Subject: ${o.subject || "Delivery of my order"}`,
    `Message-ID: <${o.id || "m1@example.com"}>`,
    ...(o.inReplyTo ? [`In-Reply-To: <${o.inReplyTo}>`] : []),
    ...(o.refs ? [`References: ${o.refs.map((r) => `<${r}>`).join(" ")}`] : []),
    ...(o.auto ? ["Auto-Submitted: auto-replied"] : []),
    "Date: Thu, 10 Dec 2026 10:00:00 +0530",
    "Content-Type: text/plain; charset=utf-8",
    "",
    o.body || "When will my sofa arrive?\n\nOn Wed, someone wrote:\n> old text",
  ].join("\r\n");

test("thread key: first reference, else the mail replied to, else itself", () => {
  assert.equal(MB.threadKey({ references: ["<a@x>", "<b@x>"], inReplyTo: "<b@x>", messageId: "<c@x>" }), "mail:a@x");
  assert.equal(MB.threadKey({ references: [], inReplyTo: "<b@x>", messageId: "<c@x>" }), "mail:b@x");
  assert.equal(MB.threadKey({ messageId: "<c@x>" }), "mail:c@x");
});

test("parsing: customer email becomes an Inbox event; own mail, bounces and auto-replies are skipped", async () => {
  const ev = MB.toEvent(await simpleParser(raw()), "help@woodentwist.com");
  assert.equal(ev.channel, "email");
  assert.equal(ev.from, "mail:m1@example.com");
  assert.equal(ev.externalId, "<m1@example.com>");
  assert.deepEqual(ev.contact, { name: "Rahul Sharma", email: "rahul@example.com" });
  assert.equal(ev.subject, "Delivery of my order");
  assert.equal(ev.text, "When will my sofa arrive?", "quoted history removed");
  const reply = MB.toEvent(await simpleParser(raw({ id: "m3@example.com", refs: ["m1@example.com", "r2@woodentwist.com"] })), "help@woodentwist.com");
  assert.equal(reply.from, "mail:m1@example.com", "a reply joins the same conversation");
  assert.equal(MB.toEvent(await simpleParser(raw({ from: "help@woodentwist.com" })), "help@woodentwist.com"), null);
  assert.equal(MB.toEvent(await simpleParser(raw({ from: "MAILER-DAEMON@mx.titan.email" })), "help@woodentwist.com"), null);
  assert.equal(MB.toEvent(await simpleParser(raw({ auto: true })), "help@woodentwist.com"), null);
});

// A fake IMAP server.
function fakeImap(box, mails) {
  const calls = { fetch: [], search: 0 };
  imapflow.ImapFlow = class {
    async connect() {}
    async mailboxOpen() {
      return box;
    }
    async search() {
      calls.search++;
      return mails.map((m) => m.uid);
    }
    async *fetch(range) {
      calls.fetch.push(range);
      const [a] = String(range).split(":");
      for (const m of mails) if (String(range).includes(",") || range === String(m.uid) || (range.endsWith(":*") && m.uid >= Number(a)) || range.split(",").includes(String(m.uid))) yield m;
      if (range.endsWith(":*") && !mails.some((m) => m.uid >= Number(a)) && mails.length) yield mails[mails.length - 1]; // IMAP returns the newest for n:*
    }
    async logout() {}
  };
  return calls;
}

test("polling: first run takes the last 2 days, later runs only mail after the last seen", async () => {
  const sets = [];
  Integration.updateOne = async (q, u) => sets.push(u.$set);
  Conversation.findOne = () => ({ lean: async () => null });
  Message.findOne = () => ({ lean: async () => null });
  const got = [];
  INBOX.ingest = async (org, ev) => (got.push(ev.externalId), { ok: true });
  const mails = [{ uid: 7, source: Buffer.from(raw({ id: "a@x" })) }, { uid: 8, source: Buffer.from(raw({ id: "b@x" })) }];
  let calls = fakeImap({ uidValidity: 5n, uidNext: 9 }, mails);
  const i = { _id: "i1", organization: "o1", mail: { email: "help@woodentwist.com", pass: "x", imapHost: "imap.titan.email", lastUid: 0 } };
  assert.deepEqual(await MB.poll(i), { added: 2 });
  assert.equal(calls.search, 1);
  assert.deepEqual(got, ["<a@x>", "<b@x>"]);
  assert.equal(sets.at(-1)["mail.lastUid"], 8);
  assert.equal(sets.at(-1)["mail.uidValidity"], 5);

  got.length = 0;
  calls = fakeImap({ uidValidity: 5n, uidNext: 9 }, mails);
  assert.deepEqual(await MB.poll({ ...i, mail: { ...i.mail, lastUid: 8, uidValidity: 5 } }), { added: 0 }, "nothing new: the newest mail returned by 9:* is ignored");
  assert.deepEqual(calls.fetch, ["9:*"]);

  const more = [...mails, { uid: 9, source: Buffer.from(raw({ id: "c@x", refs: ["a@x"] })) }];
  fakeImap({ uidValidity: 5n, uidNext: 10 }, more);
  assert.deepEqual(await MB.poll({ ...i, mail: { ...i.mail, lastUid: 8, uidValidity: 5 } }), { added: 1 });
  assert.deepEqual(got, ["<c@x>"]);
  assert.equal(sets.at(-1)["mail.lastUid"], 9);
});

test("reply: threaded, from the mailbox, quoted, sent over SMTP", async () => {
  const sent = [];
  nodemailer.createTransport = () => ({ sendMail: async (o) => sent.push(o) });
  fakeImap({ uidValidity: 1n, uidNext: 1 }, []).list = undefined;
  imapflow.ImapFlow.prototype.list = async () => [{ path: "Sent", specialUse: "\\Sent" }];
  imapflow.ImapFlow.prototype.append = async () => {};
  Message.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [{ text: "When will my sofa arrive?", at: new Date(), meta: { email: { messageId: "<m1@example.com>", references: "", from: "Rahul <rahul@example.com>", subject: "Delivery of my order" } } }] }) }) });
  const r = await MB.sendReply({ mail: { email: "help@woodentwist.com", name: "Wooden Twist", pass: "x", smtpHost: "smtp.titan.email", smtpPort: 465 } }, { _id: "c1", externalId: "mail:m1@example.com", contact: { email: "rahul@example.com" } }, { text: "It ships tomorrow." });
  assert.equal(r.email.to, "rahul@example.com");
  assert.equal(r.email.subject, "Re: Delivery of my order");
  const mime = sent[0].raw.toString();
  assert.match(mime, /In-Reply-To: <m1@example\.com>/);
  assert.match(mime, /References: <m1@example\.com>/);
  assert.match(mime, /From: Wooden Twist <help@woodentwist\.com>/);
  assert.match(mime, /It ships tomorrow\./);
  assert.match(mime, /> When will my sofa arrive\?/);
  assert.deepEqual(sent[0].envelope, { from: "help@woodentwist.com", to: ["rahul@example.com"] });
});

test("errors are explained in plain words", () => {
  assert.match(MB.why({ responseText: "AUTHENTICATIONFAILED Invalid credentials" }), /third-party access/);
  assert.match(MB.why({ message: "getaddrinfo ENOTFOUND imap.titan.emial" }), /server not found/);
});
