const mongoose = require("mongoose");
const { ObjectId } = mongoose.Schema.Types;

/**
 * Attendance & Salary (Attendance menu, /api/attendance).
 * - BioDevice: a biometric machine added to a company by its Cloud ID (the same machine can be in both companies).
 * - BioSeen: one per machine that has ever talked to OrdexaGo (last seen, firmware, the staff list it reported).
 * - BioPunch: every punch from a machine (not per company: each company sees its own machines' punches).
 * - Employee: a staff member — device user ID, pay type (hourly / monthly), rate, daily hours, paid weekly off.
 * - AttendanceEdit: a day corrected by hand (in/out times, leave, absent) — replaces that day's punches.
 * - SalaryAdjustment: advance, deduction or bonus for a month.
 * - AttendanceSetting: paid holidays.
 */
const BioDevice = mongoose.model(
  "BioDevice",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      devId: { type: String, required: true, trim: true },
      name: { type: String, default: "" },
    },
    { timestamps: true }
  )
);

const BioSeen = mongoose.model(
  "BioSeen",
  new mongoose.Schema(
    {
      _id: String, // Cloud ID
      lastSeen: Date,
      lastPunch: Date,
      ip: String,
      firmware: String,
      model: String,
      users: { type: [{ _id: false, userId: String, name: String }], default: [] },
      lastPull: { at: Date, logs: Number, users: Number, error: String },
      logFormat: Number,
    },
    { timestamps: true }
  ),
  "bioseens"
);

const punchSchema = new mongoose.Schema({
  devId: { type: String, required: true },
  userId: { type: String, required: true },
  time: { type: Date, required: true },
  ioMode: { type: Number, default: 0 },
  verifyMode: { type: Number, default: 0 },
  source: { type: String, default: "live" }, // live, pull
  at: { type: Date, default: Date.now },
});
punchSchema.index({ devId: 1, userId: 1, time: 1 }, { unique: true });
punchSchema.index({ devId: 1, time: 1 });
const BioPunch = mongoose.model("BioPunch", punchSchema);

const Employee = mongoose.model(
  "Employee",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      name: { type: String, required: true, trim: true },
      deviceUserId: { type: String, default: "", trim: true },
      devId: { type: String, default: "" }, // blank: any of the company's machines
      category: { type: String, default: "" }, // Packing, Carpenter, Polish, Office…
      payType: { type: String, enum: ["hourly", "monthly"], default: "hourly" },
      rate: { type: Number, default: 0 }, // ₹ per hour, or ₹ per month
      dailyHours: { type: Number, default: 8 },
      weeklyOffPaid: { type: Boolean, default: true },
      weeklyOff: { type: Number, default: 0 }, // 0 = Sunday
      paidLeaves: { type: Number, default: 0 }, // per month
      breakMinutes: { type: Number, default: 0 }, // taken off a day of 4+ hours
      deductGaps: { type: Boolean, default: null }, // time out between punches taken off; null = hourly yes, monthly no
      phone: { type: String, default: "" },
      joinDate: { type: String, default: "" }, // YYYY-MM-DD
      leftDate: { type: String, default: "" },
      active: { type: Boolean, default: true },
      notes: { type: String, default: "" },
    },
    { timestamps: true }
  )
);

const AttendanceEdit = mongoose.model(
  "AttendanceEdit",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      employee: { type: ObjectId, ref: "Employee", required: true },
      date: { type: String, required: true }, // YYYY-MM-DD
      in: { type: String, default: "" }, // HH:MM
      out: { type: String, default: "" },
      away: { type: Number, default: 0 }, // minutes out during the day, taken off
      status: { type: String, default: "" }, // "" (use times), leave, absent
      note: { type: String, default: "" },
      by: { type: String, default: "" },
    },
    { timestamps: true }
  )
);

const SalaryAdjustment = mongoose.model(
  "SalaryAdjustment",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      employee: { type: ObjectId, ref: "Employee", required: true },
      month: { type: String, required: true }, // YYYY-MM
      type: { type: String, enum: ["advance", "deduction", "bonus"], required: true },
      amount: { type: Number, required: true },
      note: { type: String, default: "" },
      by: { type: String, default: "" },
    },
    { timestamps: true }
  )
);

const AttendanceSetting = mongoose.model(
  "AttendanceSetting",
  new mongoose.Schema(
    {
      organization: { type: ObjectId, ref: "Organization", required: true, index: true },
      holidays: { type: [{ _id: false, date: String, name: String }], default: [] },
    },
    { timestamps: true }
  )
);

module.exports = { BioDevice, BioSeen, BioPunch, Employee, AttendanceEdit, SalaryAdjustment, AttendanceSetting };
