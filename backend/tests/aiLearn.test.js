// AI replies: matching answers, handover to staff, prompt contents, provider fallback, learning from staff.
const test = require("node:test");
const assert = require("node:assert");
const L = require("../src/utils/marketing/aiLearn");
const AI = require("../src/utils/marketing/ai");
const realGenerate = AI.generate;

test("words: Hinglish filler dropped, plurals folded", () => {
  assert.deepEqual(L.tokens("Bhai kya ye table solid wood ka hai?"), ["table", "solid", "wood"]);
  assert.deepEqual(L.tokens("Do you deliver chairs to Kerala"), ["deliver", "chair", "kerala"]);
});

test("rank: the right approved answer wins, unrelated ones are left out", () => {
  const kb = [
    { question: "Is the furniture solid wood?", answer: "Yes, solid sheesham." },
    { question: "Do you deliver to Kerala?", answer: "Yes, all India." },
    { question: "Is assembly needed?", answer: "No, it comes assembled." },
  ];
  const hit = L.rank("kya ye solid wood hai", kb, (k) => k.question, { min: 0.34 });
  assert.equal(hit[0].d.answer, "Yes, solid sheesham.");
  assert.equal(hit.length, 1);
  assert.deepEqual(L.rank("hello", kb, (k) => k.question), []);
});

test("needs a person: damage / refund words in English and Hindi", () => {
  assert.equal(L.needsHuman("mera table toota hua aaya"), "toota");
  assert.equal(L.needsHuman("I want a REFUND now"), "refund");
  assert.equal(L.needsHuman("The leg is damaged."), "damaged");
  assert.equal(L.needsHuman("is it solid wood?"), "");
  assert.equal(L.needsHuman("what is your return policy"), "", "policy questions are left to the AI and the knowledge base");
});

test("reply parsing: HANDOVER vs a reply", () => {
  assert.deepEqual(AI.parseReply("HANDOVER: customer wants a replacement"), { handover: "customer wants a replacement", text: "" });
  assert.deepEqual(AI.parseReply("**HANDOVER:** not in facts"), { handover: "not in facts", text: "" });
  assert.deepEqual(AI.parseReply("Yes, it is solid sheesham wood."), { handover: "", text: "Yes, it is solid sheesham wood." });
});

test("prompt carries approved answers, team examples, products and the handover rule", () => {
  const p = AI.buildPrompt({
    orgName: "Wooden Twist",
    channel: "whatsapp",
    messages: [{ direction: "in", text: "solid wood?" }],
    orders: [],
    knowledge: [{ question: "Is it solid wood?", answer: "Yes, solid sheesham." }],
    examples: [{ question: "COD available?", answer: "Yes sir, COD is available." }],
    products: [{ title: "Teak Wood Squat Footrest", totalInventory: 4, onlineStoreUrl: "https://woodentwist.com/products/x", priceRangeV2: { minVariantPrice: { amount: "4397.0" }, maxVariantPrice: { amount: "4397.0" } } }],
    handover: true,
  });
  assert.match(p, /A: Yes, solid sheesham\./);
  assert.match(p, /Team: Yes sir, COD is available\./);
  assert.match(p, /Teak Wood Squat Footrest: ₹4,397 \(incl\. GST\), in stock, link https:\/\/woodentwist\.com/);
  assert.match(p, /HANDOVER: <short reason/);
  assert.doesNotMatch(AI.buildPrompt({ orgName: "X", channel: "whatsapp", messages: [], orders: [] }), /HANDOVER/);
});

test("providers: Groq first when chosen; falls back to the other on failure", async () => {
  const org = { ai: { geminiKey: "g", groqKey: "q", provider: "groq" } };
  assert.deepEqual(AI.providersOf(org).map(([p]) => p), ["groq", "gemini"]);
  assert.deepEqual(AI.providersOf({ ai: { geminiKey: "g" } }).map(([p]) => p), ["gemini"]);
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url) => {
    calls.push(String(url));
    if (/groq/.test(url)) return { ok: false, status: 429, json: async () => ({ error: { message: "Rate limit reached" } }) };
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "From Gemini" }] } }] }) };
  };
  try {
    assert.equal(await AI.generate(org, "hi"), "From Gemini");
    assert.ok(/groq/.test(calls[0]) && /generativelanguage/.test(calls[1]));
    await assert.rejects(() => AI.generate({ ai: {} }, "hi"), /Gemini or Groq API key/);
  } finally {
    global.fetch = realFetch;
  }
});

test("daily learning: JSON list parsed from the AI's answer", () => {
  assert.deepEqual(L.parseJsonList('```json\n[{"question":"COD?","answer":"Yes"},{"question":"","answer":"x"}]\n```'), [{ question: "COD?", answer: "Yes" }]);
  assert.deepEqual(L.parseJsonList("nothing here"), []);
});

/* ---------- auto-reply flow with stubs ---------- */
const AutoReplyRule = require("../src/models/AutoReplyRule");
const Conversation = require("../src/models/Conversation");
const Message = require("../src/models/Message");
const Organization = require("../src/models/Organization");
const MATCH = require("../src/utils/marketing/match");
const INBOX = require("../src/utils/marketing/inbox");
const AR = require("../src/utils/marketing/autoReply");

AutoReplyRule.find = () => ({ lean: async () => [] });
Conversation.updateOne = async () => ({});
Organization.findById = async () => ({ name: "Wooden Twist", ai: { geminiKey: "g" } });
Message.find = () => ({ sort: () => ({ limit: () => ({ lean: async () => [{ direction: "in", text: "is it solid wood", at: new Date() }] }) }) });
MATCH.ordersFor = async () => [];
L.findKnowledge = async () => [];
L.findExamples = async () => [];
L.findProducts = async () => [];
const handed = [];
L.handOver = async (org, conv, reason) => handed.push(reason);
const sent = [];
INBOX.sendReply = async (org, conv, o) => (sent.push(o), o);
const conv = { _id: "c1", channel: "whatsapp", contact: {} };
const cfg = { ai: { autoDraft: true, autoSend: ["whatsapp"] }, businessHours: {} };

test("auto-reply: damage words go to staff without asking the AI", async () => {
  handed.length = sent.length = 0;
  AI.generate = async () => assert.fail("AI should not be asked");
  await AR.handle("o1", conv, { direction: "in", text: "Table aaya but leg is broken" }, { cfg });
  assert.deepEqual(handed, ["the customer wrote “broken”"]);
  assert.equal(sent.length, 0);
});

test("auto-reply: AI answer is sent; AI handover goes to staff", async () => {
  handed.length = sent.length = 0;
  AI.generate = async () => "Yes, it is solid sheesham wood.";
  await AR.handle("o1", conv, { direction: "in", text: "is it solid wood" }, { cfg });
  assert.equal(sent[0].text, "Yes, it is solid sheesham wood.");
  assert.equal(sent[0].auto, "ai");
  sent.length = 0;
  AI.generate = async () => "HANDOVER: not in the facts";
  await AR.handle("o1", conv, { direction: "in", text: "can you make a custom size" }, { cfg });
  assert.deepEqual(handed, ["not in the facts"]);
  assert.equal(sent.length, 0);
});

test("auto-reply: staff active in the chat → no handover note", async () => {
  handed.length = 0;
  await AR.handle("o1", { ...conv, humanRepliedAt: new Date() }, { direction: "in", text: "leg broken" }, { cfg });
  assert.equal(handed.length, 0);
});

test("Groq reasoning models: short thinking with room to answer; empty answer falls back to Gemini", async () => {
  const realFetch = global.fetch;
  const bodies = [];
  global.fetch = async (url, o) => {
    if (/groq/.test(url)) {
      bodies.push(JSON.parse(o.body));
      return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "" } }] }) };
    }
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: "From Gemini" }] } }] }) };
  };
  try {
    const out = await realGenerate({ ai: { geminiKey: "g", groqKey: "q", provider: "groq" } }, "hi");
    assert.equal(out, "From Gemini");
    assert.equal(bodies[0].model, "openai/gpt-oss-120b");
    assert.equal(bodies[0].reasoning_effort, "low");
    assert.ok(bodies[0].max_completion_tokens > 2000);
  } finally {
    global.fetch = realFetch;
  }
});

test("Groq key check picks an available model when none is set", async () => {
  const realFetch = global.fetch;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: "openai/gpt-oss-20b" }, { id: "openai/gpt-oss-120b" }] }) });
  try {
    assert.equal(await AI.testGroq("k", ""), "openai/gpt-oss-120b");
    await assert.rejects(() => AI.testGroq("k", "llama-3.3-70b-versatile"), /can't use/);
  } finally {
    global.fetch = realFetch;
  }
});

test("complaints go to staff before keyword rules (no sales reply to “table arrived broken”)", async () => {
  handed.length = sent.length = 0;
  AutoReplyRule.find = () => ({ lean: async () => [{ name: "tables", keywords: ["table"], match: "contains", channels: [], hours: "any", active: true, reply: { kind: "text", text: "See our tables https://woodentwist.com/collections/coffee-tables" } }] });
  await AR.handle("o1", conv, { direction: "in", text: "my coffee table arrived broken" }, { cfg: { ai: {}, businessHours: {} } });
  assert.deepEqual(handed, ["the customer wrote “broken”"]);
  assert.equal(sent.length, 0);
});

test("Instagram comment: the answer goes by DM, then a public “please check your DM”", async () => {
  sent.length = 0;
  const ig = { _id: "c2", channel: "ig_comment", contact: { name: "Rahul Sharma", handle: "rahul.s" } };
  await AR.handle("o1", ig, { direction: "in", text: "price of coffee table?" }, { cfg: { ai: {}, businessHours: {} } });
  assert.equal(sent.length, 2);
  assert.equal(sent[0].privateReply, true);
  assert.match(sent[0].text, /woodentwist\.com\/collections\/coffee-tables/);
  assert.equal(sent[1].text, "Hey Rahul, please check your DM 📩");
  assert.ok(!sent[1].privateReply);
  // DM not possible → full answer under the comment
  sent.length = 0;
  INBOX.sendReply = async (org, c, o) => (sent.push(o), o.privateReply ? { status: "failed" } : o);
  await AR.handle("o1", ig, { direction: "in", text: "coffee table designs" }, { cfg: { ai: {}, businessHours: {} } });
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /coffee-tables/);
  INBOX.sendReply = async (org, c, o) => (sent.push(o), o);
  // switched off → public reply only; Facebook off by default
  sent.length = 0;
  await AR.handle("o1", ig, { direction: "in", text: "coffee table" }, { cfg: { ai: {}, businessHours: {}, commentDm: { ig: false } } });
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].privateReply);
  assert.equal(AR.commentDmText("Hi {username}!", { name: "", handle: "rahul.s" }), "Hi @rahul.s!");
});
