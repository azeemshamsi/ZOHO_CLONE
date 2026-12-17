import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { money } from "../lib/format";
import { PageHeader, Spinner, Empty, Field, Modal, toast } from "../components/ui";

// Sales → Payment links (admins): make a Cashfree link for any client and send it by email, WhatsApp, or copy it.
const STATUS = { ACTIVE: "Waiting for payment", PARTIALLY_PAID: "Part paid", PAID: "Paid", EXPIRED: "Expired", CANCELLED: "Cancelled" };
const COLOR = { PAID: "green", PARTIALLY_PAID: "amber", EXPIRED: "muted", CANCELLED: "muted" };
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const VIA = { email: "Email", whatsapp: "Business WhatsApp", own_whatsapp: "WhatsApp", copy: "Copied" };

async function copyText(t) {
  try {
    await navigator.clipboard.writeText(t);
    return true;
  } catch {
    const a = document.createElement("textarea");
    a.value = t;
    document.body.appendChild(a);
    a.select();
    const ok = document.execCommand("copy");
    a.remove();
    return ok;
  }
}
const waUrl = (phone, text) => `https://wa.me/91${String(phone || "").replace(/\D/g, "").slice(-10)}?text=${encodeURIComponent(text)}`;

function NewLink({ onClose, onMade }) {
  const [f, setF] = useState({ amount: "", purpose: "", name: "", phone: "", email: "", days: 3 });
  const [busy, setBusy] = useState(false);
  const make = async () => {
    if (busy) return;
    if (!(Number(f.amount) >= 1)) return toast("Enter the amount", "error");
    if (f.purpose.trim().length < 2) return toast("Say what the payment is for", "error");
    if (f.phone.replace(/\D/g, "").length < 10) return toast("Enter the client's 10-digit mobile number", "error");
    setBusy(true);
    try {
      const { data } = await api.post("/payment-links", { ...f, amount: Number(f.amount), days: Number(f.days) });
      if (data.shortError) toast(`Link made with the Cashfree address (${data.shortError})`);
      onMade(data.link);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal open title="New payment link" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={make}>{busy ? "Creating…" : "Create link"}</button></>}>
      <div className="row-2">
        <Field label="Amount (₹)" required><input type="number" min="1" step="0.01" inputMode="decimal" value={f.amount} onChange={set("amount")} autoFocus /></Field>
        <Field label="Link valid for">
          <select value={f.days} onChange={set("days")}>
            {[1, 3, 7, 15, 30].map((d) => <option key={d} value={d}>{d} day{d > 1 ? "s" : ""}</option>)}
          </select>
        </Field>
      </div>
      <Field label="For" required hint="Shown on the payment page, e.g. “Advance for custom sofa” or “Invoice SH/26-27/381”"><input value={f.purpose} maxLength={200} onChange={set("purpose")} /></Field>
      <div className="row-2">
        <Field label="Client's name"><input value={f.name} maxLength={100} onChange={set("name")} /></Field>
        <Field label="Mobile number" required hint="Cashfree needs it"><input inputMode="tel" value={f.phone} onChange={set("phone")} placeholder="10-digit mobile" /></Field>
      </div>
      <Field label="Email"><input type="email" value={f.email} onChange={set("email")} /></Field>
    </Modal>
  );
}

function SendLink({ link, onClose, onDone }) {
  const [message, setMessage] = useState("");
  const [text, setText] = useState("");
  const [to, setTo] = useState(link.email || "");
  const [busy, setBusy] = useState("");
  const url = link.shortUrl || link.url;
  useEffect(() => {
    const t = setTimeout(() => api.get(`/payment-links/${link.linkId}/message`, { params: { message } }).then((r) => setText(r.data.text)).catch(() => {}), message ? 400 : 0);
    return () => clearTimeout(t);
  }, [message, link.linkId]);
  const run = async (k, fn) => {
    setBusy(k);
    try {
      await fn();
      onDone();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const email = () =>
    run("email", async () => {
      if (!/\S+@\S+\.\S+/.test(to)) throw new Error("Enter the client's email");
      const { data } = await api.post(`/payment-links/${link.linkId}/email`, { to, message });
      toast(data.message);
    });
  const whatsapp = () =>
    run("wa", async () => {
      // open a window first so the browser doesn't block it
      const w = window.open("", "_blank");
      const { data } = await api.post(`/payment-links/${link.linkId}/whatsapp`, { message });
      if (data.sent) {
        w?.close();
        toast(data.message);
      } else {
        const u = waUrl(link.phone, data.text);
        if (w) w.location.href = u;
        else window.open(u, "_blank");
        api.post(`/payment-links/${link.linkId}/sent`, { via: "own_whatsapp" }).catch(() => {});
        toast(`${data.reason} — WhatsApp opened with the message ready; press send there`);
      }
    });
  const copy = (what) =>
    run(what, async () => {
      if (!(await copyText(what === "copyMsg" ? text : url))) throw new Error("Couldn't copy — select the text and copy it");
      api.post(`/payment-links/${link.linkId}/sent`, { via: "copy" }).catch(() => {});
      toast(what === "copyMsg" ? "Message with link copied" : "Link copied");
    });
  return (
    <Modal open title={`Send ${money(link.amount)} link${link.name ? ` to ${link.name}` : ""}`} onClose={onClose} footer={<button className="btn" onClick={onClose}>Close</button>}>
      <Field label="Payment link">
        <div style={{ display: "flex", gap: 8 }}>
          <input readOnly value={url} onFocus={(e) => e.target.select()} />
          <button className="btn" disabled={!!busy} onClick={() => copy("copyLink")}>Copy link</button>
        </div>
      </Field>
      <Field label="Message (optional)" hint="Leave empty for the standard message. The link and its last date are added below it.">
        <textarea rows={2} value={message} maxLength={1000} onChange={(e) => setMessage(e.target.value)} />
      </Field>
      {text && <pre className="small" style={{ whiteSpace: "pre-wrap", background: "var(--bg-soft, #f6f6f6)", padding: 8, borderRadius: 6 }}>{text}</pre>}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "flex-end" }}>
        <button className="btn btn-primary" disabled={!!busy} onClick={whatsapp}>{busy === "wa" ? "Sending…" : `WhatsApp ${link.phone}`}</button>
        <button className="btn" disabled={!!busy || !text} onClick={() => copy("copyMsg")}>Copy message</button>
      </div>
      <p className="small muted">WhatsApp goes from your business number if the client messaged you in the last 24 hours; otherwise your own WhatsApp opens with the message ready.</p>
      <Field label="Email to">
        <div style={{ display: "flex", gap: 8 }}>
          <input type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="client@example.com" />
          <button className="btn" disabled={!!busy} onClick={email}>{busy === "email" ? "Sending…" : "Send email"}</button>
        </div>
      </Field>
    </Modal>
  );
}

export default function PaymentLinks() {
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState("all");
  const [q, setQ] = useState("");
  const [making, setMaking] = useState(false);
  const [sending, setSending] = useState(null);
  const [busy, setBusy] = useState("");
  const load = () =>
    api
      .get("/payment-links", { params: { status, q } })
      .then((r) => setRows(r.data))
      .catch((e) => {
        setRows([]);
        toast(errMsg(e), "error");
      });
  useEffect(() => {
    load();
  }, [status]);
  const act = async (l, action) => {
    if (action === "cancel" && !window.confirm(`Cancel the ${money(l.amount)} link${l.name ? ` for ${l.name}` : ""}? The client won't be able to pay with it.`)) return;
    setBusy(l.linkId + action);
    try {
      const { data } = await api.post(`/payment-links/${l.linkId}/${action}`);
      toast(action === "cancel" ? "Link cancelled" : `Status: ${STATUS[data.status] || data.status}`);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  return (
    <div className="page">
      <PageHeader title="Payment links" subtitle="Make a Cashfree payment link for a client and send it by WhatsApp, email, or copy and paste it anywhere.">
        <button className="btn btn-primary" onClick={() => setMaking(true)}>+ New payment link</button>
      </PageHeader>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12, alignItems: "center" }}>
        {["all", "ACTIVE", "PAID", "PARTIALLY_PAID", "EXPIRED", "CANCELLED"].map((s) => (
          <button key={s} className={`btn btn-sm ${status === s ? "btn-primary" : "btn-ghost"}`} onClick={() => setStatus(s)}>{s === "all" ? "All" : STATUS[s]}</button>
        ))}
        <input className="input" placeholder="Name, mobile, email, purpose" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && load()} style={{ width: 240 }} />
      </div>
      {!rows ? (
        <Spinner />
      ) : !rows.length ? (
        <Empty title="No payment links yet" text="Make one with “New payment link”." />
      ) : (
        <div className="card" style={{ overflowX: "auto" }}>
          <table className="table">
            <thead>
              <tr><th>Made</th><th>Client</th><th>For</th><th className="num">Amount</th><th>Status</th><th>Sent</th><th /></tr>
            </thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l._id}>
                  <td className="small">{when(l.createdAt)}<div className="muted">{l.createdByName}{l.source === "admin" ? "" : " · Inbox"}</div></td>
                  <td className="small">{l.name || "—"}<div className="muted">{l.phone}{l.email ? ` · ${l.email}` : ""}</div></td>
                  <td className="small">{l.purpose}</td>
                  <td className="num">{money(l.amount)}{l.paidAmount > 0 && l.status !== "PAID" ? <div className="small muted">paid {money(l.paidAmount)}</div> : null}</td>
                  <td className={`small ${COLOR[l.status] || ""}`}>{STATUS[l.status] || l.status}{l.paidAt ? <div className="muted">{when(l.paidAt)}</div> : l.status === "ACTIVE" && l.expiresAt ? <div className="muted">till {when(l.expiresAt)}</div> : null}</td>
                  <td className="small">{(l.sent || []).length ? [...new Set(l.sent.map((s) => VIA[s.via] || s.via))].join(", ") : <span className="muted">—</span>}</td>
                  <td className="num" style={{ whiteSpace: "nowrap" }}>
                    {["ACTIVE", "PARTIALLY_PAID"].includes(l.status) && <button className="btn btn-sm btn-primary" onClick={() => setSending(l)}>Send</button>}{" "}
                    <button className="btn btn-sm" disabled={!!busy} onClick={() => act(l, "refresh")}>{busy === l.linkId + "refresh" ? "…" : "Check"}</button>{" "}
                    {l.status === "ACTIVE" && <button className="btn btn-sm btn-ghost" disabled={!!busy} onClick={() => act(l, "cancel")}>Cancel</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {making && (
        <NewLink
          onClose={() => setMaking(false)}
          onMade={(l) => {
            setMaking(false);
            setSending(l);
            load();
          }}
        />
      )}
      {sending && <SendLink link={sending} onClose={() => setSending(null)} onDone={load} />}
    </div>
  );
}
