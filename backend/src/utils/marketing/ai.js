/**
 * AI replies for the Inbox. Providers: Google Gemini (key in Settings → Integrations, as for bills from PDF) and
 * Groq (free hosted Llama / GPT-OSS models, OpenAI-style API). The company picks which goes first; if it fails
 * (limit reached, outage) the other one is tried.
 * Drafts are shown in the Inbox for approval; they're sent automatically only where the company switched that on.
 */
const BASE = () => (process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com").replace(/\/$/, "");
const GROQ_BASE = () => (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, "");
const MODELS = ["gemini-flash-latest", "gemini-2.5-flash"];
const GROQ_MODEL = "openai/gpt-oss-120b";
// Picked in this order when no model is set and the default isn't offered to the key.
const GROQ_PREFER = ["openai/gpt-oss-120b", "llama-3.3-70b-versatile", "openai/gpt-oss-20b", "qwen/qwen3-32b"];
const thinks = (m) => /gpt-oss|qwen3|deepseek-r1/i.test(m);

const keyOf = (org) => org?.ai?.geminiKey || process.env.GEMINI_API_KEY || "";
const groqKeyOf = (org) => org?.ai?.groqKey || "";
const hasAi = (org) => !!(keyOf(org) || groqKeyOf(org));

async function viaGemini(org, prompt, { temperature = 0.4, maxTokens = 600 } = {}) {
  const key = keyOf(org);
  const pref = org.ai?.model || org.ai?.resolvedModel || process.env.GEMINI_MODEL || "";
  let last = "";
  for (const m of pref ? [pref, ...MODELS.filter((x) => x !== pref)] : MODELS) {
    const res = await fetch(`${BASE()}/v1beta/models/${encodeURIComponent(m)}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: prompt }] }], generationConfig: { temperature, maxOutputTokens: maxTokens } }),
      signal: AbortSignal.timeout(45000),
    });
    const j = await res.json().catch(() => ({}));
    if (res.ok) return (j.candidates?.[0]?.content?.parts || []).map((p) => p.text || "").join("").trim();
    last = j.error?.message || `HTTP ${res.status}`;
    if (res.status !== 404) break;
  }
  throw new Error(`Gemini: ${last}`);
}

async function viaGroq(org, prompt, { temperature = 0.4, maxTokens = 600 } = {}) {
  const res = await fetch(`${GROQ_BASE()}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${groqKeyOf(org)}` },
    // Reasoning models think before answering and the thinking counts towards max_tokens: keep it short and allow room.
    body: JSON.stringify({ model: org.ai?.groqModel || GROQ_MODEL, messages: [{ role: "user", content: prompt }], temperature, ...(thinks(org.ai?.groqModel || GROQ_MODEL) ? { max_completion_tokens: maxTokens + 2000, reasoning_effort: /gpt-oss/i.test(org.ai?.groqModel || GROQ_MODEL) ? "low" : undefined, reasoning_format: /qwen3|deepseek/i.test(org.ai?.groqModel || GROQ_MODEL) ? "hidden" : undefined } : { max_tokens: maxTokens }) }),
    signal: AbortSignal.timeout(45000),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Groq: ${j.error?.message || `HTTP ${res.status}`}`);
  const out = String(j.choices?.[0]?.message?.content || "").replace(/<think>[\s\S]*?<\/think>/g, "").trim();
  if (!out) throw new Error("Groq: empty answer");
  return out;
}

// Providers in the order to try them.
function providersOf(org) {
  const list = [];
  if (keyOf(org)) list.push(["gemini", viaGemini]);
  if (groqKeyOf(org)) list.push(["groq", viaGroq]);
  if (org?.ai?.provider === "groq") list.reverse();
  return list;
}

async function generate(org, prompt, opts = {}) {
  const list = providersOf(org);
  if (!list.length) throw new Error("Add a Google Gemini or Groq API key in Settings → Integrations to use AI replies");
  const errors = [];
  for (const [, fn] of list) {
    try {
      return await fn(org, prompt, opts);
    } catch (e) {
      errors.push(e.name === "TimeoutError" ? `${fn === viaGroq ? "Groq" : "Gemini"}: no answer in time` : e.message);
    }
  }
  throw new Error(`The AI couldn't draft a reply (${errors.join("; ")})`);
}

async function testGroq(key, model) {
  const res = await fetch(`${GROQ_BASE()}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20000) }).catch((e) => ({ ok: false, status: 0, json: async () => ({ error: { message: e.message } }) }));
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Groq rejected the key: ${j.error?.message || `HTTP ${res.status}`}`);
  const ids = (j.data || []).map((m) => m.id);
  const want = model || (ids.length ? GROQ_PREFER.find((x) => ids.includes(x)) : "") || GROQ_MODEL;
  if (ids.length && !ids.includes(want)) throw new Error(`This Groq key can't use "${want}". Available: ${ids.filter((x) => !/whisper|guard|tts/i.test(x)).slice(0, 8).join(", ")}`);
  return want;
}

const fmtDate = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }) : "");
const STATUS = { new: "received, being prepared", packed: "packed", ready_to_ship: "packed, waiting for courier pickup", shipped: "shipped", delivered: "delivered", rto: "being returned to us (RTO)", return_created: "return requested", returned: "returned", cancelled: "cancelled" };
const inr = (n) => `₹${Math.round(Number(n) || 0).toLocaleString("en-IN")}`;

function buildPrompt({ orgName, channel, contactName, messages, orders, instructions, knowledge = [], examples = [], products = [], handover = false }) {
  const thread = messages.slice(-15).map((m) => `${m.direction === "in" ? "Customer" : "Us"}: ${String(m.text || `[${m.kind}]`).slice(0, 600)}`).join("\n");
  const ords = orders.slice(0, 5).map((o) => `- ${o.name} on ${fmtDate(o.orderDate)}: ₹${o.total} ${o.paymentMode === "cod" ? "COD" : "prepaid"}, status ${STATUS[o.status] || o.status}${o.shipment?.awb ? `, ${o.shipment.courierName || "courier"} AWB ${o.shipment.awb}${o.shipment.trackingUrl ? ` (track: ${o.shipment.trackingUrl})` : ""}` : ""}; items: ${(o.lines || []).map((l) => `${l.quantity}× ${l.title}`).join(", ").slice(0, 200)}`).join("\n");
  const kb = knowledge.map((k) => `Q: ${String(k.question).slice(0, 300)}\nA: ${String(k.answer).slice(0, 800)}`).join("\n\n");
  const ex = examples.map((e) => `Customer: ${String(e.question).slice(0, 300)}\nTeam: ${String(e.answer).slice(0, 500)}`).join("\n\n");
  const pr = products
    .map((p) => {
      const lo = p.priceRangeV2?.minVariantPrice?.amount;
      const hi = p.priceRangeV2?.maxVariantPrice?.amount;
      const price = lo == null ? "" : Number(lo) === Number(hi) ? inr(lo) : `${inr(lo)}–${inr(hi)}`;
      const stock = p.totalInventory == null ? "" : p.totalInventory > 0 ? "in stock" : "out of stock";
      return `- ${p.title}${price ? `: ${price} (incl. GST)` : ""}${stock ? `, ${stock}` : ""}${p.onlineStoreUrl ? `, link ${p.onlineStoreUrl}` : ""}${p.description ? `. ${String(p.description).replace(/\s+/g, " ").slice(0, 300)}` : ""}`;
    })
    .join("\n");
  const unsure = handover
    ? `If the answer isn't in the facts below, or the customer asks us to refund, return, replace or cancel their order (a question about the policy itself may be answered from the facts), reports damage or a defect, is upset, or asks for something only a person can decide, do NOT answer: write exactly "HANDOVER: <short reason in English>" and nothing else.`
    : "Use only facts below; if you don't know, say the team will check and get back.";
  return `You are a polite, concise customer-support agent for ${orgName}, an Indian online store, replying on ${channel.replace("_", " ")}.
Write ONLY the reply text to send to ${contactName || "the customer"} — no greetings like "Subject:", no placeholders, no markdown.
Keep it under 80 words, in the customer's language (English, Hindi or Hinglish as they wrote).
${unsure}
Never promise refunds, cancellations, discounts or delivery dates that aren't in the facts.${instructions ? `\nCompany instructions: ${instructions}` : ""}
${kb ? `\nApproved answers (follow these exactly when they fit):\n${kb}\n` : ""}${ex ? `\nHow our team answered similar questions (follow their facts and tone; never copy names, order numbers or tracking details from them):\n${ex}\n` : ""}${pr ? `\nProducts in our store that may match:\n${pr}\n` : ""}
Customer's orders:
${ords || "(no orders found for this contact)"}

Conversation:
${thread}

Reply:`;
}

// "HANDOVER: reason" → { handover: reason }; anything else → { text }.
function parseReply(raw) {
  const s = String(raw || "").trim();
  const m = s.match(/^\W*HANDOVER[\s:*_]*(.*)$/is);
  if (m) return { handover: (m[1] || "needs a person").split("\n")[0].trim().slice(0, 200) || "needs a person", text: "" };
  return { handover: "", text: s };
}

module.exports = { generate, buildPrompt, parseReply, keyOf, groqKeyOf, hasAi, testGroq, providersOf, STATUS, GROQ_MODEL };
