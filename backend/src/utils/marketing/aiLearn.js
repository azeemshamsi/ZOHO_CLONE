/**
 * What the AI knows when it replies, and how it learns:
 *   · knowledge base (AiKnowledge): questions and answers the company approved;
 *   · team examples (AiExample): each customer message and the reply staff sent, recorded as staff reply;
 *   · corrections: a staff edit of an AI draft becomes a suggested answer;
 *   · daily learning: the AI reads the day's team replies and suggests general answers (or adds them, if set to auto);
 *   · live Shopify products matching the customer's words.
 * Matching is by words (English, Hindi in Latin letters, Devanagari), weighted so rare words count more.
 * Oracle's MongoDB API has no $regex, so candidates are loaded and scored here.
 */
const Conversation = require("../../models/Conversation");
const Message = require("../../models/Message");
const AiKnowledge = require("../../models/AiKnowledge");
const AiExample = require("../../models/AiExample");

const STOP = new Set(
  (
    "a an the and or but if of to in on at by for from with about as is are was were be been am do does did have has had i me my we our us you your he she it they them this that these those there here what which who whom when where why how can could would should will shall may might must not no yes ok okay please pls plz thanks thank thx hi hii hello hey dear sir madam mam maam ji bhai bro " +
    "hai hain ho hu hoon tha thi the ka ki ke ko se me mein mai main mujhe hum ap aap aapka aapki apna apni kya kyu kyun kaise kaisa kab kahan kaha koi kuch bhi to toh na nahi nahin haan han ya aur par pe wala wali wale raha rahi rahe kar karo karna karke dijiye diya diye de do hoga hogi chahiye sakta sakte sakti yeh ye woh vo wo ek isme usme iska uska " +
    "है हैं हो था थी के का की को से में मैं मुझे हम आप आपका क्या कब कहाँ कैसे और या पर भी तो ना नहीं हाँ"
  ).split(/\s+/)
);
const stem = (t) => (t.length > 4 && /[^s]es$/.test(t) && !/(ss|us|is)es$/.test(t) ? t.slice(0, -2) : t.length > 3 && t.endsWith("s") && !/(ss|us|is)$/.test(t) ? t.slice(0, -1) : t);
function tokens(text) {
  return String(text || "")
    .toLowerCase()
    .normalize("NFKC")
    .split(/[^\p{L}\p{N}\p{M}]+/u)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem)
    .filter((t) => t.length > 1 && !STOP.has(t));
}

/** Score docs against a query: share of the query's (rarity-weighted) words each doc contains. */
function rank(query, docs, textOf, { min = 0.3, n = 5 } = {}) {
  const q = [...new Set(tokens(query))];
  if (!q.length || !docs.length) return [];
  const sets = docs.map((d) => new Set(tokens(textOf(d))));
  const N = docs.length;
  const idf = Object.fromEntries(q.map((t) => [t, Math.log(1 + (N + 1) / (sets.reduce((c, s) => c + (s.has(t) ? 1 : 0), 0) + 0.5))]));
  const total = q.reduce((s, t) => s + idf[t], 0);
  return docs
    .map((d, i) => {
      const hit = q.filter((t) => sets[i].has(t));
      return { d, score: hit.reduce((s, t) => s + idf[t], 0) / total, hits: hit.length };
    })
    .filter((x) => x.hits && x.score >= min)
    .sort((a, b) => b.score - a.score)
    .slice(0, n);
}

/* ---------- caches (per company) ---------- */
const cache = new Map();
async function cached(key, ms, load) {
  const c = cache.get(key);
  if (c && Date.now() - c.at < ms) return c.v;
  const v = await load();
  cache.set(key, { at: Date.now(), v });
  return v;
}
const forget = (org) => {
  for (const k of [...cache.keys()]) if (k.endsWith(`:${org}`)) cache.delete(k);
};

const knowledgeOf = (org) => cached(`kb:${org}`, 60000, () => AiKnowledge.find({ organization: org, status: "active" }, { question: 1, answer: 1, keywords: 1 }).sort({ updatedAt: -1 }).limit(1500).lean());
const examplesOf = (org) => cached(`ex:${org}`, 5 * 60000, () => AiExample.find({ organization: org }, { question: 1, answer: 1 }).sort({ at: -1 }).limit(2000).lean());

async function findKnowledge(org, text, n = 5) {
  const hits = rank(text, await knowledgeOf(org), (k) => `${k.question} ${(k.keywords || []).join(" ")} ${k.question} ${k.answer}`, { min: 0.34, n });
  if (hits.length) AiKnowledge.updateMany({ _id: { $in: hits.map((h) => h.d._id) } }, { $inc: { uses: 1 }, $set: { lastUsedAt: new Date() } }).catch(() => {});
  return hits.map((h) => h.d);
}
async function findExamples(org, text, n = 4) {
  return rank(text, await examplesOf(org), (e) => e.question, { min: 0.4, n }).map((h) => h.d);
}

/* ---------- live Shopify products ---------- */
async function findProducts(org, text, n = 3) {
  const words = [...new Set(tokens(text))].filter((t) => t.length > 2 && !/^\d+$/.test(t)).sort((a, b) => b.length - a.length).slice(0, 4);
  if (!words.length) return [];
  const { storeOrgFor } = require("./match");
  const ShopifyStore = require("../../models/ShopifyStore");
  const storeOrg = await storeOrgFor(org);
  const key = `pr:${words.join(",")}:${org}`;
  return cached(key, 10 * 60000, async () => {
    const store = await ShopifyStore.findOne({ organization: storeOrg, connected: true });
    if (!store) return [];
    const q = words.map((w) => `title:*${w.replace(/[^\p{L}\p{N}]/gu, "")}*`).join(" OR ");
    const data = await require("../shopify/client")
      .gql(store, `query($q:String!){ products(first:15, query:$q){ nodes{ title handle status onlineStoreUrl totalInventory description(truncateAt:300) priceRangeV2{ minVariantPrice{ amount } maxVariantPrice{ amount } } } } }`, { q })
      .catch(() => null);
    const list = (data?.products?.nodes || []).filter((p) => p.status === "ACTIVE");
    return rank(text, list, (p) => p.title, { min: 0.2, n }).map((h) => h.d);
  });
}

/* ---------- needs a person ---------- */
const HANDOVER_WORDS = ["refund", "damaged", "damage", "broken", "crack", "defect", "defective", "complaint", "fraud", "cheat", "consumer court", "police", "legal", "worst", "paisa wapas", "paise wapas", "tuta", "toota", "toot", "kharab", "dhokha"];
function needsHuman(text, words = HANDOVER_WORDS) {
  const t = ` ${String(text || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ")} `;
  return (words || []).map((w) => String(w).toLowerCase().trim()).filter(Boolean).find((w) => t.includes(` ${w} `) || (w.length > 4 && t.includes(` ${w}`))) || "";
}

// Mark a chat for staff: tag "needs-human", open it, assign if set, and leave one internal note until staff reply.
async function handOver(org, conv, reason, cfg) {
  const set = { status: "open" };
  if (cfg?.ai?.handoverTo && !conv.assignedTo) set.assignedTo = cfg.ai.handoverTo;
  await Conversation.updateOne({ _id: conv._id }, { $set: set, $addToSet: { tags: "needs-human" }, $unset: { aiDraft: 1 } });
  const since = conv.humanRepliedAt ? new Date(conv.humanRepliedAt) : new Date(0);
  const prior = await Message.findOne({ conversation: conv._id, auto: "ai_handover", at: { $gt: since } }, { _id: 1 }).lean();
  if (!prior) await Message.create({ organization: org, conversation: conv._id, direction: "out", kind: "note", text: `AI didn't reply: ${reason}. Please answer this customer.`, status: "sent", byName: "AI", auto: "ai_handover", at: new Date() });
}

/* ---------- learning from staff ---------- */
// The customer's messages just before a staff reply (back to the previous message from us).
async function questionBefore(conv, at) {
  const prev = await Message.find({ conversation: conv._id || conv, at: { $lt: at }, kind: { $ne: "note" } }, { direction: 1, text: 1, at: 1 }).sort({ at: -1 }).limit(8).lean();
  const q = [];
  for (const m of prev) {
    if (m.direction !== "in") break;
    if (new Date(at) - new Date(m.at) > 2 * 86400000) break;
    if (m.text) q.unshift(m.text);
  }
  return q.join("\n").slice(0, 1000);
}

async function recordExample(org, conv, msg) {
  if (msg.direction !== "out" || msg.kind !== "text" || !msg.by || msg.auto || msg.status === "failed") return null;
  const answer = String(msg.text || "").trim();
  if (answer.length < 2) return null;
  const question = await questionBefore(conv, msg.at || new Date());
  if (!question) return null;
  const ex = await AiExample.create({ organization: org, conversation: conv._id, message: msg._id, channel: conv.channel, question, answer: answer.slice(0, 2000), byName: msg.byName || "", at: msg.at || new Date() }).catch(() => null);
  if (ex) cache.delete(`ex:${org}`);
  return ex;
}

// Staff changed the AI's draft before sending → suggest the sent text as the answer to the customer's question.
const same = (a, b) => tokens(a).join(" ") === tokens(b).join(" ");
async function suggestCorrection(org, conv, draft, sent, user) {
  if (!draft || !sent || same(draft, sent)) return null;
  const question = await questionBefore(conv, new Date());
  if (!question) return null;
  return AiKnowledge.create({ organization: org, question: question.slice(0, 500), answer: String(sent).slice(0, 2000), source: "correction", status: "suggested", conversation: conv._id, createdBy: user?._id, createdByName: user?.name || "" });
}

// Pair up past staff replies (for "Learn from past chats"). Returns how many examples were added.
async function backfill(org, { days = 180, max = 3000 } = {}) {
  const since = new Date(Date.now() - days * 86400000);
  const outs = await Message.find({ organization: org, direction: "out", kind: "text", by: { $exists: true }, at: { $gte: since } }, { conversation: 1, text: 1, by: 1, byName: 1, auto: 1, status: 1, at: 1, direction: 1, kind: 1 }).sort({ at: -1 }).limit(max).lean();
  const have = new Set((await AiExample.find({ organization: org }, { message: 1 }).lean()).map((e) => String(e.message)));
  const convs = new Map((await Conversation.find({ _id: { $in: [...new Set(outs.map((m) => String(m.conversation)))] } }, { channel: 1 }).lean()).map((c) => [String(c._id), c]));
  let n = 0;
  for (const m of outs) {
    if (have.has(String(m._id)) || m.auto || !m.by) continue;
    const conv = convs.get(String(m.conversation));
    if (conv && (await recordExample(org, conv, m))) n++;
  }
  return n;
}

/* ---------- daily learning ---------- */
function parseJsonList(text) {
  const s = String(text || "").replace(/```(json)?/gi, "").trim();
  const a = s.indexOf("[");
  const b = s.lastIndexOf("]");
  if (a < 0 || b <= a) return [];
  try {
    const v = JSON.parse(s.slice(a, b + 1));
    return Array.isArray(v) ? v.filter((x) => x && typeof x.question === "string" && typeof x.answer === "string" && x.question.trim() && x.answer.trim()) : [];
  } catch {
    return [];
  }
}

async function mine(org, { force = false } = {}) {
  const MarketingConfig = require("../../models/MarketingConfig");
  const Organization = require("../../models/Organization");
  const ai = require("./ai");
  const cfg = await MarketingConfig.findOne({ organization: org });
  const mode = cfg?.ai?.learn || "suggest";
  if (!cfg || (mode === "off" && !force)) return { added: 0, skipped: "off" };
  const orgDoc = await Organization.findById(org);
  if (!ai.hasAi(orgDoc)) return { added: 0, skipped: "no AI key" };
  const since = cfg.ai?.lastMinedAt || new Date(Date.now() - 7 * 86400000);
  const exs = await AiExample.find({ organization: org, at: { $gt: since } }).sort({ at: 1 }).limit(80).lean();
  await MarketingConfig.updateOne({ _id: cfg._id }, { $set: { "ai.lastMinedAt": new Date() } });
  if (exs.length < 3 && !force) return { added: 0, skipped: "too few new replies" };
  if (!exs.length) return { added: 0, skipped: "no team replies yet" };
  const prompt = `These are customer-support chats of ${orgDoc.name}, an Indian online store. Each shows what a customer asked and how the team replied.
Find questions that other customers are likely to ask again and write the general answer the team gives, in the team's words and tone.
Leave out anything about one particular customer or order: names, phone numbers, order numbers, tracking numbers, addresses and dates.
Leave out answers the team gave only for one case (a refund, a damaged item, a special discount).
Return ONLY a JSON array, at most 8 items: [{"question": "...", "answer": "..."}]. Return [] if there is nothing general.

${exs.map((e, i) => `#${i + 1}\nCustomer: ${e.question.slice(0, 500)}\nTeam: ${e.answer.slice(0, 600)}`).join("\n\n")}`;
  const list = parseJsonList(await ai.generate(orgDoc, prompt, { maxTokens: 1500, temperature: 0.2 }));
  const existing = await AiKnowledge.find({ organization: org }, { question: 1 }).lean();
  let added = 0;
  for (const x of list.slice(0, 8)) {
    if (rank(x.question, existing, (k) => k.question, { min: 0.7, n: 1 }).length) continue;
    const doc = await AiKnowledge.create({ organization: org, question: x.question.trim().slice(0, 500), answer: x.answer.trim().slice(0, 2000), source: "learned", status: mode === "auto" ? "active" : "suggested", createdByName: "AI" });
    existing.push(doc);
    added++;
  }
  if (added) forget(org);
  return { added, mode };
}

// Every few hours: companies whose learning is on and last ran over 20 hours ago.
async function tick() {
  const MarketingConfig = require("../../models/MarketingConfig");
  const cutoff = Date.now() - 20 * 3600000;
  for (const c of await MarketingConfig.find({}, { organization: 1, ai: 1 }).lean()) {
    if ((c.ai?.learn || "suggest") === "off" || c.ai?.enabled === false) continue;
    if (c.ai?.lastMinedAt && new Date(c.ai.lastMinedAt).getTime() > cutoff) continue;
    await mine(c.organization).catch((e) => console.error(`[ai learn] ${c.organization}: ${e.message}`));
  }
}

module.exports = { tokens, rank, findKnowledge, findExamples, findProducts, needsHuman, handOver, questionBefore, recordExample, suggestCorrection, backfill, parseJsonList, mine, tick, forget, HANDOVER_WORDS };
