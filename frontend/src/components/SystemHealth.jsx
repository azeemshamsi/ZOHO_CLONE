import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";

// Settings → System health (superadmin): server CPU / memory / disk, the app's own memory and speed, and the
// database size against the Oracle limit. Refreshes every 30 seconds while open.
function Meter({ label, percent, detail, warnAt = 80 }) {
  const p = percent === null || percent === undefined ? null : Math.max(0, Math.min(100, percent));
  const color = p === null ? "#9ca3af" : p >= 90 ? "#b91c1c" : p >= warnAt ? "#b45309" : "#15803d";
  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 13 }}>
        <span className="muted">{label}</span>
        <strong style={{ color }}>{p === null ? "—" : `${p}%`}</strong>
      </div>
      <div style={{ height: 8, borderRadius: 4, background: "var(--surface-2, #eef0f3)", overflow: "hidden", margin: "4px 0" }} role="meter" aria-valuenow={p ?? 0} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <div style={{ width: `${p ?? 0}%`, height: "100%", background: color, transition: "width .3s" }} />
      </div>
      <div className="small muted">{detail}</div>
    </div>
  );
}

export default function SystemHealth() {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(false);
  const load = (fresh) =>
    api
      .get("/system/health", { params: fresh ? { fresh: 1 } : {} })
      .then((r) => {
        setD(r.data);
        setErr("");
      })
      .catch((e) => setErr(errMsg(e)));
  useEffect(() => {
    load();
    const t = setInterval(() => load(), 30000);
    return () => clearInterval(t);
  }, []);
  const s = d?.server;
  const db = d?.database;
  return (
    <div className="card" style={{ padding: 16, marginBottom: 18 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
        <strong style={{ flex: 1 }}>System health</strong>
        {d && <span className="small muted">updated {new Date(d.at).toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}</span>}
        <button className="btn btn-sm" onClick={() => load(true)}>
          Refresh
        </button>
      </div>
      {err && <p className="small" style={{ color: "#b91c1c" }}>{err}</p>}
      {!d && !err && <p className="small muted">Loading…</p>}
      {d && (
        <>
          {d.warnings.length > 0 ? (
            <div className="alert" style={{ background: "#fef2f2", color: "#991b1b", marginBottom: 12 }}>
              ⚠ {d.warnings.join(" · ")}
            </div>
          ) : (
            <div className="small" style={{ color: "#15803d", marginBottom: 12 }}>
              ✓ Everything is within limits. You'll get an email if anything gets close.
            </div>
          )}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 16 }}>
            <Meter label="Database storage" percent={db?.percent} detail={db?.sizeGB !== null && db?.sizeGB !== undefined ? `${db.sizeGB} GB of ${db.limitGB} GB` : db?.error || "size not reported"} />
            <Meter label="Server memory" percent={s.memory.percent} warnAt={85} detail={`${s.memory.usedGB} GB of ${s.memory.totalGB} GB`} />
            <Meter label="Server disk" percent={s.disk?.percent} detail={s.disk ? `${s.disk.usedGB} GB of ${s.disk.totalGB} GB` : "—"} />
            <Meter label="Server CPU" percent={s.cpuPercent} detail={`${s.cpus} cores · load ${s.load.join(" / ")}`} />
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 12, marginTop: 16 }} className="small">
            <div>
              <div className="muted">App memory</div>
              <strong>{s.app.memoryMB} MB</strong> <span className="muted">(heap {s.app.heapMB} / {s.app.heapLimitMB} MB)</span>
            </div>
            <div>
              <div className="muted">Average response (15 min)</div>
              <strong>{s.app.avgMs} ms</strong> <span className="muted">· {s.app.requests15m} requests</span>
            </div>
            <div>
              <div className="muted">Slow / failed (15 min)</div>
              <strong>{s.app.slow15m}</strong> slow · <strong>{s.app.errors15m}</strong> errors
            </div>
            <div>
              <div className="muted">Response delay</div>
              <strong>{s.app.eventLoopDelayMs} ms</strong>
            </div>
            <div>
              <div className="muted">Uploaded files</div>
              <strong>{db?.files ? `${db.files.mb} MB` : "—"}</strong> {db?.files && <span className="muted">· {db.files.count} files</span>}
            </div>
            <div>
              <div className="muted">Running for</div>
              <strong>{s.app.uptimeHours} h</strong> <span className="muted">· server {s.uptimeHours} h</span>
            </div>
          </div>
          {db?.collections?.length > 0 && (
            <div style={{ marginTop: 14 }}>
              <button className="link-btn small" onClick={() => setOpen(!open)}>
                {open ? "Hide" : "Show"} what's using the database
              </button>
              {open && (
                <div style={{ overflowX: "auto", maxHeight: 320, marginTop: 8 }}>
                  <table className="table" style={{ fontSize: 13 }}>
                    <thead>
                      <tr>
                        <th>Data</th>
                        <th className="num">Records</th>
                        <th className="num">Size</th>
                      </tr>
                    </thead>
                    <tbody>
                      {db.collections.slice(0, 40).map((c) => (
                        <tr key={c.name}>
                          <td>{c.name}</td>
                          <td className="num">{c.count?.toLocaleString("en-IN") ?? "—"}</td>
                          <td className="num">{c.mb === null ? "—" : `${c.mb} MB`}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
