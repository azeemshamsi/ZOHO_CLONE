// M7 — Marketing → Web push: notifications in shoppers' browsers from the store's website.
import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Field, toast } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const EMPTY_MSG = { title: "", body: "", url: "", image: "" };

export default function WebPush() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [d, setD] = useState(null);
  const [s, setS] = useState(null);
  const [msg, setMsg] = useState(EMPTY_MSG);
  const [testTo, setTestTo] = useState("");
  const [busy, setBusy] = useState(false);
  const load = () =>
    api
      .get("/marketing/web-push")
      .then((r) => {
        setD(r.data);
        setS({ enabled: r.data.settings.enabled, icon: r.data.settings.icon || "", subject: r.data.settings.subject || "", prompt: { ...r.data.settings.prompt } });
      })
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  if (!d || !s) return <Spinner />;
  const setP = (k, v) => setS({ ...s, prompt: { ...s.prompt, [k]: v } });
  const save = async () => {
    setBusy(true);
    try {
      const { title, text, allow, later, delaySec, color } = s.prompt;
      await api.put("/marketing/web-push", { enabled: s.enabled, icon: s.icon, subject: s.subject, prompt: { title, text, allow, later, delaySec: Number(delaySec) || 0, color } });
      toast("Saved");
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const test = async () => {
    try {
      const r = await api.post(`/marketing/web-push/test/${testTo}`, msg);
      toast(r.data.sandbox ? "Test copy: recorded, not sent" : r.data.sent ? "Sent" : "Not accepted — see history", r.data.sent || r.data.sandbox ? "success" : "error");
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const broadcast = async () => {
    const n = d.counts.active;
    if (!window.confirm(`Send "${msg.title}" to ${n} browser${n === 1 ? "" : "s"}? This can't be undone.`)) return;
    try {
      const r = await api.post("/marketing/web-push/broadcast", { ...msg, confirm: n });
      toast(`Sending to ${r.data.queued}`);
      setMsg(EMPTY_MSG);
      setTimeout(load, 3000);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const line = '<script src="/apps/ordexago/push.js" defer></script>';
  return (
    <div className="page">
      <PageHeader title="Web push" subtitle="Notifications in shoppers' browsers (Chrome, Edge, Firefox, Safari on Mac and on iPhone home-screen web apps) from your website.">
        {writable && <button className="btn btn-primary" disabled={busy} onClick={save}>Save</button>}
      </PageHeader>

      <div className="card" style={{ padding: 16, marginBottom: 16, display: "flex", gap: 32, flexWrap: "wrap" }}>
        <div><div className="muted">Browsers signed up</div><b style={{ fontSize: 20 }}>{d.counts.active}</b></div>
        <div><div className="muted">Linked to a customer's phone</div><b style={{ fontSize: 20 }}>{d.counts.linked}</b></div>
        <div><div className="muted">Switched off (said no later / gone)</div><b style={{ fontSize: 20 }}>{d.counts.off}</b></div>
      </div>

      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>Set-up (once)</h3>
        <ol className="small" style={{ paddingLeft: 18, lineHeight: 1.7 }}>
          <li>
            Shopify Dev Dashboard → your OrdexaGo app → <b>Configuration → App proxy</b>: Prefix <code>apps</code>, Subpath <code>ordexago</code>, Proxy URL <code>{d.proxyUrl}</code>. Release a new version.
          </li>
          <li>Add this one line to your theme (theme.liquid, before <code>&lt;/body&gt;</code>) — I can do this for you after you approve the theme change: <code>{line}</code></li>
          <li>Fill in the prompt below, tick "Website push on" and Save. The prompt appears on {d.shop ? <b>{d.shop.replace(".myshopify.com", "")}</b> : "your store"} after the delay; "Not now" hides it for 7 days.</li>
        </ol>
        <p className="muted small">Customers signed in on the website are linked by their phone, so journey "push" steps reach their browser too. Everyone else gets broadcasts only.</p>
      </div>

      <fieldset disabled={!writable} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Sign-up prompt</h3>
          <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10 }}>
            <input type="checkbox" checked={s.enabled} onChange={(e) => setS({ ...s, enabled: e.target.checked })} /> Website push on (show the prompt and accept sign-ups)
          </label>
          <div className="grid-2">
            <Field label="Heading"><input value={s.prompt.title} maxLength={80} onChange={(e) => setP("title", e.target.value)} /></Field>
            <Field label="Text"><input value={s.prompt.text} maxLength={200} onChange={(e) => setP("text", e.target.value)} /></Field>
            <Field label="Yes button"><input value={s.prompt.allow} maxLength={20} onChange={(e) => setP("allow", e.target.value)} /></Field>
            <Field label="No button"><input value={s.prompt.later} maxLength={20} onChange={(e) => setP("later", e.target.value)} /></Field>
            <Field label="Show after (seconds on the page)"><input type="number" min={0} max={120} value={s.prompt.delaySec} onChange={(e) => setP("delaySec", e.target.value)} /></Field>
            <Field label="Button colour"><input type="color" value={s.prompt.color || "#1f6feb"} onChange={(e) => setP("color", e.target.value)} /></Field>
            <Field label="Notification icon (https link, square logo)"><input value={s.icon} onChange={(e) => setS({ ...s, icon: e.target.value })} placeholder="https://cdn.shopify.com/…/logo.png" /></Field>
            <Field label="Contact for push services" hint="mailto: address; your company email if empty"><input value={s.subject} onChange={(e) => setS({ ...s, subject: e.target.value })} placeholder="mailto:help@woodentwist.com" /></Field>
          </div>
        </div>
      </fieldset>

      {writable && (
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Send a notification</h3>
          <div className="grid-2">
            <Field label="Title"><input value={msg.title} maxLength={120} onChange={(e) => setMsg({ ...msg, title: e.target.value })} placeholder="Diwali sale — 20% off" /></Field>
            <Field label="Text"><input value={msg.body} maxLength={500} onChange={(e) => setMsg({ ...msg, body: e.target.value })} /></Field>
            <Field label="Opens (https link)"><input value={msg.url} onChange={(e) => setMsg({ ...msg, url: e.target.value })} placeholder="https://woodentwist.com/collections/sale" /></Field>
            <Field label="Big image (optional, https link)"><input value={msg.image} onChange={(e) => setMsg({ ...msg, image: e.target.value })} /></Field>
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
            <Field label="Test to one browser">
              <select value={testTo} onChange={(e) => setTestTo(e.target.value)}>
                <option value="">Choose…</option>
                {d.subscribers.filter((x) => x.active).map((x) => <option key={x.id} value={x.id}>{when(x.at)} · {x.browser} {x.phone || x.email}</option>)}
              </select>
            </Field>
            <button className="btn" disabled={!testTo || !msg.title} onClick={test}>Send Test</button>
            <button className="btn btn-primary" disabled={!msg.title || !d.counts.active || !s.enabled} onClick={broadcast}>Send to All ({d.counts.active})</button>
          </div>
        </div>
      )}

      <div className="card" style={{ padding: 16, marginBottom: 16 }}>
        <h3 style={{ marginTop: 0 }}>Sent (last 30 days)</h3>
        {!d.history.length ? <p className="muted">Nothing sent yet.</p> : (
          <table className="table">
            <thead><tr><th>When</th><th>Title</th><th>From</th><th className="num">To</th><th className="num">Delivered to push service</th><th className="num">Failed</th><th className="num">Tapped</th></tr></thead>
            <tbody>
              {d.history.map((g) => (
                <tr key={g.source}>
                  <td>{when(g.at)}</td><td>{g.title}</td><td>{g.source.split(":")[0]}</td><td className="num">{g.total}</td><td className="num">{g.sandbox ? `${g.sandbox} (test copy)` : g.sent}</td><td className="num">{g.failed}</td><td className="num">{g.clicked}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="card" style={{ padding: 16 }}>
        <h3 style={{ marginTop: 0 }}>Latest sign-ups</h3>
        {!d.subscribers.length ? <p className="muted">No sign-ups yet.</p> : (
          <table className="table">
            <thead><tr><th>Signed up</th><th>Browser</th><th>Customer</th><th>Status</th><th>Last sent</th></tr></thead>
            <tbody>
              {d.subscribers.map((x) => (
                <tr key={x.id}><td>{when(x.at)}</td><td title={x.ua}>{x.browser}</td><td>{x.phone || x.email || "—"}</td><td>{x.active ? "On" : `Off (${x.offReason})`}</td><td>{when(x.lastSentAt)}</td></tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
