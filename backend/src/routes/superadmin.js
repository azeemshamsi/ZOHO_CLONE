// OrdexaGo's own operator (User.superadmin): subscribers (businesses using OrdexaGo), their plans and validity.
// Mounted at /api/superadmin behind auth; every route needs a superadmin.
const router = require("express").Router();
const crypto = require("crypto");
const Joi = require("joi");
const env = require("../config/env");
const Plan = require("../models/Plan");
const Subscriber = require("../models/Subscriber");
const Organization = require("../models/Organization");
const User = require("../models/User");
const Membership = require("../models/Membership");
const { ah, validate, HttpError } = require("../utils/http");
const { stateOf, usageOf, clearCache } = require("../utils/subscription");

router.use((req, res, next) => (req.user?.superadmin ? next() : res.status(403).send({ message: "Only the OrdexaGo superadmin can do this" })));

/* ---------------- Backups ---------------- */
router.get(
  "/backup",
  ah(async (req, res) => res.send(await require("../utils/backup").status()))
);
router.post(
  "/backup/run",
  ah(async (req, res) => {
    const b = require("../utils/backup");
    if (!b.config().configured) throw new HttpError(400, "Backups aren't configured on the server yet");
    b.runBackup().catch(() => {});
    res.send({ started: true });
  })
);

/* ---------- Backups: Google Drive copy, download, Excel books, check & restore a company ---------- */
const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
router.get(
  "/backup/drive",
  ah(async (req, res) => res.send(await require("../utils/backupDrive").status()))
);
router.put(
  "/backup/drive/client",
  ah(async (req, res) => {
    const d = validate(Joi.object({ clientId: Joi.string().allow("").max(300), clientSecret: Joi.string().allow("").max(300) }), req.body);
    await require("../utils/backupDrive").setClient(d);
    res.send(await require("../utils/backupDrive").status());
  })
);
router.get(
  "/backup/drive/auth-url",
  ah(async (req, res) => {
    try {
      res.send({ url: await require("../utils/backupDrive").authUrl(String(req.user._id)) });
    } catch (e) {
      throw new HttpError(400, e.message);
    }
  })
);
router.delete(
  "/backup/drive",
  ah(async (req, res) => {
    await require("../utils/backupDrive").disconnect();
    res.send({ ok: true });
  })
);
router.get(
  "/backup/list",
  ah(async (req, res) => res.send(await require("../utils/backup").listBackups()))
);
// One backup as a single file (still encrypted) for a laptop.
router.get(
  "/backup/download/:folder",
  ah(async (req, res) => {
    if (!/^\d{4}-\d{2}-\d{2}T\d{4}$/.test(req.params.folder)) throw new HttpError(400, "Unknown backup");
    const buf = await require("../utils/backup").bundleOf(req.params.folder);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Disposition", `attachment; filename="OrdexaGo-backup-${req.params.folder}.oxbk"`);
    res.send(buf);
  })
);
// The company's books in Excel, made now.
router.get(
  "/backup/excel",
  ah(async (req, res) => {
    const org = String(req.query.org || req.org);
    if (!(await Membership.exists({ user: req.user._id, organization: org }))) throw new HttpError(403, "Not one of your companies");
    const w = await require("../utils/backupReports").workbook(org);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="${encodeURIComponent(`${w.name} - books ${new Date().toISOString().slice(0, 10)}.xlsx`)}"`);
    res.send(w.buffer);
  })
);
// Check a backup: from the server's list (?folder=) or a file uploaded from a laptop (kept for 2 hours to restore).
const uploads = new Map(); // id → { file, at }
const tmpOf = (id) => path.join(os.tmpdir(), `ordexago-restore-${id}.oxbk`);
const sweep = () => {
  for (const [id, u] of uploads)
    if (Date.now() - u.at > 2 * 3600000) {
      fs.rm(u.file, () => {});
      uploads.delete(id);
    }
};
router.post(
  "/backup/check",
  express.raw({ type: "application/octet-stream", limit: "100mb" }),
  ah(async (req, res) => {
    sweep();
    let buf;
    let id;
    if (req.query.folder) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{4}$/.test(String(req.query.folder))) throw new HttpError(400, "Unknown backup");
      buf = await require("../utils/backup").bundleOf(String(req.query.folder));
    } else {
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new HttpError(400, "Choose the backup file (.oxbk)");
      buf = req.body;
    }
    let sum;
    try {
      sum = require("../utils/backupRestore").summary(buf);
    } catch (e) {
      throw new HttpError(400, e.message);
    }
    id = crypto.randomBytes(12).toString("hex");
    fs.writeFileSync(tmpOf(id), buf);
    uploads.set(id, { file: tmpOf(id), at: Date.now() });
    res.send({ ...sum, upload: id });
  })
);
// Restore ONE company from a checked backup. Superadmin's password + the company's name typed to confirm.
const restoreJobs = new Map();
router.post(
  "/backup/restore",
  ah(async (req, res) => {
    const d = validate(Joi.object({ upload: Joi.string().hex().length(24).required(), org: Joi.string().hex().length(24).required(), confirm: Joi.string().required(), password: Joi.string().required() }), req.body);
    const bcrypt = require("bcryptjs");
    const me = await User.findById(req.user._id);
    if (!me?.password || !(await bcrypt.compare(d.password, me.password))) throw new HttpError(400, "Wrong password");
    const u = uploads.get(d.upload);
    if (!u || !fs.existsSync(u.file)) throw new HttpError(400, "Check the backup again — the checked file has expired");
    const buf = fs.readFileSync(u.file);
    const sum = require("../utils/backupRestore").summary(buf);
    const co = sum.companies.find((c) => c._id === d.org);
    if (!co) throw new HttpError(400, "That company isn't in this backup");
    if (d.confirm.trim().toLowerCase() !== String(co.name).trim().toLowerCase()) throw new HttpError(400, `Type the company name exactly: ${co.name}`);
    for (const [, j] of restoreJobs) if (j.status === "running") throw new HttpError(409, "A restore is already running");
    const id = crypto.randomBytes(8).toString("hex");
    const job = { status: "running", step: "Starting", at: Date.now() };
    restoreJobs.set(id, job);
    await require("../utils/audit").log(req, "backup_restore_started", { target: co.name, meta: { backup: sum.folder } }).catch(() => {});
    setImmediate(async () => {
      try {
        job.result = await require("../utils/backupRestore").restoreCompany(buf, d.org, { onStep: (s) => (job.step = s) });
        job.status = "done";
        job.step = "Restored — OrdexaGo restarts in a few seconds";
        console.log(`[restore] ${co.name} restored from ${sum.folder}: ${job.result.records} records`);
        await require("../utils/audit").log(req, "backup_restored", { target: co.name, meta: { backup: sum.folder, records: job.result.records } }).catch(() => {});
        fs.rm(u.file, () => {});
        uploads.delete(d.upload);
        // Restart so nothing cached from before the restore is used.
        setTimeout(() => process.exit(0), 4000);
      } catch (e) {
        job.status = "failed";
        job.error = e.message;
        console.error(`[restore] failed: ${e.message}`);
      }
    });
    res.status(202).send({ job: id });
  })
);
router.get(
  "/backup/restore/:id",
  ah(async (req, res) => {
    const j = restoreJobs.get(req.params.id);
    if (!j) throw new HttpError(404, "OrdexaGo has restarted — the restore finished. Reload the page.");
    res.send({ status: j.status, step: j.step, error: j.error || "", result: j.result || null });
  })
);

const limit = Joi.number().integer().min(0).allow(null, "");
const nil = (v) => (v === "" || v === undefined ? null : v);

/* ---------------- Plans ---------------- */
const planJoi = Joi.object({
  name: Joi.string().trim().min(1).max(80).required().label("Plan name"),
  description: Joi.string().allow("").max(500),
  price: Joi.number().min(0),
  period: Joi.string().valid("monthly", "quarterly", "half_yearly", "yearly"),
  maxCompanies: limit,
  maxUsers: limit,
  maxShopifyStores: limit,
  active: Joi.boolean(),
});
const planData = (d) => ({ ...d, maxCompanies: nil(d.maxCompanies), maxUsers: nil(d.maxUsers), maxShopifyStores: nil(d.maxShopifyStores) });

router.get(
  "/plans",
  ah(async (req, res) => {
    const plans = await Plan.find({}).sort({ price: 1, name: 1 }).lean();
    const subs = await Subscriber.find({}, { plan: 1 }).lean();
    res.send(plans.map((p) => ({ ...p, subscribers: subs.filter((s) => String(s.plan) === String(p._id)).length })));
  })
);
router.post(
  "/plans",
  ah(async (req, res) => {
    res.status(201).send(await Plan.create(planData(validate(planJoi, req.body))));
  })
);
router.put(
  "/plans/:id",
  ah(async (req, res) => {
    const p = await Plan.findByIdAndUpdate(req.params.id, planData(validate(planJoi, req.body)), { returnDocument: "after" });
    if (!p) throw new HttpError(404, "Plan not found");
    clearCache();
    res.send(p);
  })
);
router.delete(
  "/plans/:id",
  ah(async (req, res) => {
    if (await Subscriber.exists({ plan: req.params.id })) throw new HttpError(400, "Subscribers are on this plan. Move them to another plan first, or mark it inactive.");
    await Plan.deleteOne({ _id: req.params.id });
    res.send({ ok: true });
  })
);

/* ---------------- Subscribers ---------------- */
async function summary(s) {
  const u = await usageOf(s._id);
  const st = stateOf(s);
  const { orgIds, userIds, ...usage } = u;
  return { ...s, plan: s.plan || null, usage, state: st.state, daysLeft: st.daysLeft, graceLeft: st.graceLeft, payments: undefined, paid: (s.payments || []).reduce((t, p) => t + (p.amount || 0), 0), lastPayment: (s.payments || []).slice(-1)[0] || null };
}

router.get(
  "/subscribers",
  ah(async (req, res) => {
    const subs = await Subscriber.find({}).populate("plan").sort({ owner: -1, name: 1 }).lean();
    const out = [];
    for (const s of subs) out.push(await summary(s));
    res.send(out);
  })
);

router.get(
  "/subscribers/:id",
  ah(async (req, res) => {
    const s = await Subscriber.findById(req.params.id).populate("plan").lean();
    if (!s) throw new HttpError(404, "Subscriber not found");
    const orgs = await Organization.find({ subscriber: s._id }, { name: 1, gstin: 1, state: 1, createdAt: 1 }).lean();
    const ms = orgs.length ? await Membership.find({ organization: { $in: orgs.map((o) => o._id) } }).populate("user", "name email status lastLogin").lean() : [];
    const users = new Map();
    for (const m of ms) {
      if (!m.user) continue;
      const k = String(m.user._id);
      const u = users.get(k) || { _id: m.user._id, name: m.user.name, email: m.user.email, status: m.user.status, lastLogin: m.user.lastLogin, companies: [] };
      u.companies.push({ name: orgs.find((o) => String(o._id) === String(m.organization))?.name || "", role: m.role, status: m.status });
      users.set(k, u);
    }
    res.send({ ...(await summary(s)), payments: s.payments || [], companies: orgs, users: [...users.values()] });
  })
);

const subJoi = {
  name: Joi.string().trim().min(2).max(150).label("Business name"),
  contactName: Joi.string().allow("").max(100),
  email: Joi.string().email().label("Email"),
  phone: Joi.string().allow("").max(20),
  plan: Joi.string().allow("", null),
  validTill: Joi.date().allow(null, ""),
  graceDays: Joi.number().integer().min(0).max(365),
  notes: Joi.string().allow("").max(2000),
};

// Invite link for a user who hasn't set a password yet (14 days), emailed from the server's email account.
async function inviteAdmin(req, user, sub, orgName) {
  const rawInvite = crypto.randomBytes(24).toString("hex");
  user.inviteToken = crypto.createHash("sha256").update(rawInvite).digest("hex"); // only the hash is stored
  user.inviteExpires = new Date(Date.now() + 14 * 86400000);
  await user.save();
  // Links always point at OrdexaGo's own address, never at a header the request sent.
  const base = env.APP_URL.startsWith("https://") ? env.APP_URL : req.get("origin") || env.APP_URL;
  const link = `${base.replace(/\/+$/, "")}/invite/${user._id}/${rawInvite}`;
  let emailed = false;
  try {
    await require("../utils/sendEmail")(
      user.email,
      "Your OrdexaGo account is ready",
      `Hi ${user.name},\n\nYour OrdexaGo account for ${sub.name} is ready${orgName ? ` (company: ${orgName})` : ""}.\n\nSet your password and log in: ${link}\n\nThe link works for 14 days. After that, log in at ${base}/login.\n\nOrdexaGo`
    );
    emailed = true;
  } catch (e) {
    console.error(`[superadmin invite] email failed: ${e.message}`);
  }
  return { link, emailed };
}

router.post(
  "/subscribers",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        ...subJoi,
        name: subJoi.name.required(),
        email: subJoi.email.required(),
        contactName: Joi.string().trim().min(2).max(100).required().label("Contact person"),
        companyName: Joi.string().trim().min(2).max(150).required().label("Company name"),
        state: Joi.string().required().label("State"),
        gstin: Joi.string().allow("").uppercase().pattern(/^$|^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/).message("GSTIN doesn't look right"),
      }),
      req.body
    );
    const email = d.email.toLowerCase();
    if (await User.exists({ email })) throw new HttpError(409, "Someone already has an OrdexaGo login with this email");
    if (d.plan && !(await Plan.exists({ _id: d.plan }))) throw new HttpError(400, "Choose a valid plan");
    const sub = await Subscriber.create({ name: d.name, contactName: d.contactName, email, phone: d.phone || "", plan: d.plan || undefined, validTill: d.validTill || undefined, graceDays: d.graceDays ?? 7, notes: d.notes || "", createdBy: req.user._id });
    const org = await Organization.create({ name: d.companyName, state: d.state, gstin: d.gstin || "", email, phone: d.phone || "", address: { state: d.state }, subscriber: sub._id });
    const user = new User({ name: d.contactName, email, role: "admin", organization: org._id, status: "invited", invitedBy: req.user._id, verified: true });
    const inv = await inviteAdmin(req, user, sub, org.name);
    await Membership.create({ user: user._id, organization: org._id, role: "admin", status: "invited", invitedBy: req.user._id });
    res.status(201).send({ subscriber: sub, ...inv });
  })
);

router.put(
  "/subscribers/:id",
  ah(async (req, res) => {
    const d = validate(Joi.object({ ...subJoi, status: Joi.string().valid("active", "suspended") }), req.body);
    const s = await Subscriber.findById(req.params.id);
    if (!s) throw new HttpError(404, "Subscriber not found");
    if (s.owner && d.status === "suspended") throw new HttpError(400, "Your own account can't be suspended");
    if (d.plan && !(await Plan.exists({ _id: d.plan }))) throw new HttpError(400, "Choose a valid plan");
    for (const k of ["name", "contactName", "phone", "graceDays", "notes", "status"]) if (d[k] !== undefined) s[k] = d[k];
    if (d.email) s.email = d.email.toLowerCase();
    if (d.plan !== undefined) s.plan = d.plan || undefined;
    if (d.validTill !== undefined) s.validTill = d.validTill || undefined;
    await s.save();
    clearCache();
    res.send(s);
  })
);

// Payment received outside the app: record it and set the new validity.
router.post(
  "/subscribers/:id/payments",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        date: Joi.date().required().label("Payment date"),
        amount: Joi.number().min(0).required().label("Amount"),
        reference: Joi.string().allow("").max(100),
        note: Joi.string().allow("").max(500),
        validTill: Joi.date().required().label("Valid till"),
      }),
      req.body
    );
    const s = await Subscriber.findById(req.params.id);
    if (!s) throw new HttpError(404, "Subscriber not found");
    s.payments.push({ ...d, validFrom: s.validTill, recordedBy: req.user._id });
    s.validTill = d.validTill;
    if (s.status === "suspended") s.status = "active";
    await s.save();
    clearCache();
    res.status(201).send(s);
  })
);

router.delete(
  "/subscribers/:id/payments/:pid",
  ah(async (req, res) => {
    const s = await Subscriber.findById(req.params.id);
    if (!s) throw new HttpError(404, "Subscriber not found");
    s.payments = s.payments.filter((p) => String(p._id) !== req.params.pid);
    await s.save();
    res.send(s);
  })
);

// Send the set-password link again to the subscriber's users who haven't joined yet.
router.post(
  "/subscribers/:id/resend-invite",
  ah(async (req, res) => {
    const s = await Subscriber.findById(req.params.id);
    if (!s) throw new HttpError(404, "Subscriber not found");
    const orgs = await Organization.find({ subscriber: s._id }, { name: 1 }).lean();
    const ms = orgs.length ? await Membership.find({ organization: { $in: orgs.map((o) => o._id) }, role: "admin" }).lean() : [];
    const users = await User.find({ _id: { $in: ms.map((m) => m.user) } });
    const pending = users.filter((u) => u.status === "invited");
    if (!pending.length) throw new HttpError(400, "Everyone has already set a password. They can use “Forgot password” on the login page.");
    const out = [];
    for (const u of pending) out.push({ email: u.email, ...(await inviteAdmin(req, u, s, orgs.find((o) => String(o._id) === String(u.organization))?.name)) });
    res.send({ invites: out });
  })
);

module.exports = router;
