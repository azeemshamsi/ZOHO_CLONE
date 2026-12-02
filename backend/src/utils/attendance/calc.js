/**
 * Attendance and salary from punches.
 * A day's hours = last punch − first punch (less the break, on a day of 4+ hours). One punch only = "punch missing"
 * (0 hours until corrected). A hand correction (AttendanceEdit) replaces the day.
 * Pay, for everyone: hourly rate × (hours worked on every day, weekly offs and holidays included
 *   + paid weekly offs and paid holidays × daily hours, if the staff member gets them
 *   + paid leave days × daily hours (absent working days, up to their paid leaves for the month)).
 * Hourly staff: the rate is theirs. Monthly staff: monthly salary ÷ (days in the month × daily hours), so a month
 * with exactly the daily hours every working day pays exactly the salary; fewer hours are deducted and more hours
 * (and any work on a weekly off) are overtime at the same rate.
 */
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const IST = 19800000;
const istDate = (d) => new Date(d.getTime() + IST).toISOString().slice(0, 10);
const istHM = (d) => new Date(d.getTime() + IST).toISOString().slice(11, 16);
const daysIn = (month) => new Date(Date.UTC(+month.slice(0, 4), +month.slice(5, 7), 0)).getUTCDate();
const dayList = (month) => Array.from({ length: daysIn(month) }, (_, i) => `${month}-${String(i + 1).padStart(2, "0")}`);
const weekday = (date) => new Date(`${date}T00:00:00Z`).getUTCDay();
const hm = (s) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || ""));
  return m ? +m[1] * 60 + +m[2] : null;
};
const todayIST = () => istDate(new Date());

// Punches of one person, grouped by day, near-duplicates (within a minute) dropped.
function byDay(punches) {
  const out = new Map();
  const sorted = [...punches].sort((a, b) => a.time - b.time);
  let last = null;
  for (const p of sorted) {
    if (last && p.time - last < 180000) continue; // a second press within 3 minutes is the same punch
    last = p.time;
    const d = istDate(p.time);
    if (!out.has(d)) out.set(d, []);
    out.get(d).push(p.time);
  }
  return out;
}

// Time out between punches is taken off for hourly staff (setting per person; monthly staff: first to last punch
// unless switched on). Punches pair up in order: in, out, in, out…
const countsGaps = (emp) => (emp.deductGaps === true || emp.deductGaps === false ? emp.deductGaps : emp.payType !== "monthly");

// One day for one person.
function dayOf(emp, date, times = [], edit = null, holidays = new Map()) {
  const off = weekday(date) === (emp.weeklyOff ?? 0);
  const holiday = holidays.get(date) || "";
  const kind = off ? "off" : holiday ? "holiday" : "work";
  const d = { date, kind, holiday, punches: times.map(istHM), in: "", out: "", hours: 0, away: 0, status: "", edited: !!edit, note: edit?.note || "" };
  const gaps = countsGaps(emp);
  let mins = null;
  if (edit && edit.status) d.status = edit.status; // leave / absent
  else if (edit && hm(edit.in) !== null && hm(edit.out) !== null) {
    d.in = edit.in;
    d.out = edit.out;
    mins = hm(edit.out) - hm(edit.in);
    if (mins < 0) mins += 1440;
    if (edit.away > 0) {
      d.away = r2(edit.away / 60);
      mins -= edit.away;
    }
  } else if (gaps && times.length >= 2) {
    d.in = istHM(times[0]);
    d.out = istHM(times[times.length - (times.length % 2 ? 2 : 1)]);
    mins = 0;
    const outs = [];
    for (let i = 0; i + 1 < times.length; i += 2) {
      mins += (times[i + 1] - times[i]) / 60000;
      if (i + 2 < times.length) outs.push(`${istHM(times[i + 1])}–${istHM(times[i + 2])}`);
    }
    if (outs.length) d.outs = outs;
    d.away = r2(((times[times.length - (times.length % 2 ? 2 : 1)] - times[0]) / 60000 - mins) / 60);
    if (times.length % 2) d.incomplete = istHM(times[times.length - 1]); // the last "in" has no "out"
  } else if (times.length >= 2) {
    d.in = istHM(times[0]);
    d.out = istHM(times[times.length - 1]);
    mins = (times[times.length - 1] - times[0]) / 60000;
  } else if (times.length === 1) {
    d.in = istHM(times[0]);
    d.status = "missing";
  }
  if (mins !== null) {
    if (mins >= 240 && emp.breakMinutes > 0 && !d.outs?.length && !d.away) mins -= emp.breakMinutes;
    d.hours = r2(Math.max(0, mins) / 60);
    d.status = "present";
  }
  return d;
}

function inService(emp, date) {
  if (emp.joinDate && date < emp.joinDate) return false;
  if (emp.leftDate && date > emp.leftDate) return false;
  return true;
}

// A month for one person: days, totals and pay.
function monthOf(emp, month, punches, edits = [], holidays = new Map(), adjustments = [], today = todayIST()) {
  const days = byDay(punches);
  const editOf = new Map(edits.map((e) => [e.date, e]));
  const daily = Number(emp.dailyHours) || 8;
  const t = { worked: 0, workHours: 0, offHours: 0, present: 0, workingDays: 0, absent: 0, missing: 0, leaves: 0, paidOffDays: 0, short: 0, overtime: 0 };
  const list = [];
  const absentDays = [];
  for (const date of dayList(month)) {
    if (!inService(emp, date)) {
      list.push({ date, kind: "out", hours: 0, punches: [] });
      continue;
    }
    const d = dayOf(emp, date, days.get(date) || [], editOf.get(date), holidays);
    const future = date > today;
    d.future = future;
    // Today, not finished yet (no punch, or only the morning one): left out of the totals until it is.
    if (date === today && d.status !== "present" && !d.edited) {
      d.today = true;
      if (d.status === "missing") d.status = "in";
      list.push(d);
      continue;
    }
    list.push(d);
    if (future) continue;
    t.worked += d.hours;
    if (d.kind === "work") {
      t.workingDays++;
      t.workHours += d.hours;
      if (d.status === "present") {
        t.present++;
        if (d.incomplete) t.missing++;
        if (d.hours < daily) t.short += daily - d.hours;
        else t.overtime += d.hours - daily;
      } else {
        if (!d.status) d.status = "absent";
        if (d.status === "missing") t.missing++;
        if (d.status === "leave") t.leaves++;
        absentDays.push(d);
      }
    } else {
      t.offHours += d.hours;
      t.overtime += d.hours;
      if (emp.weeklyOffPaid) t.paidOffDays++;
    }
  }
  // Paid leave: absent working days (marked leave first), up to the month's paid leaves.
  const paidLeaves = Math.min(absentDays.length, Math.max(0, Number(emp.paidLeaves) || 0));
  const order = { leave: 0, absent: 1, "": 1, missing: 2 };
  absentDays.sort((a, b) => (order[a.status] ?? 1) - (order[b.status] ?? 1));
  absentDays.forEach((d, i) => (d.paidLeave = i < paidLeaves));
  t.absent = absentDays.length - paidLeaves;
  const rate = emp.payType === "monthly" ? (Number(emp.rate) || 0) / (daysIn(month) * daily) : Number(emp.rate) || 0;
  const payHours = t.worked + (t.paidOffDays + paidLeaves) * daily;
  const gross = Math.round(payHours * rate);
  const adj = { advance: 0, deduction: 0, bonus: 0 };
  for (const a of adjustments) adj[a.type] = r2((adj[a.type] || 0) + (Number(a.amount) || 0));
  const net = Math.round(gross + adj.bonus - adj.advance - adj.deduction);
  return {
    days: list,
    totals: {
      ...Object.fromEntries(Object.entries(t).map(([k, v]) => [k, r2(v)])),
      paidLeaves,
      payHours: r2(payHours),
      hourRate: r2(rate),
      // For monthly staff: what the full month pays, and what the hours above / below it come to.
      fullMonth: emp.payType === "monthly" ? Math.round(Number(emp.rate) || 0) : null,
      gross,
      ...adj,
      net,
    },
  };
}

module.exports = { monthOf, dayOf, byDay, dayList, daysIn, istDate, istHM, weekday, todayIST, r2 };
