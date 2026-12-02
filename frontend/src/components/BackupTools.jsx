import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import { Field, Spinner, toast } from "./ui";

// Superadmin → Backups: Google Drive copy, download a backup, Excel books, check a backup and restore one company.
const ist = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "");
const day = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric" }) : "");
const nice = (f) => (f ? `${f.slice(8, 10)}-${f.slice(5, 7)}-${f.slice(0, 4)} ${f.slice(11, 13)}:${f.slice(13, 15)}` : "");
const save = (blob, name) => {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
};

export default function BackupTools() {
  const { organization } = useAuth();
  const [drive, setDrive] = useState(null);
  const [client, setClient] = useState(null); // { clientId, clientSecret } while editing
  const [list, setList] = useState(null);
  const [busy, setBusy] = useState("");
  const [check, setCheck] = useState(null); // backup summary
  const [restore, setRestore] = useState(null); // { org, name, confirm, password }
  const [job, setJob] = useState(null);
  const load = () => {
    api.get("/superadmin/backup/drive").then((r) => setDrive(r.data)).catch(() => {});
    api.get("/superadmin/backup/list").then((r) => setList(r.data)).catch(() => setList([]));
  };
  useEffect(() => {
    load();
    const p = new URLSearchParams(window.location.search);
    if (p.get("drive") === "connected") toast("Google Drive connected — tonight's backup will be copied there");
    if (p.get("drive") === "error") toast(`Google Drive: ${p.get("reason") || "couldn't connect"}`, "error");
  }, []);

  const connect = async () => {
    try {
      const { data } = await api.get("/superadmin/backup/drive/auth-url");
      window.location.href = data.url;
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const saveClient = async () => {
    try {
      const { data } = await api.put("/superadmin/backup/drive/client", client);
      setDrive(data);
      setClient(null);
      toast("Saved");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const disconnect = async () => {
    await api.delete("/superadmin/backup/drive").catch(() => {});
    load();
  };
  const download = async (f) => {
    setBusy(`d${f}`);
    try {
      const r = await api.get(`/superadmin/backup/download/${f}`, { responseType: "blob" });
      save(r.data, `OrdexaGo-backup-${f}.oxbk`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const excel = async () => {
    setBusy("x");
    try {
      const r = await api.get("/superadmin/backup/excel", { params: { org: organization?._id }, responseType: "blob" });
      save(r.data, `${organization?.name || "Company"} - books ${new Date().toISOString().slice(0, 10)}.xlsx`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const doCheck = async ({ folder, file }) => {
    setBusy("c");
    setCheck(null);
    setRestore(null);
    try {
      const { data } = file
        ? await api.post("/superadmin/backup/check", file, { headers: { "Content-Type": "application/octet-stream" }, timeout: 0 })
        : await api.post("/superadmin/backup/check", null, { params: { folder } });
      setCheck(data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const doRestore = async () => {
    setBusy("r");
    try {
      const { data } = await api.post("/superadmin/backup/restore", { upload: check.upload, org: restore.org, confirm: restore.confirm, password: restore.password });
      setJob({ status: "running", step: "Starting" });
      for (;;) {
        await new Promise((r) => setTimeout(r, 2500));
        try {
          const j = (await api.get(`/superadmin/backup/restore/${data.job}`)).data;
          setJob(j);
          if (j.status !== "running") break;
        } catch (e) {
          if (e.response?.status === 404) {
            setJob({ status: "done", step: "Restored. OrdexaGo has restarted — reload the page." });
            break;
          }
        }
      }
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };

  return (
    <>
      <div className="card" style={{ marginTop: 14 }}>
        <h4 className="section-title" style={{ marginTop: 0 }}>
          Copy to Google Drive (for your laptop) {drive?.connected && <span className="pill pill-green small">Connected · {drive.email}</span>}
        </h4>
        {!drive ? (
          <Spinner />
        ) : (
          <>
            <p className="muted small">
              After each nightly backup, OrdexaGo puts in your Google Drive folder <strong>{drive.folder}</strong>: the backup as one file (<code>.oxbk</code>, still encrypted) and an Excel workbook of each of your companies' books.
              With Google Drive for desktop on the laptop, they appear in a normal folder there every morning. 30 days are kept. OrdexaGo can only see the files it puts there.
            </p>
            {drive.last && (
              <div className={`alert ${drive.last.ok ? "alert-success" : "alert-error"}`}>
                {drive.last.ok ? `Last copy OK · ${ist(drive.last.at)} · ${drive.last.files} file(s), backup ${drive.last.mb} MB` : `Last copy FAILED · ${ist(drive.last.at)} · ${drive.last.error}`}
              </div>
            )}
            {drive.error && !drive.last && <div className="alert alert-error">{drive.error}</div>}
            {client ? (
              <div className="row-2" style={{ marginBottom: 8 }}>
                <Field label="Google OAuth client ID">
                  <input value={client.clientId} onChange={(e) => setClient({ ...client, clientId: e.target.value })} />
                </Field>
                <Field label="Client secret" hint={drive.ownClient ? "Saved — type to replace" : ""}>
                  <input type="password" value={client.clientSecret} onChange={(e) => setClient({ ...client, clientSecret: e.target.value })} autoComplete="new-password" />
                </Field>
              </div>
            ) : null}
            <p className="muted small">
              In Google Cloud, the OAuth client must allow this redirect URI: <code>{drive.redirectUri}</code>, have the Google Drive API enabled, and its consent screen set to "In production" (otherwise Google stops the access after 7 days).
              {drive.hasClient && !drive.ownClient ? " Using the Google client already set up for Gmail." : ""}
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {client ? (
                <>
                  <button className="btn btn-primary" onClick={saveClient}>
                    Save
                  </button>
                  <button className="btn" onClick={() => setClient(null)}>
                    Cancel
                  </button>
                </>
              ) : (
                <>
                  {!drive.connected ? (
                    <button className="btn btn-primary" disabled={!drive.hasClient} onClick={connect}>
                      Connect Google Drive
                    </button>
                  ) : (
                    <button className="btn" onClick={disconnect}>
                      Disconnect
                    </button>
                  )}
                  <button className="btn" onClick={() => setClient({ clientId: "", clientSecret: "" })}>
                    {drive.hasClient ? "Use another Google client" : "Add Google OAuth client"}
                  </button>
                </>
              )}
            </div>
          </>
        )}
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <h4 className="section-title" style={{ marginTop: 0 }}>
          Books in Excel
        </h4>
        <p className="muted small">
          Every report (Trial Balance, P&amp;L, Balance Sheet, Day Book, ledgers, GST, stock, ageing…) for this financial year and every transaction (invoices and their lines, bills, payments, credit notes, expenses,
          journals, stock adjustments) plus customers, vendors and items — one sheet each, sorted by date, with filters. Opens in Excel on any computer.
        </p>
        <button className="btn" disabled={busy === "x"} onClick={excel}>
          {busy === "x" ? "Making…" : `Download ${organization?.name || "this company"}'s books now`}
        </button>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <h4 className="section-title" style={{ marginTop: 0 }}>
          Download, check or restore a backup
        </h4>
        {list === null ? (
          <Spinner />
        ) : !list.length ? (
          <p className="muted small">No backups on the server yet.</p>
        ) : (
          <div className="table-wrap" style={{ maxHeight: 260, overflow: "auto", marginBottom: 10 }}>
            <table className="table compact">
              <tbody>
                {list.map((f) => (
                  <tr key={f}>
                    <td>{nice(f)} IST</td>
                    <td style={{ textAlign: "right" }}>
                      <button className="link-btn small" disabled={!!busy} onClick={() => download(f)}>
                        {busy === `d${f}` ? "Preparing…" : "Download"}
                      </button>
                      {" · "}
                      <button className="link-btn small" disabled={!!busy} onClick={() => doCheck({ folder: f })}>
                        Check / restore
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <label className="small">
          Or a backup file from your laptop / Google Drive (<code>.oxbk</code>):
          <input type="file" accept=".oxbk" disabled={!!busy} onChange={(e) => e.target.files?.[0] && doCheck({ file: e.target.files[0] })} style={{ display: "block" }} />
        </label>
        {busy === "c" && <p className="muted small">Opening and checking the backup…</p>}

        {check && (
          <div style={{ marginTop: 12 }}>
            <div className="alert alert-success">
              ✓ Backup of {ist(check.createdAt)} IST opened and checked: {check.records.toLocaleString("en-IN")} records, nothing damaged.
            </div>
            <table className="table compact">
              <thead>
                <tr>
                  <th>Company in the backup</th>
                  <th className="num">Invoices</th>
                  <th>Last invoice</th>
                  <th className="num">Bills</th>
                  <th>Last bill</th>
                  <th className="num">Items</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {check.companies.map((c) => (
                  <tr key={c._id}>
                    <td>
                      <strong>{c.name}</strong>
                      <div className="muted small">{c.gstin}</div>
                    </td>
                    <td className="num">{c.invoices}</td>
                    <td className="small">{c.lastInvoice ? `${c.lastInvoice.number} · ${day(c.lastInvoice.date)}` : "—"}</td>
                    <td className="num">{c.bills}</td>
                    <td className="small">{c.lastBill ? `${c.lastBill.number} · ${day(c.lastBill.date)}` : "—"}</td>
                    <td className="num">{c.items}</td>
                    <td>
                      <button className="btn btn-sm btn-danger" disabled={!!busy || job?.status === "running"} onClick={() => setRestore({ org: c._id, name: c.name, confirm: "", password: "" })}>
                        Restore this company…
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {restore && !job && (
          <div className="card" style={{ marginTop: 12, borderColor: "#b91c1c" }}>
            <h4 style={{ marginTop: 0, color: "#b91c1c" }}>Restore {restore.name} to {ist(check.createdAt)}?</h4>
            <ul className="small" style={{ marginTop: 0 }}>
              <li>
                Everything in <strong>{restore.name}</strong> goes back to how it was in this backup. Anything entered after {ist(check.createdAt)} (invoices, bills, payments, orders, stock…) is replaced.
              </li>
              <li>First, a fresh backup of the data as it is now is taken (and copied to Google Drive), so this can be undone by restoring that one.</li>
              <li>Other companies, logins, users, roles and saved connections (Shopify, Amazon, couriers, email, GST) are not touched.</li>
              <li>OrdexaGo restarts when it's done — everyone using it sees a short break.</li>
            </ul>
            <div className="row-2">
              <Field label={`Type the company name: ${restore.name}`}>
                <input value={restore.confirm} onChange={(e) => setRestore({ ...restore, confirm: e.target.value })} />
              </Field>
              <Field label="Your password">
                <input type="password" value={restore.password} onChange={(e) => setRestore({ ...restore, password: e.target.value })} autoComplete="current-password" />
              </Field>
            </div>
            <div style={{ display: "flex", gap: 8 }}>
              <button className="btn btn-danger" disabled={busy === "r" || restore.confirm.trim().toLowerCase() !== restore.name.trim().toLowerCase() || !restore.password} onClick={doRestore}>
                Restore now
              </button>
              <button className="btn" onClick={() => setRestore(null)}>
                Cancel
              </button>
            </div>
          </div>
        )}
        {job && (
          <div className={`alert ${job.status === "failed" ? "alert-error" : job.status === "done" ? "alert-success" : ""}`} style={{ marginTop: 12 }}>
            {job.status === "failed" ? `Restore failed: ${job.error}` : job.step}
            {job.result && ` · ${job.result.records.toLocaleString("en-IN")} records restored`}
            {job.status === "done" && (
              <div>
                <button className="btn btn-sm" onClick={() => window.location.reload()}>
                  Reload
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </>
  );
}
