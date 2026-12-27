/**
 * Broadcast campaigns: WhatsApp marketing templates or emails, sent in throttled batches with retries.
 * Runs every 30 seconds (scheduler.js). WhatsApp: at most `ratePerMinute`, and no more new people per 24 hours
 * than the number's messaging tier (TIER_250 / 1K / 10K / 100K) allows — the rest waits.
 */
const Campaign = require("../../models/Campaign");
const CampaignRecipient = require("../../models/CampaignRecipient");
const { integrationOf, canWhatsApp } = require("./integration");
const { retryable } = require("./graph");

const MAX_ATTEMPTS = 3;
const TIERS = { TIER_50: 50, TIER_250: 250, TIER_1K: 1000, TIER_2K: 2000, TIER_10K: 10000, TIER_100K: 100000, TIER_UNLIMITED: Infinity };
const tierLimit = (t) => TIERS[String(t || "").toUpperCase()] ?? 250;

const fill = (s, vars) => String(s || "").replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (vars[k] ?? "") + "");

async function bumpTotals(campaignId) {
  const rs = await CampaignRecipient.find({ campaign: campaignId }, { status: 1, openedAt: 1, clickedAt: 1 }).lean();
  const t = { recipients: rs.length, sent: 0, delivered: 0, read: 0, failed: 0, replied: 0, skipped: 0, opened: 0, clicked: 0 };
  for (const r of rs) {
    if (r.openedAt) t.opened++;
    if (r.clickedAt) t.clicked++;
    if (r.status === "failed") t.failed++;
    else if (r.status === "skipped") t.skipped++;
    else if (r.status !== "queued") {
      t.sent++;
      if (["delivered", "read", "replied"].includes(r.status)) t.delivered++;
      if (["read", "replied"].includes(r.status)) t.read++;
      if (r.status === "replied") t.replied++;
    }
  }
  await Campaign.updateOne({ _id: campaignId }, { $set: { totals: t } });
  return t;
}

async function markReplied(org, waFrom) {
  const since = Date.now() - 7 * 86400000;
  const rs = (await CampaignRecipient.find({ to: String(waFrom) }, { status: 1, organization: 1, sentAt: 1, campaign: 1 }).lean()).filter((r) => String(r.organization) === String(org) && ["sent", "delivered", "read"].includes(r.status) && r.sentAt && new Date(r.sentAt).getTime() > since);
  for (const r of rs) {
    await CampaignRecipient.updateOne({ _id: r._id }, { $set: { status: "replied" } });
    await bumpTotals(r.campaign);
  }
}

// Put the audience on the campaign (once).
// Who gets it: [{ to, name, vars, channel }]. "WhatsApp, else email": everyone reachable on WhatsApp gets WhatsApp;
// the others with an email address (and email consent) get the email.
// I: app push — the audience's people who have the app with notifications on, or (source "app") every app user,
// including those known only by device. to = phone (10 digits) or "device:<id>".
async function pushAudience(c) {
  const PushDevice = require("../../models/PushDevice");
  const a = c.audience || {};
  const devs = await PushDevice.find({ organization: c.organization, active: true }, { phone: 1, deviceId: 1, language: 1, lastSeenAt: 1 }).lean();
  const byWho = new Map();
  for (const d of devs) {
    const k = d.phone || (d.deviceId ? `device:${d.deviceId}` : "");
    if (!k) continue;
    const had = byWho.get(k);
    if (!had || new Date(d.lastSeenAt || 0) > new Date(had.lastSeenAt || 0)) byWho.set(k, d);
  }
  const langOk = (k) => !a.language || byWho.get(k)?.language === a.language;
  if (a.source === "app") return [...byWho.keys()].filter(langOk).map((k) => ({ to: k, name: "", vars: { name: "there" }, channel: "push" }));
  const { build } = require("./audience");
  const people = (await build(c.organization, "whatsapp", { ...a, app: "" })).contacts;
  return people.filter((x) => x.phone10 && byWho.has(x.phone10) && langOk(x.phone10)).map((x) => ({ to: x.phone10, name: x.name, vars: x.vars, channel: "push" }));
}

async function audienceOf(c) {
  if (c.channel === "push") return pushAudience(c);
  const { build } = require("./audience");
  if (c.channel !== "whatsapp_email") return (await build(c.organization, c.channel, c.audience || {})).contacts.map((x) => ({ ...x, channel: c.channel }));
  const wa = (await build(c.organization, "whatsapp", c.audience || {})).contacts;
  const onWa = new Set(wa.map((x) => x.phone10).filter(Boolean));
  const em = (await build(c.organization, "email", c.audience || {})).contacts.filter((x) => !(x.phone10 && onWa.has(x.phone10)));
  return [...wa.map((x) => ({ ...x, channel: "whatsapp" })), ...em.map((x) => ({ ...x, channel: "email" }))];
}

// Put the audience on the campaign (once).
async function materialise(c) {
  if (await CampaignRecipient.exists({ campaign: c._id })) return;
  const list = await audienceOf(c);
  for (let i = 0; i < list.length; i += 500) await CampaignRecipient.insertMany(list.slice(i, i + 500).map((x) => ({ organization: c.organization, campaign: c._id, to: x.to, name: x.name, vars: x.vars, channel: x.channel, status: "queued" })));
  await bumpTotals(c._id);
}

const istHour = (t) => new Date(t + 330 * 60000).getUTCHours();
const inWindow = (c, now) => c.window === false || (istHour(now.getTime()) >= 9 && istHour(now.getTime()) < 21);

async function sendOne(c, r, { i, org }) {
  const vars = { ...(r.vars || {}), store_name: org?.name || "" };
  if ((r.channel || c.channel) === "push") {
    const p = c.push || {};
    const who = String(r.to).startsWith("device:") ? { deviceId: String(r.to).slice(7) } : { phone: r.to };
    const hi = p.titleHi || p.bodyHi ? { title: fill(p.titleHi || p.title, vars), body: fill(p.bodyHi || p.body, vars) } : null;
    const data = { screen: p.screen || "home", ...(p.handle ? { handle: p.handle } : {}), ...(p.url ? { url: p.url } : {}), ...(p.image ? { image: p.image } : {}), kind: "campaign", campaign_id: String(c._id) };
    const out = await require("./push").sendTo(c.organization, who, { title: fill(p.title, vars), body: fill(p.body, vars), hi, data, source: `campaign:${c._id}` });
    if (r._id && out.messages?.length) r.pushIds = out.messages;
    if (!out.devices) throw Object.assign(new Error("No app with notifications on"), { skip: true });
    if (!out.sent && !out.sandbox) throw new Error("Expo didn't accept the push");
    return "";
  }
  if ((r.channel || c.channel) === "whatsapp") {
    const wa = require("./whatsapp");
    const w = c.whatsapp || {};
    const tpl = { name: w.template, language: w.language || "en", body: (w.params || []).map((p) => fill(p, vars)), header: w.headerMediaUrl ? require("./whatsapp").mediaHeader(w.headerFormat || "IMAGE", w.headerMediaUrl) || { image: { link: w.headerMediaUrl } } : w.headerParam ? fill(w.headerParam, vars) : undefined };
    return wa.sendTemplate(i, r.to, tpl);
  }
  const { unsubscribeUrl } = require("./optout");
  const { sendOrgMail } = require("../mailer");
  const unsub = unsubscribeUrl(c.organization, r.to);
  // M6: a designed email (Marketing → Email), with open / click tracking for real recipients
  if (c.email?.template) {
    const EmailTemplate = require("../../models/EmailTemplate");
    const t = await EmailTemplate.findById(c.email.template).lean();
    if (!t) throw new Error("The email design was not found");
    const vars2 = { ...vars, first_name: vars.name };
    const built = require("./emailTrack").build(t, { org, vars: vars2, data: {}, unsubscribe: unsub, ...(r._id ? { track: { kind: "c", id: r._id } } : {}) });
    if (r._id && r.save) r.links = built.links;
    await sendOrgMail(org, { to: r.to, subject: built.subject, text: built.text, html: built.html, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
    return "";
  }
  const addr = org?.address || {};
  const address = [org?.name, addr.street, addr.city, addr.pincode, addr.country].filter(Boolean).join(", ");
  const body = fill(c.email?.body, vars);
  const text = `${body}\n\n—\n${address}\nUnsubscribe: ${unsub}`;
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#222">${esc(body).replace(/\n/g, "<br>").replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1">$1</a>')}</div><hr style="border:0;border-top:1px solid #ddd;margin:24px 0 8px"><div style="font-family:Arial,sans-serif;font-size:12px;color:#777">${esc(address)}<br><a href="${unsub}" style="color:#777">Unsubscribe</a></div>`;
  await sendOrgMail(org, { to: r.to, subject: fill(c.email?.subject, vars), text, html, headers: { "List-Unsubscribe": `<${unsub}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } });
  return "";
}

async function sentLast24h(org) {
  const since = new Date(Date.now() - 86400000);
  const rs = await CampaignRecipient.find({ organization: org, sentAt: { $gte: since } }, { to: 1 }).lean();
  return new Set(rs.map((r) => r.to)).size;
}

async function runCampaign(c, now = new Date()) {
  const Organization = require("../../models/Organization");
  const org = await Organization.findById(c.organization);
  // M4: only between 09:00 and 21:00 India time (unless switched off on the campaign)
  if (!inWindow(c, now)) return Campaign.updateOne({ _id: c._id }, { $set: { error: "Waiting for 9 am (India time) — sends only 9 am to 9 pm" } });
  const usesWa = !["email", "push"].includes(c.channel);
  const i = usesWa ? await integrationOf(c.organization) : null;
  if (usesWa && !canWhatsApp(i)) {
    await Campaign.updateOne({ _id: c._id }, { $set: { status: "paused", error: "WhatsApp isn't connected" } });
    return;
  }
  let budget = Math.max(1, Math.ceil((c.ratePerMinute || 60) / 2)); // per 30-second tick
  if (c.channel === "whatsapp") budget = Math.min(budget, Math.max(0, tierLimit(i.meta.messagingLimit) - (await sentLast24h(c.organization))));
  if (budget <= 0) return Campaign.updateOne({ _id: c._id }, { $set: { error: "Waiting: the WhatsApp number's 24-hour messaging limit is reached; sending continues automatically" } });
  const queued = (await CampaignRecipient.find({ campaign: c._id, status: "queued" }).limit(budget * 3)).filter((r) => !r.nextTryAt || r.nextTryAt <= now).slice(0, budget);
  const { isOptedOut } = require("./optout");
  for (const r of queued) {
    // I + J: app push broadcasts keep the one daily / weekly limit shared with journeys
    if (c.channel === "push" && !(await require("./flows").capOk(c.organization, r.to, now.getTime()))) {
      r.status = "skipped";
      r.error = "Daily / weekly message limit reached";
      await r.save();
      continue;
    }
    if (c.channel !== "push" && (await isOptedOut(c.organization, r.channel || c.channel, r.to))) {
      r.status = "skipped";
      r.error = "Opted out";
      await r.save();
      continue;
    }
    try {
      r.externalId = await sendOne(c, r, { i, org });
      r.status = "sent";
      r.sentAt = new Date();
      r.error = "";
    } catch (e) {
      r.attempts = (r.attempts || 0) + 1;
      r.error = e.message;
      if (e.skip) r.status = "skipped";
      else if (retryable(e) && r.attempts < MAX_ATTEMPTS) r.nextTryAt = new Date(Date.now() + r.attempts * 2 * 60000);
      else r.status = "failed";
    }
    await r.save();
  }
  const left = await CampaignRecipient.countDocuments({ campaign: c._id, status: "queued" });
  await bumpTotals(c._id);
  if (!left) await Campaign.updateOne({ _id: c._id }, { $set: { status: "done", finishedAt: new Date(), error: "" } });
  else await Campaign.updateOne({ _id: c._id }, { $set: { error: "" } });
}

let busy = false;
async function tick(now = new Date()) {
  if (busy) return;
  busy = true;
  try {
    for (const c of await Campaign.find({ status: "scheduled" })) {
      if (c.scheduledAt && c.scheduledAt > now) continue;
      await materialise(c);
      await Campaign.updateOne({ _id: c._id }, { $set: { status: "running", startedAt: new Date() } });
    }
    for (const c of await Campaign.find({ status: "running" })) await runCampaign(c, now).catch((e) => Campaign.updateOne({ _id: c._id }, { $set: { error: e.message } }));
  } finally {
    busy = false;
  }
}

async function testSend(c, to, user) {
  const Organization = require("../../models/Organization");
  const org = await Organization.findById(c.organization);
  const { toWa, cleanEmail } = require("./phone");
  // "WhatsApp, else email": a number tests the WhatsApp part, an email address the email part
  const ch = c.channel === "whatsapp_email" ? (/@/.test(String(to)) ? "email" : "whatsapp") : c.channel;
  if (ch === "push") {
    const { last10 } = require("./phone");
    const p = last10(to);
    if (!p) throw new Error("Enter the phone number of an app user");
    await sendOne(c, { to: p, channel: "push", vars: { name: (user?.name || "there").split(/\s+/)[0] } }, { org });
    await Campaign.updateOne({ _id: c._id }, { $set: { testSentAt: new Date() } });
    return "";
  }
  const i = ch === "whatsapp" ? await integrationOf(c.organization) : null;
  if (ch === "whatsapp" && !canWhatsApp(i)) throw new Error("WhatsApp isn't connected (Marketing → Integrations)");
  const dest = ch === "whatsapp" ? toWa(to) : cleanEmail(to);
  if (!dest) throw new Error(ch === "whatsapp" ? "Enter a WhatsApp number" : "Enter an email address");
  const id = await sendOne(c, { to: dest, channel: ch, vars: { name: (user?.name || "there").split(/\s+/)[0], full_name: user?.name || "", orders: 3, spend: 4999, last_order: new Date().toISOString().slice(0, 10), city: "Mumbai" } }, { i, org });
  await Campaign.updateOne({ _id: c._id }, { $set: { testSentAt: new Date() } });
  return id;
}

module.exports = { pushAudience, audienceOf, inWindow, tick, runCampaign, materialise, bumpTotals, markReplied, testSend, tierLimit, fill, sendOne };
