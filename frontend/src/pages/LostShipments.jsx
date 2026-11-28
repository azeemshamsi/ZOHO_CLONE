import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";
import { money } from "../lib/format";
import { PageHeader, Spinner, toast } from "../components/ui";

// Store → Lost Shipments: parcels stuck in transit, RTOs not received and returns not closed for more than N days
// (default 10) — probably lost; raise a claim with the courier.
const fmt = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }) : "");
const KIND_LABEL = { in_transit: "In transit too long", rto: "RTO not received", return_open: "Return not closed" };
const KIND_COLOR = { in_transit: "#b45309", rto: "#b91c1c", return_open: "#6d28d9" };

export function LostShipments() {
  const { user } = useAuth();
  const canEdit = can(user, "store_shipping", "full") || can(user, "store_cod", "full");
  const [sel, setSel] = useState(new Set());
  const [mark, setMark] = useState(null); // { date, amount, ref, note }
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [f, setF] = useState({ show: "open", days: "10", kind: "all", account: "", courier: "", payment: "", from: "", to: "", q: "" });
  const [d, setD] = useState(null);
  const params = () => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== "" && v !== "all"));
  useEffect(() => {
    const t = setTimeout(
      () =>
        api
          .get("/shopify/lost", { params: params() })
          .then((r) => {
            setD(r.data);
            setSel(new Set());
          })
          .catch((e) => toast(errMsg(e), "error")),
      f.q || f.days ? 300 : 0,
    );
    return () => clearTimeout(t);
  }, [JSON.stringify(f), version]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const download = async () => {
    try {
      const r = await api.get("/shopify/lost/export", { params: params(), responseType: "blob" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(r.data);
      a.download = `lost-shipments-${new Date().toISOString().slice(0, 10)}.xlsx`;
      a.click();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const t = d?.totals;
  const reload = () => setVersion((v) => v + 1); // same filters, fetch again
  const save = async (undo) => {
    setBusy(true);
    try {
      const { data } = await api.post("/shopify/lost/reimbursed", { ids: [...sel], undo, ...(undo ? {} : mark) });
      toast(undo ? `${data.done} shipment(s) back on the lost list` : `${data.done} shipment(s) marked reimbursed`);
      setMark(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const rows = d?.rows || [];
  const allOn = rows.length > 0 && rows.every((r) => sel.has(r._id));
  const toggle = (id) =>
    setSel((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });

  return (
    <div>
      <PageHeader title="Lost Shipments" subtitle={`Orders from 1 April 2026 stuck in transit, RTO not received or return not closed for more than ${d?.days || f.days} days — probably lost.`}>
        <button className="btn btn-primary" onClick={download}>
          Download Excel
        </button>
      </PageHeader>

      {t && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12, marginBottom: 16 }}>
          {[
            ["all", "All probably lost", t.all],
            ["in_transit", KIND_LABEL.in_transit, t.in_transit],
            ["rto", KIND_LABEL.rto, t.rto],
            ["return_open", KIND_LABEL.return_open, t.return_open],
          ].map(([k, label, n]) => (
            <button
              key={k}
              className="card"
              onClick={() => setF((x) => ({ ...x, kind: k }))}
              style={{ padding: 14, textAlign: "left", cursor: "pointer", border: f.kind === k ? "2px solid var(--brand, #1d4ed8)" : undefined }}
            >
              <div className="muted small">{label}</div>
              <div style={{ fontSize: 22, fontWeight: 700, color: k === "all" ? undefined : KIND_COLOR[k] }}>{n}</div>
            </button>
          ))}
        </div>
      )}

      <div className="card" style={{ padding: 12, marginBottom: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <select value={f.show} onChange={set("show")} title="Reimbursed = the courier paid for the loss">
          <option value="open">Not reimbursed</option>
          <option value="reimbursed">Reimbursed by courier{t?.reimbursed ? ` (${t.reimbursed})` : ""}</option>
          <option value="all">Both</option>
        </select>
        <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
          Stuck more than
          <input type="number" min="1" max="365" value={f.days} onChange={set("days")} style={{ width: 64 }} /> days
        </label>
        <select value={f.kind} onChange={set("kind")}>
          <option value="all">All problems</option>
          <option value="in_transit">{KIND_LABEL.in_transit}</option>
          <option value="rto">{KIND_LABEL.rto}</option>
          <option value="return_open">{KIND_LABEL.return_open}</option>
        </select>
        <select value={f.account} onChange={set("account")}>
          <option value="">All courier accounts</option>
          {(d?.accounts || []).map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <select value={f.courier} onChange={set("courier")}>
          <option value="">All couriers</option>
          {(d?.couriers || []).map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <select value={f.payment} onChange={set("payment")}>
          <option value="">COD + prepaid</option>
          <option value="COD">COD</option>
          <option value="Part-paid">Part-paid</option>
          <option value="Prepaid">Prepaid</option>
        </select>
        <span className="small muted">Ordered</span>
        <input type="date" value={f.from} min="2026-04-01" onChange={set("from")} />
        <span className="muted">to</span>
        <input type="date" value={f.to} min="2026-04-01" onChange={set("to")} />
        <input value={f.q} onChange={set("q")} placeholder="Order no. / AWB / customer / city" style={{ width: 210 }} />
      </div>

      {canEdit && sel.size > 0 && (
        <div className="bulk-bar" style={{ marginBottom: 8, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <strong>{sel.size} selected</strong>
          {!mark ? (
            <>
              {rows.some((r) => sel.has(r._id) && !r.reimbursed) && (
                <button className="btn btn-sm btn-primary" onClick={() => setMark({ date: new Date(Date.now() + 19800000).toISOString().slice(0, 10), amount: "", ref: "", note: "" })}>
                  Mark reimbursed by courier
                </button>
              )}
              {rows.some((r) => sel.has(r._id) && r.reimbursed) && (
                <button className="btn btn-sm" disabled={busy} onClick={() => save(true)}>
                  Undo reimbursed
                </button>
              )}
            </>
          ) : (
            <>
              <input type="date" value={mark.date} onChange={(e) => setMark({ ...mark, date: e.target.value })} title="Date the courier paid" />
              {sel.size === 1 ? (
                <input type="number" min="0" step="0.01" value={mark.amount} onChange={(e) => setMark({ ...mark, amount: e.target.value })} placeholder="Amount paid (₹)" style={{ width: 130 }} />
              ) : (
                <span className="small muted">amount = each order's value</span>
              )}
              <input value={mark.ref} onChange={(e) => setMark({ ...mark, ref: e.target.value })} placeholder="Claim / UTR / credit note no." style={{ width: 190 }} />
              <input value={mark.note} onChange={(e) => setMark({ ...mark, note: e.target.value })} placeholder="Note (optional)" style={{ width: 150 }} />
              <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => save(false)}>
                {busy ? "Saving…" : "Save"}
              </button>
              <button className="link-btn" onClick={() => setMark(null)}>
                Cancel
              </button>
            </>
          )}
          <button className="link-btn" onClick={() => setSel(new Set())}>
            Clear
          </button>
        </div>
      )}

      {!d ? (
        <Spinner />
      ) : !rows.length ? (
        <div className="card" style={{ padding: 24 }}>
          <p className="muted" style={{ margin: 0 }}>No shipments stuck longer than {d.days} days for these filters.</p>
        </div>
      ) : (
        <>
          <p className="small muted" style={{ margin: "0 0 6px" }}>
            {t.shown} shipment{t.shown === 1 ? "" : "s"} · order value {money(t.value)}
          </p>
          <div className="card flush" style={{ overflowX: "auto" }}>
            <table className="table">
              <thead>
                <tr>
                  {canEdit && (
                    <th style={{ width: 34 }}>
                      <input type="checkbox" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(rows.map((r) => r._id)))} aria-label="Select all" />
                    </th>
                  )}
                  <th>Order</th>
                  <th>Problem</th>
                  <th className="num">Days</th>
                  <th>Last scan</th>
                  <th>Courier</th>
                  <th>AWB</th>
                  <th>Customer</th>
                  <th className="num">Value</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id} className={sel.has(r._id) ? "row-selected" : ""}>
                    {canEdit && (
                      <td>
                        <input type="checkbox" checked={sel.has(r._id)} onChange={() => toggle(r._id)} />
                      </td>
                    )}
                    <td>
                      <a href={`/shopify-orders?tab=all&q=${encodeURIComponent(r.name)}`}>
                        <strong>{r.name}</strong>
                      </a>
                      <div className="muted small">{fmt(r.orderDate)}</div>
                    </td>
                    <td>
                      {r.reimbursed ? (
                        <span className="tag" style={{ color: "#15803d", borderColor: "#15803d" }} title={[r.reimbursed.ref, r.reimbursed.note, r.reimbursed.byName && `by ${r.reimbursed.byName}`].filter(Boolean).join(" · ")}>
                          Reimbursed {money(r.reimbursed.amount)} · {fmt(r.reimbursed.at)}
                        </span>
                      ) : (
                        <span className="tag" style={{ color: KIND_COLOR[r.kind], borderColor: KIND_COLOR[r.kind] }}>
                          Probably lost
                        </span>
                      )}
                      <div className="small">{r.label}</div>
                      <div className="muted small">since {fmt(r.since)}</div>
                    </td>
                    <td className="num">
                      <strong>{r.days}</strong>
                    </td>
                    <td className="small">
                      {r.lastScan || <span className="muted">No scans</span>}
                      {r.lastScanAt && (
                        <div className="muted">
                          {fmt(r.lastScanAt)}
                          {r.quietDays !== null ? ` · ${r.quietDays} days ago` : ""}
                        </div>
                      )}
                    </td>
                    <td className="small">
                      {r.account}
                      {r.courier && r.courier !== r.account && <div className="muted">{r.courier}</div>}
                    </td>
                    <td className="mono small">{r.awbs.join(", ")}</td>
                    <td className="small">
                      {r.customer}
                      {r.city && <div className="muted">{r.city}</div>}
                    </td>
                    <td className="num">
                      {money(r.value)}
                      <div className="muted small">{r.payment}</div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
