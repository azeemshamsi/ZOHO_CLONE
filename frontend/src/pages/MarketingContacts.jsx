/**
 * Marketing → Contacts (M1): one contact per shopper with where they came from, consent per channel (with its
 * history), their timeline from the event store and their app devices; staff record a yes / no and send a test push.
 * Marketing → Templates (M1): WhatsApp templates made and edited here, checked against Meta's rules before they
 * are sent for approval; archive instead of delete; test send of approved ones.
 */
import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Modal, Field, toast, useDebounced } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");
const CH = { whatsapp: "WhatsApp", email: "Email", sms: "SMS", push: "App push" };
const SRC = { order: "Orders", shopify_customer: "Shopify customer", checkout: "Checkout", app: "App", staff: "Staff", import: "Import" };
const STATE = { granted: ["Yes", "pill-green"], revoked: ["No", "pill-red"], bounced: ["Bounced", "pill-red"], complained: ["Complained", "pill-red"] };
const HOW = { stop_keyword: "sent STOP", start_keyword: "sent START", unsubscribe_link: "unsubscribe link", staff: "staff", app: "the app", shopify: "Shopify", brevo: "Brevo", expo: "Expo (device gone)", hard_bounce: "bounce" };

function Consent({ c }) {
  if (!c) return <span className="muted small">—</span>;
  const [label, cls] = STATE[c.state] || [c.state, ""];
  return <span className={`pill ${cls}`} title={`${HOW[c.source] || c.source || ""} · ${when(c.at)}`}>{label}</span>;
}

function ContactView({ phone, writable, onClose, onChanged }) {
  const [d, setD] = useState(null);
  const [rec, setRec] = useState({ channel: "whatsapp", state: "granted", note: "" });
  const [push, setPush] = useState({ title: "", body: "" });
  const [busy, setBusy] = useState("");
  const load = () => api.get(`/marketing/contacts/${phone}`).then((r) => setD(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, [phone]);
  const run = async (k, fn, ok) => {
    setBusy(k);
    try {
      await fn();
      toast(ok);
      await load();
      onChanged?.();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const c = d?.contact;
  return (
    <Modal open title={c ? `${c.name || "Contact"} · ${c.phone}` : "Contact"} onClose={onClose} wide>
      {!d ? <Spinner /> : (
        <>
          <div className="form-grid">
            <div><div className="muted small">Email</div>{c.email || "—"}</div>
            <div><div className="muted small">From</div>{(c.sources?.length ? c.sources : c.orders ? ["order"] : []).map((s) => SRC[s] || s).join(", ") || "—"}</div>
            <div><div className="muted small">Orders</div>{c.orders || 0}{c.lastOrderAt ? ` · last ${when(c.lastOrderAt)}` : ""}</div>
            <div><div className="muted small">App</div>{c.appSignedUpAt ? `Signed up ${when(c.appSignedUpAt)}` : "—"} · {c.pushDevices || 0} device{c.pushDevices === 1 ? "" : "s"}</div>
          </div>
          <h4 style={{ marginTop: 16 }}>Consent</h4>
          <table className="table">
            <thead><tr>{Object.values(CH).map((l) => <th key={l}>{l}</th>)}</tr></thead>
            <tbody><tr>{Object.keys(CH).map((k) => <td key={k}><Consent c={c.consent?.[k]} /></td>)}</tr></tbody>
          </table>
          {writable && (
            <div className="inline-add" style={{ marginTop: 8 }}>
              <select value={rec.channel} onChange={(e) => setRec({ ...rec, channel: e.target.value })} style={{ width: 130 }}>{["whatsapp", "email", "sms"].map((k) => <option key={k} value={k}>{CH[k]}</option>)}</select>
              <select value={rec.state} onChange={(e) => setRec({ ...rec, state: e.target.value })} style={{ width: 150 }}><option value="granted">Said yes</option><option value="revoked">Said no</option></select>
              <input value={rec.note} onChange={(e) => setRec({ ...rec, note: e.target.value })} placeholder="How (e.g. asked on the phone)" />
              <button className="btn" disabled={!!busy} onClick={() => run("rec", () => api.post(`/marketing/contacts/${c.phone}/consent`, rec), "Recorded")}>Record</button>
            </div>
          )}
          {d.consent.length > 0 && (
            <details style={{ marginTop: 8 }}>
              <summary className="small">Consent history ({d.consent.length})</summary>
              <table className="table">
                <tbody>
                  {d.consent.map((x) => <tr key={x._id}><td className="small">{when(x.at)}</td><td>{CH[x.channel]}</td><td><Consent c={x} /></td><td className="small">{HOW[x.source] || x.source}{x.by ? ` · ${x.by}` : ""}{x.note ? ` · ${x.note}` : ""}</td></tr>)}
                </tbody>
              </table>
            </details>
          )}
          <h4 style={{ marginTop: 16 }}>Timeline</h4>
          {!d.events.length ? <p className="muted small">Nothing yet.</p> : (
            <div className="table-wrap" style={{ maxHeight: 280, overflowY: "auto" }}>
              <table className="table">
                <tbody>
                  {d.events.map((e) => (
                    <tr key={e._id} className={e.state === "suppressed" ? "muted" : ""}>
                      <td className="small" style={{ whiteSpace: "nowrap" }}>{when(e.at)}</td>
                      <td>{e.kind.replace(/_/g, " ")}{e.state === "suppressed" ? " (repeat within 48 h)" : ""}</td>
                      <td className="small">{e.orderName || ""}{e.value != null ? ` · ₹${Number(e.value).toLocaleString("en-IN")}` : ""}{e.props?.courier ? ` · ${e.props.courier}` : ""}</td>
                      <td className="small muted">{e.source}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {d.devices.length > 0 && (
            <>
              <h4 style={{ marginTop: 16 }}>App devices</h4>
              <table className="table">
                <tbody>
                  {d.devices.map((x) => <tr key={x._id}><td>{x.platform || "—"}</td><td className="small">{x.appVersion || ""}</td><td>{x.active ? <span className="pill pill-green">On</span> : <span className="pill">Off · {x.offReason}</span>}</td><td className="small">Last seen {when(x.lastSeenAt)}</td></tr>)}
                </tbody>
              </table>
              {writable && c.pushDevices > 0 && (
                <div className="inline-add">
                  <input value={push.title} maxLength={120} onChange={(e) => setPush({ ...push, title: e.target.value })} placeholder="Title" style={{ maxWidth: 200 }} />
                  <input value={push.body} maxLength={500} onChange={(e) => setPush({ ...push, body: e.target.value })} placeholder="Message" />
                  <button className="btn" disabled={!!busy || !push.title || !push.body} onClick={() => run("push", () => api.post("/marketing/push/test", { phone: c.phone, ...push }).then((r) => r.data.sandbox && toast("Test copy: recorded, not sent")), "Test push sent")}>Send test push</button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </Modal>
  );
}

export function Contacts() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 300);
  const [source, setSource] = useState("");
  const [consent, setConsent] = useState("");
  const [page, setPage] = useState(1);
  const [d, setD] = useState(null);
  const [open, setOpen] = useState("");
  const load = () => api.get("/marketing/contacts", { params: { q: dq, source, consent, page } }).then((r) => setD(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, [dq, source, consent, page]);
  return (
    <>
      <PageHeader title="Contacts" subtitle="One contact per shopper — from orders, Shopify customers, checkouts and the app — with their consent per channel and what they did" />
      <div className="card flush">
        <div className="filter-bar" style={{ flexWrap: "wrap", gap: 8 }}>
          <input value={q} onChange={(e) => (setQ(e.target.value), setPage(1))} placeholder="Name, email or phone" style={{ maxWidth: 260 }} />
          <select value={source} onChange={(e) => (setSource(e.target.value), setPage(1))} style={{ width: 170 }}><option value="">Any source</option>{Object.entries(SRC).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>
          <select value={consent} onChange={(e) => (setConsent(e.target.value), setPage(1))} style={{ width: 200 }}>
            <option value="">Any consent</option>
            {Object.entries(CH).flatMap(([k, l]) => [<option key={`${k}g`} value={`${k}:granted`}>{l}: yes</option>, <option key={`${k}r`} value={`${k}:revoked`}>{l}: no</option>, <option key={`${k}n`} value={`${k}:none`}>{l}: never asked</option>])}
          </select>
          <span className="muted small">{d ? `${d.total.toLocaleString("en-IN")} contacts` : ""}</span>
        </div>
        {!d ? <Spinner /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Name</th><th>Phone</th><th>From</th><th>Orders</th><th>WhatsApp</th><th>Email</th><th>App push</th><th>Last activity</th></tr></thead>
              <tbody>
                {!d.items.length && <tr><td colSpan={8} className="muted">No contacts match.</td></tr>}
                {d.items.map((c) => (
                  <tr key={c._id} className="clickable" onClick={() => setOpen(c.phone)}>
                    <td>{c.name || "—"}<div className="muted small">{c.email}</div></td>
                    <td className="mono">{c.phone}</td>
                    <td className="small">{(c.sources?.length ? c.sources : c.orders ? ["order"] : []).map((s) => SRC[s] || s).join(", ")}</td>
                    <td>{c.orders || 0}</td>
                    <td><Consent c={c.consent?.whatsapp} /></td>
                    <td><Consent c={c.consent?.email} /></td>
                    <td>{c.pushDevices ? <span className="pill pill-green">{c.pushDevices}</span> : <Consent c={c.consent?.push} />}</td>
                    <td className="small">{when(c.lastEventAt || c.lastOrderAt || c.updatedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {d && d.total > 50 && (
          <div className="row-actions" style={{ padding: 12 }}>
            <button className="btn" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
            <span className="muted small">Page {page} of {Math.ceil(d.total / 50)}</span>
            <button className="btn" disabled={page * 50 >= d.total} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        )}
      </div>
      <p className="muted small" style={{ marginTop: 10 }}>Consent “No” on WhatsApp or email is the same as the opt-out list (Auto-replies → Opt-outs): no marketing message goes to them. Shopify's “subscribed” never undoes a STOP or an unsubscribe — only the shopper (app, START) or staff can.</p>
      {open && <ContactView phone={open} writable={writable} onClose={() => setOpen("")} onChanged={load} />}
    </>
  );
}

/* ---------------------------------------------------------------------------------------------------- */

const EMPTY = { name: "", language: "en", category: "UTILITY", header: { format: "NONE", text: "", sample: "", mediaUrl: "" }, body: "", samples: [], footer: "", buttons: [] };
const nVars = (t) => new Set((String(t || "").match(/\{\{\s*\d+\s*\}\}/g) || []).map((x) => x.replace(/\D/g, ""))).size;
const TPL_STATE = { APPROVED: "pill-green", PENDING: "pill-amber", REJECTED: "pill-red", PAUSED: "pill-red", DISABLED: "pill-red", SANDBOX: "", REMOVED: "" };
// A template synced from WhatsApp Manager: its text as Meta has it (samples must be given again for the review).
const fromMeta = (t) => {
  const c = (type) => (t.components || []).find((x) => x.type === type) || {};
  return {
    header: { format: c("HEADER").format || "NONE", text: c("HEADER").text || "", sample: "", mediaUrl: "" },
    body: c("BODY").text || "",
    samples: [],
    footer: c("FOOTER").text || "",
    buttons: (t.buttons || []).map((b) => ({ type: b.type, text: b.text || "", url: b.url || "", sample: "", phone: "", example: "" })),
  };
};
const fill = (t, vals) => String(t || "").replace(/\{\{\s*(\d+)\s*\}\}/g, (m, n) => vals[Number(n) - 1] || m);

function TemplateForm({ initial, onClose, onSaved }) {
  const editing = !!initial?._id;
  const [f, setF] = useState(() => (initial ? { ...EMPTY, ...(initial.draft || fromMeta(initial)), name: initial.name, language: initial.language, category: initial.category || "UTILITY" } : EMPTY));
  const [problems, setProblems] = useState([]);
  const [busy, setBusy] = useState(false);
  const n = nVars(f.body);
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const setH = (k, v) => setF((x) => ({ ...x, header: { ...x.header, [k]: v } }));
  const setB = (i, k, v) => setF((x) => ({ ...x, buttons: x.buttons.map((b, j) => (j === i ? { ...b, [k]: v } : b)) }));
  const dq = useDebounced(JSON.stringify(f), 500);
  useEffect(() => {
    if (!f.body) return setProblems([]);
    api.post("/marketing/templates/check", f).then((r) => setProblems(r.data.problems)).catch(() => {});
  }, [dq]);
  const save = async () => {
    setBusy(true);
    try {
      const r = editing ? await api.put(`/marketing/templates/${initial._id}`, f) : await api.post("/marketing/templates", f);
      toast(r.data.status === "SANDBOX" ? "Saved (test copy: not sent to Meta)" : "Sent to Meta for approval");
      onSaved();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const h = f.header || EMPTY.header;
  return (
    <Modal
      open
      wide
      title={editing ? `Edit ${initial.name}` : "New WhatsApp template"}
      onClose={onClose}
      footer={<><button className="btn" onClick={onClose}>Close</button><button className="btn btn-primary" disabled={busy || problems.length > 0} onClick={save}>{busy ? "Sending…" : editing ? "Send the edit to Meta" : "Send to Meta for approval"}</button></>}
    >
      <div className="form-grid">
        <Field label="Name" hint="lower-case, digits and _ (can't be changed later)"><input value={f.name} disabled={editing} onChange={(e) => set("name", e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, "_"))} /></Field>
        <Field label="Language"><select value={f.language} disabled={editing} onChange={(e) => set("language", e.target.value)}><option value="en">English (en)</option><option value="en_US">English US (en_US)</option><option value="en_GB">English UK (en_GB)</option><option value="hi">Hindi (hi)</option></select></Field>
        <Field label="Category" hint="Utility: order updates. Marketing: offers, reminders."><select value={f.category} disabled={editing && initial.status === "APPROVED"} onChange={(e) => set("category", e.target.value)}><option value="UTILITY">Utility</option><option value="MARKETING">Marketing</option></select></Field>
      </div>
      <div className="form-grid">
        <Field label="Header"><select value={h.format} onChange={(e) => setH("format", e.target.value)}>{["NONE", "TEXT", "IMAGE", "VIDEO", "DOCUMENT"].map((x) => <option key={x} value={x}>{x === "NONE" ? "None" : x[0] + x.slice(1).toLowerCase()}</option>)}</select></Field>
        {h.format === "TEXT" && <Field label="Header text" hint="up to 60 characters, at most {{1}}"><input value={h.text} maxLength={60} onChange={(e) => setH("text", e.target.value)} /></Field>}
        {h.format === "TEXT" && nVars(h.text) > 0 && <Field label="Sample for {{1}}"><input value={h.sample} onChange={(e) => setH("sample", e.target.value)} /></Field>}
        {["IMAGE", "VIDEO", "DOCUMENT"].includes(h.format) && <Field label="Sample file link (https)" hint="For Meta's review only; each message sends its own file"><input value={h.mediaUrl} onChange={(e) => setH("mediaUrl", e.target.value.trim())} placeholder="https://…" /></Field>}
      </div>
      <Field label="Body" hint="Use {{1}}, {{2}}… for the parts that change. Not at the very start or end.">
        <textarea rows={5} value={f.body} maxLength={1024} onChange={(e) => set("body", e.target.value)} />
      </Field>
      {n > 0 && (
        <div className="form-grid">
          {Array.from({ length: n }, (_, i) => (
            <Field key={i} label={`Sample for {{${i + 1}}}`}><input value={f.samples[i] || ""} onChange={(e) => set("samples", Object.assign([...Array(n)].map((_, j) => f.samples[j] || ""), { [i]: e.target.value }))} /></Field>
          ))}
        </div>
      )}
      <Field label="Footer (optional)" hint="up to 60 characters, no variables"><input value={f.footer} maxLength={60} onChange={(e) => set("footer", e.target.value)} /></Field>
      <h4>Buttons <span className="muted small">(up to 10; quick replies kept together)</span></h4>
      {f.buttons.map((b, i) => (
        <div key={i} className="inline-add" style={{ marginBottom: 6, flexWrap: "wrap" }}>
          <select value={b.type} onChange={(e) => setB(i, "type", e.target.value)} style={{ width: 150 }}><option value="QUICK_REPLY">Quick reply</option><option value="URL">Website</option><option value="PHONE_NUMBER">Call</option><option value="COPY_CODE">Copy code</option></select>
          {b.type !== "COPY_CODE" && <input value={b.text} maxLength={25} onChange={(e) => setB(i, "text", e.target.value)} placeholder="Button text" style={{ maxWidth: 170 }} />}
          {b.type === "URL" && <input value={b.url} onChange={(e) => setB(i, "url", e.target.value.trim())} placeholder="https://… (may end with {{1}})" />}
          {b.type === "URL" && /\{\{\s*1\s*\}\}$/.test(b.url) && <input value={b.sample} onChange={(e) => setB(i, "sample", e.target.value)} placeholder="Sample for {{1}}" style={{ maxWidth: 160 }} />}
          {b.type === "PHONE_NUMBER" && <input value={b.phone} onChange={(e) => setB(i, "phone", e.target.value.trim())} placeholder="+919876543210" style={{ maxWidth: 170 }} />}
          {b.type === "COPY_CODE" && <input value={b.example} maxLength={15} onChange={(e) => setB(i, "example", e.target.value)} placeholder="Sample code, e.g. SAVE10" style={{ maxWidth: 200 }} />}
          <button className="link-btn text-danger" onClick={() => set("buttons", f.buttons.filter((_, j) => j !== i))}>Remove</button>
        </div>
      ))}
      {f.buttons.length < 10 && <button className="btn btn-sm" onClick={() => set("buttons", [...f.buttons, { type: "QUICK_REPLY", text: "", url: "", sample: "", phone: "", example: "" }])}>+ Add button</button>}
      <h4 style={{ marginTop: 14 }}>Preview</h4>
      <div className="card" style={{ background: "#e7f6e3", maxWidth: 380, whiteSpace: "pre-wrap" }}>
        {h.format === "TEXT" && <strong>{fill(h.text, [h.sample])}</strong>}
        {["IMAGE", "VIDEO", "DOCUMENT"].includes(h.format) && <div className="muted small">[{h.format.toLowerCase()}]</div>}
        <div>{fill(f.body, f.samples) || <span className="muted">Body text…</span>}</div>
        {f.footer && <div className="muted small">{f.footer}</div>}
        {f.buttons.map((b, i) => <div key={i} className="small" style={{ textAlign: "center", borderTop: "1px solid #c9e3c4", marginTop: 6, paddingTop: 4, color: "#0b6bcb" }}>{b.type === "COPY_CODE" ? "Copy code" : b.text || "…"}</div>)}
      </div>
      {problems.length > 0 && (
        <div className="alert alert-error" style={{ marginTop: 12 }}>
          <b>Fix before sending:</b>
          <ul style={{ margin: "4px 0 0 18px" }}>{problems.map((p) => <li key={p}>{p}</li>)}</ul>
        </div>
      )}
    </Modal>
  );
}

function TestSend({ t, onClose }) {
  const [v, setV] = useState({ to: "", body: Array(t.bodyParams || 0).fill(""), header: "", urlButton: "" });
  const [busy, setBusy] = useState(false);
  const hasUrlVar = (t.buttons || []).some((b) => b.type === "URL" && /\{\{\s*1\s*\}\}$/.test(b.url));
  return (
    <Modal open title={`Test ${t.name}`} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Close</button><button className="btn btn-primary" disabled={busy || !v.to} onClick={async () => {
      setBusy(true);
      try {
        await api.post(`/marketing/templates/${t._id}/test`, v);
        toast("Sent");
        onClose();
      } catch (e) {
        toast(errMsg(e), "error");
      }
      setBusy(false);
    }}>{busy ? "Sending…" : "Send"}</button></>}>
      <Field label="To (staff WhatsApp number)"><input value={v.to} onChange={(e) => setV({ ...v, to: e.target.value })} placeholder="98…" /></Field>
      {v.body.map((x, i) => <Field key={i} label={`{{${i + 1}}}`}><input value={x} onChange={(e) => setV({ ...v, body: v.body.map((y, j) => (j === i ? e.target.value : y)) })} /></Field>)}
      {t.headerFormat === "TEXT" && t.headerParams > 0 && <Field label="Header {{1}}"><input value={v.header} onChange={(e) => setV({ ...v, header: e.target.value })} /></Field>}
      {["IMAGE", "VIDEO", "DOCUMENT"].includes(t.headerFormat) && <Field label="Header file link (https)"><input value={v.header} onChange={(e) => setV({ ...v, header: e.target.value.trim() })} /></Field>}
      {hasUrlVar && <Field label="Website button {{1}}"><input value={v.urlButton} onChange={(e) => setV({ ...v, urlButton: e.target.value })} /></Field>}
    </Modal>
  );
}

export function Templates() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [list, setList] = useState(null);
  const [showArchived, setShowArchived] = useState(false);
  const [edit, setEdit] = useState(null);
  const [test, setTest] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.get("/marketing/templates", { params: { all: "1" } }).then((r) => setList(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  const rows = (list || []).filter((t) => showArchived || !t.archived);
  return (
    <>
      <PageHeader title="WhatsApp templates" subtitle="Make and edit message templates here; Meta reviews each one (usually minutes, up to a day)">
        {writable && <button className="btn" disabled={busy} onClick={async () => {
          setBusy(true);
          try {
            await api.post("/marketing/templates/sync");
            await load();
            toast("Synced with WhatsApp Manager");
          } catch (e) {
            toast(errMsg(e), "error");
          }
          setBusy(false);
        }}>{busy ? "Syncing…" : "Sync templates"}</button>}
        {writable && <button className="btn btn-primary" onClick={() => setEdit({})}>+ New template</button>}
      </PageHeader>
      <div className="card flush">
        <div className="filter-bar"><label className="check small"><input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} /> Show archived</label></div>
        {!list ? <Spinner /> : (
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Name</th><th>Language</th><th>Category</th><th>Status</th><th>Text</th><th></th></tr></thead>
              <tbody>
                {!rows.length && <tr><td colSpan={6} className="muted">No templates yet.</td></tr>}
                {rows.map((t) => {
                  const body = (t.components || []).find((c) => c.type === "BODY")?.text || "";
                  return (
                    <tr key={t._id} className={t.archived ? "muted" : ""}>
                      <td><b>{t.name}</b><div className="muted small">{t.origin === "ordexago" ? `Made in OrdexaGo${t.submittedBy ? ` by ${t.submittedBy}` : ""}` : "From WhatsApp Manager"}</div></td>
                      <td>{t.language}</td>
                      <td className="small">{t.category}</td>
                      <td><span className={`pill ${TPL_STATE[t.status] || ""}`}>{t.status === "SANDBOX" ? "Test copy" : t.status || "—"}</span>{t.rejectedReason && <div className="small text-danger">{t.rejectedReason}</div>}{t.archived && <div className="small muted">Archived</div>}</td>
                      <td className="small" style={{ maxWidth: 360 }}>{body.slice(0, 140)}{body.length > 140 ? "…" : ""}</td>
                      <td style={{ whiteSpace: "nowrap" }}>
                        {writable && !t.archived && t.status !== "PENDING" && <button className="link-btn" onClick={() => setEdit(t)}>Edit</button>}
                        {writable && t.status === "APPROVED" && !t.archived && <button className="link-btn" onClick={() => setTest(t)}>Test</button>}
                        {writable && <button className="link-btn" onClick={() => api.patch(`/marketing/templates/${t._id}/archive`, { archived: !t.archived }).then(load).catch((e) => toast(errMsg(e), "error"))}>{t.archived ? "Bring back" : "Archive"}</button>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <p className="muted small" style={{ marginTop: 10 }}>Archive only hides a template in OrdexaGo; nothing is deleted on Meta. A template made in WhatsApp Manager opens with its text as Meta has it; give the samples again before sending an edit (call buttons need their number re-entered).</p>
      {edit && <TemplateForm initial={edit._id ? edit : null} onClose={() => setEdit(null)} onSaved={() => (setEdit(null), load())} />}
      {test && <TestSend t={test} onClose={() => setTest(null)} />}
    </>
  );
}
