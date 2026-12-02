import { useEffect, useMemo, useState } from "react";
import api, { errMsg } from "../lib/api";
import { money } from "../lib/format";
import { PageHeader, Spinner, Empty, Field, Modal, Confirm, toast } from "../components/ui";

// Attendance & Salary: punches from the biometric machine, daily attendance, the month sheet, salary and payslips.
const today = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
const thisMonth = () => today().slice(0, 7);
const ist = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const monthName = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString("en-IN", { month: "long", year: "numeric", timeZone: "UTC" });
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const PRESETS = {
  Packing: { payType: "hourly", dailyHours: 10, weeklyOffPaid: true },
  Carpenter: { payType: "hourly", dailyHours: 8, weeklyOffPaid: false },
  Polish: { payType: "hourly", dailyHours: 8, weeklyOffPaid: false },
  Office: { payType: "monthly", dailyHours: 9, weeklyOffPaid: true },
};
const TABS = [
  ["day", "Daily"],
  ["month", "Month sheet"],
  ["salary", "Salary"],
  ["staff", "Staff"],
  ["devices", "Machines"],
  ["holidays", "Holidays"],
];

function statusPill(d) {
  if (!d) return null;
  if (d.today && d.status === "in") return <span className="pill pill-blue">In since {d.in}</span>;
  if (d.status === "present" && d.incomplete) return <span className="pill pill-amber">Punch missing after {d.incomplete}</span>;
  if (d.status === "present") return <span className="pill pill-green">Present</span>;
  if (d.status === "missing") return <span className="pill pill-amber">Punch missing</span>;
  if (d.status === "leave") return <span className="pill pill-blue">{d.paidLeave ? "Paid leave" : "Leave"}</span>;
  if (d.kind === "off") return <span className="pill">Weekly off</span>;
  if (d.kind === "holiday") return <span className="pill">{d.holiday || "Holiday"}</span>;
  if (d.today) return <span className="pill">Not in yet</span>;
  return <span className="pill pill-red">{d.paidLeave ? "Absent (paid leave)" : "Absent"}</span>;
}

export default function Attendance() {
  const [tab, setTab] = useState(() => {
    try {
      return localStorage.getItem("ox_att_tab") || "day";
    } catch {
      return "day";
    }
  });
  const go = (t) => {
    setTab(t);
    try {
      localStorage.setItem("ox_att_tab", t);
    } catch {
      /* fine */
    }
  };
  const [emps, setEmps] = useState(null);
  const [devs, setDevs] = useState(null);
  const loadEmps = () => api.get("/attendance/employees").then((r) => setEmps(r.data)).catch((e) => toast(errMsg(e), "error"));
  const loadDevs = () => api.get("/attendance/devices").then((r) => setDevs(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    loadEmps();
    loadDevs();
  }, []);
  const [edit, setEdit] = useState(null); // { employee, date, in, out, status, note, name }
  const [v, setV] = useState(0);
  const saveEdit = async (e) => {
    try {
      await api.put("/attendance/edit", { employee: e.employee, date: e.date, in: e.in || "", out: e.out || "", away: Math.round(Number(e.away) || 0), status: e.status || "", note: e.note || "" });
      toast("Saved");
      setEdit(null);
      setV((x) => x + 1);
    } catch (err) {
      toast(errMsg(err), "error");
    }
  };
  return (
    <div className="page">
      <PageHeader title="Attendance & Salary" subtitle="Punches from the biometric machine, attendance and monthly salary" />
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 14 }}>
        {TABS.map(([k, l]) => (
          <button key={k} className={`btn btn-sm${tab === k ? " btn-primary" : ""}`} onClick={() => go(k)}>
            {l}
          </button>
        ))}
      </div>
      {devs && !devs.devices.length && tab !== "devices" && (
        <div className="alert" style={{ marginBottom: 12 }}>
          No biometric machine added yet.{" "}
          <button className="link-btn" onClick={() => go("devices")}>
            Add your machine
          </button>{" "}
          to receive punches.
        </div>
      )}
      {tab === "day" && <Daily v={v} onEdit={setEdit} emps={emps} goStaff={() => go("staff")} />}
      {tab === "month" && <MonthSheet v={v} onEdit={setEdit} />}
      {tab === "salary" && <Salary v={v} />}
      {tab === "staff" && <Staff emps={emps} devs={devs} reload={loadEmps} />}
      {tab === "devices" && <Machines devs={devs} reload={loadDevs} />}
      {tab === "holidays" && <Holidays />}
      <Modal
        open={!!edit}
        title={edit ? `${edit.name} · ${edit.date}` : ""}
        onClose={() => setEdit(null)}
        footer={
          edit && (
            <>
              {edit.edited && (
                <button className="btn" onClick={() => saveEdit({ ...edit, status: "clear" })}>
                  Use the machine's punches
                </button>
              )}
              <button className="btn btn-primary" onClick={() => saveEdit(edit)}>
                Save
              </button>
            </>
          )
        }
      >
        {edit && (
          <>
            {edit.punches?.length ? <p className="muted small">Machine punches: {edit.punches.join(", ")}</p> : <p className="muted small">No punches from the machine this day.</p>}
            <Field label="This day">
              <select value={edit.status || ""} onChange={(e) => setEdit({ ...edit, status: e.target.value })}>
                <option value="">Worked — enter in and out times</option>
                <option value="leave">Leave (paid if within their paid leaves)</option>
                <option value="absent">Absent</option>
              </select>
            </Field>
            {!edit.status && (
              <div className="row-2">
                <Field label="In">
                  <input type="time" value={edit.in || ""} onChange={(e) => setEdit({ ...edit, in: e.target.value })} />
                </Field>
                <Field label="Out">
                  <input type="time" value={edit.out || ""} onChange={(e) => setEdit({ ...edit, out: e.target.value })} />
                </Field>
              </div>
            )}
            {!edit.status && (
              <Field label="Time out in between (minutes)" hint="Lunch or going out, taken off the hours">
                <input type="number" min="0" max="1440" value={edit.away ?? ""} onChange={(e) => setEdit({ ...edit, away: e.target.value })} />
              </Field>
            )}
            <Field label="Note">
              <input value={edit.note || ""} onChange={(e) => setEdit({ ...edit, note: e.target.value })} placeholder="e.g. forgot to punch out" />
            </Field>
          </>
        )}
      </Modal>
    </div>
  );
}

function Daily({ v, onEdit, emps, goStaff }) {
  const [date, setDate] = useState(today());
  const [d, setD] = useState(null);
  useEffect(() => {
    setD(null);
    api
      .get("/attendance/day", { params: { date } })
      .then((r) => setD(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  }, [date, v]);
  const counts = useMemo(() => {
    const c = { present: 0, absent: 0, missing: 0, in: 0 };
    for (const r of d?.rows || []) {
      const s = r.day.status;
      if (s === "present") c.present++;
      else if (s === "missing") c.missing++;
      else if (s === "in") c.in++;
      else if (r.day.kind === "work" && !r.day.today && s !== "leave") c.absent++;
    }
    return c;
  }, [d]);
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <input type="date" value={date} max={today()} onChange={(e) => e.target.value && setDate(e.target.value)} />
        {d && (
          <span className="small muted">
            {counts.present} present{counts.in ? ` · ${counts.in} in now` : ""} · {counts.absent} absent{counts.missing ? ` · ${counts.missing} punch missing` : ""}
          </span>
        )}
      </div>
      {!d ? (
        <Spinner />
      ) : !d.rows.length ? (
        <Empty icon="users" title="No staff yet" text="Add your staff and give each the number they're enrolled under on the machine." action={<button className="btn btn-primary" onClick={goStaff}>Add staff</button>} />
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Staff</th>
                <th>In</th>
                <th>Out</th>
                <th className="num">Hours</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {d.rows.map(({ employee: e, day }) => (
                <tr key={e._id}>
                  <td>
                    {e.name}
                    <div className="muted small">
                      {e.category} {e.deviceUserId ? `· ID ${e.deviceUserId}` : "· no machine ID"}
                    </div>
                  </td>
                  <td>{day.in || "—"}</td>
                  <td>{day.out || "—"}</td>
                  <td className="num">
                    {day.hours ? day.hours.toFixed(2) : "—"}
                    {day.away > 0 && (
                      <div className="small muted" title={day.outs?.join(", ")}>
                        {day.away.toFixed(2)} h out{day.outs?.length ? ` (${day.outs.join(", ")})` : ""}
                      </div>
                    )}
                    {day.status === "present" && day.kind === "work" && (
                      <div className="small" style={{ color: day.hours >= e.dailyHours ? "#15803d" : "#b91c1c" }}>
                        {day.hours >= e.dailyHours ? `+${(day.hours - e.dailyHours).toFixed(2)} OT` : `−${(e.dailyHours - day.hours).toFixed(2)} short`}
                      </div>
                    )}
                  </td>
                  <td>
                    {statusPill(day)}
                    {day.edited && <div className="muted small">corrected{day.note ? `: ${day.note}` : ""}</div>}
                  </td>
                  <td>
                    <button className="link-btn small" onClick={() => onEdit({ employee: e._id, name: e.name, date, in: day.in, out: day.out, away: day.away ? Math.round(day.away * 60) : "", status: day.edited && ["leave", "absent"].includes(day.status) ? day.status : "", note: day.note, punches: day.punches, edited: day.edited })}>
                      Correct
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {d?.unknown?.length > 0 && (
        <p className="small" style={{ color: "#b45309" }}>
          Punches this month from machine IDs not given to any staff member: {d.unknown.map((u) => `${u.userId} (${u.punches})`).join(", ")}. Add them in Staff.
        </p>
      )}
      {emps && emps.some((e) => e.active && !e.deviceUserId) && <p className="small muted">Staff without a machine ID get no punches — set it in Staff.</p>}
    </div>
  );
}

function MonthSheet({ v, onEdit }) {
  const [month, setMonth] = useState(thisMonth());
  const [d, setD] = useState(null);
  useEffect(() => {
    setD(null);
    api
      .get("/attendance/month", { params: { month } })
      .then((r) => setD(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  }, [month, v]);
  const cell = (day) => {
    if (day.kind === "out" || day.future) return { t: "", bg: "" };
    if (day.today && day.status === "in") return { t: "in", bg: "#dbeafe" };
    if (day.hours) return { t: day.hours.toFixed(1), bg: day.incomplete ? "#fef3c7" : day.kind !== "work" ? "#e0e7ff" : "" };
    if (day.status === "missing") return { t: "?", bg: "#fef3c7" };
    if (day.status === "leave" || day.paidLeave) return { t: day.paidLeave ? "PL" : "L", bg: "#e0f2fe" };
    if (day.kind === "off") return { t: "WO", bg: "#f3f4f6" };
    if (day.kind === "holiday") return { t: "H", bg: "#f3f4f6" };
    if (day.today) return { t: "", bg: "" };
    return { t: "A", bg: "#fee2e2" };
  };
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <input type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        <span className="small muted">Hours per day · WO weekly off · H holiday · A absent · PL paid leave · ? punch missing (click to correct)</span>
      </div>
      {!d ? (
        <Spinner />
      ) : !d.rows.length ? (
        <p className="muted">No staff for this month.</p>
      ) : (
        <div style={{ overflowX: "auto" }}>
          <table className="table compact" style={{ fontSize: 12 }}>
            <thead>
              <tr>
                <th style={{ position: "sticky", left: 0, background: "var(--bg, #fff)" }}>Staff</th>
                {d.days.map((x) => (
                  <th key={x} className="num" style={{ padding: "4px 3px", color: new Date(`${x}T00:00:00Z`).getUTCDay() === 0 ? "#b91c1c" : undefined }}>
                    {x.slice(8)}
                  </th>
                ))}
                <th className="num">Hours</th>
                <th className="num">Present</th>
              </tr>
            </thead>
            <tbody>
              {d.rows.map((r) => (
                <tr key={r.employee._id}>
                  <td style={{ position: "sticky", left: 0, background: "var(--bg, #fff)", whiteSpace: "nowrap" }}>{r.employee.name}</td>
                  {r.days.map((day) => {
                    const c = cell(day);
                    return (
                      <td
                        key={day.date}
                        className="num"
                        title={`${day.date}${day.punches?.length ? ` · punches ${day.punches.join(", ")}` : ""}${day.away ? ` · ${day.away} h out` : ""}${day.edited ? " · corrected" : ""}`}
                        style={{ padding: "4px 3px", background: c.bg, cursor: day.kind === "out" || day.future ? "default" : "pointer", fontWeight: day.edited ? 700 : undefined }}
                        onClick={() => day.kind !== "out" && !day.future && onEdit({ employee: r.employee._id, name: r.employee.name, date: day.date, in: day.in, out: day.out, away: day.away ? Math.round(day.away * 60) : "", status: day.edited && ["leave", "absent"].includes(day.status) ? day.status : "", note: day.note, punches: day.punches, edited: day.edited })}
                      >
                        {c.t}
                      </td>
                    );
                  })}
                  <td className="num">
                    <strong>{r.totals.worked}</strong>
                  </td>
                  <td className="num">
                    {r.totals.present}/{r.totals.workingDays}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function Salary({ v }) {
  const [month, setMonth] = useState(thisMonth());
  const [d, setD] = useState(null);
  const [w, setW] = useState(0);
  const [adj, setAdj] = useState(null); // { employee, name, type, amount, note }
  const [slip, setSlip] = useState(null);
  useEffect(() => {
    setD(null);
    api
      .get("/attendance/salary", { params: { month } })
      .then((r) => setD(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  }, [month, v, w]);
  const total = (k) => (d?.rows || []).reduce((a, r) => a + (r.totals[k] || 0), 0);
  const addAdj = async () => {
    try {
      await api.post("/attendance/adjustments", { employee: adj.employee, month, type: adj.type, amount: Number(adj.amount), note: adj.note || "" });
      setAdj(null);
      setW((x) => x + 1);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const delAdj = async (id) => {
    await api.delete(`/attendance/adjustments/${id}`).catch((e) => toast(errMsg(e), "error"));
    setW((x) => x + 1);
  };
  const exportXlsx = async () => {
    try {
      const r = await api.get("/attendance/export", { params: { month }, responseType: "blob" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(r.data);
      a.download = `salary-${month}.xlsx`;
      a.click();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const openSlip = async (id) => {
    try {
      setSlip((await api.get("/attendance/payslip", { params: { employee: id, month } })).data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <input type="month" value={month} max={thisMonth()} onChange={(e) => e.target.value && setMonth(e.target.value)} />
        <button className="btn" onClick={exportXlsx}>
          Download Excel
        </button>
        {d && month === thisMonth() && <span className="small" style={{ color: "#b45309" }}>Month not over — salary so far (up to yesterday).</span>}
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>
        Pay = hourly rate × (hours worked + paid weekly offs and holidays × daily hours + paid leaves × daily hours) + bonus − advance − deductions. Monthly staff's hourly rate = salary ÷ (days in the month × daily hours): fewer
        hours are deducted, more hours and work on a weekly off are overtime at the same rate.
      </p>
      {!d ? (
        <Spinner />
      ) : !d.rows.length ? (
        <p className="muted">No staff for this month.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Staff</th>
                <th className="num">Present</th>
                <th className="num">Hours</th>
                <th className="num">Short / OT</th>
                <th className="num">Paid offs + leaves</th>
                <th className="num">Rate / hr</th>
                <th className="num">Gross</th>
                <th>Bonus / advance / deduction</th>
                <th className="num">Net pay</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {d.rows.map((r) => {
                const e = r.employee,
                  t = r.totals;
                return (
                  <tr key={e._id}>
                    <td>
                      {e.name}
                      <div className="muted small">
                        {e.category} · {e.payType === "monthly" ? `${money(e.rate)}/month` : `${money(e.rate)}/hour`} · {e.dailyHours} h/day
                      </div>
                    </td>
                    <td className="num">
                      {t.present}/{t.workingDays}
                      {t.absent > 0 && <div className="small" style={{ color: "#b91c1c" }}>{t.absent} absent</div>}
                      {t.missing > 0 && <div className="small" style={{ color: "#b45309" }}>{t.missing} punch missing</div>}
                    </td>
                    <td className="num">{t.worked}</td>
                    <td className="num small">
                      <span style={{ color: "#b91c1c" }}>−{t.short}</span> / <span style={{ color: "#15803d" }}>+{t.overtime}</span>
                    </td>
                    <td className="num">
                      {t.paidOffDays} + {t.paidLeaves}
                    </td>
                    <td className="num">{money(t.hourRate)}</td>
                    <td className="num">{money(t.gross)}</td>
                    <td className="small">
                      {r.adjustments.map((a) => (
                        <div key={a._id}>
                          {a.type === "bonus" ? "+" : "−"}
                          {money(a.amount)} {a.type}
                          {a.note ? ` (${a.note})` : ""}{" "}
                          <button className="link-btn small" onClick={() => delAdj(a._id)}>
                            ✕
                          </button>
                        </div>
                      ))}
                      <button className="link-btn small" onClick={() => setAdj({ employee: e._id, name: e.name, type: "advance", amount: "", note: "" })}>
                        + Add
                      </button>
                    </td>
                    <td className="num">
                      <strong>{money(t.net)}</strong>
                    </td>
                    <td>
                      <button className="link-btn small" onClick={() => openSlip(e._id)}>
                        Payslip
                      </button>
                    </td>
                  </tr>
                );
              })}
              <tr>
                <td>
                  <strong>Total</strong>
                </td>
                <td colSpan={5}></td>
                <td className="num">
                  <strong>{money(total("gross"))}</strong>
                </td>
                <td></td>
                <td className="num">
                  <strong>{money(total("net"))}</strong>
                </td>
                <td></td>
              </tr>
            </tbody>
          </table>
        </div>
      )}
      <Modal
        open={!!adj}
        title={adj ? `${adj.name} · ${monthName(month)}` : ""}
        onClose={() => setAdj(null)}
        footer={
          <button className="btn btn-primary" disabled={!(Number(adj?.amount) > 0)} onClick={addAdj}>
            Add
          </button>
        }
      >
        {adj && (
          <>
            <Field label="Type">
              <select value={adj.type} onChange={(e) => setAdj({ ...adj, type: e.target.value })}>
                <option value="advance">Advance (taken off)</option>
                <option value="deduction">Other deduction (taken off)</option>
                <option value="bonus">Bonus / addition</option>
              </select>
            </Field>
            <Field label="Amount (₹)">
              <input type="number" min="0" value={adj.amount} onChange={(e) => setAdj({ ...adj, amount: e.target.value })} />
            </Field>
            <Field label="Note">
              <input value={adj.note} onChange={(e) => setAdj({ ...adj, note: e.target.value })} />
            </Field>
          </>
        )}
      </Modal>
      <Modal open={!!slip} wide title="Payslip" onClose={() => setSlip(null)} footer={<button className="btn btn-primary" onClick={() => window.print()}>Print</button>}>
        {slip && <Payslip s={slip} />}
      </Modal>
    </div>
  );
}

function Payslip({ s }) {
  const e = s.employee,
    t = s.totals;
  const rows = [
    ["Hours worked", `${t.worked} h`],
    ["Paid weekly offs / holidays", `${t.paidOffDays} day(s)`],
    ["Paid leaves", `${t.paidLeaves} day(s)`],
    ["Paid hours", `${t.payHours} h × ${money(t.hourRate)}`],
    ["Gross", money(t.gross)],
    ...(t.bonus ? [["Bonus", `+ ${money(t.bonus)}`]] : []),
    ...(t.advance ? [["Advance", `− ${money(t.advance)}`]] : []),
    ...(t.deduction ? [["Deductions", `− ${money(t.deduction)}`]] : []),
  ];
  return (
    <div className="print-area">
      <h3 style={{ margin: 0 }}>{s.company}</h3>
      <p className="muted" style={{ marginTop: 2 }}>
        Payslip — {monthName(s.month)}
      </p>
      <p>
        <strong>{e.name}</strong> {e.category && `· ${e.category}`} · {e.payType === "monthly" ? `Salary ${money(e.rate)} per month` : `${money(e.rate)} per hour`} · {e.dailyHours} hours a day
      </p>
      <p className="small">
        Working days {t.workingDays} · present {t.present} · absent {t.absent} · short {t.short} h · overtime {t.overtime} h
      </p>
      <table className="table compact">
        <tbody>
          {rows.map(([l, val]) => (
            <tr key={l}>
              <td>{l}</td>
              <td className="num">{val}</td>
            </tr>
          ))}
          <tr>
            <td>
              <strong>Net pay</strong>
            </td>
            <td className="num">
              <strong>{money(t.net)}</strong>
            </td>
          </tr>
        </tbody>
      </table>
      <table className="table compact" style={{ fontSize: 11, marginTop: 10 }}>
        <thead>
          <tr>
            <th>Date</th>
            <th>In</th>
            <th>Out</th>
            <th className="num">Out between</th>
            <th className="num">Hours</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {s.days
            .filter((d) => d.kind !== "out" && !d.future)
            .map((d) => (
              <tr key={d.date}>
                <td>
                  {d.date.slice(8)} {DAYS[new Date(`${d.date}T00:00:00Z`).getUTCDay()].slice(0, 3)}
                </td>
                <td>{d.in}</td>
                <td>{d.out}</td>
                <td className="num">{d.away ? `${d.away} h` : ""}</td>
                <td className="num">{d.hours || ""}</td>
                <td>{d.hours ? (d.kind !== "work" ? "overtime (off day)" : "") : d.status === "leave" || d.paidLeave ? (d.paidLeave ? "paid leave" : "leave") : d.kind === "off" ? "weekly off" : d.kind === "holiday" ? d.holiday : d.status === "missing" ? "punch missing" : d.today ? "" : "absent"}</td>
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}

const blank = { name: "", deviceUserId: "", devId: "", category: "", payType: "hourly", rate: "", dailyHours: 8, weeklyOffPaid: true, weeklyOff: 0, paidLeaves: 0, breakMinutes: 0, deductGaps: null, phone: "", joinDate: "", leftDate: "", active: true, notes: "" };
function Staff({ emps, devs, reload }) {
  const [f, setF] = useState(null);
  const [del, setDel] = useState(null);
  const [showLeft, setShowLeft] = useState(false);
  const machineUsers = useMemo(() => (devs?.devices || []).flatMap((d) => d.users.map((u) => ({ ...u, devId: d.devId }))), [devs]);
  const used = new Set((emps || []).filter((e) => e.active && e.deviceUserId).map((e) => e.deviceUserId));
  const notAdded = machineUsers.filter((u) => !used.has(u.userId));
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const save = async () => {
    try {
      const body = { ...f, rate: Number(f.rate) || 0, dailyHours: Number(f.dailyHours) || 8, paidLeaves: Number(f.paidLeaves) || 0, breakMinutes: Number(f.breakMinutes) || 0, weeklyOff: Number(f.weeklyOff) || 0 };
      for (const k of ["_id", "organization", "createdAt", "updatedAt", "__v"]) delete body[k];
      if (f._id) await api.put(`/attendance/employees/${f._id}`, body);
      else await api.post("/attendance/employees", body);
      toast("Saved");
      setF(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const bulk = async () => {
    try {
      const { data } = await api.post("/attendance/employees/from-machine", { days: 30 });
      toast(data.added ? `${data.added} staff added — now set each one's category, pay and hours` : "Everyone who punched recently is already added");
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const remove = async () => {
    try {
      const { data } = await api.delete(`/attendance/employees/${del._id}`);
      toast(data.kept ? "Marked as left — past months stay as they are" : "Removed");
      setDel(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  if (!emps) return <Spinner />;
  const list = emps.filter((e) => showLeft || e.active);
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", marginBottom: 10 }}>
        <button className="btn btn-primary" onClick={() => setF({ ...blank })}>
          + Add staff
        </button>
        {machineUsers.length > 0 && (
          <button className="btn" onClick={bulk}>
            Add everyone who punched in the last 30 days
          </button>
        )}
        <label className="small">
          <input type="checkbox" checked={showLeft} onChange={(e) => setShowLeft(e.target.checked)} /> Show staff who left
        </label>
      </div>
      {notAdded.length > 0 && (
        <div className="alert" style={{ marginBottom: 10 }}>
          On the machine but not added here:{" "}
          {notAdded.map((u) => (
            <button key={`${u.devId}${u.userId}`} className="link-btn small" style={{ marginRight: 8 }} onClick={() => setF({ ...blank, name: u.name || "", deviceUserId: u.userId })}>
              {u.userId}
              {u.name ? ` ${u.name}` : ""} +
            </button>
          ))}
        </div>
      )}
      {!list.length ? (
        <p className="muted">No staff yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Machine ID</th>
                <th>Category</th>
                <th className="num">Pay</th>
                <th className="num">Hours / day</th>
                <th>Weekly off</th>
                <th className="num">Paid leaves / month</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.map((e) => (
                <tr key={e._id} style={{ opacity: e.active ? 1 : 0.55 }}>
                  <td>
                    {e.name}
                    {!e.active && <div className="muted small">left {e.leftDate}</div>}
                  </td>
                  <td>{e.deviceUserId || <span style={{ color: "#b91c1c" }}>not set</span>}</td>
                  <td>{e.category}</td>
                  <td className="num">{!e.rate ? <span style={{ color: "#b91c1c" }}>set pay</span> : e.payType === "monthly" ? `${money(e.rate)}/month` : `${money(e.rate)}/hour`}</td>
                  <td className="num">{e.dailyHours}</td>
                  <td>
                    {DAYS[e.weeklyOff ?? 0]} · {e.weeklyOffPaid ? "paid" : "unpaid"}
                  </td>
                  <td className="num">{e.paidLeaves || 0}</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    <button className="link-btn small" onClick={() => setF({ ...blank, ...e })}>
                      Edit
                    </button>
                    {e.active && (
                      <>
                        {" · "}
                        <button className="link-btn small" onClick={() => setDel(e)}>
                          Remove
                        </button>
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Modal open={!!f} wide title={f?._id ? `Edit ${f.name}` : "Add staff"} onClose={() => setF(null)} footer={<button className="btn btn-primary" disabled={!f?.name || !(Number(f?.rate) >= 0)} onClick={save}>Save</button>}>
        {f && (
          <>
            <div className="row-2">
              <Field label="Name" required>
                <input value={f.name} onChange={set("name")} />
              </Field>
              <Field label="Machine ID" hint="The number they're enrolled under on the biometric machine">
                <input value={f.deviceUserId} onChange={set("deviceUserId")} list="machine-users" />
                <datalist id="machine-users">
                  {machineUsers.map((u) => (
                    <option key={`${u.devId}${u.userId}`} value={u.userId}>
                      {u.name}
                    </option>
                  ))}
                </datalist>
              </Field>
            </div>
            <div className="row-2">
              <Field label="Category" hint="Packing, Carpenter, Polish and Office fill in their usual hours and pay type">
                <input
                  value={f.category}
                  list="staff-cats"
                  onChange={(e) => {
                    const p = PRESETS[e.target.value];
                    setF({ ...f, category: e.target.value, ...(p && !f._id ? p : {}) });
                  }}
                />
                <datalist id="staff-cats">
                  {Object.keys(PRESETS).map((k) => (
                    <option key={k} value={k} />
                  ))}
                </datalist>
              </Field>
              <Field label="Paid">
                <select value={f.payType} onChange={set("payType")}>
                  <option value="hourly">By the hour</option>
                  <option value="monthly">Monthly salary</option>
                </select>
              </Field>
            </div>
            <div className="row-2">
              <Field label={f.payType === "monthly" ? "Monthly salary (₹)" : "Rate per hour (₹)"} required>
                <input type="number" min="0" step="0.01" value={f.rate} onChange={set("rate")} />
              </Field>
              <Field label="Working hours a day" hint="Fewer hours are deducted, more are overtime at the same rate">
                <input type="number" min="1" max="24" step="0.5" value={f.dailyHours} onChange={set("dailyHours")} />
              </Field>
            </div>
            <div className="row-2">
              <Field label="Weekly off">
                <select value={f.weeklyOff} onChange={set("weeklyOff")}>
                  {DAYS.map((d, i) => (
                    <option key={d} value={i}>
                      {d}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label=" ">
                <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input type="checkbox" checked={!!f.weeklyOffPaid} onChange={set("weeklyOffPaid")} /> Weekly off and holidays are paid ({f.dailyHours} h each). Work on that day is overtime either way.
                </label>
              </Field>
            </div>
            <div className="row-2">
              <Field label="Extra paid leaves a month" hint="Absent days up to this many are paid">
                <input type="number" min="0" max="31" step="0.5" value={f.paidLeaves} onChange={set("paidLeaves")} />
              </Field>
              <Field label="Time out between punches">
                <select value={f.deductGaps === null || f.deductGaps === undefined ? "" : String(f.deductGaps)} onChange={(e) => setF({ ...f, deductGaps: e.target.value === "" ? null : e.target.value === "true" })}>
                  <option value="">{f.payType === "monthly" ? "Monthly staff: not taken off (first to last punch)" : "Hourly staff: taken off (lunch, going out)"}</option>
                  <option value="true">Always taken off</option>
                  <option value="false">Never — count first to last punch</option>
                </select>
              </Field>
            </div>
            {(f.deductGaps === false || (f.deductGaps !== true && f.payType === "monthly")) && (
              <Field label="Lunch break to deduct (minutes)" hint="Taken off a day of 4+ hours when they don't punch out for lunch. 0 if lunch is paid">
                <input type="number" min="0" max="240" value={f.breakMinutes} onChange={set("breakMinutes")} />
              </Field>
            )}
            <div className="row-2">
              <Field label="Joined on">
                <input type="date" value={f.joinDate} onChange={set("joinDate")} />
              </Field>
              <Field label="Left on">
                <input type="date" value={f.leftDate} onChange={set("leftDate")} />
              </Field>
            </div>
            <div className="row-2">
              <Field label="Phone">
                <input value={f.phone} onChange={set("phone")} />
              </Field>
              {devs?.devices?.length > 1 ? (
                <Field label="Machine">
                  <select value={f.devId} onChange={set("devId")}>
                    <option value="">Any of this company's machines</option>
                    {devs.devices.map((d) => (
                      <option key={d.devId} value={d.devId}>
                        {d.name || d.devId}
                      </option>
                    ))}
                  </select>
                </Field>
              ) : (
                <Field label="Notes">
                  <input value={f.notes} onChange={set("notes")} />
                </Field>
              )}
            </div>
            {f._id && (
              <label className="small">
                <input type="checkbox" checked={!!f.active} onChange={set("active")} /> Working here (untick when they leave)
              </label>
            )}
          </>
        )}
      </Modal>
      <Confirm open={!!del} title={`Remove ${del?.name}?`} text="Someone with attendance on record is only marked as left (from today), so past months and payslips stay the same." confirmLabel="Remove" onConfirm={remove} onCancel={() => setDel(null)} />
    </div>
  );
}

function Machines({ devs, reload }) {
  const [f, setF] = useState(null);
  const [del, setDel] = useState(null);
  const [from, setFrom] = useState(`${today().slice(0, 4)}-${today().slice(5, 7)}-01`);
  useEffect(() => {
    const t = setInterval(reload, 15000);
    return () => clearInterval(t);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!devs) return <Spinner />;
  const add = async () => {
    try {
      await api.post("/attendance/devices", f);
      toast("Machine added — its staff list and this year's punches are being fetched");
      setF(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const fetchIt = async (d, what) => {
    try {
      await api.post(`/attendance/devices/${d._id}/fetch`, { what, from: what === "logs" ? from : "" });
      toast(what === "logs" ? "Asked the machine for its punches — they arrive within a minute" : what === "users" ? "Asked the machine for its staff list" : "Machine clock will be set to the current time");
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const remove = async () => {
    await api.delete(`/attendance/devices/${del._id}`).catch((e) => toast(errMsg(e), "error"));
    setDel(null);
    reload();
  };
  return (
    <>
      <div className="card" style={{ marginBottom: 14 }}>
        <h4 className="section-title" style={{ marginTop: 0 }}>
          Connect the machine (once)
        </h4>
        <ol className="small" style={{ marginTop: 0, paddingLeft: 18 }}>
          <li>
            On the machine: <strong>Menu → Settings → Network</strong> (log in as the machine's admin).
          </li>
          <li>
            <strong>ServerIP</strong>: <code style={{ fontSize: 14 }}>{devs.serverIp || "(the server's IP)"}</code> and <strong>ServerPort</strong>: <code style={{ fontSize: 14 }}>80</code>. Leave the rest as it is.
          </li>
          <li>Restart the machine (or wait a minute). It shows up below as waiting — click Add. Its punches, old and new, then come here.</li>
          <li>
            Never use <strong>Settings → Initial</strong> on the machine: Reset Default and Delete All… erase fingerprints and punches.
          </li>
        </ol>
        {devs.waiting.map((w) => (
          <div key={w.devId} className="alert alert-success" style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap" }}>
            Machine <strong>{w.devId}</strong> {w.model && `(${w.model})`} is talking to OrdexaGo · {ist(w.lastSeen)}
            <button className="btn btn-sm btn-primary" onClick={() => setF({ devId: w.devId, name: "" })}>
              Add to this company
            </button>
          </div>
        ))}
        <button className="btn" onClick={() => setF({ devId: "", name: "" })}>
          + Add a machine by its Cloud ID
        </button>
      </div>
      {devs.devices.map((d) => (
        <div key={d._id} className="card" style={{ marginBottom: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div>
              <strong>{d.name || "Biometric machine"}</strong> <span className="muted small">Cloud ID {d.devId}</span>{" "}
              {d.online ? <span className="pill pill-green">Online</span> : d.lastSeen ? <span className="pill pill-red">Offline</span> : <span className="pill pill-amber">Not connected yet</span>}
              <div className="small muted">
                Last contact {ist(d.lastSeen)} · last punch {ist(d.lastPunch)} {d.firmware && `· ${d.firmware}`} {d.waiting ? `· ${d.waiting} request(s) waiting for the machine` : ""}
              </div>
              {d.lastPull?.at && (
                <div className="small muted">
                  Last fetch {ist(d.lastPull.at)}: {d.lastPull.logs || 0} new punch(es){d.lastPull.error && <span style={{ color: "#b91c1c" }}> · {d.lastPull.error}</span>}
                </div>
              )}
            </div>
            <button className="link-btn small" onClick={() => setDel(d)}>
              Remove
            </button>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 10 }}>
            <span className="small">Fetch punches from</span>
            <input type="date" value={from} max={today()} onChange={(e) => setFrom(e.target.value)} />
            <button className="btn btn-sm" onClick={() => fetchIt(d, "logs")}>
              Fetch punches
            </button>
            <button className="btn btn-sm" onClick={() => fetchIt(d, "users")}>
              Fetch staff list
            </button>
            <button className="btn btn-sm" onClick={() => fetchIt(d, "time")}>
              Set machine clock
            </button>
          </div>
          {d.users.length > 0 && (
            <p className="small muted" style={{ marginBottom: 0 }}>
              Staff on the machine ({d.users.length}): {d.users.map((u) => `${u.userId}${u.name ? ` ${u.name}` : ""}`).join(", ")}
            </p>
          )}
        </div>
      ))}
      <Modal open={!!f} title="Add biometric machine" onClose={() => setF(null)} footer={<button className="btn btn-primary" disabled={!f?.devId} onClick={add}>Add</button>}>
        {f && (
          <>
            <Field label="Cloud ID" hint="Menu → Cloud ID on the machine, e.g. C260646313273530">
              <input value={f.devId} onChange={(e) => setF({ ...f, devId: e.target.value.trim().toUpperCase() })} />
            </Field>
            <Field label="Name (optional)">
              <input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="e.g. Godown gate" />
            </Field>
            <p className="small muted">If some staff are paid by your other company, add the same machine there too; each company sees only its own staff.</p>
          </>
        )}
      </Modal>
      <Confirm open={!!del} title="Remove this machine?" text="Its punches stay saved; it just stops showing for this company. You can add it back any time." confirmLabel="Remove" onConfirm={remove} onCancel={() => setDel(null)} />
    </>
  );
}

function Holidays() {
  const [list, setList] = useState(null);
  const [n, setN] = useState({ date: "", name: "" });
  useEffect(() => {
    api.get("/attendance/settings").then((r) => setList(r.data.holidays || []));
  }, []);
  const save = async (next) => {
    try {
      const { data } = await api.put("/attendance/settings", { holidays: next });
      setList(data.holidays);
      setN({ date: "", name: "" });
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  if (!list) return <Spinner />;
  return (
    <div className="card">
      <p className="muted small" style={{ marginTop: 0 }}>
        Paid holidays (Eid, Independence Day…): paid like the weekly off to staff whose weekly off is paid; work on a holiday is overtime.
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
        <input type="date" value={n.date} onChange={(e) => setN({ ...n, date: e.target.value })} />
        <input value={n.name} onChange={(e) => setN({ ...n, name: e.target.value })} placeholder="Holiday name" />
        <button className="btn btn-primary" disabled={!n.date || list.some((h) => h.date === n.date)} onClick={() => save([...list, n])}>
          Add
        </button>
      </div>
      {list.length ? (
        <table className="table compact">
          <tbody>
            {list.map((h) => (
              <tr key={h.date}>
                <td>{new Date(`${h.date}T00:00:00Z`).toLocaleDateString("en-IN", { weekday: "short", day: "2-digit", month: "short", year: "numeric", timeZone: "UTC" })}</td>
                <td>{h.name}</td>
                <td>
                  <button className="link-btn small" onClick={() => save(list.filter((x) => x.date !== h.date))}>
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="muted small">No holidays added.</p>
      )}
    </div>
  );
}
