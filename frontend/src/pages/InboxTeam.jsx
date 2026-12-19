// M9 — Inbox → Team: statistics (first reply, chats per person, what customers wanted), auto-assign in turn,
// each person's working hours, the weekly inbox report and Meta's data-deletion requests.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Field, toast } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const fmtMin = (m) => (m == null ? "—" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`);
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");

export default function InboxTeam() {
  const { user } = useAuth();
  const admin = can(user, "marketing", "full");
  const [days, setDays] = useState(7);
  const [d, setD] = useState(null);
  const [users, setUsers] = useState([]);
  const [s, setS] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () =>
    api
      .get("/inbox/team", { params: { days } })
      .then((r) => {
        setD(r.data);
        const x = r.data.settings || {};
        setS({ autoAssign: !!x.autoAssign, members: x.members || [], hours: x.hours || {}, weeklyReport: { on: !!x.weeklyReport?.on, to: (x.weeklyReport?.to || []).join(", ") } });
      })
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, [days]);
  useEffect(() => {
    api.get("/inbox/users").then((r) => setUsers(r.data)).catch(() => {});
  }, []);
  if (!d || !s) return <Spinner />;
  const st = d.stats;
  const toggleMember = (id) => setS({ ...s, members: s.members.includes(id) ? s.members.filter((x) => x !== id) : [...s.members, id] });
  const setHours = (id, patch) => setS({ ...s, hours: { ...s.hours, [id]: { days: [1, 2, 3, 4, 5, 6], from: "10:00", to: "19:00", ...(s.hours[id] || {}), ...patch } } });
  const save = async () => {
    setBusy(true);
    try {
      const hours = {};
      for (const [k, v] of Object.entries(s.hours)) if (s.members.includes(k) && v) hours[k] = { days: v.days || [], from: v.from || "", to: v.to || "" };
      await api.put("/inbox/team", { autoAssign: s.autoAssign, members: s.members, hours, weeklyReport: { on: s.weeklyReport.on, to: s.weeklyReport.to.split(/[,\s]+/).filter(Boolean) } });
      toast("Saved");
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const done = async (id) => {
    try {
      await api.post(`/inbox/team/privacy/${id}/done`);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const base = window.location.origin;
  return (
    <div className="page">
      <PageHeader title="Inbox team" subtitle="How fast customers get answers, who handles which chats, and how new chats are shared out.">
        <Link className="btn" to="/inbox">Back to Inbox</Link>
        {admin && <button className="btn btn-primary" disabled={busy} onClick={save}>Save</button>}
      </PageHeader>

      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          <h3 style={{ margin: 0 }}>Statistics</h3>
          <div className="seg">
            {[[1, "Today (24 h)"], [7, "7 days"], [30, "30 days"]].map(([n, l]) => <button key={n} className={days === n ? "on" : ""} onClick={() => setDays(n)}>{l}</button>)}
          </div>
        </div>
        <div style={{ display: "flex", gap: 32, flexWrap: "wrap", margin: "14px 0" }}>
          <div><div className="muted">Chats with a customer message</div><b style={{ fontSize: 20 }}>{st.chats}</b></div>
          <div><div className="muted">Still waiting for a reply</div><b style={{ fontSize: 20 }}>{st.unanswered}</b></div>
          <div><div className="muted">Typical first reply</div><b style={{ fontSize: 20 }}>{fmtMin(st.medianFirstReplyMin)}</b></div>
          <div><div className="muted">Answered within 15 min</div><b style={{ fontSize: 20 }}>{st.within15 != null ? `${st.within15}%` : "—"}</b></div>
        </div>
        <table className="table">
          <thead><tr><th>Person</th><th>Chats handled</th><th>Replies</th><th>Typical first reply</th></tr></thead>
          <tbody>
            {st.people.length ? st.people.map((p) => <tr key={p.user}><td>{p.name}</td><td>{p.chats}</td><td>{p.replies}</td><td>{fmtMin(p.medianFirstReplyMin)}</td></tr>) : <tr><td colSpan={4} className="muted">No staff replies in this period.</td></tr>}
          </tbody>
        </table>
        <p className="muted small" style={{ marginTop: 8 }}>
          What customers wanted: {Object.keys(st.intents || {}).length ? Object.entries(st.intents).map(([k, n]) => `${d.intents[k] || k} ${n}`).join(" · ") : "—"}. First reply counts from the customer's message to the next reply typed by staff; auto-replies and notes don't count.
        </p>
      </div>

      <fieldset disabled={!admin} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Auto-assign and working hours</h3>
          <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 6 }}>
            <input type="checkbox" checked={s.autoAssign} onChange={(e) => setS({ ...s, autoAssign: e.target.checked })} /> Give each new unassigned chat to the next person on duty, in turn
          </label>
          <p className="muted small" style={{ marginTop: 0 }}>Comment threads aren't assigned. A chat already assigned is never moved. If nobody ticked is on duty, the chat stays unassigned.</p>
          <table className="table">
            <thead><tr><th>In turn</th><th>Person</th><th>Working days</th><th>From</th><th>To</th></tr></thead>
            <tbody>
              {users.map((u) => {
                const on = s.members.includes(u._id);
                const h = s.hours[u._id];
                return (
                  <tr key={u._id}>
                    <td><input type="checkbox" checked={on} onChange={() => toggleMember(u._id)} aria-label={`${u.name} in turn`} /></td>
                    <td>{u.name}</td>
                    <td>
                      {on ? (
                        <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                          {DAYS.map((l, i) => {
                            const ds = h?.days ?? [0, 1, 2, 3, 4, 5, 6];
                            return (
                              <label key={i} className="small" style={{ display: "flex", gap: 2, alignItems: "center" }}>
                                <input type="checkbox" checked={ds.includes(i)} onChange={() => setHours(u._id, { days: ds.includes(i) ? ds.filter((x) => x !== i) : [...ds, i].sort() })} />
                                {l}
                              </label>
                            );
                          })}
                        </div>
                      ) : <span className="muted small">—</span>}
                    </td>
                    <td>{on && <input type="time" value={h?.from || ""} onChange={(e) => setHours(u._id, { from: e.target.value })} aria-label={`${u.name} from`} />}</td>
                    <td>{on && <input type="time" value={h?.to || ""} onChange={(e) => setHours(u._id, { to: e.target.value })} aria-label={`${u.name} to`} />}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted small">India time. Leave From and To empty for "any time on those days". A shift past midnight (e.g. 22:00–06:00) is fine.</p>
        </div>

        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Weekly report</h3>
          <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
            <input type="checkbox" checked={s.weeklyReport.on} onChange={(e) => setS({ ...s, weeklyReport: { ...s.weeklyReport, on: e.target.checked } })} /> Email the last 7 days' statistics every Monday at 9 am
          </label>
          <Field label="Send to" hint="Email addresses, separated by commas. Sent from your company email (Settings → Email).">
            <input value={s.weeklyReport.to} onChange={(e) => setS({ ...s, weeklyReport: { ...s.weeklyReport, to: e.target.value } })} placeholder="owner@woodentwist.com" />
          </Field>
        </div>
      </fieldset>

      <div className="card" style={{ padding: 16 }}>
        <h3 style={{ marginTop: 0 }}>Meta data requests</h3>
        <p className="muted small" style={{ marginTop: 0 }}>
          For Meta App Review, enter these in your Meta app (App settings → Basic / Facebook Login settings): Data deletion callback <code>{base}/api/public/meta/data-deletion</code> and Deauthorize callback <code>{base}/api/public/meta/deauthorize</code>.
          When someone asks Meta to delete their data, their chats here are closed and labelled "data-deletion-request"; nothing is deleted automatically. Clear what's needed, then mark it done — the person's status page then says "Completed".
        </p>
        {!d.privacy.length ? (
          <p className="muted">No requests.</p>
        ) : (
          <table className="table">
            <thead><tr><th>Received</th><th>Kind</th><th>Code</th><th>Chats</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {d.privacy.map((r) => (
                <tr key={r.id}>
                  <td>{when(r.at)}</td>
                  <td>{r.kind === "deletion" ? "Delete my data" : "Removed the app"}</td>
                  <td><code>{r.code}</code></td>
                  <td>{r.conversations}</td>
                  <td>{r.status === "done" ? `Done ${when(r.doneAt)} (${r.doneBy})` : "To do"}</td>
                  <td>{admin && r.status !== "done" && r.kind === "deletion" && <button className="btn btn-sm" onClick={() => done(r.id)}>Mark Done</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
