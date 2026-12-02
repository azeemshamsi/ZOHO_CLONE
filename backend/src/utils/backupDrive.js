/**
 * Copy of each nightly backup in the superadmin's Google Drive (folder "OrdexaGo Backups"): the one-file encrypted
 * backup (.oxbk) and an Excel workbook of each of the superadmin's companies. With Google Drive for desktop on a
 * laptop, they appear in a normal folder there every morning. Copies older than 30 days are removed.
 *
 * OAuth (scope drive.file: OrdexaGo sees only the files it creates). Client ID / secret: entered on
 * Superadmin → Backups, else GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET, else the one under Marketing → Integrations.
 * Redirect URI to add to the Google OAuth client: <APP_URL>/api/backup-drive/callback
 */
const crypto = require("crypto");
const env = require("../config/env");
const { encrypt, decrypt } = require("./secrets");

const SCOPES = ["https://www.googleapis.com/auth/drive.file", "openid", "email"];
const FOLDER = "OrdexaGo Backups";
const KEEP_DAYS = 30;
const redirectUri = () => `${env.APP_URL}/api/backup-drive/callback`;
const col = () => require("mongoose").connection.db.collection("backup_status");
const ID = "drive";

async function state() {
  return (await col().findOne({ _id: ID })) || {};
}
async function save(set) {
  await col().updateOne({ _id: ID }, { $set: set }, { upsert: true });
}

async function client(s) {
  s = s || (await state());
  if (s.clientId && s.clientSecret) return { id: s.clientId, secret: decrypt(s.clientSecret) };
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) return { id: process.env.GOOGLE_CLIENT_ID, secret: process.env.GOOGLE_CLIENT_SECRET };
  const i = await require("../models/Integration").findOne({ "google.clientId": { $gt: "" } }).lean();
  if (i?.google?.clientId && i.google.clientSecret) return { id: i.google.clientId, secret: decrypt(i.google.clientSecret) };
  return null;
}

async function status() {
  const s = await state();
  const c = await client(s).catch(() => null);
  return { connected: !!s.refreshToken, email: s.email || "", folder: FOLDER, hasClient: !!c, ownClient: !!s.clientId, redirectUri: redirectUri(), last: s.last || null, error: s.error || "" };
}

const stateKey = () => crypto.createHash("sha256").update(`backup-drive:${env.JWT_SECRET}`).digest("hex");
function signState(userId) {
  const t = `${userId}.${Date.now()}`;
  return `${t}.${crypto.createHmac("sha256", stateKey()).update(t).digest("hex").slice(0, 32)}`;
}
function checkState(s) {
  const [u, at, sig] = String(s || "").split(".");
  if (!u || !at || !sig) return false;
  const ok = crypto.createHmac("sha256", stateKey()).update(`${u}.${at}`).digest("hex").slice(0, 32) === sig;
  return ok && Date.now() - Number(at) < 15 * 60000;
}

async function authUrl(userId) {
  const c = await client();
  if (!c) throw new Error("Add a Google OAuth client ID and secret first");
  const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  u.search = new URLSearchParams({ client_id: c.id, redirect_uri: redirectUri(), response_type: "code", scope: SCOPES.join(" "), access_type: "offline", prompt: "consent", state: signState(userId) }).toString();
  return u.toString();
}

async function token(params) {
  const res = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(params).toString(), signal: AbortSignal.timeout(20000) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google: ${j.error_description || j.error || `HTTP ${res.status}`}`);
  return j;
}

async function callback(code, st) {
  if (!checkState(st)) throw new Error("The Google sign-in link expired — try Connect again");
  const c = await client();
  const j = await token({ code, client_id: c.id, client_secret: c.secret, redirect_uri: redirectUri(), grant_type: "authorization_code" });
  if (!j.refresh_token) throw new Error("Google didn't give lasting access — remove OrdexaGo from your Google account's third-party access and connect again");
  let email = "";
  try {
    email = JSON.parse(Buffer.from(String(j.id_token || "").split(".")[1] || "", "base64url").toString("utf8")).email || "";
  } catch {
    /* no id token */
  }
  await save({ refreshToken: encrypt(j.refresh_token), email, error: "", connectedAt: new Date(), folderId: "" });
}

async function accessToken() {
  const s = await state();
  if (!s.refreshToken) throw new Error("Google Drive isn't connected");
  const c = await client(s);
  try {
    return (await token({ client_id: c.id, client_secret: c.secret, refresh_token: decrypt(s.refreshToken), grant_type: "refresh_token" })).access_token;
  } catch (e) {
    if (/invalid_grant/i.test(e.message)) await save({ error: "Google access was removed or expired — connect Google Drive again" });
    throw e;
  }
}

async function drive(tok, method, path, { query, body, raw, headers } = {}) {
  const u = new URL(path.startsWith("http") ? path : `https://www.googleapis.com/drive/v3/${path}`);
  for (const [k, v] of Object.entries(query || {})) u.searchParams.set(k, v);
  const res = await fetch(u, { method, headers: { authorization: `Bearer ${tok}`, ...(body ? { "content-type": "application/json" } : {}), ...(headers || {}) }, body: raw || (body ? JSON.stringify(body) : undefined), signal: AbortSignal.timeout(600000) });
  if (res.status === 204) return {};
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Google Drive: ${j.error?.message || `HTTP ${res.status}`}`);
  return { json: j, res };
}

async function folderId(tok) {
  const s = await state();
  if (s.folderId) {
    const ok = await drive(tok, "GET", `files/${s.folderId}`, { query: { fields: "id,trashed" } }).catch(() => null);
    if (ok?.json?.id && !ok.json.trashed) return s.folderId;
  }
  const { json } = await drive(tok, "POST", "files", { body: { name: FOLDER, mimeType: "application/vnd.google-apps.folder" }, query: { fields: "id" } });
  await save({ folderId: json.id });
  return json.id;
}

// Upload one file (resumable, any size) into the backups folder.
async function upload(tok, folder, name, buf, mime) {
  const start = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id", {
    method: "POST",
    headers: { authorization: `Bearer ${tok}`, "content-type": "application/json; charset=UTF-8", "x-upload-content-type": mime, "x-upload-content-length": String(buf.length) },
    body: JSON.stringify({ name, parents: [folder] }),
    signal: AbortSignal.timeout(60000),
  });
  if (!start.ok) throw new Error(`Google Drive: ${(await start.json().catch(() => ({}))).error?.message || `HTTP ${start.status}`}`);
  const loc = start.headers.get("location");
  const put = await fetch(loc, { method: "PUT", headers: { "content-type": mime, "content-length": String(buf.length) }, body: buf, signal: AbortSignal.timeout(900000) });
  const j = await put.json().catch(() => ({}));
  if (!put.ok) throw new Error(`Google Drive upload: ${j.error?.message || `HTTP ${put.status}`}`);
  return j.id;
}

// After a nightly backup: the one-file backup + Excel books of the superadmin's companies. Never throws.
async function copyBackup(folderName, bundle) {
  const s = await state();
  if (!s.refreshToken) return { skipped: "not connected" };
  const started = Date.now();
  try {
    const tok = await accessToken();
    const folder = await folderId(tok);
    const files = [];
    await upload(tok, folder, `OrdexaGo-backup-${folderName}.oxbk`, bundle, "application/octet-stream");
    files.push("backup");
    // Excel books: every company a superadmin belongs to.
    const User = require("../models/User");
    const Membership = require("../models/Membership");
    const supers = (await User.find({ superadmin: true }, { _id: 1 }).lean()).map((u) => u._id);
    const orgs = [...new Set((await Membership.find({ user: { $in: supers }, status: "active" }, { organization: 1 }).lean()).map((m) => String(m.organization)))];
    for (const org of orgs) {
      try {
        const w = await require("./backupReports").workbook(org);
        await upload(tok, folder, `${w.name.replace(/[\\/:*?"<>|]+/g, " ").trim()} - books ${folderName.slice(0, 10)}.xlsx`, w.buffer, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        files.push(w.name);
      } catch (e) {
        console.error(`[backup-drive] Excel for ${org} failed: ${e.message}`);
      }
    }
    // Keep 30 days.
    const cutoff = new Date(Date.now() - KEEP_DAYS * 86400000).toISOString();
    const { json } = await drive(tok, "GET", "files", { query: { q: `'${folder}' in parents and trashed = false and createdTime < '${cutoff}'`, fields: "files(id,name)", pageSize: "200" } });
    for (const f of json.files || []) await drive(tok, "DELETE", `files/${f.id}`).catch(() => {});
    const last = { ok: true, at: new Date(), folder: folderName, files: files.length, mb: +(bundle.length / 1048576).toFixed(1), seconds: Math.round((Date.now() - started) / 1000), removedOld: (json.files || []).length };
    await save({ last, error: "" });
    console.log(`[backup-drive] copied ${folderName} to Google Drive: ${files.length} file(s)`);
    return last;
  } catch (e) {
    const last = { ok: false, at: new Date(), folder: folderName, error: e.message };
    await save({ last, error: e.message }).catch(() => {});
    console.error(`[backup-drive] failed: ${e.message}`);
    return last;
  }
}

async function disconnect() {
  const s = await state();
  if (s.refreshToken) fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(decrypt(s.refreshToken))}`, { method: "POST", signal: AbortSignal.timeout(10000) }).catch(() => {});
  await save({ refreshToken: "", email: "", folderId: "", error: "", connectedAt: null });
}

async function setClient({ clientId, clientSecret }) {
  const set = {};
  if (clientId !== undefined) set.clientId = String(clientId).trim();
  if (clientSecret) set.clientSecret = encrypt(String(clientSecret).trim());
  if (clientId === "") set.clientSecret = "";
  await save(set);
}

module.exports = { status, authUrl, callback, copyBackup, disconnect, setClient, redirectUri };
