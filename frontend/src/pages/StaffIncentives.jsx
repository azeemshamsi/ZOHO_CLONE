import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";
import { money } from "../lib/format";
import { PageHeader, Spinner, toast } from "../components/ui";
import { readForUpload } from "../lib/upload";

// Store → Staff Incentives: staff claim the orders they converted (abandoned cart / chat → payment into the bank
// account); an admin approves; once delivered the incentive (default 1% of the order value) is payable.
const fmt = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }) : "");
const today = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
export const INC_SOURCES = [
  ["abandoned", "Abandoned cart"],
  ["chat", "Chat"],
  ["other", "Other follow-up"],
];
const STATE_COLOR = { awaiting_approval: "#b45309", awaiting_delivery: "#1d4ed8", payable: "#15803d", paid: "#6b7280", not_eligible: "#b91c1c", rejected: "#b91c1c" };

// The claim form, also used on an order's page. `order` = order number or id; onDone after a save.
export function ClaimForm({ order: fixed, isAdmin, onDone, onCancel }) {
  const [order, setOrder] = useState(fixed || "");
  const [info, setInfo] = useState(null);
  const [staff, setStaff] = useState(null);
  const [c, setC] = useState({ source: "abandoned", bankAmount: "", note: "", user: "" });
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState(null); // payment screenshot, when the order has none
  useEffect(() => {
    if (!order.trim()) return setInfo(null);
    const t = setTimeout(
      () =>
        api
          .get("/shopify/incentives/lookup", { params: { order: order.trim() } })
          .then((r) => {
            setInfo(r.data);
            const cl = r.data.claim;
            setC((x) => ({ ...x, ...(cl ? { source: cl.source, bankAmount: cl.bankAmount || "", note: cl.note || "", user: cl.staff } : { bankAmount: r.data.prepaid || "" }) }));
          })
          .catch((e) => setInfo({ error: errMsg(e) })),
      fixed ? 0 : 400,
    );
    return () => clearTimeout(t);
  }, [order]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (isAdmin)
      api
        .get("/shopify/incentives/staff")
        .then((r) => setStaff(r.data))
        .catch(() => setStaff([]));
  }, [isAdmin]);
  const save = async () => {
    setBusy(true);
    try {
      let file = null;
      if (proof && !info.proofs) {
        if (proof.size > 10 * 1024 * 1024) throw new Error(`${proof.name} is over 10 MB`);
        const u = await readForUpload(proof);
        file = { name: u.name || proof.name || "payment.png", type: u.type || "", data: u.data };
      }
      await api.post("/shopify/incentives/claim", { order: info._id, source: c.source, bankAmount: Number(c.bankAmount) || 0, note: c.note, user: isAdmin ? c.user || "" : "", proof: file });
      toast(`${info.name} claimed — waiting for an admin to approve`);
      onDone?.();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const taken = info?.claim && !info.mine && !isAdmin;
  return (
    <div style={{ display: "grid", gap: 8 }}>
      {!fixed && (
        <label className="small">
          Order number
          <input value={order} onChange={(e) => setOrder(e.target.value)} placeholder="e.g. 200123" style={{ display: "block", width: 180 }} autoFocus />
        </label>
      )}
      {info?.error && <div className="small" style={{ color: "#b91c1c" }}>{info.error}</div>}
      {info && !info.error && (
        <>
          <div className="small">
            <strong>{info.name}</strong> · {fmt(info.orderDate)} · {info.customer} · {money(info.value)} {info.payment} · {info.status.replace(/_/g, " ")}
            <div className="muted">
              Incentive at {info.rate}%: <strong>{money(info.expected)}</strong> (payable after delivery) · payment proofs on the order: {info.proofs}
            </div>
            {info.claim && (
              <div style={{ color: taken ? "#b91c1c" : undefined }}>
                Claimed by {info.claim.staffName} · {info.claim.label}
              </div>
            )}
          </div>
          {!taken && (
            <>
              {isAdmin && (
                <label className="small">
                  Staff member
                  <select value={c.user} onChange={(e) => setC({ ...c, user: e.target.value })} style={{ display: "block" }}>
                    <option value="">Me</option>
                    {(staff || []).map((s) => (
                      <option key={s._id} value={s._id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                <label className="small">
                  Converted from
                  <select value={c.source} onChange={(e) => setC({ ...c, source: e.target.value })} style={{ display: "block" }}>
                    {INC_SOURCES.map(([k, l]) => (
                      <option key={k} value={k}>
                        {l}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="small">
                  Paid into bank (₹)
                  <input type="number" min="0" step="0.01" value={c.bankAmount} onChange={(e) => setC({ ...c, bankAmount: e.target.value })} style={{ display: "block", width: 130 }} />
                </label>
              </div>
              <label className="small">
                Note (UTR, chat name…)
                <input value={c.note} onChange={(e) => setC({ ...c, note: e.target.value })} maxLength={300} style={{ display: "block", width: "100%" }} />
              </label>
              {info.proofs > 0 ? (
                <div className="small" style={{ color: "#15803d" }}>
                  ✓ Payment screenshot already on the order ({info.proofs})
                </div>
              ) : (
                <label className="small">
                  Customer's payment screenshot <span style={{ color: "#b91c1c" }}>*</span>
                  <input type="file" accept="image/*,application/pdf" onChange={(e) => setProof(e.target.files?.[0] || null)} style={{ display: "block" }} />
                  <span className="muted">This order has no payment proof yet — it's saved on the order (and the Shopify order).</span>
                </label>
              )}
              <div style={{ display: "flex", gap: 8 }}>
                <button className="btn btn-primary btn-sm" disabled={busy || !(Number(c.bankAmount) > 0) || (!info.proofs && !proof)} onClick={save}>
                  {busy ? "Saving…" : info.claim ? "Update claim" : "Claim incentive"}
                </button>
                {onCancel && (
                  <button className="btn btn-sm" onClick={onCancel}>
                    Cancel
                  </button>
                )}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

export function StaffIncentives() {
  const { user } = useAuth();
  const canClaim = can(user, "store_orders.incentive", "full");
  const [f, setF] = useState({ state: "all", staff: "", source: "", from: "", to: "", q: "" });
  const [d, setD] = useState(null);
  const [version, setVersion] = useState(0);
  const [claiming, setClaiming] = useState(false);
  const [sel, setSel] = useState(new Set());
  const [act, setAct] = useState(null); // { kind: "reject" | "paid", reason, date, ref }
  const [busy, setBusy] = useState(false);
  const [rate, setRate] = useState(null);
  const params = () => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== "" && v !== "all"));
  useEffect(() => {
    const t = setTimeout(
      () =>
        api
          .get("/shopify/incentives", { params: params() })
          .then((r) => {
            setD(r.data);
            setSel(new Set());
          })
          .catch((e) => toast(errMsg(e), "error")),
      f.q ? 300 : 0,
    );
    return () => clearTimeout(t);
  }, [JSON.stringify(f), version]); // eslint-disable-line react-hooks/exhaustive-deps
  const reload = () => setVersion((v) => v + 1);
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.value }));
  const admin = !!d?.admin;
  const rows = d?.rows || [];
  const t = d?.totals;
  const picked = rows.filter((r) => sel.has(r._id));
  const toggle = (id) =>
    setSel((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  const allOn = rows.length > 0 && rows.every((r) => sel.has(r._id));
  const call = async (url, body, msg) => {
    setBusy(true);
    try {
      const { data } = await api.post(url, body);
      toast(msg(data));
      setAct(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const review = (action, reason = "") => call("/shopify/incentives/review", { ids: [...sel], action, reason }, (x) => `${x.done} claim(s) ${action === "approve" ? "approved" : action === "reject" ? "rejected" : "sent back for approval"}`);
  const paid = (undo) => call("/shopify/incentives/paid", { ids: [...sel], undo, date: act?.date || "", ref: act?.ref || "" }, (x) => (undo ? `${x.done} payment(s) undone` : `${x.done} incentive(s) marked paid${x.skipped.length ? ` · not payable yet: ${x.skipped.join(", ")}` : ""}`));
  const withdraw = async (r) => {
    try {
      await api.post("/shopify/incentives/withdraw", { order: r._id });
      toast(`Claim on ${r.name} removed`);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const saveRate = async () => {
    try {
      const { data } = await api.put("/shopify/incentives/settings", { rate: Number(rate) });
      toast(`Incentive rate set to ${data.rate}% for new claims`);
      setRate(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const download = async () => {
    try {
      const r = await api.get("/shopify/incentives/export", { params: params(), responseType: "blob" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(r.data);
      a.download = `staff-incentives-${today()}.xlsx`;
      a.click();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  return (
    <div>
      <PageHeader
        title="Staff Incentives"
        subtitle={`${d ? d.rate : 1}% of the order value for converting customers from an abandoned cart or chat and getting them to pay into the bank account (full or part). Payable after delivery; cancelled, RTO and returned orders earn nothing.`}
      >
        {canClaim && (
          <button className="btn btn-primary" onClick={() => setClaiming((x) => !x)}>
            Claim an order
          </button>
        )}
        <button className="btn" onClick={download}>
          Download Excel
        </button>
      </PageHeader>

      {claiming && (
        <div className="card" style={{ padding: 14, marginBottom: 12, maxWidth: 560 }}>
          <ClaimForm
            isAdmin={admin}
            onDone={() => {
              setClaiming(false);
              reload();
            }}
            onCancel={() => setClaiming(false)}
          />
        </div>
      )}

      {admin && (
        <div className="small muted" style={{ marginBottom: 10 }}>
          Incentive rate:{" "}
          {rate === null ? (
            <>
              <strong>{d.rate}%</strong> of the order value{" "}
              <button className="link-btn small" onClick={() => setRate(String(d.rate))}>
                Change
              </button>
            </>
          ) : (
            <span style={{ display: "inline-flex", gap: 4, alignItems: "center" }}>
              <input type="number" min="0" max="100" step="0.1" value={rate} onChange={(e) => setRate(e.target.value)} style={{ width: 70 }} />%
              <button className="btn btn-sm btn-primary" onClick={saveRate}>
                Save
              </button>
              <button className="btn btn-sm" onClick={() => setRate(null)}>
                Cancel
              </button>
              <span>applies to new claims; existing claims keep their rate</span>
            </span>
          )}
        </div>
      )}

      {t && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12, marginBottom: 16 }}>
          {[
            ["all", "All claims", t.all],
            ["awaiting_approval", "Awaiting approval", t.awaiting_approval],
            ["awaiting_delivery", "Waiting for delivery", t.awaiting_delivery],
            ["payable", "Payable", t.payable, money(t.payableAmount)],
            ["paid", "Paid", t.paid, money(t.paidAmount)],
            ["not_eligible", "Not eligible", t.not_eligible],
            ["rejected", "Rejected", t.rejected],
          ].map(([k, label, n, sub]) => (
            <button key={k} className="card" onClick={() => setF((x) => ({ ...x, state: k }))} style={{ padding: 12, textAlign: "left", cursor: "pointer", border: f.state === k ? "2px solid var(--brand, #1d4ed8)" : undefined }}>
              <div className="muted small">{label}</div>
              <div style={{ fontSize: 20, fontWeight: 700, color: STATE_COLOR[k] }}>{n}</div>
              {sub && <div className="small">{sub}</div>}
            </button>
          ))}
        </div>
      )}

      {admin && d?.people?.length > 0 && (
        <div className="card flush" style={{ overflowX: "auto", marginBottom: 12 }}>
          <table className="table">
            <thead>
              <tr>
                <th>Staff</th>
                <th className="num">Orders</th>
                <th className="num">Order value</th>
                <th className="num">Still to come</th>
                <th className="num">Payable now</th>
                <th className="num">Paid</th>
              </tr>
            </thead>
            <tbody>
              {d.people.map((p) => (
                <tr key={p.staff} onClick={() => setF((x) => ({ ...x, staff: x.staff === p.staff ? "" : p.staff }))} style={{ cursor: "pointer" }} className={f.staff === p.staff ? "row-selected" : ""}>
                  <td>
                    <strong>{p.name}</strong>
                  </td>
                  <td className="num">{p.orders}</td>
                  <td className="num">{money(p.value)}</td>
                  <td className="num">{money(p.pending)}</td>
                  <td className="num" style={{ color: "#15803d", fontWeight: 700 }}>
                    {money(p.payable)}
                  </td>
                  <td className="num">{money(p.paid)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="card" style={{ padding: 12, marginBottom: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {admin && (
          <select value={f.staff} onChange={set("staff")}>
            <option value="">All staff</option>
            {(d?.staffList || []).map((s) => (
              <option key={s._id} value={s._id}>
                {s.name}
              </option>
            ))}
          </select>
        )}
        <select value={f.source} onChange={set("source")}>
          <option value="">Abandoned cart + chat + other</option>
          {INC_SOURCES.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <span className="small muted">Ordered</span>
        <input type="date" value={f.from} onChange={set("from")} />
        <span className="muted">to</span>
        <input type="date" value={f.to} onChange={set("to")} />
        <input value={f.q} onChange={set("q")} placeholder="Order no. / customer" style={{ width: 180 }} />
        {d && !f.from && !f.to && <span className="small muted">all claims</span>}
      </div>

      {admin && sel.size > 0 && (
        <div className="bulk-bar" style={{ marginBottom: 8, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <strong>{sel.size} selected</strong>
          {!act ? (
            <>
              {picked.some((r) => ["awaiting_approval", "rejected"].includes(r.state)) && (
                <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => review("approve")}>
                  Approve
                </button>
              )}
              {picked.some((r) => !["paid", "rejected"].includes(r.state)) && (
                <button className="btn btn-sm" disabled={busy} onClick={() => setAct({ kind: "reject", reason: "" })}>
                  Reject
                </button>
              )}
              {picked.some((r) => ["awaiting_delivery", "payable", "rejected"].includes(r.state)) && (
                <button className="btn btn-sm" disabled={busy} onClick={() => review("reset")}>
                  Back to awaiting approval
                </button>
              )}
              {picked.some((r) => r.state === "payable") && (
                <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => setAct({ kind: "paid", date: today(), ref: "" })}>
                  Mark paid ({money(picked.filter((r) => r.state === "payable").reduce((s, r) => s + r.amount, 0))})
                </button>
              )}
              {picked.some((r) => r.state === "paid") && (
                <button className="btn btn-sm" disabled={busy} onClick={() => paid(true)}>
                  Undo paid
                </button>
              )}
            </>
          ) : act.kind === "reject" ? (
            <>
              <input value={act.reason} onChange={(e) => setAct({ ...act, reason: e.target.value })} placeholder="Reason (shown to the staff member)" style={{ width: 260 }} autoFocus />
              <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => review("reject", act.reason)}>
                Reject
              </button>
              <button className="link-btn" onClick={() => setAct(null)}>
                Cancel
              </button>
            </>
          ) : (
            <>
              <input type="date" value={act.date} onChange={(e) => setAct({ ...act, date: e.target.value })} title="Date paid to the staff" />
              <input value={act.ref} onChange={(e) => setAct({ ...act, ref: e.target.value })} placeholder="Payment ref / salary month" style={{ width: 190 }} />
              <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => paid(false)}>
                Save
              </button>
              <button className="link-btn" onClick={() => setAct(null)}>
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
          <p className="muted" style={{ margin: 0 }}>
            No claims for these filters.{canClaim ? " Use “Claim an order” when you convert a customer who pays into the bank account." : ""}
          </p>
        </div>
      ) : (
        <>
          <p className="small muted" style={{ margin: "0 0 6px" }}>
            {t.shown} order{t.shown === 1 ? "" : "s"} · incentive {money(t.shownAmount)}
          </p>
          <div className="card flush" style={{ overflowX: "auto" }}>
            <table className="table">
              <thead>
                <tr>
                  {admin && (
                    <th style={{ width: 34 }}>
                      <input type="checkbox" checked={allOn} onChange={() => setSel(allOn ? new Set() : new Set(rows.map((r) => r._id)))} aria-label="Select all" />
                    </th>
                  )}
                  <th>Order</th>
                  {admin && <th>Staff</th>}
                  <th>Source</th>
                  <th className="num">Order value</th>
                  <th className="num">Paid to bank</th>
                  <th className="num">Incentive</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r._id} className={sel.has(r._id) ? "row-selected" : ""}>
                    {admin && (
                      <td>
                        <input type="checkbox" checked={sel.has(r._id)} onChange={() => toggle(r._id)} />
                      </td>
                    )}
                    <td>
                      <a href={`/shopify-orders?tab=all&q=${encodeURIComponent(r.name)}`}>
                        <strong>{r.name}</strong>
                      </a>
                      <div className="muted small">
                        {fmt(r.orderDate)} · {r.customer}
                      </div>
                    </td>
                    {admin && <td className="small">{r.staffName}</td>}
                    <td className="small">
                      {r.sourceLabel}
                      {r.note && <div className="muted">{r.note}</div>}
                    </td>
                    <td className="num">
                      {money(r.value)}
                      <div className="muted small">{r.payment}</div>
                    </td>
                    <td className="num">
                      {money(r.bankAmount)}
                      <div className="small" style={{ color: r.proofs ? "#15803d" : "#b45309" }}>
                        {r.proofs ? `${r.proofs} proof${r.proofs > 1 ? "s" : ""}` : "no proof"}
                      </div>
                    </td>
                    <td className="num">
                      <strong>{money(r.amount)}</strong>
                      <div className="muted small">{r.rate}%</div>
                    </td>
                    <td className="small">
                      <span className="tag" style={{ color: STATE_COLOR[r.state], borderColor: STATE_COLOR[r.state] }}>
                        {r.label}
                      </span>
                      <div className="muted">
                        order {r.status.replace(/_/g, " ")}
                        {r.deliveredAt ? ` ${fmt(r.deliveredAt)}` : ""}
                      </div>
                      {r.reason && <div style={{ color: "#b91c1c" }}>{r.reason}</div>}
                      {r.paid && (
                        <div className="muted">
                          paid {fmt(r.paid.at)}
                          {r.paid.ref ? ` · ${r.paid.ref}` : ""}
                        </div>
                      )}
                    </td>
                    <td>
                      {(admin || (canClaim && r.state === "awaiting_approval")) && r.state !== "paid" && (
                        <button className="link-btn small" onClick={() => withdraw(r)} title="Remove this claim">
                          Remove
                        </button>
                      )}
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
