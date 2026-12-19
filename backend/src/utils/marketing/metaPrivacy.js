/**
 * M9 — Meta App Review callbacks: Deauthorize and Data Deletion (signed_request = "<sig>.<payload>", both base64url,
 * sig = HMAC-SHA256(payload, App Secret)). Checked against every company's App Secret (and META_APP_SECRET).
 * Data deletion answers { url, confirmation_code } as Meta requires; the status page is /meta/deletion/<code>.
 */
const crypto = require("crypto");
const b64 = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");

function parseSigned(signed, secrets) {
  const [sig, payload] = String(signed || "").split(".");
  if (!sig || !payload) return null;
  const got = b64(sig);
  for (const s of secrets) {
    if (!s) continue;
    const want = crypto.createHmac("sha256", s).update(payload).digest();
    if (got.length === want.length && crypto.timingSafeEqual(got, want)) {
      try {
        const data = JSON.parse(b64(payload).toString("utf8"));
        if (String(data.algorithm || "").toUpperCase() !== "HMAC-SHA256") return null;
        return data;
      } catch {
        return null;
      }
    }
  }
  return null;
}

async function secrets() {
  const Integration = require("../../models/Integration");
  const list = (await Integration.find({}, { meta: 1 })).map((i) => i.meta?.appSecret).filter(Boolean);
  if (process.env.META_APP_SECRET) list.push(process.env.META_APP_SECRET);
  return list;
}

const base = () => (process.env.PUBLIC_URL || process.env.APP_URL || "https://ordexago.com").replace(/\/+$/, "");

// Record the request; for deletion, close and tag the person's chats (they stay until the owner completes it).
async function handle(kind, signed) {
  const data = parseSigned(signed, await secrets());
  if (!data?.user_id) return { status: 400 };
  const userId = String(data.user_id);
  const Conversation = require("../../models/Conversation");
  const MetaDataRequest = require("../../models/MetaDataRequest");
  const convs = await Conversation.find({ channel: { $in: ["messenger", "instagram", "fb_comment", "ig_comment"] }, $or: [{ externalId: userId }, { "contact.externalId": userId }] }, { organization: 1, tags: 1 }).lean();
  const code = crypto.randomBytes(8).toString("hex");
  await MetaDataRequest.create({ kind, code, userId, organizations: [...new Set(convs.map((c) => String(c.organization)))], conversations: convs.length });
  if (kind === "deletion" && convs.length)
    await Conversation.updateMany({ _id: { $in: convs.map((c) => c._id) } }, { $set: { status: "closed" }, $addToSet: { tags: "data-deletion-request" } });
  return { status: 200, body: kind === "deletion" ? { url: `${base()}/meta/deletion/${code}`, confirmation_code: code } : { ok: true } };
}

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
async function statusPage(code) {
  const MetaDataRequest = require("../../models/MetaDataRequest");
  const r = /^[a-f0-9]{16}$/.test(String(code || "")) ? await MetaDataRequest.findOne({ code, kind: "deletion" }).lean() : null;
  const body = r
    ? `<h1>Data deletion request</h1><p>Confirmation code: <b>${esc(r.code)}</b></p><p>Received: ${esc(new Date(r.at).toUTCString())}</p><p>Status: <b>${r.status === "done" ? "Completed" : "Received — being processed"}</b></p>`
    : `<h1>Request not found</h1><p>Check the confirmation code.</p>`;
  return { status: r ? 200 : 404, html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Data deletion request</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:40px auto;padding:0 16px;color:#1f2328}</style></head><body>${body}</body></html>` };
}

module.exports = { parseSigned, handle, statusPage };
