// M2 — Marketing → Journey builder: journeys made from starters or from nothing. Trigger (an event + filters),
// exits, steps (wait, WhatsApp, app push, email, order tag, branch), quiet hours, frequency cap. A journey is
// edited while it's a draft or paused, switched on when every step is filled in, and archived (never deleted).
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Modal, Field, toast } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

const STATUS = { draft: ["Draft", "status-draft"], active: ["On", "status-paid"], paused: ["Paused", "status-overdue"], archived: ["Archived", "status-void"] };
const STEP = { wait: "Wait", whatsapp: "WhatsApp", push: "App push", email: "Email", tag: "Tag the order", branch: "Check & branch" };
const ENTRY = { once_per_order: "Once per order", once_per_contact: "Once per person", every_time: "Every time" };
const CLASSIC = { welcome: "Welcome (first order)", winback: "Winback", delivered: "Delivered & cashback" };
const CLASSIC_WHEN = { welcome: "A buyer's first store order", winback: "Every store order (a newer one restarts it)", delivered: "Store order delivered" };
const SCREENS = { order: "Order", orders: "My orders", bag: "Bag (cart / checkout)", product: "Product", collection: "Collection / offer", return: "Return", home: "Home" };

function minutesText(m) {
  m = Number(m) || 0;
  if (m >= 1440 && m % 1440 === 0) return `${m / 1440} day${m === 1440 ? "" : "s"}`;
  if (m >= 60 && m % 60 === 0) return `${m / 60} hour${m === 60 ? "" : "s"}`;
  return `${m} min`;
}

function StepEditor({ s, i, n, meta, templates, onChange, onMove, onRemove, readOnly }) {
  const set = (k, v) => onChange({ ...s, [k]: v });
  const tpl = templates.find((t) => t.name === s.template && (!s.language || t.language === s.language));
  const varOptions = Object.entries(meta.vars);
  return (
    <div className="card" style={{ padding: 12, marginBottom: 8 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <b>{i + 1}.</b>
        <span className="status status-sent">{STEP[s.type]}</span>
        <input style={{ flex: "1 1 160px" }} value={s.label || ""} placeholder="Name of this step" disabled={readOnly} onChange={(e) => set("label", e.target.value)} />
        {!readOnly && (
          <>
            <button className="btn btn-sm" disabled={i === 0} onClick={() => onMove(-1)} title="Move up">↑</button>
            <button className="btn btn-sm" disabled={i === n - 1} onClick={() => onMove(1)} title="Move down">↓</button>
            <button className="btn btn-sm" onClick={onRemove} title="Remove this step">Remove</button>
          </>
        )}
      </div>
      <fieldset disabled={readOnly} style={{ border: 0, padding: 0, margin: "8px 0 0" }}>
        {s.type === "wait" && (
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <input type="number" min="1" style={{ width: 90 }} value={s.minutes >= 1440 && s.minutes % 1440 === 0 ? s.minutes / 1440 : s.minutes >= 60 && s.minutes % 60 === 0 ? s.minutes / 60 : s.minutes || ""} onChange={(e) => set("minutes", Number(e.target.value) * (s.minutes >= 1440 && s.minutes % 1440 === 0 ? 1440 : s.minutes >= 60 && s.minutes % 60 === 0 ? 60 : 1))} />
            <select value={s.minutes >= 1440 && s.minutes % 1440 === 0 ? 1440 : s.minutes >= 60 && s.minutes % 60 === 0 ? 60 : 1} onChange={(e) => {
              const unit = Number(e.target.value);
              const cur = s.minutes >= 1440 && s.minutes % 1440 === 0 ? s.minutes / 1440 : s.minutes >= 60 && s.minutes % 60 === 0 ? s.minutes / 60 : s.minutes || 1;
              set("minutes", cur * unit);
            }}>
              <option value={1}>minutes</option>
              <option value={60}>hours</option>
              <option value={1440}>days</option>
            </select>
          </div>
        )}
        {["whatsapp", "push", "email"].includes(s.type) && (
          <label className="small" style={{ display: "block", marginBottom: 6 }}>
            <input type="checkbox" checked={!!s.onlyIfNotReached} onChange={(e) => set("onlyIfNotReached", e.target.checked)} /> Only if an earlier message in this journey didn't reach them
            <span className="muted"> (push counts as reached when the phone got it; WhatsApp / email when sent)</span>
          </label>
        )}
        {s.type === "whatsapp" && (
          <>
            <Field label="Approved template">
              <select value={s.template ? `${s.template}|${s.language || "en"}` : ""} onChange={(e) => {
                const [name, language] = e.target.value.split("|");
                const t = templates.find((x) => x.name === name && x.language === language);
                onChange({ ...s, template: name, language, params: Array.from({ length: t?.bodyParams || 0 }, (_, k) => (s.params || [])[k] || "") });
              }}>
                <option value="">— pick —</option>
                {templates.filter((t) => t.status === "APPROVED").map((t) => (
                  <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>{t.name} ({t.language})</option>
                ))}
              </select>
            </Field>
            {tpl && <p className="small muted" style={{ whiteSpace: "pre-wrap" }}>{(tpl.components || []).find((c) => c.type === "BODY")?.text || ""}</p>}
            {(s.params || []).map((p, k) => (
              <Field key={k} label={`{{${k + 1}}}`}>
                <select value={String(p).startsWith("text:") ? "text:" : p} onChange={(e) => set("params", s.params.map((x, y) => (y === k ? e.target.value : x)))}>
                  <option value="">— pick —</option>
                  {varOptions.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                  <option value="text:">Fixed text…</option>
                </select>
                {String(p).startsWith("text:") && <input value={String(p).slice(5)} placeholder="Text" onChange={(e) => set("params", s.params.map((x, y) => (y === k ? `text:${e.target.value}` : x)))} />}
              </Field>
            ))}
          </>
        )}
        {s.type === "push" && (
          <>
            <Field label="Title" hint="{{first_name}}, {{order_no}}, {{store_name}} are filled in"><input value={s.title || ""} maxLength={120} onChange={(e) => set("title", e.target.value)} /></Field>
            <Field label="Text"><input value={s.body || ""} maxLength={300} onChange={(e) => set("body", e.target.value)} /></Field>
            <Field label="Hindi title (optional)" hint="Phones whose app is in Hindi get these words; empty → the English ones"><input value={s.titleHi || ""} maxLength={120} onChange={(e) => set("titleHi", e.target.value)} /></Field>
            <Field label="Hindi text (optional)"><input value={s.bodyHi || ""} maxLength={300} onChange={(e) => set("bodyHi", e.target.value)} /></Field>
            <Field label="Opens">
              <select value={s.screen === "cart" ? "bag" : s.screen || "home"} onChange={(e) => set("screen", e.target.value)}>
                {Object.entries(SCREENS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </Field>
            {["product", "collection"].includes(s.screen) && <Field label="Handle" hint="Empty → the product from the shopper's event (back in stock, cart)"><input value={s.handle || ""} onChange={(e) => set("handle", e.target.value)} /></Field>}
            {s.screen === "collection" && <Field label="Page link"><input value={s.url || ""} onChange={(e) => set("url", e.target.value)} /></Field>}
            <Field label="Website push opens (optional)" hint="Also sent to browsers signed up on your website with this phone. https link; {{tracking_link}} works too.">
              <input value={s.webUrl || ""} onChange={(e) => set("webUrl", e.target.value)} placeholder="https://woodentwist.com/cart" />
            </Field>
          </>
        )}
        {s.type === "email" && (
          <>
            <Field label="Email design" hint="Marketing → Email (order and tracking blocks are filled from the order). Or write a plain one below.">
              <select value={s.emailTemplate || ""} onChange={(e) => set("emailTemplate", e.target.value)}>
                <option value="">Plain (below)</option>
                {(meta.designs || []).map((d) => <option key={d._id} value={d._id}>{d.name}</option>)}
              </select>
            </Field>
            {!s.emailTemplate && <>
            <Field label="Subject"><input value={s.subject || ""} onChange={(e) => set("subject", e.target.value)} /></Field>
            <Field label="Message (HTML)" hint="An unsubscribe link is added at the bottom"><textarea rows={5} value={s.html || ""} onChange={(e) => set("html", e.target.value)} /></Field>
            </>}
          </>
        )}
        {s.type === "tag" && <Field label="Tag added to the order (OrdexaGo and Shopify)"><input value={s.tag || ""} maxLength={40} onChange={(e) => set("tag", e.target.value)} /></Field>}
        {s.type === "branch" && (
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
            <Field label="Check">
              <select value={s.test || ""} onChange={(e) => set("test", e.target.value)}>
                <option value="">— pick —</option>
                {Object.entries(meta.tests).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
              </select>
            </Field>
            {["yes", "no"].map((k) => (
              <Field key={k} label={k === "yes" ? "If yes, go to" : "If no, go to"}>
                <select value={s[k] ?? 0} onChange={(e) => set(k, Number(e.target.value))}>
                  <option value={0}>End the journey</option>
                  {Array.from({ length: n }, (_, x) => x + 1).filter((x) => x !== i + 1).map((x) => <option key={x} value={x}>Step {x}</option>)}
                </select>
              </Field>
            ))}
          </div>
        )}
      </fieldset>
    </div>
  );
}

function Editor({ id, meta, templates, onClose, onChanged, writable }) {
  const [j, setJ] = useState(null);
  const [busy, setBusy] = useState(false);
  const load = () => api.get(`/marketing/flows/${id}`).then((r) => setJ(r.data)).catch((e) => (toast(errMsg(e), "error"), onClose()));
  useEffect(() => {
    load();
  }, [id]);
  if (!j) return <Modal open wide title="Journey" onClose={onClose}><Spinner /></Modal>;
  const editable = writable && ["draft", "paused"].includes(j.status);
  const set = (k, v) => setJ({ ...j, [k]: v });
  const setT = (k, v) => setJ({ ...j, trigger: { ...j.trigger, [k]: v } });
  const setStep = (i, s) => set("steps", j.steps.map((x, y) => (y === i ? s : x)));
  const move = (i, d) => {
    const st = [...j.steps];
    [st[i], st[i + d]] = [st[i + d], st[i]];
    set("steps", st);
  };
  const add = (type) => set("steps", [...j.steps, { type, label: "", ...(type === "wait" ? { minutes: 1440 } : type === "whatsapp" ? { language: "en", params: [] } : type === "push" ? { screen: "home" } : type === "branch" ? { yes: 0, no: 0 } : {}) }]);
  const save = async () => {
    setBusy(true);
    try {
      const body = { name: j.name, quietHours: j.quietHours, transactional: j.transactional, replaces: j.replaces || "", exits: j.exits };
      if (editable) Object.assign(body, { trigger: j.trigger, steps: j.steps });
      const { data } = await api.put(`/marketing/flows/${id}`, body);
      toast(data.problems?.length ? `Saved — still to fill in: ${data.problems.length}` : "Saved");
      await load();
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const act = async (a) => {
    if (a === "archive" && !window.confirm("Archive this journey? Everyone in it stops. It can't be switched on again (it stays in the list for the record).")) return;
    if (a === "activate" && !window.confirm(`Switch "${j.name}" on?\n\nIt starts with the next "${meta.kinds[j.trigger.kind]}" and sends real messages${j.replaces ? `, instead of the Automations order update "${meta.updates[j.replaces]}"` : ""}.`)) return;
    setBusy(true);
    try {
      await api.post(`/marketing/flows/${id}/${a}`);
      toast(a === "activate" ? "Switched on" : a === "pause" ? "Paused" : "Archived");
      await load();
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const [label, cls] = STATUS[j.status];
  return (
    <Modal
      open
      wide
      title={<>{j.name} <span className={`status ${cls}`}>{label}</span></>}
      onClose={onClose}
      footer={
        writable && j.status !== "archived" ? (
          <>
            {j.status !== "active" && <button className="btn" disabled={busy} onClick={() => act("archive")}>Archive</button>}
            {j.status === "active" && <button className="btn" disabled={busy} onClick={() => act("pause")}>Pause</button>}
            <button className="btn" disabled={busy} onClick={save}>Save</button>
            {j.status !== "active" && <button className="btn btn-primary" disabled={busy || j.problems?.length > 0} title={j.problems?.join(" · ")} onClick={() => act("activate")}>Switch On</button>}
          </>
        ) : (
          <button className="btn" onClick={onClose}>Close</button>
        )
      }
    >
      {j.status === "active" && <p className="alert alert-info">On. To change the trigger or steps, pause it first — people already in it continue with the new steps.</p>}
      {j.problems?.length > 0 && <p className="alert alert-warn">Before it can be switched on: {j.problems.join(" · ")}</p>}
      {meta.appKinds.includes(j.trigger.kind) && !meta.eventMarketing && <p className="alert alert-warn">App events only start messages when Customer App → Switches → “App events can start messages” is on.</p>}
      <Field label="Name"><input value={j.name} disabled={!writable || j.status === "archived"} onChange={(e) => set("name", e.target.value)} /></Field>
      <div className="label-sm" style={{ marginTop: 12 }}>Starts when</div>
      <fieldset disabled={!editable} style={{ border: 0, padding: 0, margin: 0, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))", gap: 8 }}>
        <Field label="Event">
          <select value={j.trigger.kind} onChange={(e) => setT("kind", e.target.value)}>
            {Object.entries(meta.kinds).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="Payment">
          <select value={j.trigger.payment || "any"} onChange={(e) => setT("payment", e.target.value)}>
            <option value="any">Any</option>
            <option value="cod">Cash on delivery</option>
            <option value="prepaid">Prepaid</option>
          </select>
        </Field>
        <Field label="Who can join">
          <select value={j.trigger.entry} onChange={(e) => setT("entry", e.target.value)}>
            {Object.entries(ENTRY).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        {j.trigger.entry === "every_time" && <Field label="Not again within (days)"><input type="number" min="0" value={j.trigger.reentryDays || 0} onChange={(e) => setT("reentryDays", Number(e.target.value))} /></Field>}
        <Field label="Order value at least (₹)"><input type="number" min="0" value={j.trigger.minValue || 0} onChange={(e) => setT("minValue", Number(e.target.value))} /></Field>
        <label className="small" style={{ alignSelf: "end" }}><input type="checkbox" checked={!!j.trigger.firstOrder} onChange={(e) => setT("firstOrder", e.target.checked)} /> First order only</label>
      </fieldset>
      <div className="label-sm" style={{ marginTop: 12 }}>Ends early when</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 10 }}>
        {Object.entries(meta.kinds).map(([k, l]) => (
          <label key={k} className="small">
            <input type="checkbox" disabled={!writable || j.status === "archived"} checked={(j.exits || []).includes(k)} onChange={(e) => set("exits", e.target.checked ? [...(j.exits || []), k] : j.exits.filter((x) => x !== k))} /> {l}
          </label>
        ))}
      </div>
      {meta.shopStops?.[j.trigger.kind] && <p className="small muted">Also ends on its own (shopping reminders stop each other): {meta.shopStops[j.trigger.kind].map((k) => meta.kinds[k] || k).join(", ")}.</p>}
      <div className="label-sm" style={{ marginTop: 12 }}>Steps</div>
      {j.steps.map((s, i) => (
        <div key={i}>
          <StepEditor s={s} i={i} n={j.steps.length} meta={meta} templates={templates} readOnly={!editable} onChange={(x) => setStep(i, x)} onMove={(d) => move(i, d)} onRemove={() => set("steps", j.steps.filter((_, y) => y !== i))} />
          {j.perStep?.[i] && (j.perStep[i].sent + j.perStep[i].failed + j.perStep[i].skipped > 0) && (
            <div className="small muted" style={{ margin: "-4px 0 8px 12px" }}>Sent {j.perStep[i].sent}{j.perStep[i].delivered ? ` · delivered ${j.perStep[i].delivered}` : ""}{j.perStep[i].opened ? ` · opened ${j.perStep[i].opened}` : ""} · failed {j.perStep[i].failed} · skipped {j.perStep[i].skipped}{Object.keys(j.perStep[i].why || {}).length ? ` (${Object.entries(j.perStep[i].why).map(([k, n]) => `${k}: ${n}`).join(", ")})` : ""}</div>
          )}
        </div>
      ))}
      {editable && (
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {Object.entries(STEP).map(([k, l]) => <button key={k} className="btn btn-sm" onClick={() => add(k)}>+ {l}</button>)}
        </div>
      )}
      <div className="label-sm" style={{ marginTop: 12 }}>Rules</div>
      <fieldset disabled={!writable || j.status === "archived"} style={{ border: 0, padding: 0, margin: 0 }}>
        <label className="small" style={{ display: "block" }}><input type="checkbox" checked={!!j.transactional} onChange={(e) => set("transactional", e.target.checked)} /> Order update (any hour, not counted in the daily limit)</label>
        {!j.transactional && <label className="small" style={{ display: "block" }}><input type="checkbox" checked={j.quietHours !== false} onChange={(e) => set("quietHours", e.target.checked)} /> Only 9 am – 9 pm (messages wait for the morning)</label>}
        <Field label="Sends instead of the Automations order update">
          <select value={j.replaces || ""} onChange={(e) => set("replaces", e.target.value)}>
            <option value="">— none —</option>
            {Object.entries(meta.updates).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
      </fieldset>
      {j.runs?.length > 0 && (
        <>
          <div className="label-sm" style={{ marginTop: 12 }}>People in it (latest 100)</div>
          <div className="table-wrap">
            <table className="table">
              <thead><tr><th>Who</th><th>Order</th><th>Started</th><th>Now</th><th></th></tr></thead>
              <tbody>
                {j.runs.map((r) => (
                  <tr key={r._id}>
                    <td>{r.name || "—"}<div className="small muted">{r.phone}</div></td>
                    <td>{r.orderName || "—"}</td>
                    <td className="small">{new Date(r.createdAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</td>
                    <td className="small">{r.state === "active" ? `Step ${(r.next || 0) + 1}${r.nextAt ? ` · ${new Date(r.nextAt).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}` : r.state === "done" ? "Finished" : `Stopped — ${r.reason}`}</td>
                    <td>{r.state === "active" && writable && <button className="btn btn-sm" onClick={() => api.post(`/marketing/flows/${id}/runs/${r._id}/stop`).then(load).catch((e) => toast(errMsg(e), "error"))}>Take out</button>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Modal>
  );
}

export default function JourneyBuilder() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [meta, setMeta] = useState(null);
  const [list, setList] = useState(null);
  const [templates, setTemplates] = useState([]);
  const [open, setOpen] = useState(null);
  const [pick, setPick] = useState(false);
  const [cap, setCap] = useState(null);
  const load = () => api.get("/marketing/flows").then((r) => setList(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    api
      .get("/marketing/flows/meta")
      .then(async (r) => {
        const designs = await api.get("/marketing/email/templates").then((x) => x.data).catch(() => []);
        setMeta({ ...r.data, designs });
        setCap(r.data.cap);
      })
      .catch((e) => toast(errMsg(e), "error"));
    api.get("/marketing/templates").then((r) => setTemplates(r.data)).catch(() => {});
    load();
  }, []);
  const create = async (starter) => {
    try {
      const { data } = await api.post("/marketing/flows", { starter });
      setPick(false);
      await load();
      setOpen(data._id);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const saveCap = () => api.put("/marketing/flows/cap", cap).then(() => toast("Daily limit saved")).catch((e) => toast(errMsg(e), "error"));
  if (!meta || !list) return <Spinner />;
  // One list (owner, 27 Dec 2026): the classic journeys that are on show here too, and a ready-made journey already
  // in the list (or done by a classic one) isn't offered again.
  const classicOn = Object.entries(meta.classic).filter(([, on]) => on);
  const taken = new Set([...list.filter((j) => j.status !== "archived" && j.starter).map((j) => j.starter), ...classicOn.map(([k]) => k).filter((k) => k !== "delivered")]);
  return (
    <div>
      <PageHeader title="Journey builder" subtitle="Messages that follow what a shopper does: order placed, shipped, delivered, app sign-up… Each one starts as a draft and sends nothing until you switch it on.">
        {writable && <button className="btn btn-primary" onClick={() => setPick(true)}>New Journey</button>}
      </PageHeader>

      <div className="card" style={{ padding: 12, marginBottom: 12 }}>
        <div className="label-sm">Daily limit per person (marketing journeys; order updates don't count)</div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input type="number" min="0" style={{ width: 70 }} value={cap.perDay} disabled={!writable} onChange={(e) => setCap({ ...cap, perDay: Number(e.target.value) })} /> a day ·
          <input type="number" min="0" style={{ width: 70 }} value={cap.perWeek} disabled={!writable} onChange={(e) => setCap({ ...cap, perWeek: Number(e.target.value) })} /> a week
          {writable && <button className="btn btn-sm" onClick={saveCap}>Save</button>}
          <span className="small muted">Over the limit: the message waits for the next day (up to 3 times), then is skipped.</span>
        </div>
      </div>
      {!list.length && !classicOn.length ? (
        <p className="muted">No journeys yet. Start from one of the ready-made ones: New Journey.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Journey</th><th>Starts when</th><th>Status</th><th className="num">In it</th><th className="num">Sent</th><th className="num">Failed / skipped</th></tr></thead>
            <tbody>
              {classicOn.map(([k]) => (
                <tr key={`classic-${k}`}>
                  <td><b>{CLASSIC[k]}</b> <span className="small muted">· classic</span><div className="small muted">WhatsApp series — settings in <Link to="/marketing/journeys">Journeys (classic)</Link></div></td>
                  <td className="small">{CLASSIC_WHEN[k]}</td>
                  <td><span className="status status-paid">On</span></td>
                  <td className="num">—</td><td className="num">—</td><td className="num">—</td>
                </tr>
              ))}
              {list.map((j) => (
                <tr key={j._id} style={{ cursor: "pointer" }} onClick={() => setOpen(j._id)}>
                  <td><b>{j.name}</b><div className="small muted">{j.steps.map((s) => (s.type === "wait" ? `wait ${minutesText(s.minutes)}` : STEP[s.type])).join(" → ")}</div></td>
                  <td className="small">{meta.kinds[j.trigger.kind]}{j.trigger.payment !== "any" ? ` · ${j.trigger.payment.toUpperCase()}` : ""}{j.trigger.firstOrder ? " · first order" : ""}</td>
                  <td><span className={`status ${STATUS[j.status][1]}`}>{STATUS[j.status][0]}</span></td>
                  <td className="num">{j.stats.active}</td>
                  <td className="num">{j.stats.sent}</td>
                  <td className="num">{j.stats.failed} / {j.stats.skipped}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pick && (
        <Modal open wide title="New journey" onClose={() => setPick(false)} footer={<button className="btn" onClick={() => create("")}>Start from nothing</button>}>
          {[true, false].map((launch) => (
            <div key={String(launch)}>
              <div className="label-sm" style={{ marginTop: 8 }}>{launch ? "Launch set" : "More"}</div>
              {meta.starters.filter((s) => s.launch === launch && !taken.has(s.key)).map((s) => (
                <button key={s.key} className="card" style={{ display: "block", width: "100%", textAlign: "left", padding: 10, marginBottom: 6, cursor: "pointer" }} onClick={() => create(s.key)}>
                  <b>{s.name}</b>
                  <div className="small muted">{s.about}</div>
                </button>
              ))}
            </div>
          ))}
          {taken.size > 0 && <p className="small muted" style={{ marginTop: 8 }}>Not shown because you already have them (in the list above): {meta.starters.filter((s) => taken.has(s.key)).map((s) => s.name).join(", ")}. Open that one instead of making a second.</p>}
        </Modal>
      )}
      {open && <Editor id={open} meta={meta} templates={templates} writable={writable} onClose={() => setOpen(null)} onChanged={load} />}
    </div>
  );
}
