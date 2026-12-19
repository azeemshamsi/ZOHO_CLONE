/**
 * M9 — Inbox team tools: what the customer wants (intent, from words — no AI cost), auto-assign in turn to staff on
 * duty, each person's working hours, team statistics (first-reply time, chats handled), follow-up reminders, the
 * AI chat summary and the weekly inbox report (email, Mondays 9 am IST, once per week).
 *
 * Settings live in MarketingConfig.inboxTeam:
 *   { autoAssign: bool, members: [userId], hours: { <userId>: { days: [0–6, 0 = Sunday], from: "HH:MM", to: "HH:MM" } },
 *     lastAssigned: userId, weeklyReport: { on: bool, to: [email] }, lastReportWeek: "YYYY-Www" }
 */
const mongoose = require("mongoose");
const Conversation = require("../../models/Conversation");
const Message = require("../../models/Message");
const MarketingConfig = require("../../models/MarketingConfig");

const ready = (M, fn) => mongoose.connection.readyState === 1 || Object.prototype.hasOwnProperty.call(M, fn);

/* ---------- intent (keyword rules, English + Hinglish) ---------- */
const INTENTS = {
  complaint: "Complaint",
  return: "Return / refund",
  order_status: "Order status",
  buying: "Buying",
  payment: "Payment",
  other: "Other",
};
const RULES = [
  ["complaint", /\b(damaged?|broken|toot(a|i|e)|kharab|defect(ive)?|wrong (item|product)|missing|fraud|cheat(ed)?|worst|bekar|bakwas|complain(t)?|not happy|scratch(ed)?|crack(ed)?)\b/i],
  ["return", /\b(return|refund|replace(ment)?|exchange|wapas|vapas|paisa wapas|money back|cancel(l?ed|lation)?)\b/i],
  ["order_status", /\b(where is|kab (aayega|ayega|milega|tak)|kab tak|track(ing)?|status|dispatch(ed)?|shipped|deliver(y|ed)?|awb|courier|not (received|delivered)|order (kaha|kahan)|kahan hai|kaha hai)\b/i],
  ["payment", /\b(upi|paid|payment|pay(ment)? link|cod|cash on delivery|emi|invoice|gst bill|transaction)\b/i],
  ["buying", /\b(price|rate|cost|kitne ka|kitna|available|in stock|size|colou?r|discount|offer|coupon|buy|order karna|want to order|catalog(ue)?|bulk|wholesale|dimension)\b/i],
];
function intentOf(text) {
  const t = String(text || "");
  if (!t.trim()) return "";
  for (const [k, re] of RULES) if (re.test(t)) return k;
  return "";
}

/* ---------- settings ---------- */
async function settingsOf(org) {
  if (!ready(MarketingConfig, "findOne")) return {};
  const c = await MarketingConfig.findOne({ organization: org }, { inboxTeam: 1 }).lean().catch(() => null);
  return c?.inboxTeam || {};
}

// India time parts of a moment.
function istParts(now = new Date()) {
  const d = new Date(now.getTime() + 330 * 60000);
  return { day: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
const toMin = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
// On duty: no hours set = always; else the day is listed and the time is within from–to (overnight allowed).
function onDuty(h, now = new Date()) {
  if (!h || (!h.days && !h.from && !h.to)) return true;
  const { day, min } = istParts(now);
  const days = Array.isArray(h.days) ? h.days.map(Number) : [0, 1, 2, 3, 4, 5, 6];
  const from = toMin(h.from);
  const to = toMin(h.to);
  if (from == null || to == null) return days.includes(day);
  if (from <= to) return days.includes(day) && min >= from && min < to;
  // overnight shift: from today evening into tomorrow morning
  return (days.includes(day) && min >= from) || (days.includes((day + 6) % 7) && min < to);
}

// Next person in turn who is on duty (after the last one assigned).
function nextInTurn(team, now = new Date()) {
  const members = (team.members || []).map(String);
  if (!members.length) return null;
  const start = Math.max(0, members.indexOf(String(team.lastAssigned || "")) + 1);
  for (let k = 0; k < members.length; k++) {
    const id = members[(start + k) % members.length];
    if (onDuty(team.hours?.[id], now)) return id;
  }
  return null;
}

/* ---------- after a customer message ---------- */
// Sets the intent (when the words say it) and assigns an unassigned chat in turn. Never changes an assignment.
async function onInbound(org, conv, msg, now = new Date()) {
  if (!ready(Conversation, "updateOne")) return {};
  const out = {};
  const intent = intentOf(msg?.text);
  if (intent && intent !== conv.intent) {
    await Conversation.updateOne({ _id: conv._id }, { $set: { intent } });
    conv.intent = intent;
    out.intent = intent;
  }
  if (conv.assignedTo || String(conv.channel || "").endsWith("_comment")) return out;
  const team = await settingsOf(org);
  if (!team.autoAssign) return out;
  const Membership = require("../../models/Membership");
  const active = new Set(
    (await Membership.find({ organization: org, user: { $in: (team.members || []).filter((x) => mongoose.isValidObjectId(x)) }, status: "active" }, { user: 1 }).lean()).map((m) => String(m.user))
  );
  const who = nextInTurn({ ...team, members: (team.members || []).map(String).filter((x) => active.has(x)) }, now);
  if (!who) return out;
  const u = await Conversation.updateOne({ _id: conv._id, $or: [{ assignedTo: null }, { assignedTo: { $exists: false } }] }, { $set: { assignedTo: who, assignedAt: now, assignedBy: "auto" } });
  if (u.modifiedCount) {
    conv.assignedTo = who;
    out.assignedTo = who;
    await MarketingConfig.updateOne({ organization: org }, { $set: { "inboxTeam.lastAssigned": who } });
  }
  return out;
}

/* ---------- statistics ---------- */
const isHuman = (m) => m.direction === "out" && m.by && !m.auto && m.kind !== "note";
function median(a) {
  if (!a.length) return null;
  const s = [...a].sort((x, y) => x - y);
  const h = Math.floor(s.length / 2);
  return s.length % 2 ? s[h] : Math.round((s[h - 1] + s[h]) / 2);
}
/**
 * From the messages of the period: chats with a customer message, first-reply time (from a customer message that
 * waited to the next human reply; auto-replies and notes don't count), chats handled and replies per person.
 */
function statsFrom(messages, convs = []) {
  const byConv = new Map();
  for (const m of messages) {
    const k = String(m.conversation);
    if (!byConv.has(k)) byConv.set(k, []);
    byConv.get(k).push(m);
  }
  const people = new Map();
  const person = (id, name) => {
    const k = String(id);
    if (!people.has(k)) people.set(k, { user: k, name: name || "", chats: new Set(), replies: 0, waits: [] });
    const p = people.get(k);
    if (name && !p.name) p.name = name;
    return p;
  };
  const waits = [];
  let chats = 0;
  let unanswered = 0;
  for (const [k, list] of byConv) {
    list.sort((a, b) => new Date(a.at) - new Date(b.at));
    if (!list.some((m) => m.direction === "in")) continue;
    chats++;
    let waitingSince = null;
    for (const m of list) {
      if (m.direction === "in") {
        if (!waitingSince) waitingSince = new Date(m.at);
      } else if (isHuman(m)) {
        const p = person(m.by, m.byName);
        p.chats.add(k);
        p.replies++;
        if (waitingSince) {
          const mins = Math.max(0, Math.round((new Date(m.at) - waitingSince) / 60000));
          waits.push(mins);
          p.waits.push(mins);
          waitingSince = null;
        }
      }
    }
    if (waitingSince) unanswered++;
  }
  const intents = {};
  for (const c of convs) if (c.intent) intents[c.intent] = (intents[c.intent] || 0) + 1;
  return {
    chats,
    unanswered,
    medianFirstReplyMin: median(waits),
    within15: waits.length ? Math.round((waits.filter((w) => w <= 15).length / waits.length) * 100) : null,
    people: [...people.values()].map((p) => ({ user: p.user, name: p.name, chats: p.chats.size, replies: p.replies, medianFirstReplyMin: median(p.waits) })).sort((a, b) => b.chats - a.chats),
    intents,
  };
}

async function stats(org, days = 7, now = new Date()) {
  const since = new Date(now.getTime() - days * 86400000);
  const messages = await Message.find({ organization: org, at: { $gte: since } }, { conversation: 1, direction: 1, by: 1, byName: 1, auto: 1, kind: 1, at: 1 }).limit(100000).lean();
  const ids = [...new Set(messages.map((m) => String(m.conversation)))];
  const convs = ids.length ? await Conversation.find({ organization: org, _id: { $in: ids } }, { intent: 1 }).lean() : [];
  const s = statsFrom(messages, convs);
  // names for people the messages don't name
  const missing = s.people.filter((p) => !p.name).map((p) => p.user);
  if (missing.length) {
    const User = require("../../models/User");
    const users = await User.find({ _id: { $in: missing } }, { name: 1 }).lean();
    for (const p of s.people) if (!p.name) p.name = users.find((u) => String(u._id) === p.user)?.name || "Staff";
  }
  return { days, since, ...s };
}

/* ---------- AI summary ---------- */
async function aiSummary(org, conv) {
  const AI = require("./ai");
  const Organization = require("../../models/Organization");
  const orgDoc = await Organization.findById(org);
  if (!AI.hasAi(orgDoc)) throw new Error("Add a Google Gemini or Groq API key in Settings → Integrations to get AI summaries");
  const msgs = await Message.find({ organization: org, conversation: conv._id, kind: { $ne: "note" } }, { direction: 1, text: 1, at: 1, byName: 1 }).sort({ at: -1 }).limit(60).lean();
  msgs.reverse();
  const lines = msgs.filter((m) => m.text).map((m) => `${m.direction === "in" ? "Customer" : m.byName || "Us"}: ${String(m.text).slice(0, 500)}`);
  if (!lines.length) throw new Error("No text in this chat to summarise");
  const prompt = `Summarise this customer chat for a shop's staff in at most 2 short sentences: what the customer wants and what is still open. Then on a new line write "INTENT: " followed by one of: ${Object.keys(INTENTS).join(", ")}. Don't invent facts.\n\n${lines.join("\n")}`;
  const raw = String(await AI.generate(orgDoc, prompt, { temperature: 0.2, maxTokens: 300 }));
  const m = /INTENT:\s*([a-z_]+)/i.exec(raw);
  const intent = m && INTENTS[m[1].toLowerCase()] ? m[1].toLowerCase() : "";
  const text = raw.replace(/INTENT:.*$/im, "").trim().slice(0, 600);
  const set = { aiSummary: { text, at: new Date() } };
  if (intent) set.intent = intent;
  await Conversation.updateOne({ _id: conv._id }, { $set: set });
  return { text, intent };
}

/* ---------- weekly report ---------- */
function isoWeek(now = new Date()) {
  const d = new Date(now.getTime() + 330 * 60000);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - dayNum);
  const y0 = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  return `${t.getUTCFullYear()}-W${String(Math.ceil(((t - y0) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}
const fmtMin = (m) => (m == null ? "—" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);
function reportText(orgName, s) {
  const lines = [
    `Inbox report for ${orgName} — last 7 days`,
    "",
    `Chats with a customer message: ${s.chats}`,
    `Still waiting for a reply: ${s.unanswered}`,
    `Typical first reply: ${fmtMin(s.medianFirstReplyMin)}${s.within15 != null ? ` (${s.within15}% within 15 min)` : ""}`,
    "",
    "By person:",
    ...(s.people.length ? s.people.map((p) => `  ${p.name}: ${p.chats} chats, ${p.replies} replies, first reply ${fmtMin(p.medianFirstReplyMin)}`) : ["  No staff replies"]),
    "",
    "What customers wanted:",
    ...(Object.keys(s.intents).length ? Object.entries(s.intents).map(([k, n]) => `  ${INTENTS[k] || k}: ${n}`) : ["  —"]),
    "",
    "OrdexaGo → Inbox → Team",
  ];
  return lines.join("\n");
}
// Mondays from 9 am IST: each company with the report on gets it once for that week (claimed before sending).
async function weeklyTick(now = new Date()) {
  const { day, min } = istParts(now);
  if (day !== 1 || min < 9 * 60) return 0;
  if (!ready(MarketingConfig, "find")) return 0;
  const week = isoWeek(now);
  const cfgs = await MarketingConfig.find({ "inboxTeam.weeklyReport.on": true }, { organization: 1, inboxTeam: 1 }).lean();
  let sent = 0;
  for (const c of cfgs) {
    if (c.inboxTeam?.lastReportWeek === week) continue;
    const to = (c.inboxTeam?.weeklyReport?.to || []).filter(Boolean);
    if (!to.length) continue;
    const claim = await MarketingConfig.updateOne({ _id: c._id, "inboxTeam.lastReportWeek": { $ne: week } }, { $set: { "inboxTeam.lastReportWeek": week } });
    if (!claim.modifiedCount) continue;
    try {
      const Organization = require("../../models/Organization");
      const org = await Organization.findById(c.organization);
      if (!org) continue;
      const s = await stats(c.organization, 7, now);
      await require("../mailer").sendOrgMail(org, { to: to.join(","), subject: `Inbox report — week ${week}`, text: reportText(org.name, s) });
      sent++;
    } catch (e) {
      console.error(`[inbox report] ${c.organization}: ${e.message}`);
    }
  }
  return sent;
}

module.exports = { INTENTS, intentOf, onDuty, nextInTurn, onInbound, statsFrom, stats, aiSummary, isoWeek, reportText, weeklyTick, settingsOf, istParts };
