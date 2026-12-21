import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { money } from "../lib/format";
import { Modal, Field, SearchBox, Spinner, toast, useDebounced } from "../components/ui";
import Icon from "../components/Icon";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";
import { imageForSend } from "../lib/imageForSend";

/**
 * Inbox: one place for WhatsApp, Instagram and Messenger DMs, Facebook / Instagram post comments and email.
 * Left: conversations (channel chips, unread / mine / unassigned, search). Middle: the thread and the reply box.
 * Right: the contact and their store orders. New messages are picked up every 10 seconds.
 */
export const CHANNELS = {
  whatsapp: { label: "WhatsApp", short: "WA", color: "#128c7e" },
  instagram: { label: "Instagram", short: "IG", color: "#c13584" },
  messenger: { label: "Messenger", short: "FB", color: "#0866ff" },
  fb_comment: { label: "Facebook comments", short: "FB·c", color: "#4267b2" },
  ig_comment: { label: "Instagram comments", short: "IG·c", color: "#e1306c" },
  email: { label: "Email", short: "@", color: "#c5221f" },
};
const STATUS_LABEL = { new: "New", packed: "Packed", ready_to_ship: "Ready to ship", shipped: "Shipped", delivered: "Delivered", rto: "RTO", return_created: "Return", returned: "Returned", cancelled: "Cancelled" };
const EMOJI = ["🙂", "😊", "😀", "🙏", "👍", "👌", "❤️", "🎉", "✅", "📦", "🚚", "⏳", "😔", "🙌", "👋", "💯", "⭐", "🔥", "😅", "🤝", "📞", "💬", "🛒", "🎁"];
const TICKS = { queued: "🕓", sent: "✓", delivered: "✓✓", read: "✓✓", failed: "!", received: "" };

const timeAgo = (d) => {
  if (!d) return "";
  const s = (Date.now() - new Date(d).getTime()) / 1000;
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return new Date(d).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
};
const fullTime = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "numeric", month: "short", hour: "numeric", minute: "2-digit" }) : "");
const nameOf = (c) => c?.contact?.name || c?.contact?.handle || c?.contact?.phone || c?.contact?.email || "Unknown";
const readFile = (f) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = reject;
    r.readAsDataURL(f);
  });

function ChannelBadge({ channel }) {
  const c = CHANNELS[channel] || { short: "?", color: "#888" };
  return (
    <span className="ch-badge" style={{ background: c.color }} title={c.label}>
      {c.short}
    </span>
  );
}

// Media needs the session header, so it's fetched and shown as a blob URL.
function AuthMedia({ m }) {
  const [url, setUrl] = useState("");
  useEffect(() => {
    let u = "";
    let alive = true;
    if (m.url && m.url.startsWith("/api/")) {
      api
        .get(m.url.replace(/^\/api/, ""), { responseType: "blob" })
        .then((r) => {
          u = URL.createObjectURL(r.data);
          if (alive) setUrl(u);
        })
        .catch(() => {});
    }
    return () => {
      alive = false;
      if (u) URL.revokeObjectURL(u);
    };
  }, [m.url]);
  if (m.removed || (!m.url && !m.fileId)) return <div className="muted small">[{m.name || "file"} — {m.removed ? "removed after the retention period" : m.size > 16e6 ? "too large to keep" : "not available"}]</div>;
  if (!url) return <div className="muted small">Loading {m.name || "file"}…</div>;
  const mime = m.mime || "";
  if (mime.startsWith("image/")) return <a href={url} target="_blank" rel="noreferrer"><img className="msg-img" src={url} alt={m.name || "image"} /></a>;
  if (mime.startsWith("video/")) return <video className="msg-img" src={url} controls />;
  if (mime.startsWith("audio/")) return <audio src={url} controls />;
  return (
    <a className="msg-file" href={url} download={m.name || "file"}>
      <Icon name="clip" size={14} /> {m.name || "Download file"}
    </a>
  );
}

// What a DM refers to: a story reply / mention, the ad or post the customer came from, or a shared post.
const CONTEXT_LABEL = { story_reply: "Replied to your story", story_mention: "Mentioned you in their story", ad: "Came from your ad", referral: "Came from a link", shared: "Shared a post" };
function ContextCard({ c }) {
  const [broken, setBroken] = useState(false);
  return (
    <div className="ctx-card">
      {c.url && !broken && <img src={c.url} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />}
      <div className="small">
        <strong>{CONTEXT_LABEL[c.kind] || "Context"}</strong>
        {c.title && <div className="clamp">{c.title}</div>}
        {c.url && broken && <div className="muted">The picture has expired (Instagram keeps stories for 24 hours).</div>}
        {c.link && <a href={c.link} target="_blank" rel="noreferrer">Open ↗</a>}
      </div>
    </div>
  );
}

// The post a comment thread is on, shown at the top of the chat.
function PostCard({ post }) {
  const [broken, setBroken] = useState(false);
  if (!post?.id || (!post.thumbnail && !post.caption && !post.permalink)) return null;
  return (
    <div className="ctx-card post-top">
      {post.thumbnail && !broken && <img src={post.thumbnail} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />}
      <div className="small">
        <strong>Comments on this post</strong>
        {post.caption && <div className="clamp">{post.caption}</div>}
        {post.permalink && <a href={post.permalink} target="_blank" rel="noreferrer">Open the post ↗</a>}
      </div>
    </div>
  );
}

// Web addresses in a message become links that open in a new tab (only http/https and www. addresses).
const URL_RE = /(\bhttps?:\/\/[^\s<>"]+|\bwww\.[^\s<>"]+)/gi;
function Linkified({ text }) {
  const parts = String(text).split(URL_RE);
  return parts.map((p, i) => {
    if (i % 2 === 0) return p;
    const trail = (p.match(/[).,!?;:'"\]]+$/) || [""])[0]; // keep sentence punctuation out of the link
    const url = trail ? p.slice(0, -trail.length) : p;
    const href = /^https?:\/\//i.test(url) ? url : `https://${url}`;
    return (
      <span key={i}>
        <a href={href} target="_blank" rel="noopener noreferrer" className="msg-link">{url}</a>
        {trail}
      </span>
    );
  });
}

const deliveryText = (a) => (a.kind === "out_for_delivery" ? `🚚 Out for delivery · ${a.orderName || ""}` : `⚠ Delivery failed${a.attempts > 1 ? ` (attempt ${a.attempts})` : ""} · ${a.orderName || ""}${a.reason ? ` — ${a.reason}` : ""}`);

function Bubble({ m, conv, onReplyComment, onPrivate, onHide, onSaveAnswer }) {
  const comment = conv.channel.endsWith("_comment");
  const cls = m.kind === "note" ? "msg note" : `msg ${m.direction === "in" ? "in" : "out"}`;
  return (
    <div className={cls}>
      {m.kind === "note" && <div className="msg-by">Internal note · {m.byName}</div>}
      {m.direction === "out" && m.kind !== "note" && (m.byName || m.auto) && <div className="msg-by">{m.byName || m.auto}{m.meta?.private ? " · private reply" : ""}</div>}
      {m.kind === "template" && <div className="msg-by">Template {m.meta?.template?.name}</div>}
      {m.kind === "email" && m.meta?.email?.subject && <div className="msg-by">{m.direction === "in" ? `From ${m.meta.email.from}` : `To ${m.meta.email.to || ""}`}</div>}
      {m.meta?.context && <ContextCard c={m.meta.context} />}
      {(m.media || []).filter((x) => !(m.meta?.context?.kind === "story_mention" && x.url === m.meta.context.url)).map((x, i) => (
        <AuthMedia key={i} m={x} />
      ))}
      {m.text && <div className="msg-text"><Linkified text={m.text} /></div>}
      {m.meta?.button && <div className="msg-by">Tapped “{m.meta.button.text || m.meta.button.payload}”</div>}
      {m.meta?.hidden && <div className="msg-by text-amber">Hidden on {conv.channel === "ig_comment" ? "Instagram" : "Facebook"}</div>}
      {m.meta?.deleted && <div className="msg-by text-danger">Deleted by the author</div>}
      <div className="msg-meta">
        {fullTime(m.at)} {m.direction === "out" && m.kind !== "note" && <span className={m.status === "read" ? "tick-read" : m.status === "failed" ? "text-danger" : ""}>{TICKS[m.status]} {m.status === "failed" ? "Failed" : ""}</span>}
      </div>
      {m.status === "failed" && m.error && <div className="msg-err">{m.error}</div>}
      {comment && m.direction === "in" && m.externalId && (
        <div className="msg-actions">
          <button className="link-btn" onClick={() => onReplyComment(m)}>Reply</button>
          <button className="link-btn" onClick={() => onPrivate(m)}>Private reply</button>
          <button className="link-btn" onClick={() => onHide(m)}>{m.meta?.hidden ? "Unhide" : "Hide"}</button>
        </div>
      )}
      {onSaveAnswer && m.direction === "out" && ["text", "comment", "email"].includes(m.kind) && m.status !== "failed" && m.text && (
        <div className="msg-actions">
          <button className="link-btn" onClick={() => onSaveAnswer(m)} title="Teach the AI to give this answer">Save as answer</button>
        </div>
      )}
    </div>
  );
}

function TemplatePicker({ open, onClose, onSend }) {
  const [list, setList] = useState(null);
  const [pick, setPick] = useState(null);
  const [vals, setVals] = useState([]);
  const [header, setHeader] = useState("");
  useEffect(() => {
    if (open) api.get("/inbox/templates").then((r) => setList(r.data)).catch(() => setList([]));
  }, [open]);
  const body = pick?.components?.find((c) => c.type === "BODY")?.text || "";
  const choose = (t) => {
    setPick(t);
    setVals(Array.from({ length: t.bodyParams || 0 }, () => ""));
    setHeader("");
  };
  const preview = body.replace(/\{\{(\d+)\}\}/g, (m, n) => vals[Number(n) - 1] || m);
  return (
    <Modal
      open={open}
      title="Send a WhatsApp template"
      onClose={onClose}
      wide
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" disabled={!pick || vals.some((v) => !v.trim()) || (pick.headerParams > 0 && !header)} onClick={() => onSend({ name: pick.name, language: pick.language, body: vals, header: pick.headerParams ? header : "" }, preview)}>
            Send template
          </button>
        </>
      }
    >
      {!list ? (
        <Spinner />
      ) : !list.length ? (
        <p className="muted">No approved templates yet. Create them in WhatsApp Manager, then press “Sync templates” on Marketing → Automations.</p>
      ) : (
        <div className="grid-2">
          <div className="tpl-list">
            {list.map((t) => (
              <button key={t._id} className={`tpl-item ${pick?._id === t._id ? "on" : ""}`} onClick={() => choose(t)}>
                <strong>{t.name}</strong> <span className="muted small">{t.language} · {t.category?.toLowerCase()}</span>
              </button>
            ))}
          </div>
          <div>
            {pick ? (
              <>
                <div className="tpl-preview">{preview}</div>
                {pick.headerParams > 0 && (
                  <Field label="Header {{1}}">
                    <input value={header} onChange={(e) => setHeader(e.target.value)} />
                  </Field>
                )}
                {vals.map((v, i) => (
                  <Field key={i} label={`{{${i + 1}}}`}>
                    <input value={v} onChange={(e) => setVals(vals.map((x, j) => (j === i ? e.target.value : x)))} />
                  </Field>
                ))}
              </>
            ) : (
              <p className="muted">Choose a template.</p>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

// M9: what the customer wants (set from their words, by the AI summary, or by staff)
export const INTENTS = { complaint: ["Complaint", "pill-red"], return: ["Return / refund", "pill-amber"], order_status: ["Order status", ""], payment: ["Payment", ""], buying: ["Buying", "pill-green"], other: ["Other", ""] };
const toLocalInput = (d) => {
  const x = new Date(d);
  return new Date(x.getTime() - x.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
};
const STATUSES = [["open", "Open"], ["pending", "Pending (waiting on customer)"], ["resolved", "Resolved"], ["closed", "Closed"]];
const labelClass = (labels, t) => {
  const l = (labels || []).find((x) => x.name === t);
  return l ? `lbl-${l.color || "grey"}` : /cancel/i.test(t) ? "chip-red" : t === "needs-human" ? "chip-amber" : "";
};

function LabelsModal({ labels, onClose, onSaved }) {
  const [rows, setRows] = useState(labels.map((l) => ({ ...l })));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.put("/inbox/labels", { labels: rows.filter((x) => x.name.trim()).map((x) => ({ name: x.name.trim(), color: x.color })) });
      toast("Labels saved");
      onSaved(r.data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <Modal open title="Chat labels" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save labels"}</button></>}>
      <p className="muted small">Staff pick these on any chat, and you can filter the Inbox by them. Removing a label here doesn't remove it from chats that already have it.</p>
      {rows.map((r, i) => (
        <div key={i} style={{ display: "flex", gap: 8, marginBottom: 6, alignItems: "center" }}>
          <input value={r.name} maxLength={40} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} aria-label="Label name" />
          <select value={r.color} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, color: e.target.value } : x)))} aria-label="Color" style={{ maxWidth: 110 }}>
            {["grey", "green", "blue", "amber", "red", "purple"].map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <span className={`chip lbl-${r.color}`}>{r.name || "…"}</span>
          <button className="link-btn" onClick={() => setRows(rows.filter((_, j) => j !== i))} aria-label={`Remove ${r.name}`}>×</button>
        </div>
      ))}
      <button className="btn btn-sm" onClick={() => setRows([...rows, { name: "", color: "grey" }])} disabled={rows.length >= 40}>Add a label</button>
    </Modal>
  );
}

// Cashfree payment links: make one in a chat (sent there), and see what was paid.
const LINK_STATUS = { ACTIVE: ["Waiting", ""], PARTIALLY_PAID: ["Part paid", "pill-amber"], PAID: ["Paid", "pill-green"], EXPIRED: ["Expired", ""], CANCELLED: ["Cancelled", ""] };
const rupees = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;

function PayLinkModal({ conv, onClose, onSent }) {
  const [f, setF] = useState({ amount: "", purpose: "", phone: conv.contact?.phone || (conv.channel === "whatsapp" ? String(conv.externalId || "").slice(-10) : ""), days: 3, message: "" });
  const [busy, setBusy] = useState(false);
  const send = async () => {
    if (busy) return;
    if (!(Number(f.amount) >= 1)) return toast("Enter the amount", "error");
    if (f.purpose.trim().length < 2) return toast("Say what the payment is for", "error");
    setBusy(true);
    try {
      const { data } = await api.post(`/inbox/conversations/${conv._id}/payment-links`, { amount: Number(f.amount), purpose: f.purpose.trim(), phone: f.phone, days: Number(f.days), message: f.message });
      toast(data.shortError ? `Payment link sent with the Cashfree address (${data.shortError})` : "Payment link sent");
      onSent();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <Modal open title="Send a Cashfree payment link" onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={send}>{busy ? "Creating…" : "Create & send link"}</button></>}>
      <div className="row-2">
        <Field label="Amount (₹)"><input type="number" min="1" step="0.01" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} autoFocus /></Field>
        <Field label="Link valid for">
          <select value={f.days} onChange={(e) => setF({ ...f, days: e.target.value })}>
            {[1, 3, 7, 15, 30].map((d) => <option key={d} value={d}>{d} day{d > 1 ? "s" : ""}</option>)}
          </select>
        </Field>
      </div>
      <Field label="For" hint="Shown on the payment page, e.g. “Advance for custom sofa” or “Order #202243”"><input value={f.purpose} maxLength={200} onChange={(e) => setF({ ...f, purpose: e.target.value })} /></Field>
      <Field label="Customer's mobile number" hint="Cashfree needs it for the payment page"><input inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} placeholder="10-digit mobile" /></Field>
      <Field label="Message (optional)" hint="Leave empty for: “Please pay ₹… to (your store name) for …. Secure payment page by Cashfree, our payment partner:”. The link and its last date are added below it."><textarea rows={2} value={f.message} onChange={(e) => setF({ ...f, message: e.target.value })} /></Field>
      <p className="muted small">When the customer pays, a note appears in this chat and they get a thank-you message.</p>
    </Modal>
  );
}

function PaymentLinks({ conv, version }) {
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState("");
  const load = () => api.get(`/inbox/conversations/${conv._id}/payment-links`).then((r) => setRows(r.data)).catch(() => {});
  useEffect(() => {
    load();
  }, [conv._id, version]);
  const act = async (l, action) => {
    setBusy(l.linkId + action);
    try {
      await api.post(`/inbox/payment-links/${l.linkId}/${action}`);
      toast(action === "cancel" ? "Link cancelled" : "Status updated");
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  if (!rows.length) return null;
  return (
    <>
      <div className="label-sm">Payment links</div>
      {rows.map((l) => {
        const [label, cls] = LINK_STATUS[l.status] || [l.status, ""];
        return (
          <div key={l._id} className="pay-link">
            <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
              <strong>{rupees(l.amount)}</strong>
              <span className={`pill ${cls}`}>{label}{l.status === "PARTIALLY_PAID" ? ` ${rupees(l.paidAmount)}` : ""}</span>
            </div>
            <div className="small ellipsis" title={l.purpose}>{l.purpose}</div>
            <div className="small muted">
              {new Date(l.createdAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}
              {l.createdByName ? ` · ${l.createdByName}` : ""}
              {" · "}
              <button className="link-btn small" onClick={() => navigator.clipboard?.writeText(l.shortUrl || l.url).then(() => toast("Link copied"))}>Copy link</button>
              {["ACTIVE", "PARTIALLY_PAID"].includes(l.status) && (
                <>
                  {" · "}
                  <button className="link-btn small" disabled={!!busy} onClick={() => act(l, "refresh")}>Check status</button>
                  {" · "}
                  <button className="link-btn small" disabled={!!busy} onClick={() => act(l, "cancel")}>Cancel</button>
                </>
              )}
            </div>
          </div>
        );
      })}
    </>
  );
}

function FollowUp({ conv, writable, onChange }) {
  const f = conv.followUp?.at && !conv.followUp.done ? conv.followUp : null;
  const [at, setAt] = useState(() => toLocalInput(Date.now() + 24 * 3600000));
  const [note, setNote] = useState("");
  if (f)
    return (
      <div className={`followup-box ${new Date(f.at) <= new Date() ? "due" : ""}`}>
        <div className="small"><strong>⏰ Follow up {new Date(f.at) <= new Date() ? "now (due " : "on "}{fullTime(f.at)}{new Date(f.at) <= new Date() ? ")" : ""}</strong></div>
        {f.note && <div className="small">{f.note}</div>}
        <div className="muted small">Set by {f.by || "staff"}</div>
        {writable && (
          <div className="row-actions" style={{ marginTop: 6 }}>
            <button className="btn btn-sm btn-primary" onClick={() => onChange({ followUpDone: true })}>Done</button>
            <button className="btn btn-sm btn-ghost" onClick={() => onChange({ followUp: null })}>Remove</button>
          </div>
        )}
      </div>
    );
  if (!writable) return null;
  return (
    <details className="followup-set">
      <summary className="label-sm">⏰ Set a follow-up reminder</summary>
      <Field label="When"><input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} /></Field>
      <Field label="Note"><input value={note} maxLength={300} onChange={(e) => setNote(e.target.value)} placeholder="Call back about the sofa size" /></Field>
      <button className="btn btn-sm" disabled={!at} onClick={() => onChange({ followUp: { at: new Date(at).toISOString(), note } })}>Set Reminder</button>
    </details>
  );
}

function OrdersPanel({ conv, onAssign, onStatus, onTags, onImportant, onFollowUp, users, labels, onLabels, writable, payVersion }) {
  const [d, setD] = useState(null);
  const [tag, setTag] = useState("");
  const [manage, setManage] = useState(false);
  const { user } = useAuth();
  const tags = conv.tags || [];
  const labelNames = (labels || []).map((l) => l.name);
  const toggle = (t) => onTags(tags.includes(t) ? tags.filter((x) => x !== t) : [...tags, t]);
  useEffect(() => {
    setD(null);
    api.get(`/inbox/conversations/${conv._id}/orders`).then((r) => setD(r.data)).catch(() => setD({ orders: [], totals: {} }));
  }, [conv._id]);
  const ct = conv.contact || {};
  return (
    <div className="inbox-side-body">
      <div className="side-contact">
        {ct.avatar ? <img className="side-avatar" src={ct.avatar} alt="" referrerPolicy="no-referrer" /> : <div className="side-avatar ph">{nameOf(conv).slice(0, 1).toUpperCase()}</div>}
        <div>
          <strong>{nameOf(conv)}</strong>
          <div className="muted small">{[ct.phone && `+${ct.phone}`, ct.email, ct.handle].filter(Boolean).join(" · ")}</div>
          <div className="small"><ChannelBadge channel={conv.channel} /> {CHANNELS[conv.channel]?.label}</div>
        </div>
      </div>
      <Field label="Assigned to">
        <select value={conv.assignedTo || ""} onChange={(e) => onAssign(e.target.value)}>
          <option value="">Nobody</option>
          {users.map((u) => (
            <option key={u._id} value={u._id}>{u.name}</option>
          ))}
        </select>
      </Field>
      <Field label="Status">
        <select value={conv.status} disabled={!writable} onChange={(e) => onStatus(e.target.value)}>
          {STATUSES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
      </Field>
      <FollowUp conv={conv} writable={writable} onChange={onFollowUp} />
      {can(user, "store_orders.new_order", "full") && (
        <Link
          className="btn btn-sm"
          style={{ margin: "6px 0" }}
          to="/shopify-orders/new"
          state={{ fromChat: { customer: ct.name || "", phone: ct.phone ? String(ct.phone).replace(/^91(?=\d{10}$)/, "") : "", email: ct.email || "", address: { name: ct.name || "", phone: ct.phone || "" }, items: [] } }}
        >
          Create Order for {String(nameOf(conv)).split(" ")[0] || "this customer"}
        </Link>
      )}
      <label className="switch-row" style={{ margin: "4px 0 10px" }}>
        <input type="checkbox" checked={!!conv.important} disabled={!writable} onChange={(e) => onImportant(e.target.checked)} /> ★ Mark as important
      </label>
      <div className="label-sm" style={{ display: "flex", justifyContent: "space-between" }}>
        Labels
        {can(user, "marketing", "full") && <button className="link-btn small" onClick={() => setManage(true)}>Edit list</button>}
      </div>
      <div className="label-picks">
        {(labels || []).map((l) => (
          <button key={l.name} type="button" disabled={!writable} className={`label-pick ${tags.includes(l.name) ? `on lbl-${l.color}` : ""}`} aria-pressed={tags.includes(l.name)} onClick={() => toggle(l.name)}>
            {tags.includes(l.name) ? "✓ " : "+ "}{l.name}
          </button>
        ))}
      </div>
      {manage && <LabelsModal labels={labels || []} onClose={() => setManage(false)} onSaved={(x) => { setManage(false); onLabels(x); }} />}
      <PaymentLinks conv={conv} version={payVersion} />
      <div className="label-sm">Other tags</div>
      <div>
        {tags.filter((t) => !labelNames.includes(t)).map((t) => (
          <span key={t} className={`chip ${labelClass(labels, t)}`}>
            {t}{" "}
            <button className="link-btn" onClick={() => onTags((conv.tags || []).filter((x) => x !== t))} aria-label={`Remove ${t}`}>×</button>
          </span>
        ))}
        <form
          className="inline-add"
          style={{ marginTop: 6 }}
          onSubmit={(e) => {
            e.preventDefault();
            if (tag.trim() && !tags.includes(tag.trim())) onTags([...tags, tag.trim()]);
            setTag("");
          }}
        >
          <input value={tag} disabled={!writable} onChange={(e) => setTag(e.target.value)} placeholder="Add your own tag" />
        </form>
      </div>
      {conv.post?.id && (
        <div className="side-post">
          <div className="label-sm">Post</div>
          {conv.post.thumbnail && <img className="post-thumb" src={conv.post.thumbnail} alt="" referrerPolicy="no-referrer" />}
          {conv.post.caption && <p className="small clamp">{conv.post.caption}</p>}
          {conv.post.permalink && <a href={conv.post.permalink} target="_blank" rel="noreferrer" className="small">Open the post ↗</a>}
        </div>
      )}
      <div className="label-sm" style={{ marginTop: 14 }}>Orders</div>
      {!d ? (
        <Spinner />
      ) : !d.orders.length ? (
        <p className="muted small">{conv.channel === "whatsapp" || conv.contact?.email ? "No store orders for this number / email." : "No phone or email to match orders with."}</p>
      ) : (
        <>
          <p className="small muted">{d.totals.orders} order{d.totals.orders > 1 ? "s" : ""} · {money(d.totals.spend)}{d.totals.rto ? ` · ${d.totals.rto} RTO` : ""}</p>
          {d.orders.map((o) => (
            <div key={o._id} className="side-order">
              <div className="side-order-head">
                {d.canSeeOrders ? <Link to={`/shopify-orders?tab=all&q=${encodeURIComponent(o.name)}&open=${o._id}`}>{o.name}</Link> : <strong>{o.name}</strong>}
                <span className={`chip ${o.status === "rto" || o.status === "cancelled" ? "chip-red" : o.status === "delivered" ? "" : "chip-amber"}`}>{STATUS_LABEL[o.status] || o.status}</span>
              </div>
              <div className="small muted">
                {new Date(o.orderDate).toLocaleDateString("en-IN")} · {money(o.total)} · {o.paymentMode === "cod" ? "COD" : "Prepaid"}
              </div>
              {o.shipment?.awb && (
                <div className="small">
                  {o.shipment.courierName} {o.shipment.trackingUrl ? <a href={o.shipment.trackingUrl} target="_blank" rel="noreferrer">{o.shipment.awb} ↗</a> : o.shipment.awb}
                </div>
              )}
              {o.codConfirm?.state && <div className={`small ${o.codConfirm.state === "confirmed" ? "text-good" : "text-danger"}`}>{o.codConfirm.state === "confirmed" ? "COD confirmed on WhatsApp" : "Asked to cancel on WhatsApp"}</div>}
              {(o.lines || []).slice(0, 3).map((l, i) => (
                <div key={i} className="small muted ellipsis">{l.quantity}× {l.title}</div>
              ))}
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function Thread({ id, onChanged, users, onBack, labels, onLabels }) {
  const { user } = useAuth();
  const [data, setData] = useState(null);
  const [text, setText] = useState("");
  const [note, setNote] = useState(false);
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [tplOpen, setTplOpen] = useState(false);
  const [payOpen, setPayOpen] = useState(false);
  const [payVersion, setPayVersion] = useState(0);
  const [emoji, setEmoji] = useState(false);
  const [qr, setQr] = useState(null);
  const [qrOpen, setQrOpen] = useState(false);
  const [target, setTarget] = useState(null); // comment being replied to: { m, private }
  const [aiBusy, setAiBusy] = useState(false);
  const [sumBusy, setSumBusy] = useState(false); // M9 AI summary (hooks stay above the early return)
  const [answer, setAnswer] = useState(null); // "Save as answer" form
  const [side, setSide] = useState(false);
  const endRef = useRef(null);
  const fileRef = useRef(null);
  const filePreview = useMemo(() => (file && file.type?.startsWith("image/") ? URL.createObjectURL(file) : ""), [file]);
  useEffect(() => () => filePreview && URL.revokeObjectURL(filePreview), [filePreview]);
  const lastCount = useRef(0);
  const writable = can(user, "inbox", "full");

  const load = () =>
    api.get(`/inbox/conversations/${id}`).then((r) => {
      setData(r.data);
      return r.data;
    });
  useEffect(() => {
    setData(null);
    setText("");
    setFile(null);
    setTarget(null);
    setNote(false);
    lastCount.current = 0;
    load().catch((e) => toast(errMsg(e), "error"));
    const t = setInterval(() => {
      load().catch(() => {});
    }, 10000);
    return () => clearInterval(t);
  }, [id]);
  useEffect(() => {
    const n = data?.messages?.length || 0;
    if (n !== lastCount.current) endRef.current?.scrollIntoView({ block: "end" });
    lastCount.current = n;
  }, [data]);
  useEffect(() => {
    api.get("/inbox/quick-replies").then((r) => setQr(r.data)).catch(() => setQr([]));
  }, []);

  if (!data) return <div className="inbox-thread"><Spinner /></div>;
  const conv = data.conversation;
  const isComment = conv.channel.endsWith("_comment");
  const needsTemplate = conv.channel === "whatsapp" && !conv.inWindow;
  const outside = ["messenger", "instagram"].includes(conv.channel) && !conv.inWindow;

  const update = async (body) => {
    try {
      await api.put(`/inbox/conversations/${id}`, body);
      await load();
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  // "Save as answer": the customer's messages just before this reply become the question.
  const saveAnswerFrom = (m) => {
    const list = data?.messages || [];
    const i = list.findIndex((x) => x._id === m._id);
    const q = [];
    for (let j = i - 1; j >= 0; j--) {
      const x = list[j];
      if (x.kind === "note") continue;
      if (x.direction !== "in") break;
      if (x.text) q.unshift(x.text);
    }
    setAnswer({ question: q.join("\n").slice(0, 500), answer: m.text.slice(0, 2000) });
  };
  const saveAnswer = async () => {
    if (!answer.question.trim() || !answer.answer.trim()) return toast("Fill in the question and the answer", "error");
    try {
      await api.post("/marketing/ai/knowledge", { question: answer.question, answer: answer.answer, conversation: id });
      toast("Saved — the AI will use this answer for similar questions");
      setAnswer(null);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  // Paste an image (copied from a website, a screenshot…) straight into the reply box to attach it.
  const onPaste = (e) => {
    if (note || (needsTemplate && !note)) return;
    const item = [...(e.clipboardData?.items || [])].find((it) => it.kind === "file" && it.type.startsWith("image/"));
    const f = item?.getAsFile();
    if (!f) return;
    e.preventDefault();
    const ext = (f.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "");
    setFile(new File([f], f.name && f.name !== "image.png" ? f.name : `pasted-image-${Date.now()}.${ext}`, { type: f.type }));
    toast("Image attached — add a caption if you like, then Send");
  };
  const send = async (extra = {}) => {
    if (busy) return;
    setBusy(true);
    try {
      const body = { text, note, ...extra };
      if (file && !note) {
        const f = conv.channel === "email" ? file : await imageForSend(file);
        body.file = { name: f.name, type: f.type, data: await readFile(f) };
      }
      if (target && !note) {
        body.commentId = target.m.externalId;
        body.privateReply = target.private;
      }
      await api.post(`/inbox/conversations/${id}/messages`, body);
      setText("");
      setFile(null);
      setTarget(null);
      await load();
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
      await load().catch(() => {});
    }
    setBusy(false);
  };
  const summarise = async () => {
    setSumBusy(true);
    try {
      await api.post(`/inbox/conversations/${id}/ai-summary`);
      await load();
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setSumBusy(false);
  };
  const aiDraft = async () => {
    setAiBusy(true);
    try {
      const r = await api.post(`/inbox/conversations/${id}/ai-draft`);
      setText(r.data.text);
      setNote(false);
      toast("AI draft ready — check it, edit if needed, then send");
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setAiBusy(false);
  };
  const hide = async (m) => {
    try {
      await api.post(`/inbox/conversations/${id}/hide`, { messageId: m._id, hide: !m.meta?.hidden });
      await load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const onKey = (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) send();
    if (e.key === "/" && !text && qr?.length) setQrOpen(true);
  };
  const qrMatches = text.startsWith("/") ? (qr || []).filter((q) => q.shortcut && `/${q.shortcut}`.startsWith(text.split(/\s/)[0])) : [];

  return (
    <div className={`inbox-main ${side ? "show-side" : ""}`}>
      <div className="inbox-thread">
        <div className="thread-head">
          <button className="icon-btn inbox-back" onClick={onBack} aria-label="Back">←</button>
          <ChannelBadge channel={conv.channel} />
          <div className="thread-title">
            <strong>{nameOf(conv)}</strong>
            <div className="muted small">
              {conv.subject || (conv.channel === "whatsapp" && conv.contact?.phone ? `+${conv.contact.phone}` : CHANNELS[conv.channel]?.label)}
              {["whatsapp", "messenger", "instagram"].includes(conv.channel) && (conv.inWindow ? ` · replies open until ${fullTime(conv.windowEndsAt)}` : " · 24-hour window closed")}
            </div>
          </div>
          {writable && (
            <button className={`star-btn ${conv.important ? "on" : ""}`} onClick={() => update({ important: !conv.important })} aria-pressed={!!conv.important} title={conv.important ? "Important — click to unmark" : "Mark as important"}>
              {conv.important ? "★" : "☆"}
            </button>
          )}
          {writable && (
            <button className="btn btn-sm" onClick={() => update({ status: ["resolved", "closed"].includes(conv.status) ? "open" : "resolved" })}>
              {["resolved", "closed"].includes(conv.status) ? "Reopen" : "Resolve"}
            </button>
          )}
          <button className="btn btn-sm inbox-info-btn" onClick={() => setSide(!side)}>{side ? "Chat" : "Orders"}</button>
        </div>
        {conv.deliveryAlert?.kind && (
          <div className={`delivery-banner ${conv.deliveryAlert.kind}`} role="status">
            <div>
              <strong>{deliveryText(conv.deliveryAlert)}</strong>
              <div className="small">
                {conv.deliveryAlert.kind === "out_for_delivery" ? "Contact the customer now so they're available to receive it." : "Contact the customer to fix the issue and arrange re-delivery before it goes back (RTO)."}
                {conv.contact?.phone && <> · <a href={`tel:+${String(conv.contact.phone).replace(/\D/g, "")}`}>Call {conv.contact.phone}</a></>}
              </div>
            </div>
            {writable && <button className="btn btn-sm" onClick={() => update({ clearDelivery: true })} title="Customer contacted — remove the highlight">Done</button>}
          </div>
        )}
        <div className="chat-insight">
          <select className="inline-select" value={conv.intent || ""} disabled={!writable} onChange={(e) => update({ intent: e.target.value })} aria-label="What the customer wants">
            <option value="">What they want: —</option>
            {Object.entries(INTENTS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
          </select>
          {conv.aiSummary?.text ? <span className="small chat-summary" title={`AI summary, ${fullTime(conv.aiSummary.at)}`}>🤖 {conv.aiSummary.text}</span> : <span className="muted small">No summary yet</span>}
          <button className="btn btn-sm btn-ghost" disabled={sumBusy} onClick={summarise}>{sumBusy ? "Summarising…" : conv.aiSummary?.text ? "Update Summary" : "Summarise"}</button>
        </div>
        {conv.followUp?.at && !conv.followUp.done && new Date(conv.followUp.at) <= new Date() && (
          <div className="delivery-banner followup" role="status">
            <div><strong>⏰ Follow-up due</strong>{conv.followUp.note && <div className="small">{conv.followUp.note}</div>}</div>
            {writable && <button className="btn btn-sm" onClick={() => update({ followUpDone: true })}>Done</button>}
          </div>
        )}
        <div className="thread-body">
          {conv.channel.endsWith("_comment") && <PostCard post={conv.post} />}
          {data.messages.map((m) => (
            <Bubble key={m._id} m={m} conv={conv} onReplyComment={(x) => setTarget({ m: x, private: false })} onPrivate={(x) => setTarget({ m: x, private: true })} onHide={hide} onSaveAnswer={writable ? saveAnswerFrom : undefined} />
          ))}
          {!data.messages.length && <p className="muted center">No messages yet.{conv.channel === "whatsapp" ? " Start with an approved template." : ""}</p>}
          <div ref={endRef} />
        </div>
        {writable && (
          <div className="reply-box">
            {conv.aiDraft?.text && !text && (
              <div className="ai-draft">
                <div className="label-sm">AI draft (needs your approval)</div>
                <div className="msg-text">{conv.aiDraft.text}</div>
                <div className="row-actions">
                  <button className="btn btn-sm" onClick={() => setText(conv.aiDraft.text)}>Edit</button>
                  <button className="btn btn-sm btn-primary" disabled={busy || needsTemplate} onClick={() => send({ text: conv.aiDraft.text, fromDraft: true })}>Approve & send</button>
                  <button className="btn btn-sm btn-ghost" onClick={() => api.delete(`/inbox/conversations/${id}/ai-draft`).then(load)}>Discard</button>
                </div>
              </div>
            )}
            {needsTemplate && !note && (
              <div className="alert alert-warn" style={{ marginTop: 0 }}>
                More than 24 hours since their last message: WhatsApp allows only an approved template now.{" "}
                <button className="link-btn" onClick={() => setTplOpen(true)}>Choose a template</button> · or write an internal note.
              </div>
            )}
            {outside && !note && <div className="alert alert-warn" style={{ marginTop: 0 }}>The 24-hour window has closed — Meta may refuse the reply (the Human Agent tag allows 7 days only if your app is approved for it).</div>}
            {isComment && !note && (
              <div className="small muted" style={{ marginBottom: 6 }}>
                {target ? (
                  <>
                    {target.private ? "Private message to" : "Public reply to"} “{(target.m.text || "").slice(0, 60)}” <button className="link-btn" onClick={() => setTarget(null)}>cancel</button>
                  </>
                ) : (
                  "Replies go under the latest comment, in public. Use Reply / Private reply on a comment to choose."
                )}
              </div>
            )}
            {file && (
              <div className="chip">
                {filePreview ? <img src={filePreview} alt="" style={{ width: 40, height: 40, objectFit: "cover", borderRadius: 4 }} /> : <Icon name="clip" size={12} />} {file.name} <button className="link-btn" onClick={() => setFile(null)} aria-label="Remove attachment">×</button>
              </div>
            )}
            {qrMatches.length > 0 && (
              <div className="qr-pop">
                {qrMatches.map((q) => (
                  <button key={q._id} onClick={() => setText(q.text)}>
                    <strong>/{q.shortcut}</strong> {q.title}
                  </button>
                ))}
              </div>
            )}
            <textarea
              rows={3}
              className={note ? "note-input" : ""}
              value={text}
              disabled={needsTemplate && !note}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKey}
              onPaste={onPaste}
              placeholder={note ? "Internal note — only your team sees it" : conv.channel === "email" ? "Write a reply (the original is quoted below it)" : "Type a reply… (Ctrl+Enter sends, / for quick replies)"}
            />
            <div className="reply-tools">
              <label className="switch-row small" title="Internal note">
                <input type="checkbox" checked={note} onChange={(e) => setNote(e.target.checked)} /> Note
              </label>
              <div className="menu-wrap">
                <button className="icon-btn" onClick={() => setEmoji(!emoji)} aria-label="Emoji">🙂</button>
                {emoji && (
                  <div className="dropdown emoji-pop" onMouseLeave={() => setEmoji(false)}>
                    {EMOJI.map((e) => (
                      <button key={e} onClick={() => setText((t) => t + e)}>{e}</button>
                    ))}
                  </div>
                )}
              </div>
              {!isComment && !note && (
                <>
                  <button className="icon-btn" onClick={() => fileRef.current?.click()} aria-label="Attach" title="Attach an image or document">
                    <Icon name="clip" size={16} />
                  </button>
                  <input ref={fileRef} type="file" hidden accept="image/*,application/pdf,.doc,.docx,.xls,.xlsx,video/mp4" onChange={(e) => setFile(e.target.files?.[0] || null)} />
                </>
              )}
              <div className="menu-wrap">
                <button className="btn btn-sm" onClick={() => setQrOpen(!qrOpen)}>Quick replies</button>
                {qrOpen && (
                  <div className="dropdown qr-menu" onMouseLeave={() => setQrOpen(false)}>
                    {!qr?.length && <div className="muted small" style={{ padding: 8 }}>None yet — add them on Marketing → Auto-replies.</div>}
                    {(qr || []).map((q) => (
                      <button
                        key={q._id}
                        onClick={() => {
                          setText(q.text);
                          setQrOpen(false);
                        }}
                      >
                        {q.title}
                        {q.shortcut ? <span className="muted"> /{q.shortcut}</span> : ""}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {conv.channel === "whatsapp" && <button className="btn btn-sm" onClick={() => setTplOpen(true)}>Template</button>}
              <button className="btn btn-sm" disabled={aiBusy} onClick={aiDraft}>{aiBusy ? "Drafting…" : "AI draft"}</button>
              {!isComment && !note && !needsTemplate && (
                <button className="btn btn-sm" onClick={() => setPayOpen(true)} title="Send a Cashfree payment link in this chat">₹ Payment link</button>
              )}
              <span className="spacer" />
              <button className="btn btn-primary btn-sm" disabled={busy || (!text.trim() && !file) || (needsTemplate && !note)} onClick={() => send()}>
                {busy ? "Sending…" : note ? "Add note" : target?.private ? "Send privately" : "Send"}
              </button>
            </div>
          </div>
        )}
        {payOpen && <PayLinkModal conv={conv} onClose={() => setPayOpen(false)} onSent={() => { setPayOpen(false); setPayVersion((v) => v + 1); load().catch(() => {}); onChanged?.(); }} />}
        {answer && (
          <Modal open title="Save as an answer for the AI" onClose={() => setAnswer(null)} footer={<><button className="btn" onClick={() => setAnswer(null)}>Cancel</button><button className="btn btn-primary" onClick={saveAnswer}>Save answer</button></>}>
            <p className="muted small">The AI will give this answer when customers ask something similar. Remove anything about this one customer (name, order number, tracking).</p>
            <Field label="Customer question"><textarea rows={2} value={answer.question} onChange={(e) => setAnswer({ ...answer, question: e.target.value })} /></Field>
            <Field label="Answer"><textarea rows={4} value={answer.answer} onChange={(e) => setAnswer({ ...answer, answer: e.target.value })} /></Field>
          </Modal>
        )}
        <TemplatePicker
          open={tplOpen}
          onClose={() => setTplOpen(false)}
          onSend={(tpl, preview) => {
            setTplOpen(false);
            send({ template: tpl, text: preview, note: false });
          }}
        />
      </div>
      <aside className="inbox-side">
        <OrdersPanel conv={conv} users={users} labels={labels} onLabels={onLabels} writable={writable} onAssign={(v) => update({ assignedTo: v })} onStatus={(v) => update({ status: v })} onImportant={(v) => update({ important: v })} onTags={(tags) => update({ tags })} onFollowUp={update} payVersion={payVersion} />
      </aside>
    </div>
  );
}

function StartChat({ open, onClose, onStarted }) {
  const [phone, setPhone] = useState("");
  const [name, setName] = useState("");
  return (
    <Modal
      open={open}
      title="New WhatsApp chat"
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn btn-primary" onClick={() => api.post("/inbox/start", { phone, name }).then((r) => onStarted(r.data._id)).catch((e) => toast(errMsg(e), "error"))}>
            Open chat
          </button>
        </>
      }
    >
      <p className="muted small">The first message to someone who hasn't written to you in the last 24 hours must be an approved template.</p>
      <Field label="WhatsApp number" hint="10-digit Indian numbers get +91">
        <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="98765 43210" />
      </Field>
      <Field label="Name">
        <input value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
    </Modal>
  );
}

export default function Inbox() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const sel = params.get("c") || "";
  const [channel, setChannel] = useState("");
  const [filter, setFilter] = useState("");
  const [status, setStatus] = useState("open");
  const [label, setLabel] = useState("");
  const [intent, setIntent] = useState("");
  const [labels, setLabels] = useState([]);
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 300);
  const [list, setList] = useState(null);
  const [summary, setSummary] = useState(null);
  const [users, setUsers] = useState([]);
  const [startOpen, setStartOpen] = useState(false);

  const load = () =>
    Promise.all([api.get("/inbox/conversations", { params: { channel, filter, status: dq || filter === "followups" ? "" : status, q: dq, label, intent } }), api.get("/inbox/summary")]).then(([a, b]) => {
      setList(a.data);
      setSummary(b.data);
    });
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
    const t = setInterval(() => {
      load().catch(() => {});
    }, 10000);
    return () => clearInterval(t);
  }, [channel, filter, status, dq, label, intent]);
  useEffect(() => {
    api.get("/inbox/users").then((r) => setUsers(r.data)).catch(() => {});
    api.get("/inbox/labels").then((r) => setLabels(r.data)).catch(() => {});
  }, []);
  const open = (id) => setParams(id ? { c: id } : {});
  const connected = useMemo(() => Object.entries(summary?.channels || {}).filter(([, v]) => v).map(([k]) => k), [summary]);

  if (summary && !connected.length && !list?.total)
    return (
      <div className="card center" style={{ maxWidth: 640, margin: "40px auto" }}>
        <Icon name="chat" size={32} />
        <h3>Your inbox is empty</h3>
        <p className="muted">Connect WhatsApp, Instagram, Facebook and Gmail to read and answer every customer message here, next to their orders.</p>
        {can(user, "marketing") ? <Link className="btn btn-primary" to="/marketing/integrations">Set up channels</Link> : <p className="muted small">Ask an admin to connect the channels (Marketing → Integrations).</p>}
      </div>
    );

  return (
    <div className={`inbox ${sel ? "has-sel" : ""}`}>
      <section className="inbox-list">
        <div className="inbox-list-head">
          <SearchBox value={q} onChange={setQ} placeholder="Search name, number, text" />
          {connected.includes("whatsapp") && can(user, "inbox", "full") && (
            <button className="btn btn-sm" onClick={() => setStartOpen(true)} title="New WhatsApp chat">
              <Icon name="plus" size={14} />
            </button>
          )}
        </div>
        <div className="ch-chips">
          <button className={`chip-check ${!channel ? "on" : ""}`} onClick={() => setChannel("")}>All</button>
          {Object.entries(CHANNELS).map(([k, c]) => (
            <button key={k} className={`chip-check ${channel === k ? "on" : ""}`} onClick={() => setChannel(channel === k ? "" : k)}>
              {c.label.replace(" comments", " ·c")}
              {summary?.unread?.[k] ? <span className="tab-count red">{summary.unread[k]}</span> : null}
            </button>
          ))}
        </div>
        <div className="seg inbox-seg">
          {[["", "All"], ["unread", "Unread"], ["mine", "Mine"], ["unassigned", "Unassigned"], ["important", "★ Important"], ["delivery", `🚚 Delivery${summary?.counts?.delivery ? ` (${summary.counts.delivery})` : ""}`], ["followups", `⏰ Follow-ups${summary?.counts?.followupsDue ? ` (${summary.counts.followupsDue} due)` : summary?.counts?.followups ? ` (${summary.counts.followups})` : ""}`]].map(([k, l]) => (
            <button key={k} className={filter === k ? "on" : ""} onClick={() => setFilter(k)}>{l}</button>
          ))}
        </div>
        {/* Status and label on their own row, so they're always in view (closed / resolved chats are found here) */}
        <div className="inbox-status">
          <select className="inline-select" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Filter by status">
            {STATUSES.map(([k, l]) => <option key={k} value={k}>{l.replace(/ \(.*\)/, "")}{summary?.counts?.[k] != null ? ` (${summary.counts[k]})` : ""}</option>)}
            <option value="">All chats (any status)</option>
          </select>
          <select className="inline-select" value={label} onChange={(e) => setLabel(e.target.value)} aria-label="Filter by label">
            <option value="">Any label</option>
            {labels.map((l) => <option key={l.name} value={l.name}>{l.name}</option>)}
          </select>
          <select className="inline-select" value={intent} onChange={(e) => setIntent(e.target.value)} aria-label="Filter by what they want">
            <option value="">Any need</option>
            {Object.entries(INTENTS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
          </select>
          <Link className="small" to="/inbox/team" style={{ alignSelf: "center", whiteSpace: "nowrap" }}>Team</Link>
        </div>
        {Object.keys(summary?.perAgent || {}).length > 0 && (
          <div className="agent-unread small muted">
            Unread by person:{" "}
            {Object.entries(summary.perAgent).map(([uid, n]) => (
              <span key={uid} className="chip">{users.find((u) => u._id === uid)?.name || "Staff"} {n}</span>
            ))}
          </div>
        )}
        <div className="conv-list">
          {!list ? (
            <Spinner />
          ) : !list.items.length ? (
            <p className="muted center small" style={{ padding: 20 }}>No conversations here.</p>
          ) : (
            list.items.map((c) => (
              <button key={c._id} className={`conv ${sel === c._id ? "on" : ""} ${c.unread ? "unread" : ""} ${c.deliveryAlert?.kind ? `conv-${c.deliveryAlert.kind}` : ""}`} onClick={() => open(c._id)}>
                <ChannelBadge channel={c.channel} />
                <div className="conv-main">
                  <div className="conv-top">
                    <span className="conv-name ellipsis">{c.important && <span className="conv-star" aria-label="Important">★</span>}{nameOf(c)}</span>
                    <span className="muted small nowrap">{timeAgo(c.lastMessageAt)}</span>
                  </div>
                  {c.deliveryAlert?.kind && <div className={`delivery-badge ${c.deliveryAlert.kind}`}>{deliveryText(c.deliveryAlert)}</div>}
                  <div className="conv-prev ellipsis">{c.subject ? <strong>{c.subject} · </strong> : null}{c.lastMessagePreview}</div>
                  {(c.tags?.length > 0 || c.assignedTo || c.intent || (c.followUp?.at && !c.followUp.done)) && (
                    <div className="conv-tags">
                      {c.intent && INTENTS[c.intent] && <span className={`chip ${INTENTS[c.intent][1]}`}>{INTENTS[c.intent][0]}</span>}
                      {c.followUp?.at && !c.followUp.done && <span className={`chip ${new Date(c.followUp.at) <= new Date() ? "pill-red" : ""}`}>⏰ {fullTime(c.followUp.at)}</span>}
                      {c.tags?.slice(0, 3).map((t) => <span key={t} className={`chip ${labelClass(labels, t)}`}>{t}</span>)}
                      {c.assignedTo && <span className="chip">{users.find((u) => u._id === c.assignedTo)?.name || "Assigned"}</span>}
                    </div>
                  )}
                </div>
                {c.unread > 0 && <span className="unread-dot">{c.unread}</span>}
              </button>
            ))
          )}
        </div>
      </section>
      {sel ? (
        <Thread key={sel} id={sel} users={users} labels={labels} onLabels={setLabels} onChanged={() => load().catch(() => {})} onBack={() => open("")} />
      ) : (
        <div className="inbox-empty muted">
          <Icon name="chat" size={28} />
          <p>Choose a conversation</p>
        </div>
      )}
      <StartChat
        open={startOpen}
        onClose={() => setStartOpen(false)}
        onStarted={(id) => {
          setStartOpen(false);
          open(id);
          load().catch(() => {});
        }}
      />
    </div>
  );
}
