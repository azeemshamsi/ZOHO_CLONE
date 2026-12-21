/**
 * R6 — the website return portal (ordexago.com/r/<slug>), linked from the store's website.
 *
 * 1. The customer types the order number and the phone number or email on the order. Whether or not they match, the
 *    answer is the same ("if the details match, we've sent a code") — the portal never says which orders exist.
 * 2. A 6-digit code goes to the order's WhatsApp (the company's approved authentication template) or, if that isn't
 *    set up, to the order's email. 10 minutes, 5 tries, 3 codes per order per hour.
 * 3. Signed in (30 minutes, a cookie for this portal path only, the token stored as a hash), they see what can be
 *    returned (the same rules as the app: the return engine), send a request with photos, see their requests and
 *    cancel one that's still waiting. Requests are source "portal" and land in Customer App → Returns.
 * Pages are plain HTML forms: no scripts at all.
 */
const crypto = require("crypto");
const Busboy = require("busboy");
const { AppPolicy, AppReturn, ReturnPortalSession } = require("../../models/Integration_App");
const ShopifyOrder = require("../../models/ShopifyOrder");
const { normPhone } = require("../integration/phone");

const CODE_MIN = 10;
const SIGNED_MIN = 30;
const MAX_TRIES = 5;
const MAX_CODES_HOUR = 3;
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const SLUG_RE = /^[a-z0-9]{6,32}$/;
const newSlug = () => crypto.randomBytes(6).toString("hex");

async function portalOf(slug) {
  if (!SLUG_RE.test(String(slug || ""))) return null;
  const p = await AppPolicy.findOne({ "portal.slug": slug, "portal.enabled": true }).lean();
  if (!p) return null;
  const SW = require("../integration/switches");
  const open = await SW.isOn(p.organization, "newReturns");
  const Organization = require("../../models/Organization");
  const org = await Organization.findById(p.organization, { name: 1, logo: 1 }).lean();
  return { org: p.organization, slug, portal: p.portal, open, name: p.portal.title || org?.name || "Returns" };
}

/* ---------- pages ---------- */
function page(title, body, { brand = "" } = {}) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title>
<style>*{box-sizing:border-box}body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;background:#f6f8fa;color:#1f2328;font-size:15px}main{max-width:560px;margin:0 auto;padding:20px 16px 48px}
.brand{text-align:center;font-weight:700;font-size:18px;margin:6px 0 16px}.c{background:#fff;border:1px solid #d0d7de;border-radius:14px;padding:16px;margin-bottom:12px}h1{font-size:20px;margin:0 0 6px}h2{font-size:16px;margin:0 0 10px}
label{display:block;font-weight:600;margin:12px 0 4px}input[type=text],input[type=tel],input[type=email],select,textarea{width:100%;padding:10px;border:1px solid #d0d7de;border-radius:8px;font:inherit;background:#fff}
.btn{display:block;width:100%;text-align:center;background:#1f6feb;color:#fff;border:0;padding:12px;border-radius:10px;font:inherit;font-weight:600;margin-top:14px;cursor:pointer;text-decoration:none}.btn.sec{background:#fff;color:#1f2328;border:1px solid #d0d7de}
.muted{color:#656d76;font-size:13px}.err{background:#ffebe9;border:1px solid #ff8182;border-radius:10px;padding:10px;margin-bottom:12px}.ok{background:#dafbe1;border:1px solid #4ac26b;border-radius:10px;padding:10px;margin-bottom:12px}
.line{display:flex;gap:10px;align-items:center;padding:10px 0;border-top:1px solid #eaeef2}.line:first-child{border-top:0}.line .t{flex:1}.line select{width:80px}.radios label{display:flex;gap:8px;align-items:center;font-weight:400;margin:6px 0}
.code{letter-spacing:6px;font-size:22px;text-align:center}.req{padding:10px 0;border-top:1px solid #eaeef2}.req:first-child{border-top:0}.pill{display:inline-block;font-size:12px;padding:2px 8px;border-radius:99px;background:#eaeef2}</style></head>
<body><main><p class="brand">${esc(brand)}</p>${body}<p class="muted" style="text-align:center;margin-top:20px">Powered by OrdexaGo</p></main></body></html>`;
}
const errBox = (m) => (m ? `<div class="err" role="alert">${esc(m)}</div>` : "");
const okBox = (m) => (m ? `<div class="ok" role="status">${esc(m)}</div>` : "");

function startPage(p, { error = "", order = "", contact = "" } = {}) {
  const body = !p.open
    ? `<div class="c"><h1>Returns</h1><p>Online return requests aren't open yet. Please message us on WhatsApp or email and we'll help.</p></div>`
    : `${errBox(error)}<form class="c" method="post" action="/r/${esc(p.slug)}/start"><h1>Return or replace an item</h1><p class="muted">Enter your order number and the phone number or email you used for the order. We'll send you a one-time code.</p>
<label for="o">Order number</label><input id="o" type="text" name="order" required maxlength="20" placeholder="#200128" value="${esc(order)}" autocomplete="off">
<label for="ct">Phone number or email</label><input id="ct" type="text" name="contact" required maxlength="120" placeholder="98765 43210 or you@example.com" value="${esc(contact)}" autocomplete="email">
<button class="btn" type="submit">Send Code</button></form>`;
  return page(`Returns — ${p.name}`, body, { brand: p.name });
}
function codePage(p, sid, { error = "" } = {}) {
  return page(
    `Enter code — ${p.name}`,
    `${errBox(error)}<form class="c" method="post" action="/r/${esc(p.slug)}/verify"><h1>Enter your code</h1><p class="muted">If the order number and your phone or email match, we've sent a 6-digit code to the WhatsApp number or email on the order. It works for ${CODE_MIN} minutes.</p>
<input type="hidden" name="sid" value="${esc(sid)}"><label for="cd">Code</label><input id="cd" class="code" type="text" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required autocomplete="one-time-code">
<button class="btn" type="submit">Continue</button></form><a class="btn sec" href="/r/${esc(p.slug)}">Start again</a>`,
    { brand: p.name }
  );
}

const TYPES = { return: "Return for a refund", replacement: "Replace the same item", exchange: "Exchange for another size / colour / product" };
const stageLabel = (r) => require("./engine").STAGES[require("./engine").stageOf(r)]?.label || r.status;

async function orderPage(p, s, { error = "", done = "" } = {}) {
  const R = require("../integration/rules");
  const o = await ShopifyOrder.findById(s.order).lean();
  const policy = await R.policyOf(p.org);
  const el = await R.eligibility(o, policy);
  const reqs = await AppReturn.find({ organization: p.org, order: o._id }).sort({ createdAt: -1 }).lean();
  const reasonLabel = (c) => policy.returns.reasons.find((x) => x.code === c)?.label || c;
  let body = `${errBox(error)}${okBox(done)}<div class="c"><h1>Order ${esc(o.name)}</h1><p class="muted">Signed in for ${SIGNED_MIN} minutes. <a href="/r/${esc(p.slug)}/signout">Sign out</a></p></div>`;
  if (reqs.length)
    body += `<div class="c"><h2>Your requests</h2>${reqs
      .map((r) => {
        const st = require("./engine").stageOf(r);
        const cancel = ["requested", "accepted"].includes(st) && ["requested", "approved"].includes(r.status);
        return `<div class="req"><b>${esc(r.number)}</b> · ${esc(TYPES[r.type]?.split(" ")[0] || r.type)} · <span class="pill">${esc(stageLabel(r))}</span><div class="muted">${(r.items || []).map((i) => `${esc(i.title || i.sku)} × ${i.quantity}`).join(", ")} — ${esc(reasonLabel(r.reason))}</div>${
          cancel ? `<form method="post" action="/r/${esc(p.slug)}/cancel/${esc(r._id)}"><button class="btn sec" type="submit">Cancel This Request</button></form>` : ""
        }</div>`;
      })
      .join("")}</div>`;
  if (!el.eligible) {
    body += `<div class="c"><p>${esc(el.reason || "Nothing on this order can be requested now.")}</p></div>`;
    return page(`Order ${o.name} — ${p.name}`, body, { brand: p.name });
  }
  const lines = el.lines.filter((l) => l.available_quantity > 0 && l.allowed_reasons.length);
  const types = [...new Set(lines.flatMap((l) => l.allowed_types))];
  const reasons = policy.returns.reasons.filter((x) => lines.some((l) => l.allowed_reasons.includes(x.code)));
  const mr = R.mediaRules(policy.returns);
  const notes = el.lines.filter((l) => !(l.available_quantity > 0 && l.allowed_reasons.length) && l.note).map((l) => `${esc(l.title || l.sku)}: ${esc(l.note)}`);
  body += `<form class="c" method="post" action="/r/${esc(p.slug)}/request" enctype="multipart/form-data"><h2>New request</h2>
<label>Items</label>${lines
    .map(
      (l) =>
        `<div class="line"><div class="t">${esc(l.title || l.sku)}<div class="muted">${esc(l.sku || "")}${l.deadline ? ` · request by ${esc(new Date(l.deadline).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" }))}` : ""}${l.note ? ` · ${esc(l.note)}` : ""}</div></div><select name="qty_${esc(l.line_id)}" aria-label="Quantity of ${esc(l.title || l.sku)}">${Array.from({ length: l.available_quantity + 1 }, (_, n) => `<option value="${n}">${n}</option>`).join("")}</select></div>`
    )
    .join("")}${notes.length ? `<p class="muted">${notes.join("<br>")}</p>` : ""}
<label>What would you like?</label><div class="radios">${types.map((t, i) => `<label><input type="radio" name="type" value="${t}" ${i === 0 ? "checked" : ""} required> ${esc(TYPES[t] || t)}</label>`).join("")}</div>
<label for="rs">Reason</label><select id="rs" name="reason" required><option value="">Choose…</option>${reasons.map((x) => `<option value="${esc(x.code)}">${esc(x.label)}</option>`).join("")}</select>
<label for="ex">For an exchange: what you'd like instead</label><input id="ex" type="text" name="exchange_for" maxlength="300" placeholder="Size L, walnut colour…">
<label for="nt">Anything to tell us</label><textarea id="nt" name="note" rows="3" maxlength="1000"></textarea>
${mr.photos_allowed || mr.video_allowed ? `<label for="ph">${mr.min_photos ? `Photos (at least ${mr.min_photos})` : "Photos (optional)"}${mr.video_allowed ? " or a video" : ""}</label><input id="ph" type="file" name="media" multiple accept="${mr.photos_allowed ? "image/jpeg,image/png,image/webp,image/heic" : ""}${mr.video_allowed ? ",video/mp4,video/quicktime" : ""}"><p class="muted">Up to ${policy.uploads.maxFilesPerRequest} files, photos up to ${policy.uploads.imageMaxMb} MB each.</p>` : ""}
${policy.returns.policyText ? `<details><summary class="muted">Return policy</summary><p class="muted" style="white-space:pre-wrap">${esc(policy.returns.policyText)}</p></details>` : ""}
<button class="btn" type="submit">Send Request</button></form>`;
  return page(`Order ${o.name} — ${p.name}`, body, { brand: p.name });
}

/* ---------- sign-in ---------- */
function findOrderQuery(ref) {
  const r = String(ref || "").trim().replace(/^#/, "");
  return /^\d{1,9}$/.test(r) ? { name: `#${r}` } : null;
}
const emailOf = (o) => String(o.email || o.customer?.email || "").trim().toLowerCase();

async function sendCode(p, o, code, viaPref) {
  const integ = require("../marketing/integration");
  if (viaPref !== "email" && p.portal.waTemplate && o.phoneNorm) {
    const i = await integ.integrationOf(p.org).catch(() => null);
    if (i && integ.canWhatsApp(i)) {
      const wa = require("../marketing/whatsapp");
      try {
        await wa.sendTemplate(i, `91${String(o.phoneNorm).slice(-10)}`, { name: p.portal.waTemplate, language: p.portal.waLanguage || "en", body: [code], urlButton: code });
        return "whatsapp";
      } catch (e) {
        console.error(`[return portal] WhatsApp code: ${e.message} — trying email`); // e.g. template not approved yet
      }
    }
  }
  const to = emailOf(o);
  if (p.portal.emailCodes !== false && to) {
    const Organization = require("../../models/Organization");
    const org = await Organization.findById(p.org);
    await require("../mailer").sendOrgMail(org, { to, subject: `${code} is your code for order ${o.name}`, text: `Your code to request a return or replacement for order ${o.name} is ${code}.\nIt works for ${CODE_MIN} minutes. If you didn't ask for it, ignore this email.` });
    return "email";
  }
  return "";
}

// Always answers with a session id, whether or not the details matched.
async function start(p, { order, contact }, ip, now = new Date()) {
  const q = findOrderQuery(order);
  const c = String(contact || "").trim();
  let o = null;
  let viaPref = "";
  if (q && c) {
    const cand = await ShopifyOrder.findOne({ organization: p.org, ...q, channel: { $nin: ["amazon", "flipkart"] } }).lean();
    if (cand) {
      if (c.includes("@")) {
        if (emailOf(cand) && emailOf(cand) === c.toLowerCase()) {
          o = cand;
          viaPref = "email";
        }
      } else {
        const n = normPhone(c);
        if (n && cand.phoneNorm && n === cand.phoneNorm) o = cand;
      }
    }
  }
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
  const s = new ReturnPortalSession({ organization: p.org, order: o?._id, codeHash: o ? sha(`${o._id}:${code}`) : "", expiresAt: new Date(now.getTime() + CODE_MIN * 60000), ip });
  if (o) {
    const recent = await ReturnPortalSession.countDocuments({ organization: p.org, order: o._id, createdAt: { $gte: new Date(now.getTime() - 3600000) } });
    if (recent >= MAX_CODES_HOUR) s.codeHash = ""; // too many codes: nothing sent, same answer
    else s.via = await sendCode(p, o, code, viaPref).catch((e) => (console.error(`[return portal] code: ${e.message}`), ""));
  }
  await s.save();
  return String(s._id);
}

// Checks the code; on success returns the browser token (stored as a hash).
async function verify(p, { sid, code }, now = new Date()) {
  const mongoose = require("mongoose");
  if (!mongoose.isValidObjectId(sid) || !/^\d{6}$/.test(String(code || ""))) return { error: "Enter the 6-digit code" };
  const s = await ReturnPortalSession.findOneAndUpdate({ _id: sid, organization: p.org, verifiedAt: { $exists: false }, attempts: { $lt: MAX_TRIES } }, { $inc: { attempts: 1 } }, { returnDocument: "after" });
  if (!s) return { error: "Too many tries or this code was already used — start again", restart: true };
  if (now > s.expiresAt) return { error: "The code has expired — start again", restart: true };
  if (!s.order || !s.codeHash || sha(`${s.order}:${code}`) !== s.codeHash) return { error: s.attempts >= MAX_TRIES ? "Too many tries — start again" : "That code isn't right", restart: s.attempts >= MAX_TRIES };
  const token = crypto.randomBytes(24).toString("base64url");
  const u = await ReturnPortalSession.updateOne({ _id: s._id, verifiedAt: { $exists: false } }, { $set: { verifiedAt: now, tokenHash: sha(token), until: new Date(now.getTime() + SIGNED_MIN * 60000) } });
  if (!u.modifiedCount) return { error: "This code was already used — start again", restart: true };
  return { token };
}

const cookieName = "ox_rp";
function tokenOf(req) {
  const m = new RegExp(`(?:^|;\\s*)${cookieName}=([A-Za-z0-9_-]{20,64})`).exec(String(req.headers.cookie || ""));
  return m ? m[1] : "";
}
async function sessionOf(p, req, now = new Date()) {
  const t = tokenOf(req);
  if (!t) return null;
  const s = await ReturnPortalSession.findOne({ organization: p.org, tokenHash: sha(t) }).lean();
  if (!s || !s.until || now > s.until || !s.order) return null;
  return s;
}
const setCookie = (res, p, token, maxAge) => res.set("Set-Cookie", `${cookieName}=${token}; Path=/r/${p.slug}; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`);

/* ---------- a request (multipart form with photos) ---------- */
function readForm(req, p, policy) {
  const M = require("../integration/media");
  return new Promise((resolve, reject) => {
    const fields = {};
    const media = [];
    const jobs = [];
    let failed = null;
    let bb;
    try {
      bb = Busboy({ headers: req.headers, limits: { fields: 120, fieldSize: 4000, files: policy.uploads.maxFilesPerRequest, fileSize: M.limits(policy).any } });
    } catch (e) {
      return reject(Object.assign(new Error("Send the form again"), { status: 400 }));
    }
    bb.on("field", (k, v) => {
      if (Object.keys(fields).length < 120) fields[k] = v;
    });
    bb.on("file", (name, file, info) => {
      if (name !== "media" || !info.filename) return file.resume();
      jobs.push(
        M.saveFrom(p.org, null, file, policy, { contentType: info.mimeType })
          .then((f) => {
            if (file.truncated) throw Object.assign(new Error(`${info.filename} is too large`), { status: 413 });
            media.push({ ...f, name: String(info.filename).slice(0, 120) });
          })
          .catch((e) => {
            failed = failed || e;
            file.resume();
          })
      );
    });
    bb.on("filesLimit", () => (failed = failed || Object.assign(new Error(`Up to ${policy.uploads.maxFilesPerRequest} files`), { status: 400 })));
    bb.on("error", reject);
    bb.on("close", () => Promise.all(jobs).then(() => resolve({ fields, media, failed })));
    req.pipe(bb);
  });
}

async function submit(p, s, req) {
  const R = require("../integration/rules");
  const RS = require("./service");
  const M = require("../integration/media");
  const policy = await R.policyOf(p.org);
  const { fields, media, failed } = await readForm(req, p, policy);
  if (failed) return { error: failed.message || "A file couldn't be saved" };
  const o = await ShopifyOrder.findById(s.order).lean();
  const items = Object.entries(fields)
    .filter(([k, v]) => k.startsWith("qty_") && Number(v) > 0)
    .map(([k, v]) => ({ line_id: k.slice(4), quantity: Math.min(999, Math.floor(Number(v))) }));
  if (!items.length) return { error: "Choose how many of which item" };
  const type = String(fields.type || "");
  const reason = String(fields.reason || "").slice(0, 40);
  const note = String(fields.note || "").trim().slice(0, 1000);
  const exchangeFor = String(fields.exchange_for || "").trim().slice(0, 300);
  if (!["return", "replacement", "exchange"].includes(type)) return { error: "Choose what you'd like" };
  try {
    await RS.validate(o, policy, { type, reason, items, exchangeFor });
  } catch (e) {
    return { error: e.message };
  }
  const mr = R.mediaRules(policy.returns);
  if (!mr.video_allowed && media.some((m) => m.kind === "video")) return { error: "Videos aren't accepted — send photos" };
  if (!mr.photos_allowed && media.some((m) => m.kind === "image")) return { error: "Photos aren't accepted — send a video" };
  if (mr.video_required && !media.some((m) => m.kind === "video")) return { error: "An unedited unboxing video is required" };
  if (media.filter((m) => m.kind === "image").length < mr.min_photos) return { error: mr.min_photos > 1 ? `Add at least ${mr.min_photos} photos` : "Add at least one photo of the item" };
  let r;
  try {
    r = await RS.create({ org: p.org, order: o, policy, source: "portal", by: "website return portal", type, reason, items, note, exchangeFor, media });
  } catch (e) {
    return { error: e.message };
  }
  await M.markAttached(media.map((m) => m.id));
  await require("../integration/events").returnEvent(r, "return.requested").catch(() => {});
  return { done: `Request ${r.number} sent. We'll update you on WhatsApp or email.` };
}

async function cancel(p, s, id) {
  const mongoose = require("mongoose");
  if (!mongoose.isValidObjectId(id)) return { error: "Request not found" };
  const r = await AppReturn.findOne({ _id: id, organization: p.org, order: s.order });
  if (!r) return { error: "Request not found" };
  const E = require("./engine");
  if (!["requested", "approved"].includes(r.status) || !["requested", "accepted"].includes(E.stageOf(r))) return { error: `${r.number} can't be cancelled now` };
  await require("./service").move(r, "cancelled", { by: "website return portal", note: "cancelled by the customer" });
  return { done: `${r.number} cancelled` };
}

module.exports = { newSlug, portalOf, startPage, codePage, orderPage, start, verify, sessionOf, setCookie, submit, cancel, page, SLUG_RE, sha, CODE_MIN, MAX_TRIES, MAX_CODES_HOUR };
