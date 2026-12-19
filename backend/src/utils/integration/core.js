/**
 * Customer-app API plumbing: API keys (only a SHA-256 hash is stored), per-key rate limits, Idempotency-Key,
 * an audit row for every write, signed short-lived file links, and the API's error format.
 */
const crypto = require("crypto");
const env = require("../../config/env");
const sandbox = require("../../config/sandbox");
const { AppKey, AppIdem } = require("../../models/Integration_App");
const audit = require("../audit");

const ENV = sandbox.on ? "test" : "live";
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/* ---------- keys ---------- */
const B62 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
function newKeyString(envName = ENV) {
  const bytes = crypto.randomBytes(40);
  let s = "";
  for (const b of bytes) s += B62[b % 62];
  return `oxk_${envName}_${s}`;
}
async function createKey(org, user, { name, scopes = ["read", "write"] }) {
  const key = newKeyString();
  const doc = await AppKey.create({ organization: org, name, env: ENV, prefix: key.slice(0, `oxk_${ENV}_`.length + 6), hash: sha(key), scopes, createdBy: user?._id, createdByName: user?.name || "" });
  return { doc, key }; // the key itself is returned once, never stored
}

/* ---------- auth + rate limit ---------- */
const buckets = new Map(); // keyId|kind → { n, reset }
function hit(id, kind, max, windowMs = 60000) {
  const k = `${id}|${kind}`;
  const now = Date.now();
  let b = buckets.get(k);
  if (!b || b.reset <= now) b = { n: 0, reset: now + windowMs };
  b.n++;
  buckets.set(k, b);
  return { ok: b.n <= max, retry: Math.ceil((b.reset - now) / 1000), left: Math.max(0, max - b.n) };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, b] of buckets) if (b.reset <= now) buckets.delete(k);
}, 120000).unref();
const LIMITS = { read: 600, write: 60, chunk: 600 }; // chunk: PUTs of a resumable upload (a 300 MB video is 38 of them)

async function keyAuth(req, res, next) {
  try {
    const h = String(req.headers.authorization || "");
    const m = /^Bearer\s+(oxk_(test|live)_[A-Za-z0-9]{40})$/.exec(h.trim());
    if (!m) throw new ApiError(401, "unauthorized", "Send the API key as: Authorization: Bearer <key>");
    if (m[2] !== ENV) throw new ApiError(401, "wrong_environment", `This is the ${ENV} server: use a ${ENV} key`);
    const key = await AppKey.findOne({ hash: sha(m[1]) });
    if (!key || !key.active) throw new ApiError(401, "key_disabled", "This API key is not valid or has been switched off");
    const write = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    if (write && !key.scopes.includes("write")) throw new ApiError(403, "read_only_key", "This key can only read");
    const kind = req.method === "PUT" && /^\/uploads\/sessions\/[^/]+$/.test(req.path) ? "chunk" : write ? "write" : "read";
    const lim = hit(String(key._id), kind, LIMITS[kind]);
    res.setHeader("X-RateLimit-Remaining", String(lim.left));
    if (!lim.ok) {
      res.setHeader("Retry-After", String(lim.retry));
      throw new ApiError(429, "rate_limited", `Too many requests: wait ${lim.retry} s`);
    }
    // The owner's switch: while the customer app is switched off, no key works (OrdexaGo itself is untouched).
    if (!(await require("./switches").isOn(key.organization, "api"))) throw new ApiError(503, "api_switched_off", "The customer app connection is switched off in OrdexaGo");
    req.appKey = key;
    req.org = key.organization;
    if (!key.lastUsedAt || Date.now() - key.lastUsedAt > 60000) AppKey.updateOne({ _id: key._id }, { $set: { lastUsedAt: new Date(), lastIp: req.ip } }).catch(() => {});
    next();
  } catch (e) {
    next(e);
  }
}

/* ---------- idempotency ---------- */
const stable = (v) => (v && typeof v === "object" ? (Array.isArray(v) ? v.map(stable) : Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])]))) : v);
async function idempotency(req, res, next) {
  try {
    if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
    const idem = req.headers["idempotency-key"];
    if (!idem) return next();
    if (!/^[A-Za-z0-9_\-:.]{8,100}$/.test(String(idem))) throw new ApiError(400, "bad_idempotency_key", "Idempotency-Key: 8–100 letters, digits, - _ : .");
    const route = `${req.method} ${req.baseUrl}${req.path}`;
    const bodyHash = sha(JSON.stringify(stable(Buffer.isBuffer(req.body) ? sha(req.body) : req.body || {})));
    const prior = await AppIdem.findOne({ key: req.appKey._id, idem: String(idem) }).lean();
    if (prior) {
      if (prior.route !== route || prior.bodyHash !== bodyHash) throw new ApiError(422, "idempotency_key_reused", "This Idempotency-Key was used for a different request");
      if (prior.state === "running") throw new ApiError(409, "request_in_progress", "The first request with this Idempotency-Key is still running — retry in a moment");
      res.setHeader("Idempotent-Replayed", "true");
      return res.status(prior.status).json(prior.response);
    }
    let rec;
    try {
      rec = await AppIdem.create({ key: req.appKey._id, idem: String(idem), route, bodyHash });
    } catch {
      throw new ApiError(409, "request_in_progress", "The first request with this Idempotency-Key is still running — retry in a moment");
    }
    const json = res.json.bind(res);
    res.json = (body) => {
      if (res.statusCode >= 500) AppIdem.deleteOne({ _id: rec._id }).catch(() => {});
      else AppIdem.updateOne({ _id: rec._id }, { $set: { state: "done", status: res.statusCode, response: body } }).catch(() => {});
      return json(body);
    };
    next();
  } catch (e) {
    next(e);
  }
}
async function purgeIdem() {
  await AppIdem.deleteMany({ at: { $lt: new Date(Date.now() - 24 * 3600000) } }).catch(() => {});
}

/* ---------- audit every write ---------- */
function auditWrites(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  res.on("finish", () => {
    if (!req.appKey) return;
    audit.log(req, "app_api_write", {
      organization: req.appKey.organization,
      user: null,
      email: `api-key:${req.appKey.prefix}`,
      target: `${req.method} ${req.originalUrl.split("?")[0]}`.slice(0, 300),
      meta: { key: req.appKey.prefix, keyName: req.appKey.name, status: res.statusCode, idempotencyKey: req.headers["idempotency-key"] ? String(req.headers["idempotency-key"]).slice(0, 100) : undefined, ...(res.locals.changed || {}) },
    });
  });
  next();
}

/* ---------- signed file links (invoice PDFs, request photos / videos) ---------- */
const linkKey = () => crypto.createHmac("sha256", env.JWT_SECRET).update("ox-app-files").digest();
function signLink(kind, id, minutes = 15) {
  const exp = Math.floor(Date.now() / 1000) + minutes * 60;
  const body = Buffer.from(JSON.stringify({ k: kind, i: String(id), e: exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", linkKey()).update(body).digest("base64url");
  return { url: `${env.APP_URL}/api/integration/v1/files/${body}.${sig}`, expires_at: new Date(exp * 1000).toISOString() };
}
function readLink(token) {
  const [body, sig] = String(token || "").split(".");
  if (!body || !sig) return null;
  const want = crypto.createHmac("sha256", linkKey()).update(body).digest("base64url");
  if (want.length !== sig.length || !crypto.timingSafeEqual(Buffer.from(want), Buffer.from(sig))) return null;
  const v = JSON.parse(Buffer.from(body, "base64url").toString());
  if (!(v.e > Date.now() / 1000)) return null;
  return v;
}

/* ---------- errors ---------- */
function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  let status = err.status || err.statusCode || 500;
  let code = err.code && typeof err.code === "string" ? err.code : status === 400 ? "invalid_request" : status === 404 ? "not_found" : status === 413 ? "too_large" : status >= 500 ? "server_error" : "error";
  let message = err.message || "Something went wrong";
  if (err.type === "entity.too.large") (status = 413), (code = "too_large"), (message = "File or body too large");
  if (err.type === "entity.parse.failed") (status = 400), (code = "invalid_json"), (message = "Body is not valid JSON");
  if (!req.complete) res.setHeader("Connection", "close"); // refused part-way through an upload: don't wait for the rest
  if (status >= 500 && status !== 507) {
    console.error(`[app-api] ${req.method} ${req.originalUrl.split("?")[0]}: ${err.stack || err.message}`);
    message = "Something went wrong on our side — it was logged";
  }
  res.status(status).json({ error: { code, message, ...(err.details ? { details: err.details } : {}) } });
}

module.exports = { ENV, sha, ApiError, newKeyString, createKey, keyAuth, idempotency, purgeIdem, auditWrites, signLink, readLink, errorHandler, LIMITS };
