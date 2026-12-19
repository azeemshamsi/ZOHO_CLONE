// M5 — Marketing → Store credit: rules (when a shopper earns Shopify store credit) and the credit log. Rules start
// as drafts; nothing is given while the owner's switch is off; manual rules wait for staff approval.
import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Modal, Field, toast } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

const RS = { draft: ["Draft", "status-draft"], active: ["On", "status-paid"], paused: ["Paused", "status-overdue"], archived: ["Archived", "status-void"] };
const AS = {
  waiting: "Waiting",
  awaiting_approval: "To approve",
  issuing: "Being given",
  issued: "Given",
  rejected: "Rejected",
  cancelled: "Cancelled (order came back)",
  failed: "Failed",
  needs_attention: "Check in Shopify",
  reverse_needed: "Take back?",
  reversing: "Taking back",
  reversed: "Taken back",
};
const money = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const EMPTY = { name: "", trigger: "order_delivered", payment: "any", firstOrderOnly: false, minValue: 0, reward: { type: "percent", value: 5, max: 200, tiers: [] }, delayDays: 7, expiryDays: 90, approval: "manual", note: "" };

function RuleEditor({ rule, onClose, onSaved }) {
  const [r, setR] = useState(() => JSON.parse(JSON.stringify({ ...EMPTY, ...rule })));
  const [busy, setBusy] = useState(false);
  const set = (k, v) => setR({ ...r, [k]: v });
  const setW = (k, v) => setR({ ...r, reward: { ...r.reward, [k]: v } });
  const save = async () => {
    setBusy(true);
    try {
      const body = { name: r.name, trigger: r.trigger, payment: r.payment, firstOrderOnly: r.firstOrderOnly, minValue: Number(r.minValue) || 0, reward: { type: r.reward.type, value: Number(r.reward.value) || 0, max: Number(r.reward.max) || 0, tiers: (r.reward.tiers || []).map((t) => ({ minValue: Number(t.minValue) || 0, value: Number(t.value) || 0 })) }, delayDays: Number(r.delayDays) || 0, expiryDays: Number(r.expiryDays) || 0, approval: r.approval, note: r.note };
      if (r._id) await api.put(`/marketing/credits/${r._id}`, body);
      else await api.post("/marketing/credits", body);
      toast("Saved");
      onSaved();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const pct = r.reward.type === "percent";
  return (
    <Modal open wide title={r._id ? `Edit ${r.name}` : "New store credit rule"} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !r.name.trim()} onClick={save}>{busy ? "Saving…" : "Save draft"}</button></>}>
      <div className="form-grid">
        <Field label="Name" required><input value={r.name} onChange={(e) => set("name", e.target.value)} placeholder="5% cashback on delivery" /></Field>
        <Field label="Earned when">
          <select value={r.trigger} onChange={(e) => set("trigger", e.target.value)}>
            <option value="order_delivered">The order is delivered (cashback)</option>
            <option value="order_placed">The order is placed</option>
          </select>
        </Field>
        <Field label="Orders">
          <select value={r.payment} onChange={(e) => set("payment", e.target.value)}>
            <option value="any">All</option>
            <option value="prepaid">Prepaid only</option>
            <option value="cod">COD only</option>
          </select>
        </Field>
        <Field label="Order value at least (₹)"><input type="number" min="0" value={r.minValue} onChange={(e) => set("minValue", e.target.value)} /></Field>
        <Field label=" "><label className="small"><input type="checkbox" checked={r.firstOrderOnly} onChange={(e) => set("firstOrderOnly", e.target.checked)} /> First order only</label></Field>
      </div>
      <h4 className="sec-h">How much</h4>
      <div className="form-grid">
        <Field label="Type">
          <select value={r.reward.type} onChange={(e) => setW("type", e.target.value)}>
            <option value="percent">% of the order</option>
            <option value="fixed">Fixed ₹</option>
          </select>
        </Field>
        <Field label={pct ? "Percent" : "Amount ₹"}><input type="number" min="0" value={r.reward.value} onChange={(e) => setW("value", e.target.value)} /></Field>
        {pct && <Field label="At most ₹" hint="Required for a percentage"><input type="number" min="0" value={r.reward.max} onChange={(e) => setW("max", e.target.value)} /></Field>}
      </div>
      <Field label="Tiers (optional)" hint={`Bigger orders earn more: from this order value, ${pct ? "this percent" : "this amount"} (the highest tier reached wins)`}>
        {(r.reward.tiers || []).map((t, i) => (
          <div key={i} className="inline-add" style={{ marginBottom: 4 }}>
            <input type="number" min="0" value={t.minValue} placeholder="From ₹" onChange={(e) => setW("tiers", r.reward.tiers.map((x, j) => (j === i ? { ...x, minValue: e.target.value } : x)))} />
            <input type="number" min="0" value={t.value} placeholder={pct ? "%" : "₹"} onChange={(e) => setW("tiers", r.reward.tiers.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} />
            <button className="btn btn-sm" onClick={() => setW("tiers", r.reward.tiers.filter((_, j) => j !== i))}>Remove</button>
          </div>
        ))}
        <button className="btn btn-sm" onClick={() => setW("tiers", [...(r.reward.tiers || []), { minValue: "", value: "" }])}>+ Tier</button>
      </Field>
      <h4 className="sec-h">When and how</h4>
      <div className="form-grid">
        <Field label="Give it after (days)" hint="E.g. after the return window — if the order comes back first, it's cancelled"><input type="number" min="0" value={r.delayDays} onChange={(e) => set("delayDays", e.target.value)} /></Field>
        <Field label="Expires after (days)" hint="0 = never"><input type="number" min="0" value={r.expiryDays} onChange={(e) => set("expiryDays", e.target.value)} /></Field>
        <Field label="Approval">
          <select value={r.approval} onChange={(e) => set("approval", e.target.value)}>
            <option value="manual">Staff approve each one</option>
            <option value="auto">Given automatically when due</option>
          </select>
        </Field>
      </div>
      <Field label="Note (for staff)"><input value={r.note} onChange={(e) => set("note", e.target.value)} /></Field>
    </Modal>
  );
}

export default function StoreCredit() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [d, setD] = useState(null);
  const [tab, setTab] = useState("attention");
  const [log, setLog] = useState(null);
  const [edit, setEdit] = useState(null);
  const load = () => api.get("/marketing/credits").then((r) => setD(r.data)).catch((e) => toast(errMsg(e), "error"));
  const loadLog = () => api.get("/marketing/credits/awards", { params: { status: tab === "all" ? "" : tab } }).then((r) => setLog(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  useEffect(() => {
    setLog(null);
    loadLog();
  }, [tab]);
  const ruleAct = async (r, a) => {
    if (a === "activate" && !window.confirm(`Switch "${r.name}" on?\n\nShoppers start earning credit from now. ${r.approval === "auto" ? "It's given automatically when due" : "Staff approve each one"}${d.switchOn ? "" : " — and nothing is given until the switch “Store credit rules can give credit” is on (Customer App → Switches)"}.`)) return;
    if (a === "archive" && !window.confirm(`Archive "${r.name}"? Credit not yet given under it is cancelled.`)) return;
    try {
      await api.post(`/marketing/credits/${r._id}/${a}`);
      toast("Done");
      load();
      loadLog();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const awardAct = async (a, action) => {
    let note = "";
    if (["reject", "retry", "mark_issued", "keep", "reverse"].includes(action)) {
      const q = { reject: "Why reject it?", retry: a.status === "needs_attention" ? "You checked Shopify and the credit is NOT there? Write what you checked:" : "", mark_issued: "You checked Shopify and the credit IS there? Note (optional):", keep: "Why keep it?", reverse: `Take ${money(a.amount)} back from the customer's store credit? Note (optional):` }[action];
      if (q) {
        const x = window.prompt(q, "");
        if (x === null) return;
        note = x;
      }
    }
    try {
      const { data } = await api.post(`/marketing/credits/awards/${a._id}/${action}`, { note });
      toast(data.failed || data.unclear ? `Not given: ${data.failed || data.unclear}` : "Done", data.failed || data.unclear ? "error" : undefined);
      loadLog();
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  if (!d) return <Spinner />;
  return (
    <div>
      <PageHeader title="Store credit" subtitle="Rules for when shoppers earn Shopify store credit, and every credit earned, given or taken back.">
        {writable && <button className="btn btn-primary" onClick={() => setEdit({})}>New Rule</button>}
      </PageHeader>
      {!d.switchOn && <p className="alert alert-warn">The switch “Store credit rules can give credit” is off (Customer App → Switches): rules can earn credit, but nothing is given to anyone until it's on.</p>}
      {d.classicCashback && <p className="alert alert-info">The classic “Delivered &amp; cashback” journey gives credit on delivery. A rule earned on delivery can only be switched on once that journey's credit is off.</p>}
      {d.rules.length > 0 && (
        <div className="table-wrap" style={{ marginBottom: 16 }}>
          <table className="table">
            <thead><tr><th>Rule</th><th>Earned when</th><th>Status</th><th className="num">Earned</th><th className="num">Given</th><th></th></tr></thead>
            <tbody>
              {d.rules.map((r) => (
                <tr key={r._id}>
                  <td>
                    <b>{r.name}</b>
                    <div className="small muted">{r.reward.type === "percent" ? `${r.reward.value}% up to ${money(r.reward.max)}` : money(r.reward.value)}{r.reward.tiers?.length ? ` · ${r.reward.tiers.length} tiers` : ""} · after {r.delayDays} days · {r.approval === "auto" ? "automatic" : "staff approve"}</div>
                    {r.problems.length > 0 && <div className="small text-red">{r.problems.join(" · ")}</div>}
                  </td>
                  <td className="small">{r.trigger === "order_delivered" ? "Delivered" : "Placed"}{r.payment !== "any" ? ` · ${r.payment}` : ""}{r.firstOrderOnly ? " · first order" : ""}{r.minValue ? ` · from ${money(r.minValue)}` : ""}</td>
                  <td><span className={`status ${RS[r.status][1]}`}>{RS[r.status][0]}</span></td>
                  <td className="num">{r.stats.earned}</td>
                  <td className="num">{r.stats.given} · {money(r.stats.givenAmount)}</td>
                  <td>
                    {writable && r.status !== "archived" && (
                      <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {r.status !== "active" && <button className="btn btn-sm" onClick={() => setEdit(r)}>Edit</button>}
                        {r.status !== "active" && <button className="btn btn-sm btn-primary" disabled={r.problems.length > 0} onClick={() => ruleAct(r, "activate")}>Switch On</button>}
                        {r.status === "active" && <button className="btn btn-sm" onClick={() => ruleAct(r, "pause")}>Pause</button>}
                        {r.status !== "active" && <button className="btn btn-sm" onClick={() => ruleAct(r, "archive")}>Archive</button>}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="seg" style={{ marginBottom: 8 }}>
        {[["attention", `Needs you${d.attention ? ` (${d.attention})` : ""}`], ["waiting", "Waiting"], ["issued", "Given"], ["all", "All"]].map(([k, l]) => (
          <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {!log ? (
        <Spinner />
      ) : !log.length ? (
        <p className="muted">Nothing here.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Order</th><th>Rule</th><th className="num">Credit</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {log.map((a) => (
                <tr key={a._id}>
                  <td>{a.orderName}<div className="small muted">{a.name} · {a.phone} · order {money(a.orderValue)}</div></td>
                  <td className="small">{a.ruleName}<div className="muted">{a.status === "waiting" ? `due ${when(a.dueAt)}` : when(a.updatedAt)}</div></td>
                  <td className="num">{money(a.amount)}</td>
                  <td className="small">
                    {AS[a.status] || a.status}
                    {a.error && <div className="text-red">{a.error}</div>}
                    {a.history?.length > 0 && <div className="muted">{a.history[a.history.length - 1].by}{a.history[a.history.length - 1].note ? `: ${a.history[a.history.length - 1].note}` : ""}</div>}
                  </td>
                  <td>
                    {writable && (
                      <span style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {a.status === "awaiting_approval" && <button className="btn btn-sm btn-primary" onClick={() => awardAct(a, "approve")}>Approve</button>}
                        {["failed", "needs_attention"].includes(a.status) && <button className="btn btn-sm" onClick={() => awardAct(a, "retry")}>Try Again</button>}
                        {a.status === "needs_attention" && <button className="btn btn-sm" onClick={() => awardAct(a, "mark_issued")}>It Was Given</button>}
                        {["waiting", "awaiting_approval", "failed", "needs_attention"].includes(a.status) && <button className="btn btn-sm" onClick={() => awardAct(a, "reject")}>Reject</button>}
                        {a.status === "reverse_needed" && <button className="btn btn-sm" onClick={() => awardAct(a, "reverse")}>Take Back</button>}
                        {a.status === "reverse_needed" && <button className="btn btn-sm" onClick={() => awardAct(a, "keep")}>Keep</button>}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && <RuleEditor rule={edit} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), load())} />}
    </div>
  );
}
