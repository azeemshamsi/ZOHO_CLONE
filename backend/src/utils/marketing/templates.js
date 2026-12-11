/**
 * M1 — WhatsApp template management from OrdexaGo (Marketing → Templates), instead of only WhatsApp Manager:
 *   create — checked here against Meta's rules first, then POST /{waba-id}/message_templates (Meta reviews it:
 *            PENDING → APPROVED / REJECTED; the status arrives by webhook "message_template_status_update" and on
 *            every "Sync templates")
 *   edit   — POST /{template-id} with the new components (Meta allows editing approved templates once a day,
 *            10 times a month; a rejected or paused one can be fixed and sent again)
 *   archive — hidden in OrdexaGo only; nothing is ever deleted on Meta (rule: no permanent delete)
 *   test   — send an approved template to a staff phone with sample values
 * Headers: none, text (one {{1}}), image, video or document. A media header needs a sample file for review:
 * OrdexaGo fetches the https sample link and uploads it with Meta's resumable upload (needs the Meta App ID).
 * Buttons: up to 10 — quick replies, website (a fixed or {{1}}-ending link), call, copy code.
 * The test copy never calls Meta: templates are saved with status SANDBOX.
 */
const sandbox = require("../../config/sandbox");
const { countVars } = require("./whatsapp");

const MAX = { body: 1024, header: 60, footer: 60, button: 25, buttons: 10, url: 2, phone: 1, copy: 1, name: 512 };
const FORMATS = ["NONE", "TEXT", "IMAGE", "VIDEO", "DOCUMENT"];
const MEDIA_TYPES = { IMAGE: ["image/jpeg", "image/png"], VIDEO: ["video/mp4"], DOCUMENT: ["application/pdf"] };

const varsIn = (t) => (String(t || "").match(/\{\{\s*(\d+)\s*\}\}/g) || []).map((x) => Number(x.replace(/\D/g, "")));

/**
 * Check a template form against Meta's rules. Returns a list of problems (empty = fine).
 * f: { name, language, category, header: { format, text, sample, mediaUrl }, body, samples: [..], footer, buttons: [..] }
 */
function problems(f) {
  const out = [];
  if (!/^[a-z0-9_]{1,512}$/.test(String(f.name || ""))) out.push("Name: lower-case letters, digits and _ only (e.g. order_shipped_v2)");
  if (!["MARKETING", "UTILITY"].includes(f.category)) out.push("Category: Marketing or Utility");
  if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(String(f.language || ""))) out.push("Language: a WhatsApp language code such as en, en_US or hi");
  const body = String(f.body || "");
  if (!body.trim()) out.push("Body text is required");
  if (body.length > MAX.body) out.push(`Body: at most ${MAX.body} characters`);
  const bv = varsIn(body);
  const n = countVars(body);
  if (bv.length) {
    for (let k = 1; k <= n; k++) if (!bv.includes(k)) out.push(`Body variables must be numbered {{1}} to {{${n}}} without gaps`);
    if (Math.max(...bv) !== n) out.push(`Body variables must be numbered {{1}} to {{${n}}} without gaps`);
    if (/^\s*\{\{\s*\d+\s*\}\}/.test(body) || /\{\{\s*\d+\s*\}\}[\s.!?]*$/.test(body)) out.push("Body can't start or end with a variable — add some words before / after it");
    if (/\{\{\s*\d+\s*\}\}\s*\{\{\s*\d+\s*\}\}/.test(body)) out.push("Two variables can't sit next to each other in the body");
  }
  const samples = f.samples || [];
  if (samples.length < n || samples.slice(0, n).some((s) => !String(s || "").trim())) out.push(`Give a sample value for each of the ${n} body variable${n === 1 ? "" : "s"} (Meta needs them to review)`);
  const h = f.header || { format: "NONE" };
  if (!FORMATS.includes(h.format || "NONE")) out.push("Header: none, text, image, video or document");
  if (h.format === "TEXT") {
    if (!String(h.text || "").trim()) out.push("Header text is required (or choose no header)");
    if (String(h.text || "").length > MAX.header) out.push(`Header text: at most ${MAX.header} characters`);
    const hv = varsIn(h.text);
    if (hv.length > 1 || (hv.length && hv[0] !== 1)) out.push("Header text: at most one variable, {{1}}");
    if (hv.length && !String(h.sample || "").trim()) out.push("Give a sample value for the header variable");
  }
  if (MEDIA_TYPES[h.format] && !/^https:\/\//.test(String(h.mediaUrl || ""))) out.push(`Header ${h.format.toLowerCase()}: a sample file link (https) is needed for Meta's review`);
  if (String(f.footer || "").length > MAX.footer) out.push(`Footer: at most ${MAX.footer} characters`);
  if (varsIn(f.footer).length) out.push("Footer can't have variables");
  const btns = f.buttons || [];
  if (btns.length > MAX.buttons) out.push(`At most ${MAX.buttons} buttons`);
  const count = (t) => btns.filter((b) => b.type === t).length;
  if (count("URL") > MAX.url) out.push("At most 2 website buttons");
  if (count("PHONE_NUMBER") > MAX.phone) out.push("At most 1 call button");
  if (count("COPY_CODE") > MAX.copy) out.push("At most 1 copy-code button");
  // Quick replies must sit together (all before or all after the other buttons).
  const kinds = btns.map((b) => (b.type === "QUICK_REPLY" ? "q" : "o")).join("").replace(/(.)\1+/g, "$1");
  if (kinds.length > 2) out.push("Keep the quick-reply buttons together (all before or all after the other buttons)");
  btns.forEach((b, i) => {
    const at = `Button ${i + 1}`;
    if (!["QUICK_REPLY", "URL", "PHONE_NUMBER", "COPY_CODE"].includes(b.type)) return out.push(`${at}: unknown type`);
    if (b.type !== "COPY_CODE" && !String(b.text || "").trim()) out.push(`${at}: button text is required`);
    if (String(b.text || "").length > MAX.button) out.push(`${at}: at most ${MAX.button} characters`);
    if (b.type === "URL") {
      const u = String(b.url || "");
      if (!/^https:\/\/[^\s]+$/.test(u)) out.push(`${at}: a website link starting with https://`);
      const uv = varsIn(u);
      if (uv.length > 1 || (uv.length && !/\{\{\s*1\s*\}\}$/.test(u))) out.push(`${at}: a link may end with one variable, {{1}}`);
      if (uv.length && !String(b.sample || "").trim()) out.push(`${at}: give a sample for the link's {{1}} (e.g. the order code)`);
    }
    if (b.type === "PHONE_NUMBER" && !/^\+\d{8,15}$/.test(String(b.phone || ""))) out.push(`${at}: a phone number with country code, e.g. +919876543210`);
    if (b.type === "COPY_CODE" && !/^[A-Za-z0-9]{1,15}$/.test(String(b.example || ""))) out.push(`${at}: a sample code, up to 15 letters / digits`);
  });
  return [...new Set(out)];
}

// Meta's components for the form. headerHandle: the uploaded sample for a media header.
function components(f, headerHandle = "") {
  const c = [];
  const h = f.header || { format: "NONE" };
  if (h.format === "TEXT") c.push({ type: "HEADER", format: "TEXT", text: h.text, ...(varsIn(h.text).length ? { example: { header_text: [String(h.sample)] } } : {}) });
  else if (MEDIA_TYPES[h.format]) c.push({ type: "HEADER", format: h.format, ...(headerHandle ? { example: { header_handle: [headerHandle] } } : {}) });
  const n = countVars(f.body);
  c.push({ type: "BODY", text: f.body, ...(n ? { example: { body_text: [(f.samples || []).slice(0, n).map(String)] } } : {}) });
  if (String(f.footer || "").trim()) c.push({ type: "FOOTER", text: f.footer });
  const btns = (f.buttons || []).map((b) => {
    if (b.type === "QUICK_REPLY") return { type: "QUICK_REPLY", text: b.text };
    if (b.type === "URL") return { type: "URL", text: b.text, url: b.url, ...(varsIn(b.url).length ? { example: [String(b.sample)] } : {}) };
    if (b.type === "PHONE_NUMBER") return { type: "PHONE_NUMBER", text: b.text, phone_number: b.phone };
    return { type: "COPY_CODE", example: String(b.example) };
  });
  if (btns.length) c.push({ type: "BUTTONS", buttons: btns });
  return c;
}

// What OrdexaGo stores (no arrays inside arrays — the Oracle database refuses them).
function slim(f) {
  const h = f.header || { format: "NONE" };
  const comps = [];
  if (h.format === "TEXT") comps.push({ type: "HEADER", format: "TEXT", text: h.text });
  else if (MEDIA_TYPES[h.format]) comps.push({ type: "HEADER", format: h.format });
  comps.push({ type: "BODY", text: f.body });
  if (String(f.footer || "").trim()) comps.push({ type: "FOOTER", text: f.footer });
  if ((f.buttons || []).length) comps.push({ type: "BUTTONS" });
  return {
    components: comps,
    bodyParams: countVars(f.body),
    headerParams: h.format === "TEXT" ? countVars(h.text) : 0,
    headerFormat: h.format && h.format !== "NONE" ? h.format : "",
    buttons: (f.buttons || []).map((b) => ({ type: b.type, text: String(b.text || (b.type === "COPY_CODE" ? "Copy code" : "")), url: String(b.url || "") })),
  };
}

// Upload a media header sample: GET the https link, then Meta's resumable upload → a handle for the review.
async function uploadSample(i, url) {
  if (!i.meta.appId) throw new Error("Add the Meta App ID in Marketing → Integrations (needed to upload the header sample)");
  const res = await fetch(url, { signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`Couldn't download the sample file (HTTP ${res.status})`);
  const type = String(res.headers.get("content-type") || "").split(";")[0].trim();
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 16 * 1024 * 1024) throw new Error("The sample file is over 16 MB");
  const { graph } = require("./graph");
  const s = await graph(i.meta.token, "POST", `${i.meta.appId}/uploads`, { query: { file_name: url.split("/").pop().split("?")[0].slice(0, 100) || "sample", file_length: buf.length, file_type: type || "application/octet-stream" } });
  if (!s.id) throw new Error("Meta didn't open an upload session");
  const base = (process.env.META_GRAPH_BASE || "https://graph.facebook.com").replace(/\/+$/, "");
  const up = await fetch(`${base}/${process.env.META_GRAPH_VERSION || "v26.0"}/${s.id}`, { method: "POST", headers: { authorization: `OAuth ${i.meta.token}`, file_offset: "0" }, body: buf, signal: AbortSignal.timeout(60000) });
  const j = await up.json().catch(() => ({}));
  if (!up.ok || !j.h) throw new Error(`Meta refused the sample upload: ${j.error?.message || `HTTP ${up.status}`}`);
  return { handle: j.h, type };
}

// The form as stored on the template (flat).
const draftOf = (f) => ({ header: { format: f.header?.format || "NONE", text: f.header?.text || "", sample: f.header?.sample || "", mediaUrl: f.header?.mediaUrl || "" }, body: f.body, samples: (f.samples || []).map(String), footer: f.footer || "", buttons: (f.buttons || []).map((b) => ({ type: b.type, text: b.text || "", url: b.url || "", sample: b.sample || "", phone: b.phone || "", example: b.example || "" })) });

/**
 * Send a new template (doc = null) or an edit (doc = the WaTemplate) to Meta. Returns the fields to save.
 * Throws with Meta's reason when it refuses.
 */
async function submit(i, f, doc = null) {
  const base = { ...slim(f), draft: draftOf(f), origin: doc?.origin || "ordexago", submitError: "" };
  if (sandbox.on) return { ...base, status: "SANDBOX", submitError: "Test copy: not sent to Meta" };
  if (!i?.meta?.token || !i.meta.wabaId) throw new Error("Add the System User token and WABA ID in Marketing → Integrations first");
  let handle = "";
  if (MEDIA_TYPES[f.header?.format]) {
    const up = await uploadSample(i, f.header.mediaUrl);
    if (!MEDIA_TYPES[f.header.format].includes(up.type)) throw new Error(`The sample must be ${MEDIA_TYPES[f.header.format].join(" or ")} (the link gave ${up.type || "an unknown type"})`);
    handle = up.handle;
  }
  const { graph } = require("./graph");
  const comps = components(f, handle);
  if (doc?.externalId) {
    const body = { components: comps, ...(doc.status !== "APPROVED" && f.category && f.category !== doc.category ? { category: f.category } : {}) };
    await graph(i.meta.token, "POST", doc.externalId, { body });
    return { ...base, status: "PENDING", rejectedReason: "" };
  }
  const j = await graph(i.meta.token, "POST", `${i.meta.wabaId}/message_templates`, { body: { name: f.name, language: f.language, category: f.category, components: comps } });
  return { ...base, externalId: String(j.id || ""), status: j.status || "PENDING", category: j.category || f.category, rejectedReason: "" };
}

// Meta's webhook "message_template_status_update" → the template's new status.
async function onStatus(org, ev) {
  const WaTemplate = require("../../models/WaTemplate");
  const q = ev.templateId ? { organization: org, externalId: String(ev.templateId) } : { organization: org, name: ev.name, language: ev.language };
  const set = { status: String(ev.status || "").toUpperCase(), ...(ev.reason && ev.reason !== "NONE" ? { rejectedReason: String(ev.reason).slice(0, 300) } : {}) };
  if (set.status === "APPROVED") set.rejectedReason = "";
  await WaTemplate.updateOne(q, { $set: set });
}

module.exports = { MAX, FORMATS, MEDIA_TYPES, varsIn, problems, components, slim, draftOf, submit, uploadSample, onStatus };
