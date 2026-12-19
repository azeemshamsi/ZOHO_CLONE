// M6 — Marketing → Email: designed marketing emails (blocks, live preview with a real order, test send),
// who never gets marketing email (suppression list), and the sender domain check for Brevo.
import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Modal, Field, toast, useDebounced } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric" }) : "—");
const NEW = { heading: { text: "Heading" }, text: { text: "" }, image: { url: "https://", alt: "" }, button: { label: "Shop now", url: "https://", align: "center" }, divider: {}, spacer: { height: 16 }, product: { sku: "", label: "Shop now", url: "" }, order: {}, cart: { label: "Back to my cart" }, credit: {}, tracking: { label: "Track order" }, columns: { left: { text: "", label: "", url: "" }, right: { text: "", label: "", url: "" } } };

function BlockForm({ b, set }) {
  const f = (k, label, props = {}) => <Field label={label}><input value={b[k] ?? ""} onChange={(e) => set({ ...b, [k]: props.number ? Number(e.target.value) : e.target.value })} {...props} /></Field>;
  const align = (
    <Field label="Align">
      <select value={b.align || "left"} onChange={(e) => set({ ...b, align: e.target.value })}>
        <option value="left">Left</option>
        <option value="center">Centre</option>
        <option value="right">Right</option>
      </select>
    </Field>
  );
  switch (b.type) {
    case "heading":
      return <div className="form-grid">{f("text", "Heading")}<Field label="Size"><select value={b.level || 1} onChange={(e) => set({ ...b, level: Number(e.target.value) })}><option value={1}>Large</option><option value={2}>Medium</option></select></Field>{align}</div>;
    case "text":
      return <><Field label="Text" hint="**bold**; {{first_name}}, {{order_no}} … are filled in"><textarea rows={4} value={b.text || ""} onChange={(e) => set({ ...b, text: e.target.value })} /></Field>{align}</>;
    case "image":
      return <div className="form-grid">{f("url", "Image link (https)")}{f("alt", "Description")}{f("link", "Opens (optional)")}{align}</div>;
    case "button":
      return <div className="form-grid">{f("label", "Button text")}{f("url", "Link (https)")}{f("color", "Colour (#hex, optional)")}{align}</div>;
    case "spacer":
      return f("height", "Height (px)", { type: "number", number: true });
    case "product":
      return <div className="form-grid">{f("sku", "SKU (photo, name, price from the item)")}{f("url", "Product page link")}{f("label", "Button text")}{f("title", "Name (optional, instead of the item's)")}</div>;
    case "cart":
      return f("label", "Button text");
    case "credit":
      return f("label", "Label");
    case "tracking":
      return <div className="form-grid">{f("text", "Text")}{f("label", "Button text")}</div>;
    case "columns":
      return (
        <div className="form-grid">
          {["left", "right"].map((side) => (
            <div key={side}>
              <div className="label-sm">{side === "left" ? "Left" : "Right"}</div>
              {["image", "text", "label", "url"].map((k) => (
                <input key={k} style={{ marginBottom: 4, width: "100%" }} placeholder={{ image: "Image link", text: "Text", label: "Button text", url: "Button link" }[k]} value={b[side]?.[k] || ""} onChange={(e) => set({ ...b, [side]: { ...(b[side] || {}), [k]: e.target.value } })} />
              ))}
            </div>
          ))}
        </div>
      );
    default:
      return <p className="small muted">Filled in automatically when sent.</p>;
  }
}

function Designer({ id, meta, onClose, onChanged, writable }) {
  const [t, setT] = useState(null);
  const [orderName, setOrderName] = useState("");
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [to, setTo] = useState("");
  useEffect(() => {
    api.get(`/marketing/email/templates/${id}`).then((r) => setT(r.data)).catch((e) => (toast(errMsg(e), "error"), onClose()));
  }, [id]);
  const body = useDebounced(t ? JSON.stringify({ template: { subject: t.subject, preheader: t.preheader, style: t.style, blocks: t.blocks }, orderName }) : "", 600);
  useEffect(() => {
    if (!body) return;
    api.post("/marketing/email/preview", JSON.parse(body)).then((r) => setPreview(r.data)).catch((e) => setPreview({ error: errMsg(e) }));
  }, [body]);
  if (!t) return <Modal open wide title="Email" onClose={onClose}><Spinner /></Modal>;
  const setB = (i, b) => setT({ ...t, blocks: t.blocks.map((x, j) => (j === i ? b : x)) });
  const move = (i, d) => {
    const bl = [...t.blocks];
    [bl[i], bl[i + d]] = [bl[i + d], bl[i]];
    setT({ ...t, blocks: bl });
  };
  const save = async () => {
    setBusy(true);
    try {
      await api.put(`/marketing/email/templates/${id}`, { name: t.name, subject: t.subject, preheader: t.preheader, style: t.style, blocks: t.blocks });
      toast("Saved");
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const test = async () => {
    try {
      await save();
      await api.post(`/marketing/email/templates/${id}/test`, { to, orderName });
      toast("Test sent");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  return (
    <Modal open wide title={t.name} onClose={onClose} footer={writable ? <><button className="btn" onClick={onClose}>Close</button><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button></> : <button className="btn" onClick={onClose}>Close</button>}>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 16 }}>
        <fieldset disabled={!writable} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="form-grid">
            <Field label="Name"><input value={t.name} onChange={(e) => setT({ ...t, name: e.target.value })} /></Field>
            <Field label="Subject"><input value={t.subject} onChange={(e) => setT({ ...t, subject: e.target.value })} /></Field>
            <Field label="Preview text" hint="Shown after the subject in the inbox"><input value={t.preheader} onChange={(e) => setT({ ...t, preheader: e.target.value })} /></Field>
            <Field label="Logo link (https)"><input value={t.style?.logoUrl || ""} onChange={(e) => setT({ ...t, style: { ...t.style, logoUrl: e.target.value } })} /></Field>
            <Field label="Button colour"><input type="color" value={t.style?.accent || "#1f6feb"} onChange={(e) => setT({ ...t, style: { ...t.style, accent: e.target.value } })} /></Field>
            <Field label="Background"><input type="color" value={t.style?.background || "#f4f5f7"} onChange={(e) => setT({ ...t, style: { ...t.style, background: e.target.value } })} /></Field>
          </div>
          {t.blocks.map((b, i) => (
            <div key={i} className="card" style={{ padding: 10, marginBottom: 8 }}>
              <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 6 }}>
                <b style={{ flex: 1 }}>{i + 1}. {meta.blocks[b.type]}</b>
                <button className="btn btn-sm" disabled={i === 0} onClick={() => move(i, -1)}>↑</button>
                <button className="btn btn-sm" disabled={i === t.blocks.length - 1} onClick={() => move(i, 1)}>↓</button>
                <button className="btn btn-sm" onClick={() => setT({ ...t, blocks: t.blocks.filter((_, j) => j !== i) })}>Remove</button>
              </div>
              <BlockForm b={b} set={(x) => setB(i, x)} />
            </div>
          ))}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {Object.entries(meta.blocks).map(([k, l]) => <button key={k} className="btn btn-sm" onClick={() => setT({ ...t, blocks: [...t.blocks, { type: k, ...NEW[k] }] })}>+ {l}</button>)}
          </div>
        </fieldset>
        <div>
          <div style={{ display: "flex", gap: 6, alignItems: "center", marginBottom: 6, flexWrap: "wrap" }}>
            <input style={{ width: 150 }} value={orderName} placeholder="Preview with order #…" onChange={(e) => setOrderName(e.target.value)} />
            {writable && (
              <>
                <input style={{ width: 190 }} value={to} placeholder="Test to email" onChange={(e) => setTo(e.target.value)} />
                <button className="btn btn-sm" disabled={!/@/.test(to)} onClick={test}>Send Test</button>
              </>
            )}
          </div>
          {preview?.error ? <p className="text-red small">{preview.error}</p> : preview ? (
            <>
              <div className="small"><b>{preview.subject}</b></div>
              <iframe title="Preview" sandbox="" srcDoc={preview.html} style={{ width: "100%", height: 620, border: "1px solid var(--border, #ddd)", borderRadius: 8, background: "#fff" }} />
            </>
          ) : <Spinner />}
        </div>
      </div>
    </Modal>
  );
}

export default function EmailDesigner() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [tab, setTab] = useState("designs");
  const [meta, setMeta] = useState(null);
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const [pick, setPick] = useState(false);
  const [sup, setSup] = useState(null);
  const [addr, setAddr] = useState("");
  const [sender, setSender] = useState(null);
  const load = () => api.get("/marketing/email/templates").then((r) => setList(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    api.get("/marketing/email/meta").then((r) => setMeta(r.data)).catch((e) => toast(errMsg(e), "error"));
    load();
  }, []);
  useEffect(() => {
    if (tab === "suppression") api.get("/marketing/email/suppression").then((r) => setSup(r.data)).catch((e) => toast(errMsg(e), "error"));
    if (tab === "sender") api.get("/marketing/email/sender-check").then((r) => setSender(r.data)).catch((e) => setSender({ error: errMsg(e) }));
  }, [tab]);
  const create = async (body) => {
    try {
      const { data } = await api.post("/marketing/email/templates", body);
      setPick(false);
      await load();
      setOpen(data._id);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  if (!meta || !list) return <Spinner />;
  return (
    <div>
      <PageHeader title="Email" subtitle="Designed marketing emails for broadcasts and journeys, with opens and clicks counted.">
        {writable && tab === "designs" && <button className="btn btn-primary" onClick={() => setPick(true)}>New Email</button>}
      </PageHeader>
      <div className="seg" style={{ marginBottom: 12 }}>
        {[["designs", "Designs"], ["suppression", "Never emailed"], ["sender", "Sender check"]].map(([k, l]) => <button key={k} className={tab === k ? "on" : ""} onClick={() => setTab(k)}>{l}</button>)}
      </div>
      {tab === "designs" && (!list.length ? <p className="muted">No designs yet — start from a ready-made one.</p> : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Design</th><th>Subject</th><th>Changed</th><th></th></tr></thead>
            <tbody>
              {list.map((t) => (
                <tr key={t._id}>
                  <td><button className="link-btn" style={{ fontWeight: 600 }} onClick={() => setOpen(t._id)}>{t.name}</button><div className="small muted">{t.blocks.length} blocks</div></td>
                  <td className="small">{t.subject}</td>
                  <td className="small">{when(t.updatedAt)}{t.updatedByName ? ` · ${t.updatedByName}` : ""}</td>
                  <td>{writable && <span style={{ display: "flex", gap: 6 }}><button className="btn btn-sm" onClick={() => create({ copyOf: t._id })}>Copy</button><button className="btn btn-sm" onClick={() => window.confirm(`Archive "${t.name}"?`) && api.post(`/marketing/email/templates/${t._id}/archive`).then(load)}>Archive</button></span>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
      {tab === "suppression" && (!sup ? <Spinner /> : (
        <>
          <p className="small muted">{sup.total} addresses never get marketing email: {Object.entries(sup.bySource).map(([k, n]) => `${k.replace(/_/g, " ")} ${n}`).join(" · ") || "none"}. Bounces and spam complaints come in from Brevo automatically.</p>
          {writable && (
            <div className="inline-add" style={{ marginBottom: 8 }}>
              <input value={addr} placeholder="Add an email address" onChange={(e) => setAddr(e.target.value)} />
              <button className="btn" disabled={!/@/.test(addr)} onClick={() => api.post("/marketing/email/suppression", { email: addr }).then(() => (setAddr(""), toast("Added"), setTab("designs"), setTimeout(() => setTab("suppression"), 0))).catch((e) => toast(errMsg(e), "error"))}>Add</button>
            </div>
          )}
          <div className="table-wrap"><table className="table"><thead><tr><th>Email</th><th>Why</th><th>Since</th></tr></thead><tbody>{sup.list.map((x) => <tr key={x.value}><td>{x.value}</td><td className="small">{x.source.replace(/_/g, " ")}{x.note ? ` · ${x.note}` : ""}</td><td className="small">{when(x.at)}</td></tr>)}</tbody></table></div>
        </>
      ))}
      {tab === "sender" && (!sender ? <Spinner /> : sender.error ? <p className="text-red">{sender.error}</p> : (
        <>
          <p className="small">Sender <b>{sender.from}</b> · domain <b>{sender.domain}</b>. All five should be ✓ so marketing email lands in the inbox, not spam.</p>
          <table className="table"><tbody>{sender.checks.map((c) => <tr key={c.name}><td>{c.ok ? "✓" : "✗"} {c.name}</td><td className="small mono" style={{ wordBreak: "break-all" }}>{c.value}</td></tr>)}</tbody></table>
          <p className="small muted">Missing ones: Brevo → Senders, domains → Domains → Authenticate, then add the records it shows at your DNS host (Cloudflare).</p>
        </>
      ))}
      {pick && (
        <Modal open wide title="New email" onClose={() => setPick(false)} footer={<button className="btn" onClick={() => create({})}>Start from nothing</button>}>
          {meta.starters.map((s) => (
            <button key={s.key} className="card" style={{ display: "block", width: "100%", textAlign: "left", padding: 10, marginBottom: 6, cursor: "pointer" }} onClick={() => create({ starter: s.key })}>
              <b>{s.name}</b>
              <div className="small muted">{s.subject}</div>
            </button>
          ))}
        </Modal>
      )}
      {open && <Designer id={open} meta={meta} writable={writable} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}
