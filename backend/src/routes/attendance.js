/**
 * Attendance & Salary. Mounted at /api/attendance (permission "attendance").
 * Machines (biometric devices added by Cloud ID), staff, daily attendance, the month sheet, salary and payslips.
 */
const router = require("express").Router();
const Joi = require("joi");
const mongoose = require("mongoose");
const { ah, validate, HttpError, round2 } = require("../utils/http");
const { BioDevice, BioSeen, BioPunch, Employee, AttendanceEdit, SalaryAdjustment, AttendanceSetting } = require("../models/Attendance");
const C = require("../utils/attendance/calc");
const fk = require("../utils/attendance/fkweb");

const MONTH = /^\d{4}-\d{2}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const oid = (id) => (mongoose.isValidObjectId(id) ? id : null);
const monthOf = (q) => (MONTH.test(q || "") ? q : C.todayIST().slice(0, 7));
const audit = (req, action, meta) => require("../utils/audit").log(req, action, { meta }).catch(() => {});

async function devicesOf(org) {
  const list = await BioDevice.find({ organization: org }).lean();
  return list;
}
async function holidaysOf(org) {
  const s = await AttendanceSetting.findOne({ organization: org }).lean();
  return new Map((s?.holidays || []).map((h) => [h.date, h.name || "Holiday"]));
}
// Punches between two IST dates for the company's machines, grouped by "devId|userId".
async function punchesOf(org, from, to) {
  const devs = (await devicesOf(org)).map((d) => d.devId);
  if (!devs.length) return new Map();
  const start = new Date(`${from}T00:00:00+05:30`);
  const end = new Date(`${to}T23:59:59.999+05:30`);
  const out = new Map();
  for (const devId of devs) {
    const rows = await BioPunch.find({ devId, time: { $gte: start, $lte: end } }, { devId: 1, userId: 1, time: 1 }).lean();
    for (const p of rows) {
      const k = `${p.devId}|${p.userId}`;
      if (!out.has(k)) out.set(k, []);
      out.get(k).push(p);
    }
  }
  return out;
}
const punchesFor = (map, emp) => {
  if (!emp.deviceUserId) return [];
  const id = fk.normUser(emp.deviceUserId);
  const out = [];
  for (const [k, list] of map) {
    const [dev, user] = k.split("|");
    if (user === id && (!emp.devId || emp.devId === dev)) out.push(...list);
  }
  return out;
};

/* ---------- machines ---------- */
let publicIp = { at: 0, ip: "" };
async function serverIp() {
  if (publicIp.ip && Date.now() - publicIp.at < 3600000) return publicIp.ip;
  try {
    const host = new URL(process.env.APP_URL || "https://ordexago.com").hostname;
    const r = await require("dns").promises.lookup(host, { family: 4 });
    publicIp = { at: Date.now(), ip: r.address };
  } catch {
    /* shown blank */
  }
  return publicIp.ip;
}

router.get(
  "/devices",
  ah(async (req, res) => {
    const devs = await devicesOf(req.org);
    const seen = await BioSeen.find({ _id: { $in: devs.map((d) => d.devId).concat(["-"]) } }).lean();
    const byId = new Map(seen.map((s) => [s._id, s]));
    // Machines that have talked to OrdexaGo in the last 2 days but aren't added to any company yet.
    const recent = await BioSeen.find({ lastSeen: { $gte: new Date(Date.now() - 2 * 86400000) } }, { _id: 1, lastSeen: 1, model: 1 }).lean();
    const added = new Set((await BioDevice.find({}, { devId: 1 }).lean()).map((d) => d.devId));
    res.send({
      serverIp: await serverIp(),
      devices: devs.map((d) => {
        const s = byId.get(d.devId) || {};
        return { _id: d._id, devId: d.devId, name: d.name, lastSeen: s.lastSeen || null, lastPunch: s.lastPunch || null, firmware: s.firmware || "", model: s.model || "", users: s.users || [], lastPull: s.lastPull || null, waiting: fk.pending(d.devId), online: !!(s.lastSeen && Date.now() - new Date(s.lastSeen) < 15 * 60000) };
      }),
      waiting: recent.filter((s) => !added.has(s._id)).map((s) => ({ devId: s._id, lastSeen: s.lastSeen, model: s.model || "" })),
    });
  })
);
router.post(
  "/devices",
  ah(async (req, res) => {
    const d = validate(Joi.object({ devId: Joi.string().trim().uppercase().pattern(/^[A-Z0-9_-]{4,40}$/).required(), name: Joi.string().allow("").max(80).default("") }), req.body);
    if (await BioDevice.exists({ organization: req.org, devId: d.devId })) throw new HttpError(400, "This machine is already added");
    const doc = await BioDevice.create({ organization: req.org, ...d });
    audit(req, "biometric_device_added", { devId: d.devId });
    // First time: fetch its staff list and this year's punches.
    try {
      fk.queue(d.devId, "GET_USER_ID_LIST", null, "users");
      fk.queue(d.devId, "GET_LOG_DATA", { begin_time: `${C.todayIST().slice(0, 4) - 1}0401000000`, end_time: fk.istStamp() }, "logs");
    } catch {
      /* the buttons can ask again */
    }
    res.status(201).send(doc);
  })
);
router.put(
  "/devices/:id",
  ah(async (req, res) => {
    const d = validate(Joi.object({ name: Joi.string().allow("").max(80).required() }), req.body);
    const doc = await BioDevice.findOneAndUpdate({ _id: oid(req.params.id), organization: req.org }, { $set: d }, { returnDocument: "after" });
    if (!doc) throw new HttpError(404, "Machine not found");
    res.send(doc);
  })
);
router.delete(
  "/devices/:id",
  ah(async (req, res) => {
    const doc = await BioDevice.findOneAndDelete({ _id: oid(req.params.id), organization: req.org });
    if (!doc) throw new HttpError(404, "Machine not found");
    audit(req, "biometric_device_removed", { devId: doc.devId });
    res.send({ ok: true });
  })
);
// Ask the machine for its punches (from a date) or its staff list; it does it on its next check-in (a few seconds).
router.post(
  "/devices/:id/fetch",
  ah(async (req, res) => {
    const d = validate(Joi.object({ what: Joi.string().valid("logs", "users", "time").required(), from: Joi.string().pattern(DATE).allow(""), to: Joi.string().pattern(DATE).allow("") }), req.body);
    const dev = await BioDevice.findOne({ _id: oid(req.params.id), organization: req.org }).lean();
    if (!dev) throw new HttpError(404, "Machine not found");
    if (d.what === "logs") {
      const from = (d.from || `${C.todayIST().slice(0, 7)}-01`).replace(/-/g, "");
      const to = d.to ? `${d.to.replace(/-/g, "")}235959` : fk.istStamp();
      fk.queue(dev.devId, "GET_LOG_DATA", { begin_time: `${from}000000`, end_time: to }, "logs");
    } else if (d.what === "users") fk.queue(dev.devId, "GET_USER_ID_LIST", null, "users");
    else fk.queue(dev.devId, "SET_TIME", { time: fk.istStamp() }, "time");
    res.send({ ok: true, waiting: fk.pending(dev.devId) });
  })
);

/* ---------- staff ---------- */
const empSchema = Joi.object({
  name: Joi.string().trim().max(100).required(),
  deviceUserId: Joi.string().trim().allow("").max(20).default(""),
  devId: Joi.string().allow("").max(40).default(""),
  category: Joi.string().allow("").max(40).default(""),
  payType: Joi.string().valid("hourly", "monthly").required(),
  rate: Joi.number().min(0).max(1e8).required(),
  dailyHours: Joi.number().min(1).max(24).required(),
  weeklyOffPaid: Joi.boolean().default(true),
  weeklyOff: Joi.number().integer().min(0).max(6).default(0),
  paidLeaves: Joi.number().min(0).max(31).default(0),
  breakMinutes: Joi.number().integer().min(0).max(240).default(0),
  deductGaps: Joi.boolean().allow(null).default(null),
  phone: Joi.string().allow("").max(20).default(""),
  joinDate: Joi.string().pattern(DATE).allow("").default(""),
  leftDate: Joi.string().pattern(DATE).allow("").default(""),
  active: Joi.boolean().default(true),
  notes: Joi.string().allow("").max(500).default(""),
});
router.get(
  "/employees",
  ah(async (req, res) => res.send(await Employee.find({ organization: req.org }).sort({ active: -1, name: 1 }).lean()))
);
router.post(
  "/employees",
  ah(async (req, res) => {
    const d = validate(empSchema, req.body);
    d.deviceUserId = d.deviceUserId ? fk.normUser(d.deviceUserId) : "";
    if (d.deviceUserId && (await Employee.exists({ organization: req.org, deviceUserId: d.deviceUserId, devId: d.devId, active: true }))) throw new HttpError(400, `Machine ID ${d.deviceUserId} is already given to another staff member`);
    const doc = await Employee.create({ organization: req.org, ...d });
    audit(req, "employee_added", { name: d.name });
    res.status(201).send(doc);
  })
);
// Add everyone on the company's machines who punched in the last N days and isn't added yet (rate to be filled in).
router.post(
  "/employees/from-machine",
  ah(async (req, res) => {
    const days = Math.min(400, Math.max(1, Number(req.body?.days) || 30));
    const devs = await devicesOf(req.org);
    const have = new Set((await Employee.find({ organization: req.org }, { deviceUserId: 1 }).lean()).map((e) => e.deviceUserId).filter(Boolean));
    const since = new Date(Date.now() - days * 86400000);
    let added = 0;
    for (const d of devs) {
      const seen = await BioSeen.findById(d.devId).lean();
      const names = new Map((seen?.users || []).map((u) => [u.userId, u.name]));
      const recent = await BioPunch.find({ devId: d.devId, time: { $gte: since } }, { userId: 1, time: 1 }).lean();
      const first = new Map();
      for (const p of recent) if (!first.has(p.userId) || p.time < first.get(p.userId)) first.set(p.userId, p.time);
      for (const userId of first.keys()) {
        if (have.has(userId)) continue;
        await Employee.create({ organization: req.org, name: (names.get(userId) || `Machine ID ${userId}`).trim(), deviceUserId: userId, payType: "hourly", rate: 0, dailyHours: 8, weeklyOffPaid: true });
        have.add(userId);
        added++;
      }
    }
    audit(req, "employees_added_from_machine", { added, days });
    res.send({ added });
  })
);
router.put(
  "/employees/:id",
  ah(async (req, res) => {
    const d = validate(empSchema, req.body);
    d.deviceUserId = d.deviceUserId ? fk.normUser(d.deviceUserId) : "";
    const dup = d.deviceUserId && (await Employee.findOne({ organization: req.org, deviceUserId: d.deviceUserId, devId: d.devId, active: true }, { _id: 1 }).lean());
    if (dup && String(dup._id) !== req.params.id) throw new HttpError(400, `Machine ID ${d.deviceUserId} is already given to another staff member`);
    const doc = await Employee.findOneAndUpdate({ _id: oid(req.params.id), organization: req.org }, { $set: d }, { returnDocument: "after" });
    if (!doc) throw new HttpError(404, "Staff member not found");
    audit(req, "employee_updated", { name: d.name });
    res.send(doc);
  })
);
router.delete(
  "/employees/:id",
  ah(async (req, res) => {
    const emp = await Employee.findOne({ _id: oid(req.params.id), organization: req.org });
    if (!emp) throw new HttpError(404, "Staff member not found");
    // Someone with attendance on record is only marked as left, so past months still add up.
    const used = (await AttendanceEdit.exists({ organization: req.org, employee: emp._id })) || (await SalaryAdjustment.exists({ organization: req.org, employee: emp._id })) || !!emp.deviceUserId;
    if (used) {
      emp.active = false;
      if (!emp.leftDate) emp.leftDate = C.todayIST();
      await emp.save();
    } else await emp.deleteOne();
    audit(req, "employee_removed", { name: emp.name });
    res.send({ ok: true, kept: !!used });
  })
);

/* ---------- days ---------- */
async function monthData(org, month, only = null) {
  const today = C.todayIST();
  const emps = await Employee.find({ organization: org, ...(only ? { _id: only } : {}) }).sort({ name: 1 }).lean();
  const days = C.dayList(month);
  const live = emps.filter((e) => (!e.joinDate || e.joinDate <= days[days.length - 1]) && (!e.leftDate || e.leftDate >= days[0]) && (e.active || e.leftDate));
  const [punches, holidays, edits, adjs] = await Promise.all([
    punchesOf(org, days[0], days[days.length - 1]),
    holidaysOf(org),
    AttendanceEdit.find({ organization: org, date: { $gte: days[0], $lte: days[days.length - 1] } }).lean(),
    SalaryAdjustment.find({ organization: org, month }).lean(),
  ]);
  const rows = live.map((e) => {
    const id = String(e._id);
    const m = C.monthOf(e, month, punchesFor(punches, e), edits.filter((x) => String(x.employee) === id), holidays, adjs.filter((x) => String(x.employee) === id), today);
    return { employee: e, ...m, adjustments: adjs.filter((x) => String(x.employee) === id) };
  });
  // Machine IDs that punched but aren't given to anyone.
  const mapped = new Set(emps.filter((e) => e.deviceUserId).map((e) => `${e.devId}|${fk.normUser(e.deviceUserId)}`));
  const unknown = [];
  for (const [k, list] of punches) {
    const [dev, user] = k.split("|");
    if (!mapped.has(`${dev}|${user}`) && !mapped.has(`|${user}`)) unknown.push({ devId: dev, userId: user, punches: list.length, last: list.reduce((a, p) => (p.time > a ? p.time : a), new Date(0)) });
  }
  return { month, days, holidays: Object.fromEntries(holidays), rows, unknown, today };
}

router.get(
  "/month",
  ah(async (req, res) => res.send(await monthData(req.org, monthOf(req.query.month))))
);
router.get(
  "/day",
  ah(async (req, res) => {
    const date = DATE.test(req.query.date || "") ? req.query.date : C.todayIST();
    const m = await monthData(req.org, date.slice(0, 7));
    res.send({
      date,
      rows: m.rows.map((r) => ({ employee: r.employee, day: r.days.find((d) => d.date === date) })).filter((r) => r.day && r.day.kind !== "out"),
      unknown: m.unknown,
    });
  })
);
router.put(
  "/edit",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        employee: Joi.string().required(),
        date: Joi.string().pattern(DATE).required(),
        in: Joi.string().pattern(/^\d{1,2}:\d{2}$/).allow("").default(""),
        out: Joi.string().pattern(/^\d{1,2}:\d{2}$/).allow("").default(""),
        away: Joi.number().integer().min(0).max(1440).default(0),
        status: Joi.string().valid("", "leave", "absent", "clear").default(""),
        note: Joi.string().allow("").max(200).default(""),
      }),
      req.body
    );
    const emp = await Employee.findOne({ _id: oid(d.employee), organization: req.org }, { name: 1 }).lean();
    if (!emp) throw new HttpError(404, "Staff member not found");
    if (d.status === "clear") {
      await AttendanceEdit.deleteMany({ organization: req.org, employee: emp._id, date: d.date });
      audit(req, "attendance_edit_removed", { name: emp.name, date: d.date });
      return res.send({ ok: true });
    }
    if (!d.status && (!d.in || !d.out)) throw new HttpError(400, "Enter both the in and out times, or mark leave / absent");
    await AttendanceEdit.findOneAndUpdate({ organization: req.org, employee: emp._id, date: d.date }, { $set: { in: d.in, out: d.out, away: d.status ? 0 : d.away, status: d.status, note: d.note, by: req.user?.name || "" } }, { upsert: true });
    audit(req, "attendance_edited", { name: emp.name, date: d.date, in: d.in, out: d.out, status: d.status });
    res.send({ ok: true });
  })
);
router.get(
  "/punches",
  ah(async (req, res) => {
    const emp = await Employee.findOne({ _id: oid(req.query.employee), organization: req.org }).lean();
    if (!emp || !DATE.test(req.query.date || "")) throw new HttpError(400, "Choose a staff member and a date");
    const p = await punchesOf(req.org, req.query.date, req.query.date);
    res.send(punchesFor(p, emp).sort((a, b) => a.time - b.time).map((x) => ({ time: x.time, devId: x.devId })));
  })
);

/* ---------- salary ---------- */
router.get(
  "/salary",
  ah(async (req, res) => {
    const m = await monthData(req.org, monthOf(req.query.month));
    res.send({ month: m.month, today: m.today, rows: m.rows.map((r) => ({ employee: r.employee, totals: r.totals, adjustments: r.adjustments })) });
  })
);
router.get(
  "/payslip",
  ah(async (req, res) => {
    if (!oid(req.query.employee)) throw new HttpError(400, "Choose a staff member");
    const m = await monthData(req.org, monthOf(req.query.month), req.query.employee);
    if (!m.rows.length) throw new HttpError(404, "No attendance for this staff member in this month");
    const Organization = require("../models/Organization");
    const org = await Organization.findById(req.org, { name: 1, address: 1 }).lean();
    res.send({ company: org?.name || "", month: m.month, ...m.rows[0] });
  })
);
router.post(
  "/adjustments",
  ah(async (req, res) => {
    const d = validate(Joi.object({ employee: Joi.string().required(), month: Joi.string().pattern(MONTH).required(), type: Joi.string().valid("advance", "deduction", "bonus").required(), amount: Joi.number().positive().max(1e8).required(), note: Joi.string().allow("").max(200).default("") }), req.body);
    const emp = await Employee.findOne({ _id: oid(d.employee), organization: req.org }, { name: 1 }).lean();
    if (!emp) throw new HttpError(404, "Staff member not found");
    const doc = await SalaryAdjustment.create({ organization: req.org, ...d, employee: emp._id, amount: round2(d.amount), by: req.user?.name || "" });
    audit(req, "salary_adjustment_added", { name: emp.name, month: d.month, type: d.type, amount: d.amount });
    res.status(201).send(doc);
  })
);
router.delete(
  "/adjustments/:id",
  ah(async (req, res) => {
    const doc = await SalaryAdjustment.findOneAndDelete({ _id: oid(req.params.id), organization: req.org });
    if (!doc) throw new HttpError(404, "Not found");
    audit(req, "salary_adjustment_removed", { month: doc.month, type: doc.type, amount: doc.amount });
    res.send({ ok: true });
  })
);
router.get(
  "/export",
  ah(async (req, res) => {
    const XLSX = require("xlsx");
    const m = await monthData(req.org, monthOf(req.query.month));
    const wb = XLSX.utils.book_new();
    const sal = [["Staff", "Category", "Machine ID", "Pay type", "Rate", "Daily hours", "Days present", "Working days", "Absent (unpaid)", "Paid leaves", "Paid weekly offs / holidays", "Hours worked", "Short hours", "Overtime hours", "Paid hours", "Hourly rate", "Gross", "Bonus", "Advance", "Deduction", "Net pay"]];
    for (const r of m.rows) {
      const e = r.employee,
        t = r.totals;
      sal.push([e.name, e.category, e.deviceUserId, e.payType === "monthly" ? "Monthly" : "Hourly", e.rate, e.dailyHours, t.present, t.workingDays, t.absent, t.paidLeaves, t.paidOffDays, t.worked, t.short, t.overtime, t.payHours, t.hourRate, t.gross, t.bonus, t.advance, t.deduction, t.net]);
    }
    sal.push([], ["Total", "", "", "", "", "", "", "", "", "", "", "", "", "", "", "", m.rows.reduce((a, r) => a + r.totals.gross, 0), "", "", "", m.rows.reduce((a, r) => a + r.totals.net, 0)]);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sal), "Salary");
    const grid = [["Staff", ...m.days.map((d) => d.slice(8)), "Hours"]];
    for (const r of m.rows) grid.push([r.employee.name, ...r.days.map((d) => (d.kind === "out" || d.future ? "" : d.hours ? d.hours : d.status === "leave" ? "L" : d.paidLeave ? "PL" : d.kind !== "work" ? (d.kind === "off" ? "WO" : "H") : d.status === "missing" ? "?" : d.status === "absent" ? "A" : "")), r.totals.worked]);
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(grid), "Hours by day");
    const punch = [["Date", "Staff", "In", "Out", "Time out (h)", "Out between", "Hours", "All punches", "Status", "Note"]];
    for (const r of m.rows) for (const d of r.days) if (d.kind !== "out" && !d.future && (d.punches?.length || d.edited)) punch.push([d.date, r.employee.name, d.in, d.out, d.away || "", (d.outs || []).join(", "), d.hours, (d.punches || []).join(" "), d.edited ? "corrected" : d.incomplete ? `punch missing after ${d.incomplete}` : d.status, d.note]);
    punch.splice(1, punch.length - 1, ...punch.slice(1).sort((a, b) => (a[0] + a[1]).localeCompare(b[0] + b[1])));
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(punch), "Punches");
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="salary-${m.month}.xlsx"`);
    res.send(XLSX.write(wb, { type: "buffer", bookType: "xlsx" }));
  })
);

/* ---------- holidays ---------- */
router.get(
  "/settings",
  ah(async (req, res) => res.send((await AttendanceSetting.findOne({ organization: req.org }).lean()) || { holidays: [] }))
);
router.put(
  "/settings",
  ah(async (req, res) => {
    const d = validate(Joi.object({ holidays: Joi.array().items(Joi.object({ date: Joi.string().pattern(DATE).required(), name: Joi.string().allow("").max(60).default("") })).max(100).required() }), req.body);
    d.holidays.sort((a, b) => a.date.localeCompare(b.date));
    const doc = await AttendanceSetting.findOneAndUpdate({ organization: req.org }, { $set: d }, { upsert: true, returnDocument: "after" });
    res.send(doc);
  })
);

module.exports = router;
