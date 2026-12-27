import { useEffect, useState } from "react";
import { useSearchParams } from "react-router-dom";
import SearchSelect from "../components/SearchSelect";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import { money } from "../lib/format";
import {
  PageHeader,
  Spinner,
  Field,
  Modal,
  Confirm,
  toast,
} from "../components/ui";

// Store → Customer App: requests from the customer app (returns / replacements / exchanges, cancellations to
// refund, reviews) and, for admins, the app's API keys, webhooks and rules. No money moves from here.
const when = (d) =>
  d
    ? new Date(d).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        day: "2-digit",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
const STATUS = {
  requested: "Waiting for you",
  approved: "Approved",
  rejected: "Rejected",
  pickup_booked: "Pickup booked",
  picked_up: "Picked up",
  closed: "Closed",
  cancelled: "Withdrawn by customer",
};
const CLS = {
  requested: "pill-amber",
  approved: "pill-green",
  rejected: "pill-red",
  closed: "pill-green",
  cancelled: "",
};

function Media({ list }) {
  if (!list?.length)
    return <span className="muted small">No photos / video</span>;
  return (
    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
      {list.map((m) => (
        <MediaThumb key={m.id} m={m} />
      ))}
    </div>
  );
}
function MediaThumb({ m }) {
  // A short-lived link, so the browser streams the video (and can skip through it) instead of downloading it all first.
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api
      .get(`/app-requests/media/${m.id}/link`)
      .then((r) => setUrl(r.data.url))
      .catch(() => setFailed(true));
  }, [m.id]);
  const mb = m.size
    ? ` · ${(m.size / 1048576).toFixed(m.size < 1048576 ? 2 : 0)} MB`
    : "";
  if (failed) return <div className="muted small">{m.kind} not available</div>;
  if (!url) return <div className="muted small">loading {m.kind}…</div>;
  return m.kind === "video" ? (
    <div>
      <video
        src={url}
        controls
        preload="metadata"
        style={{
          width: 320,
          maxWidth: "100%",
          maxHeight: 240,
          background: "#000",
          borderRadius: 6,
        }}
      />
      <div className="small muted">
        video{mb} ·{" "}
        <a href={url} target="_blank" rel="noreferrer">
          open full size
        </a>
      </div>
    </div>
  ) : (
    <a href={url} target="_blank" rel="noreferrer">
      <img
        src={url}
        alt=""
        style={{ maxWidth: 160, maxHeight: 160, borderRadius: 6 }}
      />
    </a>
  );
}

// R2: stage tabs (each may hold several stages), with counts from the server.
const TABS = [
  ["requested", "Waiting for you"],
  ["accepted", "Accepted"],
  ["pickup_scheduled", "Pickup scheduled"],
  ["in_transit", "On the way back"],
  ["received", "Received — QC to do"],
  ["qc_overdue", "QC overdue (24 h+)"],
  ["refund_waiting", "Refund waits"],
  ["refund_pending", "Refund to issue"],
  ["completed", "Completed"],
  ["rejected", "Rejected"],
  ["cancelled", "Cancelled"],
  ["all", "All"],
];
const TYPES = [
  ["return", "Return (refund)"],
  ["replacement", "Replacement"],
  ["exchange", "Exchange"],
  ["refund_only", "Refund only (no pickup)"],
];
const STAGE_CLS = {
  requested: "pill-amber",
  accepted: "pill-green",
  completed: "pill-green",
  refunded: "pill-green",
  rejected: "pill-red",
  refund_pending: "pill-amber",
  refund_waiting: "pill-amber",
  received: "pill-amber",
};
const typeLabel = (t) => (TYPES.find((x) => x[0] === t) || [t, t])[1];
const SOURCE = {
  marketplace: "marketplace return (Scan Returns)",
  app: "customer app",
  staff: "staff",
  order: "Store → Returns",
  portal: "website",
  shopify: "Shopify",
  rto: "RTO",
  import: "Opswarex",
};

// The form for a staff-made return and for editing one: items from the order, type, reason, refund.
// offer = GET /app-requests/order-offer; init = the return being edited (or null for a new one).
function ReturnForm({ offer, init, onSave, onCancel, saving }) {
  const lines = offer.eligibility.lines;
  const mine = Object.fromEntries((init?.items || []).map((i) => [i.lineId, i.quantity]));
  const [f, setF] = useState({
    type: init?.type || "return",
    reason: init?.reason || offer.reasons[0]?.code || "",
    qty: Object.fromEntries(lines.map((l) => [l.line_id, mine[l.line_id] || 0])),
    note: init?.note || "",
    exchangeFor: init?.exchangeFor || "",
    refundMethod: init?.money?.method || "",
    charges: init?.money?.charges || 0,
    exception: init?.exception?.note || "",
    why: "",
  });
  const set = (k, v) => setF((x) => ({ ...x, [k]: v }));
  const chosen = lines.filter((l) => f.qty[l.line_id] > 0);
  // A reason outside its window (or not offered for the product) needs an exception note.
  const outside = chosen.some((l) => {
    const r = l.reasons.find((x) => x.code === f.reason);
    return !r || !r.open || (f.type !== "refund_only" && !r.types.includes(f.type));
  });
  const refund = ["return", "refund_only"].includes(f.type);
  const ok =
    chosen.length &&
    f.reason &&
    (!outside || f.exception.trim()) &&
    (f.type !== "exchange" || f.exchangeFor.trim());
  const submit = () =>
    onSave({
      type: f.type,
      reason: f.reason,
      items: chosen.map((l) => ({ line_id: l.line_id, quantity: Number(f.qty[l.line_id]) })),
      note: f.note,
      exchangeFor: f.exchangeFor,
      exception: f.exception,
      ...(refund && f.refundMethod ? { refundMethod: f.refundMethod } : {}),
      ...(refund ? { charges: Number(f.charges) || 0 } : {}),
      ...(init ? { why: f.why } : {}),
    });
  return (
    <div className="return-form">
      <div className="table-wrap">
        <table className="table compact">
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Paid / unit</th>
              <th className="num">Can return</th>
              <th className="num">Quantity</th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => {
              const max = l.available_quantity + (mine[l.line_id] || 0);
              return (
                <tr key={l.line_id}>
                  <td>
                    {l.title}
                    <div className="muted small">
                      {l.sku}
                      {l.note ? ` · ${l.note}` : ""}
                    </div>
                  </td>
                  <td className="num">{money(l.unit_paid)}</td>
                  <td className="num">{max}</td>
                  <td className="num">
                    <input
                      type="number"
                      min="0"
                      max={max}
                      aria-label={`Quantity of ${l.sku}`}
                      value={f.qty[l.line_id]}
                      disabled={!max}
                      onChange={(e) =>
                        set("qty", {
                          ...f.qty,
                          [l.line_id]: Math.max(0, Math.min(max, Number(e.target.value) || 0)),
                        })
                      }
                      style={{ width: 70 }}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="row-2">
        <Field label="Type">
          <select value={f.type} onChange={(e) => set("type", e.target.value)}>
            {TYPES.map(([k, l]) => (
              <option key={k} value={k}>
                {l}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Reason">
          <select value={f.reason} onChange={(e) => set("reason", e.target.value)}>
            {offer.reasons.map((r) => (
              <option key={r.code} value={r.code}>
                {r.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {f.type === "exchange" && (
        <Field label="What they want instead" required>
          <input value={f.exchangeFor} onChange={(e) => set("exchangeFor", e.target.value)} placeholder="size / colour / SKU" />
        </Field>
      )}
      {refund && (
        <div className="row-2">
          <Field label="Refund by" hint="Worked out from the rules; recorded only — issue it yourself">
            <select value={f.refundMethod} onChange={(e) => set("refundMethod", e.target.value)}>
              <option value="">Policy default</option>
              <option value="store_credit">Store credit (wallet)</option>
              <option value="bank">Bank (deduction applies)</option>
              <option value="none">No refund</option>
            </select>
          </Field>
          <Field label="Other charges (₹)" hint="Taken off the refund">
            <input type="number" min="0" value={f.charges} onChange={(e) => set("charges", e.target.value)} />
          </Field>
        </div>
      )}
      {outside && (
        <Field label="Exception note" required hint="This reason is outside its window or not offered for this product — say why you allow it (kept on the return)">
          <input value={f.exception} onChange={(e) => set("exception", e.target.value)} />
        </Field>
      )}
      <Field label="Note">
        <textarea rows={2} value={f.note} onChange={(e) => set("note", e.target.value)} />
      </Field>
      {init && (
        <Field label="Why you changed it (in the history)">
          <input value={f.why} onChange={(e) => set("why", e.target.value)} />
        </Field>
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="btn btn-primary" disabled={!ok || saving} onClick={submit}>
          {init ? "Save changes" : "Make return"}
        </button>
        <button className="btn" onClick={onCancel}>
          Back
        </button>
      </div>
    </div>
  );
}

function MoneyBox({ m }) {
  if (!m || m.itemsValue == null) return null;
  const row = (l, v, sign = "") =>
    v ? (
      <tr>
        <td>{l}</td>
        <td className="num">
          {sign}
          {money(v)}
        </td>
      </tr>
    ) : null;
  return (
    <div className="table-wrap" style={{ maxWidth: 380 }}>
      <table className="table compact">
        <tbody>
          {row("Items (what was paid)", m.itemsValue)}
          {row("Shipping refunded", m.shipping, "+ ")}
          {row("Restocking fee", m.fee, "− ")}
          {row("Other charges", m.charges, "− ")}
          {row("Store-credit bonus", m.bonus, "+ ")}
          {row("Bank deduction", m.bankDeduction, "− ")}
          <tr>
            <td>
              <strong>Refund{m.method ? ` (${m.method.replace("_", " ")})` : ""}</strong>
            </td>
            <td className="num">
              <strong>{money(m.refund || 0)}</strong>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}

// R3: book the courier pickup for this return (its items only): a courier with a reverse-pickup API, or any
// courier booked on its portal (enter the AWB).
function PickupPanel({ ret, onDone, onBack }) {
  const [couriers, setCouriers] = useState(null);
  const [f, setF] = useState({ accountId: "", awb: "", weight: "", length: "", breadth: "", height: "" });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api
      .get("/app-requests/pickup-couriers")
      .then((r) => {
        setCouriers(r.data);
        if (r.data[0]) setF((x) => ({ ...x, accountId: String(r.data[0].id) }));
      })
      .catch((e) => toast(errMsg(e), "error"));
  }, []);
  if (!couriers) return <Spinner />;
  if (!couriers.length) return <p className="small">No courier is set up. Add one in Store → Couriers.</p>;
  const c = couriers.find((x) => String(x.id) === f.accountId) || {};
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const pkg = f.weight ? { weight: Number(f.weight), length: Number(f.length), breadth: Number(f.breadth), height: Number(f.height) } : {};
  const book = async () => {
    setBusy(true);
    try {
      const r = await api.post(`/app-requests/returns/${ret._id}/pickup`, { accountId: f.accountId, pkg, manual: f.awb.trim() ? { awb: f.awb.trim() } : {} });
      toast(`Pickup booked: ${r.data.pickup.courier} ${r.data.pickup.awb}${r.data.warning ? ` — ${r.data.warning}` : ""}`);
      onDone();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card" style={{ marginTop: 8 }}>
      <p className="small">
        Picks up {ret.items.map((i) => `${i.quantity} × ${i.sku}`).join(", ")} from the customer. The package is worked out from the products, or enter it below.
      </p>
      <div className="row-2">
        <Field label="Courier">
          <select value={f.accountId} onChange={set("accountId")}>
            {couriers.map((x) => (
              <option key={x.id} value={String(x.id)}>
                {x.name}
                {x.api ? "" : " (book on its portal)"}
              </option>
            ))}
          </select>
        </Field>
        <Field label={c.api ? "AWB (only if booked on the portal)" : "AWB from the courier's portal"} required={!c.api}>
          <input value={f.awb} onChange={set("awb")} />
        </Field>
      </div>
      <div className="row-2">
        <Field label="Weight (kg, optional)">
          <input type="number" min="0" value={f.weight} onChange={set("weight")} />
        </Field>
        <Field label="L × B × H (cm)">
          <div style={{ display: "flex", gap: 4 }}>
            <input type="number" min="0" aria-label="Length" value={f.length} onChange={set("length")} />
            <input type="number" min="0" aria-label="Breadth" value={f.breadth} onChange={set("breadth")} />
            <input type="number" min="0" aria-label="Height" value={f.height} onChange={set("height")} />
          </div>
        </Field>
      </div>
      <div style={{ display: "flex", gap: 8 }}>
        <button className="btn btn-primary" disabled={busy || (!c.api && !f.awb.trim())} onClick={book}>
          Book pickup
        </button>
        <button className="btn" onClick={onBack}>
          Back
        </button>
      </div>
    </div>
  );
}

/* ---------------- R4: quality check, inwarding, damaged stock, claims ---------------- */
// Upload one staff photo (raw image body) → its media id.
async function uploadPhoto(file) {
  const r = await api.post("/app-requests/media", file, { headers: { "Content-Type": file.type || "image/jpeg" } });
  return r.data.id;
}
// QC of one received return: per line good / damaged / missing, rack for the good units, note, photos.
// The order ID and products of a marketplace parcel that was only scanned (entered at QC; stock is held for it).
function MarketDetails({ id, market, onSaved }) {
  const [items, setItems] = useState(null);
  const [orderId, setOrderId] = useState(market?.orderId || "");
  const [rows, setRows] = useState([{ item: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/app-requests/stock-items").then((r) => setItems(r.data)).catch((e) => toast(errMsg(e), "error"));
  }, []);
  const options = (items || []).map((i) => ({ value: i._id, label: i.name, sub: i.sku || "", search: `${i.sku} ${i.other}` }));
  const save = async () => {
    const lines = rows.filter((r) => r.item).map((r) => ({ item: r.item, quantity: Number(r.quantity) || 1 }));
    if (!orderId.trim()) return toast("Enter the order ID printed on the parcel's label", "error");
    setBusy(true);
    try {
      await api.put(`/app-requests/returns/${id}/market-details`, { orderId: orderId.trim(), lines });
      onSaved();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card" style={{ marginBottom: 8, background: "#fffbeb" }}>
      <b>{market?.label || "Marketplace"} parcel {market?.code}</b>
      <div className="muted small">Not an OrdexaGo order. Open the parcel: enter the order ID on its label and the product that came back. (Amazon / Flipkart orders from the daily upload only need the order ID.)</div>
      <Field label="Order ID (on the label)">
        <input value={orderId} onChange={(e) => setOrderId(e.target.value)} placeholder="e.g. 408-1424572-7127528 / OD…" />
      </Field>
      {!items ? (
        <Spinner />
      ) : (
        rows.map((r, i) => (
          <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "center" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <SearchSelect value={r.item} options={options} onChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, item: v } : x)))} placeholder="Product name or SKU…" />
            </div>
            <input type="number" min="1" value={r.quantity} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))} style={{ width: 70 }} aria-label="Quantity" />
          </div>
        ))
      )}
      <div style={{ display: "flex", gap: 8 }}>
        <button className="btn btn-sm" onClick={() => setRows([...rows, { item: "", quantity: 1 }])}>+ Another product</button>
        <button className="btn btn-sm btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Next: check the products"}</button>
      </div>
    </div>
  );
}

// Quality check: per product Good / Bad; Bad → Claim (with photos; also "not in the parcel") or No claim.
export function QcPanel({ id, onDone, onBack }) {
  const [d, setD] = useState(null);
  const [lines, setLines] = useState([]);
  const [busy, setBusy] = useState("");
  const load = () =>
    api
      .get(`/app-requests/returns/${id}/qc`)
      .then((r) => {
        setD(r.data);
        setLines(
          r.data.lines.map((l) => ({
            ...l,
            bad: (l.damaged || 0) + (l.missing || 0),
            claimed: !!l.claim || (l.missing || 0) > 0,
            notThere: (l.missing || 0) > 0,
            rack: l.rack || r.data.hints?.lines?.find((h) => h.lineId === l.lineId)?.suggested || "",
          })),
        );
      })
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, [id]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!d) return <Spinner />;
  const num = (v) => Math.max(0, parseInt(v, 10) || 0);
  const set = (i, patch) => setLines(lines.map((l, j) => (j === i ? { ...l, ...patch } : l)));
  const toApi = (l) => {
    const bad = num(l.bad);
    const missing = bad && l.claimed && l.notThere ? bad : 0;
    return { lineId: l.lineId, good: num(l.good), damaged: bad - missing, missing, claim: !!(bad && l.claimed && !l.notThere), rack: l.rack || "", note: l.note || "", photos: l.photos || [] };
  };
  const save = async (complete) => {
    setBusy(complete ? "complete" : "save");
    try {
      const r = await api.put(`/app-requests/returns/${id}/qc`, { complete, lines: lines.map(toApi) });
      toast(complete ? `QC done — ${r.data.stageLabel || r.data.stage?.replace(/_/g, " ")}` : "Saved");
      if (complete) onDone(r.data);
      else load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const addPhoto = async (i, files) => {
    setBusy(`photo${i}`);
    try {
      const ids = [];
      for (const f of files) ids.push(await uploadPhoto(f));
      set(i, { photos: [...(lines[i].photos || []), ...ids].slice(0, 10) });
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const done = d.state === "done";
  if (d.market?.needsDetails && !done)
    return (
      <div className="card" style={{ marginTop: 8 }}>
        <h4 style={{ marginTop: 0 }}>Quality check — {d.number}</h4>
        <MarketDetails id={id} market={d.market} onSaved={load} />
        <button className="btn" onClick={onBack}>Back</button>
      </div>
    );
  return (
    <div className="card" style={{ marginTop: 8 }}>
      <h4 style={{ marginTop: 0 }}>
        Quality check — {d.number} <span className="muted small">{d.orderName}</span>
      </h4>
      {d.state === "error" && <p className="text-red small">Last try stopped: {d.message}. What was done is kept — complete it again.</p>}
      {d.media?.length > 0 && (
        <div className="small" style={{ marginBottom: 8 }}>
          <div className="muted">The customer's photos / video:</div>
          <Media list={d.media} />
        </div>
      )}
      {lines.map((l, i) => {
        const h = d.hints?.lines?.find((x) => x.lineId === l.lineId) || {};
        const total = num(l.good) + num(l.bad);
        const bad = num(l.bad);
        return (
          <div key={l.lineId} className="card" style={{ marginBottom: 8, background: "#fafafa" }}>
            <strong>
              {l.sku} — {l.title}
            </strong>{" "}
            <span className="muted small">
              {l.expected} {l.expected === 1 ? "piece" : "pieces"}
              {h.item ? "" : " · no OrdexaGo item for this SKU"}
              {h.item && !h.tracked ? " (doesn't track stock)" : ""}
            </span>
            {!done && (
              <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                <button className={`btn btn-sm${num(l.good) === l.expected ? " btn-primary" : ""}`} onClick={() => set(i, { good: l.expected, bad: 0 })}>
                  Good
                </button>
                <button className={`btn btn-sm${bad === l.expected ? " btn-danger" : ""}`} onClick={() => set(i, { good: 0, bad: l.expected })}>
                  Bad
                </button>
              </div>
            )}
            {l.expected > 1 && (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 6, alignItems: "end" }}>
                <Field label="Good">
                  <input type="number" min="0" style={{ width: 70 }} disabled={done} value={l.good} onChange={(e) => set(i, { good: e.target.value })} />
                </Field>
                <Field label="Bad">
                  <input type="number" min="0" style={{ width: 70 }} disabled={done} value={l.bad} onChange={(e) => set(i, { bad: e.target.value })} />
                </Field>
                <span className={`small ${total === l.expected ? "muted" : "text-red"}`}>
                  {total} of {l.expected}
                </span>
              </div>
            )}
            {num(l.good) > 0 && (
              <Field label="Put the good piece(s) back on rack">
                <select value={l.rack} disabled={done} onChange={(e) => set(i, { rack: e.target.value })}>
                  <option value="">Unassigned</option>
                  {(h.racks || []).map((x) => (
                    <option key={x.id} value={x.id}>
                      {x.code} (has {x.qty})
                    </option>
                  ))}
                  {(d.hints?.racks || [])
                    .filter((x) => !(h.racks || []).some((y) => y.id === x.id))
                    .map((x) => (
                      <option key={x.id} value={x.id}>
                        {x.code}
                      </option>
                    ))}
                </select>
              </Field>
            )}
            {bad > 0 && (
              <div style={{ marginTop: 6 }}>
                <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
                  <span className="small">Bad →</span>
                  <button className={`btn btn-sm${l.claimed ? " btn-primary" : ""}`} disabled={done} onClick={() => set(i, { claimed: true })}>
                    Claim
                  </button>
                  <button className={`btn btn-sm${!l.claimed ? " btn-primary" : ""}`} disabled={done} onClick={() => set(i, { claimed: false, notThere: false })}>
                    No claim
                  </button>
                  {l.claimed && (
                    <label className="small">
                      <input type="checkbox" disabled={done} checked={!!l.notThere} onChange={(e) => set(i, { notThere: e.target.checked })} /> product not in the parcel (missing)
                    </label>
                  )}
                </div>
                <div className="muted small">
                  {l.claimed ? (l.notThere ? "Goes to Claims (missing). Add a photo of the opened parcel." : "Goes to Damaged stock and to Claims. Add photos of the damage.") : "Goes to Damaged stock (no claim)."}
                </div>
              </div>
            )}
            <Field label={bad ? "Note (what is wrong)" : "Note"}>
              <input value={l.note} disabled={done} onChange={(e) => set(i, { note: e.target.value })} />
            </Field>
            <div className="small" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {(l.photos || []).length > 0 && <Media list={l.photos.map((x) => ({ id: x, kind: "image" }))} />}
              {!done && (
                <label className="btn btn-sm">
                  {busy === `photo${i}` ? "Uploading…" : bad && l.claimed ? "Add photo (needed for the claim)" : "Add photo"}
                  <input type="file" accept="image/*" capture="environment" multiple hidden onChange={(e) => e.target.files?.length && addPhoto(i, [...e.target.files])} />
                </label>
              )}
            </div>
          </div>
        );
      })}
      {done ? (
        <QcResult r={{ qc: { state: d.state, results: d.results } }} />
      ) : (
        <>
          <p className="small muted">
            Completing puts the good pieces back for sale (on the rack chosen), bad ones into Damaged stock, makes a claim where you chose Claim and — for a refund return of an OrdexaGo order — the credit note. It can't be undone.
          </p>
          <div style={{ display: "flex", gap: 8 }}>
            <button className="btn btn-primary" disabled={!!busy} onClick={() => save(true)}>
              {busy === "complete" ? "Completing…" : "Complete QC"}
            </button>
            <button className="btn" disabled={!!busy} onClick={() => save(false)}>
              Save draft
            </button>
            <button className="btn" onClick={onBack}>
              Back
            </button>
          </div>
        </>
      )}
    </div>
  );
}
function QcResult({ r }) {
  const x = r.qc?.results;
  if (!x) return null;
  return (
    <div className="small" style={{ margin: "6px 0" }}>
      <strong>QC {r.qc.state === "done" ? "done" : r.qc.state}:</strong>{" "}
      {[x.stock?.good && `stock back ${x.stock.good}`, x.stock?.damaged && `damaged ${x.stock.damaged}`, (x.putAway || []).length && `put away ${x.putAway.map((p) => `${p.qty} × ${p.sku} → ${p.rack}`).join(", ")}`, x.creditNote && `credit note ${x.creditNote.number}`, x.claim && `claim ${x.claim.number} (${money(x.claim.amount)})`].filter(Boolean).join(" · ") || "nothing to move"}
      {(x.warnings || []).map((w) => (
        <div key={w} className="text-red">
          {w}
        </div>
      ))}
    </div>
  );
}

// Admin: correct a completed QC (units moved between good / damaged / missing on one line, with a note).
function QcCorrect({ r, onDone }) {
  const [f, setF] = useState(null);
  const [busy, setBusy] = useState(false);
  const lines = r.qc?.lines || [];
  if (!f)
    return (
      <button className="btn btn-sm" style={{ margin: "4px 0" }} onClick={() => setF({ lineId: lines[0]?.lineId || "", from: "good", to: "damaged", qty: 1, note: "" })}>
        Correct the QC…
      </button>
    );
  const line = lines.find((l) => l.lineId === f.lineId) || {};
  const save = async () => {
    setBusy(true);
    try {
      const { data } = await api.post(`/app-requests/returns/${r._id}/qc-correct`, { ...f, qty: Number(f.qty) });
      toast(`Corrected${data.done?.creditNote ? ` — credit note ${data.done.creditNote}` : ""}${data.done?.warning ? ` · ${data.done.warning}` : ""}`);
      setF(null);
      onDone();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const L = { good: "Good", damaged: "Damaged", missing: "Missing" };
  return (
    <div className="card" style={{ padding: 10, margin: "6px 0" }}>
      <div className="label-sm">Correct the QC (admin)</div>
      <p className="small muted" style={{ marginTop: 0 }}>
        Good ↔ damaged moves the stock between the shelf and Damaged stock. Missing → found brings it into stock{["return", "refund_only"].includes(r.type) ? " and makes a credit note for it" : ""} and lowers the courier claim. Units already credited can't be made missing here.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 8 }}>
        <Field label="Line">
          <select value={f.lineId} onChange={(e) => setF({ ...f, lineId: e.target.value })}>
            {lines.map((l) => (
              <option key={l.lineId} value={l.lineId}>
                {l.sku} ({l.good} good / {l.damaged} damaged / {l.missing} missing)
              </option>
            ))}
          </select>
        </Field>
        <Field label={`From (${line[f.from] ?? 0})`}>
          <select value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })}>
            {Object.entries(L).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="To">
          <select value={f.to} onChange={(e) => setF({ ...f, to: e.target.value })}>
            {Object.entries(L).filter(([k]) => k !== f.from).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </Field>
        <Field label="How many">
          <input type="number" min="1" value={f.qty} onChange={(e) => setF({ ...f, qty: e.target.value })} />
        </Field>
      </div>
      <Field label="Why (required)">
        <input value={f.note} maxLength={500} onChange={(e) => setF({ ...f, note: e.target.value })} />
      </Field>
      <div style={{ display: "flex", gap: 8 }}>
        <button className="btn btn-primary btn-sm" disabled={busy || !f.note.trim() || f.from === f.to} onClick={save}>
          {busy ? "Saving…" : "Save Correction"}
        </button>
        <button className="btn btn-sm" onClick={() => setF(null)}>Cancel</button>
      </div>
    </div>
  );
}

// Inwarding: one sheet per sitting; scan / type return no., pickup AWB or order no.; QC from the list.
function Inwarding() {
  const [sheet, setSheet] = useState(null);
  const [past, setPast] = useState([]);
  const [ref, setRef] = useState("");
  const [busy, setBusy] = useState(false);
  const [qc, setQc] = useState(null);
  const loadPast = () => api.get("/app-requests/inward-sheets").then((r) => setPast(r.data)).catch(() => {});
  useEffect(() => {
    loadPast();
  }, []);
  const openSheet = async () => {
    try {
      setSheet((await api.post("/app-requests/inward-sheets", {})).data);
      loadPast();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const view = async (id) => {
    try {
      setSheet((await api.get(`/app-requests/inward-sheets/${id}`)).data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const add = async (e) => {
    e.preventDefault();
    if (!ref.trim()) return;
    setBusy(true);
    try {
      const r = await api.post(`/app-requests/inward-sheets/${sheet._id}/add`, { ref: ref.trim() });
      setSheet(r.data.sheet);
      toast(r.data.already ? `${r.data.added} is already on this sheet` : `${r.data.added} checked in`);
      setRef("");
    } catch (er) {
      toast(errMsg(er), "error");
    }
    setBusy(false);
  };
  const closeSheet = async () => {
    try {
      setSheet((await api.post(`/app-requests/inward-sheets/${sheet._id}/close`, {})).data);
      loadPast();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  return (
    <div className="card">
      {!sheet ? (
        <>
          <p className="small muted">Returned parcels are checked in on a sheet, then each gets its quality check. Stock comes back only through the QC.</p>
          <button className="btn btn-primary" onClick={openSheet}>
            Open / continue today's sheet
          </button>
          {past.length > 0 && (
            <table className="table small" style={{ marginTop: 12 }}>
              <thead>
                <tr>
                  <th>Sheet</th>
                  <th>Opened</th>
                  <th>By</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {past.map((x) => (
                  <tr key={x._id} className="clickable" onClick={() => view(x._id)}>
                    <td>{x.number}</td>
                    <td>{when(x.createdAt)}</td>
                    <td>{x.createdBy}</td>
                    <td>{x.status}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </>
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <h4 style={{ margin: 0 }}>
              {sheet.number} <span className="pill">{sheet.status}</span>
            </h4>
            <div style={{ display: "flex", gap: 8 }}>
              {sheet.status === "open" && (
                <button className="btn" onClick={closeSheet}>
                  Close sheet
                </button>
              )}
              <button className="btn" onClick={() => (setSheet(null), loadPast())}>
                All sheets
              </button>
            </div>
          </div>
          {sheet.status === "open" && (
            <form onSubmit={add} style={{ display: "flex", gap: 8, margin: "10px 0" }}>
              <input autoFocus placeholder="Scan or type: return no. (RR-…), pickup AWB or order no." value={ref} onChange={(e) => setRef(e.target.value)} style={{ flex: 1 }} />
              <button className="btn btn-primary" disabled={busy}>
                Check in
              </button>
            </form>
          )}
          <table className="table small">
            <thead>
              <tr>
                <th>Return</th>
                <th>Order</th>
                <th>AWB</th>
                <th>Items</th>
                <th>Stage</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {sheet.entries.map((x) => (
                <tr key={x.number}>
                  <td>{x.number}</td>
                  <td>{x.orderName}</td>
                  <td>{x.awb || "—"}</td>
                  <td>{x.items}</td>
                  <td>
                    <span className={`pill ${STAGE_CLS[x.stage] || ""}`}>{String(x.stage || "").replace(/_/g, " ")}</span>
                  </td>
                  <td>
                    {x.stage === "received" && (
                      <button className="btn btn-sm btn-primary" onClick={() => setQc(x.return)}>
                        {x.qcState === "error" ? "Finish QC" : "QC…"}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!sheet.entries.length && (
                <tr>
                  <td colSpan={6} className="muted">
                    Nothing checked in yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </>
      )}
      <Modal open={!!qc} wide title="Quality check" onClose={() => setQc(null)}>
        {qc && <QcPanel id={qc} onBack={() => setQc(null)} onDone={() => (setQc(null), view(sheet._id))} />}
      </Modal>
    </div>
  );
}

// Damaged stock (this company's): write off or put back for sale after repair.
function DamagedStock() {
  const [rows, setRows] = useState(null);
  const [act, setAct] = useState(null); // { row, action, qty, note }
  const [busy, setBusy] = useState(false);
  const load = () => api.get("/app-requests/damaged-stock").then((r) => setRows(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  if (!rows) return <Spinner />;
  const go = async () => {
    setBusy(true);
    try {
      await api.post(`/app-requests/damaged-stock/${act.row.item}`, { action: act.action, qty: parseInt(act.qty, 10) || 0, note: act.note || "" });
      toast(act.action === "write_off" ? "Written off" : "Back for sale");
      setAct(null);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card">
      <p className="small muted">Damaged units from returns' QC. They stay in the books (warehouse “Damaged stock”) but are never offered for sale on Shopify, Amazon or Flipkart.</p>
      <table className="table small">
        <thead>
          <tr>
            <th>SKU</th>
            <th>Item</th>
            <th className="num">Damaged</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((x) => (
            <tr key={x.item}>
              <td>{x.sku}</td>
              <td>{x.name}</td>
              <td className="num">{x.qty}</td>
              <td>
                <button className="btn btn-sm" onClick={() => setAct({ row: x, action: "restock", qty: x.qty, note: "" })}>
                  Repaired — back for sale
                </button>{" "}
                <button className="btn btn-sm btn-danger" onClick={() => setAct({ row: x, action: "write_off", qty: x.qty, note: "" })}>
                  Write off
                </button>
              </td>
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={4} className="muted">
                No damaged stock.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <Modal open={!!act} title={act ? `${act.action === "write_off" ? "Write off" : "Back for sale"}: ${act.row.sku}` : ""} onClose={() => setAct(null)}>
        {act && (
          <div className="form">
            <Field label={`Quantity (up to ${act.row.qty})`}>
              <input type="number" min="1" max={act.row.qty} value={act.qty} onChange={(e) => setAct({ ...act, qty: e.target.value })} />
            </Field>
            <Field label={act.action === "write_off" ? "Why (needed)" : "Note"}>
              <input value={act.note} onChange={(e) => setAct({ ...act, note: e.target.value })} />
            </Field>
            <button className={`btn ${act.action === "write_off" ? "btn-danger" : "btn-primary"}`} disabled={busy || (act.action === "write_off" && !act.note.trim())} onClick={go}>
              {act.action === "write_off" ? "Write off" : "Put back for sale"}
            </button>
          </div>
        )}
      </Modal>
    </div>
  );
}

// Missing-stock claims from QC: file with the courier (ref), settled (amount) or rejected.
function Claims() {
  const [rows, setRows] = useState(null);
  const [status, setStatus] = useState("");
  const [act, setAct] = useState(null); // { c, status, ref, settledAmount, note }
  const load = () => api.get("/app-requests/claims", { params: { status } }).then((r) => setRows(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!rows) return <Spinner />;
  const go = async () => {
    try {
      const body = { status: act.status, note: act.note || "" };
      if (act.status === "filed") body.ref = act.ref || "";
      if (act.status === "settled") body.settledAmount = Number(act.settledAmount);
      await api.put(`/app-requests/claims/${act.c._id}`, body);
      toast("Saved");
      setAct(null);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const NEXT = { open: [["filed", "Claim sent"], ["rejected", "Rejected"]], filed: [["settled", "Received — completed"], ["rejected", "Rejected"], ["open", "Back to to send"]], rejected: [["open", "Reopen"]], settled: [] };
  const LABEL = { open: "To send", filed: "Claim sent — processing", settled: "Completed (received)", rejected: "Rejected" };
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
        {[["", "All"], ["open", "To send"], ["filed", "Sent"], ["settled", "Completed"], ["rejected", "Rejected"]].map(([k, l]) => (
          <button key={k} className={`btn btn-sm${status === k ? " btn-primary" : ""}`} onClick={() => setStatus(k)}>
            {l}
          </button>
        ))}
      </div>
      <table className="table small">
        <thead>
          <tr>
            <th>Claim</th>
            <th>Return / order</th>
            <th>Claim with · AWB</th>
            <th>What</th>
            <th className="num">Value</th>
            <th>Status</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((c) => (
            <tr key={c._id}>
              <td>
                {c.number}
                <div className="muted">{when(c.createdAt)}</div>
              </td>
              <td>
                {c.returnNumber} · {c.orderName}
              </td>
              <td>
                {c.courier || "—"} {c.awb}
              </td>
              <td>
                {c.lines.map((l) => `${l.quantity} × ${l.sku}${l.kind ? ` (${l.kind})` : ""}`).join(", ")}
                {c.note && <div className="muted">{c.note}</div>}
                {(c.photos || []).length > 0 && <Media list={c.photos.map((x) => ({ id: x, kind: "image" }))} />}
              </td>
              <td className="num">{money(c.amount)}</td>
              <td>
                {LABEL[c.status] || c.status}
                {c.ref ? ` (${c.ref})` : ""}
                {c.status === "settled" ? ` ${money(c.settledAmount)}` : ""}
              </td>
              <td>
                {NEXT[c.status].map(([k, l]) => (
                  <button key={k} className="btn btn-sm" onClick={() => setAct({ c, status: k, ref: c.ref || "", settledAmount: "", note: "" })}>
                    {l}
                  </button>
                ))}
              </td>
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={7} className="muted">
                No claims.
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <Modal open={!!act} title={act ? `${act.c.number}: ${LABEL[act.status] || act.status}` : ""} onClose={() => setAct(null)}>
        {act && (
          <div className="form">
            {act.status === "filed" && (
              <Field label="Claim / ticket number from the courier or marketplace">
                <input value={act.ref} onChange={(e) => setAct({ ...act, ref: e.target.value })} />
              </Field>
            )}
            {act.status === "settled" && (
              <Field label="Amount received for the claim (₹)">
                <input type="number" min="0" value={act.settledAmount} onChange={(e) => setAct({ ...act, settledAmount: e.target.value })} />
              </Field>
            )}
            <Field label="Note">
              <input value={act.note} onChange={(e) => setAct({ ...act, note: e.target.value })} />
            </Field>
            <button className="btn btn-primary" disabled={act.status === "settled" && act.settledAmount === ""} onClick={go}>
              Save
            </button>
          </div>
        )}
      </Modal>
    </div>
  );
}

function Requests() {
  const { user } = useAuth();
  const admin = !!(user?.superadmin || user?.role === "admin");
  const [params, setParams] = useSearchParams();
  const [tab, setTab] = useState("requested");
  const [q, setQ] = useState("");
  const [qGo, setQGo] = useState("");
  const [type, setType] = useState("");
  const [board, setBoard] = useState(null);
  const [open, setOpen] = useState(null);
  const [act, setAct] = useState(null); // { action, note, refundMethod, refundAmount, courier, awb }
  const [mode, setMode] = useState(null); // null | "edit" | "reopen" | "cancel" | "replace"
  const [offer, setOffer] = useState(null);
  const [newRet, setNewRet] = useState(null); // { ref, offer }
  const [saving, setSaving] = useState(false);
  const load = () =>
    api
      .get("/app-requests/returns-board", { params: { tab, q: qGo, type } })
      .then((r) => setBoard(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    setBoard(null);
    load();
  }, [tab, qGo, type]); // eslint-disable-line react-hooks/exhaustive-deps
  // From an order: Customer App?newReturn=#1234 opens the new-return form for it.
  useEffect(() => {
    const ref = params.get("newReturn");
    if (ref) {
      setNewRet({ ref, offer: null });
      findOffer(ref);
      params.delete("newReturn");
      setParams(params, { replace: true });
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const findOffer = async (ref) => {
    try {
      const r = await api.get("/app-requests/order-offer", { params: { ref } });
      setNewRet({ ref, offer: r.data });
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const show = async (id) => {
    try {
      setOpen((await api.get(`/app-requests/returns/${id}`)).data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const close = () => (setOpen(null), setAct(null), setMode(null), setOffer(null));
  const run = async (fn, msg) => {
    setSaving(true);
    try {
      await fn();
      toast(msg);
      setAct(null);
      setMode(null);
      setOffer(null);
      if (open) await show(open._id);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setSaving(false);
    }
  };
  const doAct = () => {
    const body = { note: act.note || "" };
    if (["approve", "closed"].includes(act.action) && act.refundMethod) {
      body.refundMethod = act.refundMethod;
      if (act.refundAmount !== "" && act.refundAmount != null) body.refundAmount = Number(act.refundAmount);
    }
    if (act.action === "pickup_booked") Object.assign(body, { courier: act.courier || "", awb: act.awb || "" });
    return run(() => api.post(`/app-requests/returns/${open._id}/${act.action}`, body), "Saved — the customer app is told");
  };
  const refunded = (undo = false) =>
    run(() => api.post(`/app-requests/returns/${open._id}/refund-issued`, { undo, ref: act?.ref || "" }), undo ? "Mark removed" : "Marked issued");
  const startEdit = async () => {
    try {
      const r = await api.get("/app-requests/order-offer", { params: { ref: open.order } });
      setOffer(r.data);
      setMode("edit");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const slip = async () => {
    try {
      const r = await api.get(`/app-requests/returns/${open._id}/slip`, { responseType: "blob" });
      window.open(URL.createObjectURL(r.data), "_blank");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const pickupSlip = async () => {
    try {
      const r = await api.get(`/app-requests/returns/${open._id}/pickup/slip`, { responseType: "blob" });
      if (r.data.type === "application/json") {
        const j = JSON.parse(await r.data.text());
        if (j.url) return window.open(j.url, "_blank");
      }
      window.open(URL.createObjectURL(r.data), "_blank");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const gross = open ? open.items.reduce((a, i) => a + (i.unitPrice || 0) * i.quantity, 0) : 0;
  const st = open?.stage;
  const counts = board?.counts || {};
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
        {TABS.map(([k, l]) => (
          <button key={k} className={`btn btn-sm${tab === k ? " btn-primary" : ""}`} onClick={() => setTab(k)}>
            {l}
            {counts[k] ? <> <span className="tab-count">{counts[k]}</span></> : null}
          </button>
        ))}
      </div>
      {counts.qc_overdue > 0 && tab !== "qc_overdue" && (
        <p className="alert alert-warn" style={{ cursor: "pointer" }} onClick={() => setTab("qc_overdue")}>
          {counts.qc_overdue} return{counts.qc_overdue === 1 ? " was" : "s were"} received more than {board?.qcAlertHours || 24} hours ago and still {counts.qc_overdue === 1 ? "waits" : "wait"} for the quality check — stock and the credit note only follow the QC. Show them
        </p>
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setQGo(q.trim());
          }}
          style={{ display: "flex", gap: 6, flex: "1 1 260px" }}
        >
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Return no., order no., AWB, phone or customer"
            aria-label="Search returns"
            style={{ flex: 1, minWidth: 0 }}
          />
          <button className="btn btn-sm" type="submit">
            Search
          </button>
        </form>
        <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Type" style={{ width: "auto" }}>
          <option value="">All types</option>
          {TYPES.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <button className="btn btn-sm btn-primary" onClick={() => setNewRet({ ref: "", offer: null })}>
          New return
        </button>
      </div>
      {!board ? (
        <Spinner />
      ) : !board.list.length ? (
        <p className="muted">{qGo ? `Nothing matches “${qGo}”.` : "Nothing here."}</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Request</th>
                <th>Order</th>
                <th>Type / reason</th>
                <th>Items</th>
                <th>Stage</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {board.list.map((r) => (
                <tr key={r._id}>
                  <td>
                    <button className="link-btn" style={{ fontWeight: 600 }} onClick={() => show(r._id)}>
                      {r.number}
                    </button>
                    <div className="muted small">
                      {when(r.createdAt)} · {SOURCE[r.source] || r.source || "customer app"}
                    </div>
                  </td>
                  <td>
                    {r.orderName}
                    <div className="muted small">{r.phoneNorm}</div>
                  </td>
                  <td>
                    {typeLabel(r.type)}
                    <div className="muted small">{r.reason.replace(/_/g, " ")}</div>
                  </td>
                  <td className="small">{r.items.map((i) => `${i.quantity} × ${i.sku}`).join(", ")}</td>
                  <td>
                    <span className={`pill ${STAGE_CLS[r.stage] || ""}`}>{r.stageLabel}</span>
                    {r.qcOverdue && <div className="small text-red">QC overdue — received {when(r.receivedAt)}</div>}
                    {r.duplicateOf && <div className="small text-red">Possible duplicate of {r.duplicateOf}</div>}
                    {r.replacementOrder?.label && <div className="small muted">sent: {r.replacementOrder.label}</div>}
                    {r.decision?.refundMethod && r.decision.refundMethod !== "none" && (
                      <div className="small muted">
                        {r.decision.refundIssued ? "refund issued" : `refund to issue: ${money(r.decision.refundAmount)}`}
                      </div>
                    )}
                  </td>
                  <td>
                    <button className="link-btn small" onClick={() => show(r._id)}>
                      Open
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* New return (from the list, or from an order) */}
      <Modal open={!!newRet} wide title="New return" onClose={() => setNewRet(null)}>
        {newRet && (
          <>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                findOffer(newRet.ref.trim());
              }}
              style={{ display: "flex", gap: 6, marginBottom: 10 }}
            >
              <input
                value={newRet.ref}
                onChange={(e) => setNewRet({ ref: e.target.value, offer: null })}
                placeholder="Order number or AWB"
                aria-label="Order number or AWB"
                style={{ flex: 1, minWidth: 0 }}
              />
              <button className="btn" type="submit" disabled={!newRet.ref.trim()}>
                Find order
              </button>
            </form>
            {newRet.offer && (
              <>
                <p className="small">
                  <strong>{newRet.offer.order.name}</strong> · {newRet.offer.order.customer?.name} · {newRet.offer.order.paymentMode} {money(newRet.offer.order.total)} · {newRet.offer.order.status}
                  {newRet.offer.order.deliveredAt ? ` · delivered ${when(newRet.offer.order.deliveredAt)}` : ""}
                </p>
                {!newRet.offer.eligibility.lines.some((l) => l.available_quantity > 0) ? (
                  <p className="muted">{newRet.offer.eligibility.reason || "Nothing left to return on this order."}</p>
                ) : (
                  <ReturnForm
                    offer={newRet.offer}
                    saving={saving}
                    onCancel={() => setNewRet(null)}
                    onSave={async (body) => {
                      setSaving(true);
                      try {
                        const r = await api.post("/app-requests/returns", { ...body, ref: String(newRet.offer.order.id) });
                        toast(`Return ${r.data.number} made — accepted`);
                        setNewRet(null);
                        load();
                        show(r.data._id);
                      } catch (e) {
                        toast(errMsg(e), "error");
                      } finally {
                        setSaving(false);
                      }
                    }}
                  />
                )}
              </>
            )}
          </>
        )}
      </Modal>

      <Modal open={!!open} wide title={open ? `${open.number} · ${open.orderName}` : ""} onClose={close}>
        {open && (
          <>
            <p>
              <span className={`pill ${STAGE_CLS[st] || ""}`}>{open.stageLabel}</span> <strong>{typeLabel(open.type)}</strong> — {open.reason.replace(/_/g, " ")}
              {open.exchangeFor && <> · wants: {open.exchangeFor}</>}
              <span className="muted small"> · from {SOURCE[open.source] || "customer app"}</span>
            </p>
            {open.market ? (
              <p className="small">
                <b>{open.market.label}</b> order {open.market.orderId}
                {open.market.code && open.market.code !== open.market.orderId ? ` · parcel ${open.market.code}` : ""} · not an OrdexaGo order — stock comes back at the quality check; no credit note from OrdexaGo (the marketplace's refund comes with its import)
                {(open.market.lines || []).some((l) => l.stockBack) && <span className="muted"> · stock was already back before QC: the check only moves damaged units to damaged stock and takes missing ones off</span>}
              </p>
            ) : (
              <p className="small">
                {open.orderInfo?.customer?.name} · {open.phoneNorm} · order {open.orderInfo?.paymentMode} {money(open.orderInfo?.total)} · delivered {when(open.orderInfo?.deliveredAt)}
              </p>
            )}
            {open.exception?.note && (
              <p className="small">
                <strong>Exception:</strong> {open.exception.note} ({open.exception.by})
              </p>
            )}
            {mode === "edit" && offer ? (
              <ReturnForm
                offer={offer}
                init={open}
                saving={saving}
                onCancel={() => (setMode(null), setOffer(null))}
                onSave={(body) => run(() => api.put(`/app-requests/returns/${open._id}`, body), "Saved — refund worked out again")}
              />
            ) : (
              <>
                <div className="table-wrap">
                  <table className="table compact">
                    <tbody>
                      {open.items.map((i) => (
                        <tr key={i.lineId}>
                          <td>{i.title}</td>
                          <td>{i.sku}</td>
                          <td className="num">{i.quantity}</td>
                          <td className="num">{money(i.value ?? i.unitPrice * i.quantity)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <MoneyBox m={open.money} />
              </>
            )}
            {open.note && <p className="small">Note: “{open.note}”</p>}
            <Media list={open.media} />
            {open.pickup?.awb && (
              <p className="small">
                Pickup: <strong>{open.pickup.courier} {open.pickup.awb}</strong>
                {open.pickup.trackStatus ? ` · ${String(open.pickup.trackStatus).replace(/_/g, " ")}` : ""}
                {open.pickup.bookedAt ? ` · booked ${when(open.pickup.bookedAt)}` : ""}
                {open.pickup.account && (
                  <>
                    {" · "}
                    <button className="link-btn small" onClick={pickupSlip}>
                      Pickup slip
                    </button>
                    {st === "pickup_scheduled" && (
                      <>
                        {" · "}
                        <button className="link-btn small" onClick={() => run(() => api.post(`/app-requests/returns/${open._id}/pickup/cancel`, {}), "Pickup cancelled")}>
                          Cancel pickup
                        </button>
                      </>
                    )}
                    {["pickup_scheduled", "picked_up", "in_transit"].includes(st) && (
                      <>
                        {" · "}
                        <button className="link-btn small" onClick={() => run(() => api.post(`/app-requests/returns/${open._id}/pickup/track`, {}), "Tracking updated")}>
                          Refresh tracking
                        </button>
                      </>
                    )}
                  </>
                )}
              </p>
            )}
            {(open.pickups || []).length > 0 && (
              <p className="small muted">Cancelled pickups: {open.pickups.map((x) => `${x.courier} ${x.awb}`).join(", ")}</p>
            )}
            {open.replacementOrder?.label && (
              <p className="small">
                Replacement sent: <strong>{open.replacementOrder.label}</strong> (Shopify {open.replacementOrder.name}) — free, nothing to collect
                {open.challan ? ` · delivery challan ${open.challan.number} (₹0${open.challan.status === "cancelled" ? ", cancelled" : ""})` : ""}
              </p>
            )}
            {open.converted?.number && (
              <p className="small">
                <span className="pill pill-amber">Converted</span> refund instead → <strong>{open.converted.number}</strong> ({open.converted.by}, {when(open.converted.at)}: {open.converted.note})
              </p>
            )}
            {open.convertedFrom?.number && (
              <p className="small">
                Refund instead of <strong>{open.convertedFrom.number}</strong>
                {st === "refund_waiting" && open.waitsFor && (
                  <span className="text-red">
                    {" "}
                    — waits until {open.waitsFor.orderName} is {open.waitsFor.kind === "cancel" ? "cancelled in Shopify" : `back and through QC (${open.waitsFor.returnNumber || "its return"})`}
                  </span>
                )}
              </p>
            )}
            {open.inward?.number && <p className="small muted">Checked in on {open.inward.number} ({when(open.inward.at)}, {open.inward.by})</p>}
            {open.qc?.results && <QcResult r={open} />}
            {open.duplicateOf && <p className="alert alert-warn small">Made in Shopify while {open.duplicateOf} was open for this order — check it isn't the same return before accepting.</p>}
            {open.shopify?.returnId && (
              <p className="small muted">
                Shopify return{open.shopify.name ? ` ${open.shopify.name}` : ""}: {String(open.shopify.status || "").toLowerCase() || "—"}
                {open.shopify.error && <span className="text-red"> · not updated: {open.shopify.error}</span>}
              </p>
            )}
            {open.qc?.state === "done" && (open.qc.corrections || []).length > 0 && (
              <div className="small" style={{ margin: "4px 0" }}>
                <strong>QC corrections:</strong>
                {open.qc.corrections.map((c) => (
                  <div key={c.id} className={c.state === "error" ? "text-red" : ""}>
                    {when(c.at)} · {c.by}: {c.qty} × {c.sku} {c.from} → {c.to} ({c.note}){c.done?.creditNote ? ` · credit note ${c.done.creditNote}` : ""}{c.done?.claim ? ` · claim ${c.done.claim}` : ""}{c.state === "error" ? ` · stopped: ${c.error}` : ""}
                  </div>
                ))}
              </div>
            )}
            {open.qc?.state === "done" && admin && <QcCorrect r={open} onDone={() => (show(open._id), load())} />}
            {open.credit?.number && !open.qc?.results?.creditNote && <p className="small">Credit note {open.credit.number}</p>}
            {open.decision?.refundMethod && (
              <p className="small">
                Refund decided:{" "}
                <strong>
                  {open.decision.refundMethod === "store_credit"
                    ? "store credit (wallet)"
                    : open.decision.refundMethod === "bank"
                      ? `bank (−${open.decision.deductionPct}%)`
                      : "none"}
                </strong>{" "}
                {money(open.decision.refundAmount)}
                {open.decision.refundMethod !== "none" ? " · " : ""}
                {open.decision.refundIssued ? (
                  <>
                    issued{open.decision.refundRef ? ` (${open.decision.refundRef})` : ""}{" "}
                    <button className="link-btn small" onClick={() => refunded(true)}>
                      undo
                    </button>
                  </>
                ) : open.decision.refundMethod !== "none" && st === "refund_waiting" ? (
                  <span className="muted">not payable yet</span>
                ) : open.decision.refundMethod !== "none" && st === "received" ? (
                  <span className="muted">after the quality check</span>
                ) : open.decision.refundMethod !== "none" ? (
                  <button className="link-btn small" onClick={() => refunded(false)}>
                    I've issued it in Shopify / Cashfree
                  </button>
                ) : null}
              </p>
            )}
            <div className="small muted" style={{ margin: "8px 0" }}>
              {open.history.map((h, i) => (
                <div key={i}>
                  {when(h.at)} · {h.stage ? h.stage.replace(/_/g, " ") : STATUS[h.status] || h.status} · {h.by}
                  {h.note ? ` — ${h.note}` : ""}
                </div>
              ))}
            </div>
            {mode === "pickup" ? (
              <PickupPanel ret={open} onBack={() => setMode(null)} onDone={() => (setMode(null), show(open._id), load())} />
            ) : mode === "qc" ? (
              <QcPanel id={open._id} onBack={() => setMode(null)} onDone={() => (setMode(null), show(open._id), load())} />
            ) : mode === "refund_instead" ? (
              <div className="card" style={{ marginTop: 8 }}>
                <p className="small">
                  The customer gets their money back instead of the replacement. {open.number} is kept (marked converted) and a linked refund return is made for {open.items.map((i) => `${i.quantity} × ${i.sku}`).join(", ")}. The refund can be issued only once {open.replacementOrder?.label} is cancelled in Shopify, or — if it was delivered — once it comes back and passes QC.
                </p>
                <div className="row-2">
                  <Field label="Refund method">
                    <select value={act?.method || "store_credit"} onChange={(e) => setAct({ ...(act || {}), method: e.target.value })}>
                      <option value="store_credit">Store credit (wallet)</option>
                      <option value="bank">Bank (deduction per policy)</option>
                    </select>
                  </Field>
                  <Field label="Why (needed — in the history and the audit log)" required>
                    <input value={act?.note || ""} onChange={(e) => setAct({ ...(act || {}), note: e.target.value })} />
                  </Field>
                </div>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className="btn btn-primary"
                    disabled={saving || !act?.note?.trim()}
                    onClick={() => run(() => api.post(`/app-requests/returns/${open._id}/refund-instead`, { note: act.note, method: act.method || "store_credit" }), "Refund return made")}
                  >
                    Make the refund return
                  </button>
                  <button className="btn" onClick={() => (setMode(null), setAct(null))}>
                    Back
                  </button>
                </div>
              </div>
            ) : mode === "edit" ? null : mode ? (
              <div className="card" style={{ marginTop: 8 }}>
                {mode === "replace" ? (
                  <p className="small">
                    Makes a Shopify order for {open.items.map((i) => `${i.quantity} × ${i.sku}`).join(", ")} at 100 % discount, tagged “replacement”, marked paid — not COD, nothing collected, never invoiced
                    {open.type === "exchange" ? ". For another size / colour, change the SKU below." : "."}
                  </p>
                ) : null}
                {mode === "replace" && open.type === "exchange" && (
                  <Field label="SKU to send (blank = the same item)">
                    <input value={act?.sku || ""} onChange={(e) => setAct({ ...(act || {}), sku: e.target.value })} />
                  </Field>
                )}
                {mode !== "replace" && (
                  <Field label={mode === "reopen" ? "Why it is reopened (in the history)" : "Why it is cancelled (the customer sees this)"} required>
                    <textarea rows={2} value={act?.note || ""} onChange={(e) => setAct({ ...(act || {}), note: e.target.value })} />
                  </Field>
                )}
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className={`btn ${mode === "cancel" ? "btn-danger" : "btn-primary"}`}
                    disabled={saving || (mode !== "replace" && !act?.note?.trim())}
                    onClick={() =>
                      mode === "replace"
                        ? run(
                            () =>
                              api.post(`/app-requests/returns/${open._id}/replacement-order`, act?.sku?.trim() ? { lines: [{ sku: act.sku.trim(), quantity: open.items.reduce((a, i) => a + i.quantity, 0) }] } : {}),
                            "Replacement order made"
                          )
                        : run(() => api.post(`/app-requests/returns/${open._id}/${mode}`, { note: act.note }), mode === "reopen" ? "Reopened" : "Return cancelled")
                    }
                  >
                    {mode === "replace" ? "Make replacement order" : mode === "reopen" ? "Reopen" : "Cancel return"}
                  </button>
                  <button className="btn" onClick={() => (setMode(null), setAct(null))}>
                    Back
                  </button>
                </div>
              </div>
            ) : !act ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {open.status === "requested" && (
                  <>
                    <button className="btn btn-primary" onClick={() => setAct({ action: "approve", refundMethod: open.type === "return" ? "store_credit" : "", refundAmount: "" })}>
                      Approve…
                    </button>
                    <button className="btn btn-danger" onClick={() => setAct({ action: "reject", note: "" })}>
                      Reject…
                    </button>
                  </>
                )}
                {st === "accepted" && open.type !== "refund_only" && (
                  <button className="btn btn-primary" onClick={() => setMode("pickup")}>
                    Book pickup…
                  </button>
                )}
                {open.status === "approved" && (
                  <button className="btn" onClick={() => setAct({ action: "pickup_booked", courier: "", awb: "" })}>
                    Pickup booked elsewhere…
                  </button>
                )}
                {["approved", "pickup_booked"].includes(open.status) && (
                  <button className="btn" onClick={() => setAct({ action: "picked_up", note: "" })}>
                    Picked up
                  </button>
                )}
                {["approved", "pickup_booked", "picked_up"].includes(open.status) && st !== "refund_waiting" && (
                  <button className="btn" onClick={() => setAct({ action: "closed", note: "", refundMethod: open.decision?.refundMethod || "" })}>
                    Received at the warehouse…
                  </button>
                )}
                {st === "received" && (
                  <button className="btn btn-primary" onClick={() => setMode("qc")}>
                    Quality check…
                  </button>
                )}
                {admin && ["replacement", "exchange"].includes(open.type) && open.replacementOrder?.label && !open.converted && !["rejected", "cancelled"].includes(st) && (
                  <button className="btn" onClick={() => (setMode("refund_instead"), setAct({ note: "", method: "store_credit" }))}>
                    Refund instead…
                  </button>
                )}
                {["replacement", "exchange"].includes(open.type) && !open.replacementOrder?.label && !["requested", "rejected", "cancelled"].includes(st) && (
                  <button className="btn" onClick={() => setMode("replace")}>
                    Replacement order…
                  </button>
                )}
                {open.editable && !open.replacementOrder?.label && (
                  <button className="btn" onClick={startEdit}>
                    Edit…
                  </button>
                )}
                {["requested", "accepted", "pickup_scheduled"].includes(st) && (
                  <button className="btn" onClick={() => setMode("cancel")}>
                    Cancel return…
                  </button>
                )}
                {open.reopenTo && (
                  <button className="btn" onClick={() => setMode("reopen")}>
                    Reopen…
                  </button>
                )}
                <button className="btn" onClick={slip}>
                  Slip
                </button>
              </div>
            ) : (
              <div className="card" style={{ marginTop: 8 }}>
                {["approve", "closed"].includes(act.action) && (
                  <div className="row-2">
                    <Field label="Refund" hint="Recorded only — issue it yourself in Shopify (store credit) or Cashfree">
                      <select value={act.refundMethod} onChange={(e) => setAct({ ...act, refundMethod: e.target.value })}>
                        <option value="">No refund (replacement / exchange)</option>
                        <option value="store_credit">Store credit (wallet) — policy</option>
                        <option value="bank">Bank — exception, 5% deducted</option>
                        <option value="none">None</option>
                      </select>
                    </Field>
                    {act.refundMethod && act.refundMethod !== "none" && (
                      <Field label="Amount (₹)" hint={`Blank = the rules' figure (${money(act.refundMethod === "bank" ? gross * 0.95 : gross)} before fees)`}>
                        <input type="number" min="0" value={act.refundAmount} onChange={(e) => setAct({ ...act, refundAmount: e.target.value })} />
                      </Field>
                    )}
                  </div>
                )}
                {act.action === "pickup_booked" && (
                  <div className="row-2">
                    <Field label="Courier">
                      <input value={act.courier} onChange={(e) => setAct({ ...act, courier: e.target.value })} />
                    </Field>
                    <Field label="AWB">
                      <input value={act.awb} onChange={(e) => setAct({ ...act, awb: e.target.value })} />
                    </Field>
                  </div>
                )}
                <Field label={act.action === "reject" ? "Why (the customer sees this)" : "Note for the customer (optional)"}>
                  <textarea rows={2} value={act.note || ""} onChange={(e) => setAct({ ...act, note: e.target.value })} />
                </Field>
                <div style={{ display: "flex", gap: 8 }}>
                  <button className={`btn ${act.action === "reject" ? "btn-danger" : "btn-primary"}`} disabled={saving || (act.action === "reject" && !act.note?.trim())} onClick={doAct}>
                    Save
                  </button>
                  <button className="btn" onClick={() => setAct(null)}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </Modal>
    </div>
  );
}

function Cancels() {
  const [list, setList] = useState(null);
  const load = () =>
    api
      .get("/app-requests/cancels")
      .then((r) => setList(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  const mark = async (c, undo) => {
    const ref = undo
      ? ""
      : (window.prompt("Refund reference (optional)") ?? null);
    if (ref === null) return;
    await api
      .post(`/app-requests/cancels/${c._id}/refunded`, { undo, ref })
      .catch((e) => toast(errMsg(e), "error"));
    load();
  };
  if (!list) return <Spinner />;
  return (
    <div className="card">
      <p className="muted small" style={{ marginTop: 0 }}>
        Orders cancelled from the app. Prepaid ones need a refund — issue it in
        Shopify (store credit) or Cashfree, then mark it here.
      </p>
      {!list.length ? (
        <p className="muted">None yet.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>Order</th>
              <th>When</th>
              <th>Reason</th>
              <th className="num">Paid</th>
              <th>Refund</th>
            </tr>
          </thead>
          <tbody>
            {list.map((c) => (
              <tr key={c._id}>
                <td>
                  {c.orderName}
                  <div className="muted small">
                    {c.phoneNorm} · {c.paymentMode}
                  </div>
                </td>
                <td className="small">{when(c.createdAt)}</td>
                <td className="small">{c.reason || "—"}</td>
                <td className="num">{money(c.paidAmount)}</td>
                <td>
                  {!c.refundNeeded ? (
                    <span className="muted small">not needed</span>
                  ) : c.refundDone ? (
                    <span className="small">
                      done {when(c.refundAt)} · {c.refundBy}
                      {c.refundRef ? ` (${c.refundRef})` : ""}{" "}
                      <button
                        className="link-btn small"
                        onClick={() => mark(c, true)}
                      >
                        undo
                      </button>
                    </span>
                  ) : (
                    <button
                      className="btn btn-sm"
                      onClick={() => mark(c, false)}
                    >
                      Mark refunded
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Reviews() {
  const [status, setStatus] = useState("pending");
  const [list, setList] = useState(null);
  const load = () =>
    api
      .get("/app-requests/reviews", { params: { status } })
      .then((r) => setList(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    setList(null);
    load();
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  const decide = async (v, action) => {
    await api
      .post(`/app-requests/reviews/${v._id}/${action}`, {})
      .catch((e) => toast(errMsg(e), "error"));
    load();
  };
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
        {["pending", "approved", "rejected", "all"].map((s) => (
          <button
            key={s}
            className={`btn btn-sm${status === s ? " btn-primary" : ""}`}
            onClick={() => setStatus(s)}
          >
            {s[0].toUpperCase() + s.slice(1)}
          </button>
        ))}
      </div>
      {!list ? (
        <Spinner />
      ) : !list.length ? (
        <p className="muted">Nothing here.</p>
      ) : (
        list.map((v) => (
          <div key={v._id} className="card" style={{ marginBottom: 10 }}>
            <div className="small muted">
              {v.orderName} · {v.customerName} · {when(v.createdAt)} ·{" "}
              {v.skus.join(", ")}
            </div>
            <div>
              Delivery {"★".repeat(v.deliveryRating)}
              {v.productRating ? (
                <> · Product {"★".repeat(v.productRating)}</>
              ) : null}
            </div>
            {v.text && <p>{v.text}</p>}
            <Media list={v.media} />
            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
              {v.status !== "approved" && (
                <button
                  className="btn btn-sm btn-primary"
                  onClick={() => decide(v, "approve")}
                >
                  Approve (show in the app)
                </button>
              )}
              {v.status !== "rejected" && (
                <button
                  className="btn btn-sm"
                  onClick={() => decide(v, "reject")}
                >
                  Reject
                </button>
              )}
            </div>
          </div>
        ))
      )}
    </div>
  );
}

// The owner's switches: each part of the app connection is off on live until turned on here.
const SWITCH_HELP = {
  api: "Off: the app's keys don't work at all; OrdexaGo is untouched.",
  orderChanges: "Off: the app shows orders but can't cancel them or change an address.",
  newReturns: "Off: returns work exactly as today — scanning a returned parcel makes the credit note and puts stock back. On: return records with steps; the credit note and stock follow the quality check.",
  marketReturns: "On: a return parcel of a marketplace order that isn't in OrdexaGo (Amazon, Flipkart, Pepperfry, Urban Ladder…) scanned at Scan Returns becomes a return request here. Its stock comes back at the quality check — good to stock, damaged to damaged stock, missing as a claim against the marketplace. No credit note from OrdexaGo (the marketplace import makes it). Off: the scan puts the stock back as today.",
  orderPush: "On: a customer with the app gets a push on their phone when their order is placed, shipped, out for delivery and delivered (tap opens the order). Only phones signed in to the app get it, once per order and step. Off: no order push.",
  pushDeliveryFailed: "On: an app user gets a push when the courier couldn't deliver (each failed attempt, up to 3). Off: none.",
  pushCancelled: "On: an app user gets a push when their order is cancelled. Off: none.",
  pushReturns: "On: an app user gets a push when their return is accepted, picked up and refunded (tap opens the return). Off: none.",
  pushStoreCredit: "On: an app user gets a push when store credit is added to their account, and 3 days before it expires. Off: none.",
  eventMarketing: "Off: app events (app opened, product viewed, added to cart…) are only recorded. On: they can start the Journey builder journeys you've switched on that begin with an app event. Classic journeys don't use them.",
};
// Marketplace returns put back in the last 2 days → return requests (stock already back; QC only corrects).
function MarketBackfill() {
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState(null);
  const run = async () => {
    if (!window.confirm("Make return requests for marketplace returns scanned in the last 2 days? Their stock is already back, so the quality check only moves damaged units to damaged stock and takes missing ones off. Running it again makes no doubles.")) return;
    setBusy(true);
    try {
      const r = await api.post("/app-requests/market-returns/backfill");
      setMade(r.data.made);
      toast(`${r.data.made.length} marketplace return requests made`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div style={{ marginTop: 18, borderTop: "1px solid var(--border)", paddingTop: 14 }}>
      <h4 style={{ margin: "0 0 4px" }}>Marketplace returns of the last 2 days → QC</h4>
      <p className="muted small" style={{ marginTop: 0 }}>Returns of Amazon / Flipkart / other marketplace orders put back in stock at Scan Returns in the last 2 days get a return request, so they're checked too.</p>
      <button className="btn btn-sm" disabled={busy} onClick={run}>{busy ? "…" : "Bring them in"}</button>
      {made && <div className="small" style={{ marginTop: 6 }}>{made.length ? `Made ${made.join(", ")}` : "Nothing to bring in (none, or already done)"}</div>}
    </div>
  );
}

// Go-live step: returns already in OrdexaGo get a return record (check first, then move). Books untouched.
function MoveOldReturns() {
  const [r, setR] = useState(null);
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  const run = async (commit) => {
    setBusy(true);
    try {
      const x = await api.post("/app-requests/move-old-returns", { commit });
      setR({ ...x.data, committed: commit });
      if (commit) toast(`${x.data.made} return records made`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
    setAsk(false);
  };
  return (
    <div style={{ marginTop: 18, borderTop: "1px solid var(--border)", paddingTop: 14 }}>
      <h4 style={{ margin: "0 0 4px" }}>Existing returns → the new list</h4>
      <p className="muted small" style={{ marginTop: 0 }}>Before switching the new returns process on: returns already in OrdexaGo get a return record — finished ones as completed history, ones still on their way as accepted. No credit notes, no stock, nothing in Shopify. Running it again makes no doubles.</p>
      <div className="row-actions">
        <button className="btn btn-sm" disabled={busy} onClick={() => run(false)}>{busy ? "…" : "Check (nothing saved)"}</button>
        {r && !r.committed && (r.finished + r.inProgress > 0) && <button className="btn btn-sm btn-primary" disabled={busy} onClick={() => setAsk(true)}>Move {r.finished + r.inProgress}</button>}
      </div>
      {r && (
        <div className="small" style={{ marginTop: 8 }}>
          <b>{r.committed ? `Made ${r.made}` : `Would make ${r.finished + r.inProgress}`}</b>: {r.finished} finished · {r.inProgress} in progress · {r.skipped} already have a record{r.problems.length ? ` · ${r.problems.length} problems` : ""}
          {r.sample?.length > 0 && (
            <table className="table" style={{ marginTop: 6 }}>
              <tbody>{r.sample.map((x) => <tr key={x.order}><td>{x.order}</td><td>{x.as}</td><td>{x.items}</td><td className="muted">{x.creditNote ? `CN ${x.creditNote}` : ""}{x.pickup ? ` · ${x.pickup}` : ""}</td></tr>)}</tbody>
            </table>
          )}
          {r.problems.map((p) => <div key={p.order} className="text-danger">{p.order}: {p.why}</div>)}
        </div>
      )}
      <Confirm open={ask} title="Move the existing returns?" text="Take a backup first (Superadmin → Backups). This only makes return records; it doesn't touch credit notes, stock or Shopify." confirmLabel="Move" danger={false} onConfirm={() => run(true)} onCancel={() => setAsk(false)} />
    </div>
  );
}

function Switches() {
  const [d, setD] = useState(null);
  const [busy, setBusy] = useState("");
  const [ask, setAsk] = useState(null);
  const load = () => api.get("/app-requests/switches").then((r) => setD(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  const flip = async (k, v) => {
    setBusy(k);
    try {
      const r = await api.put("/app-requests/switches", { [k]: v });
      setD((x) => ({ ...x, ...r.data }));
      toast(`${d.labels[k]}: ${v ? "on" : "off"}`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
    setAsk(null);
  };
  if (!d) return <Spinner />;
  return (
    <div className="card">
      <p className="muted small" style={{ marginTop: 0 }}>
        Each part of the customer app is switched on separately. Before turning one on: take a backup (Superadmin → Backups) and note the trial balance. Turning a switch off again goes back to how OrdexaGo worked before; nothing is deleted.
        {d.testCopy && " On the test copy everything is on unless switched off here."}
      </p>
      <table className="table">
        <tbody>
          {Object.keys(d.labels).map((k) => (
            <tr key={k}>
              <td>
                <b>{d.labels[k]}</b>
                <div className="muted small">{SWITCH_HELP[k]}</div>
              </td>
              <td style={{ whiteSpace: "nowrap", textAlign: "right" }}>
                <span className={`pill ${d.values[k] ? "pill-green" : ""}`}>{d.values[k] ? "On" : "Off"}</span>{" "}
                <button className="btn btn-sm" disabled={!!busy} onClick={() => setAsk({ k, v: !d.values[k] })}>
                  {busy === k ? "…" : d.values[k] ? "Switch off" : "Switch on"}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {d.changedAt && <p className="muted small">Last changed {when(d.changedAt)}{d.changedBy ? ` by ${d.changedBy}` : ""}.</p>}
      {d.values.marketReturns && <MarketBackfill />}
      <MoveOldReturns />
      <Confirm
        open={!!ask}
        title={ask ? `${ask.v ? "Switch on" : "Switch off"}: ${d.labels[ask.k]}?` : ""}
        text={ask ? SWITCH_HELP[ask.k] : ""}
        confirmLabel={ask?.v ? "Switch on" : "Switch off"}
        danger={false}
        onConfirm={() => flip(ask.k, ask.v)}
        onCancel={() => setAsk(null)}
      />
    </div>
  );
}

function Keys() {
  const [d, setD] = useState(null);
  const [name, setName] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [shown, setShown] = useState(null); // the new key, once
  const [revoke, setRevoke] = useState(null);
  const [showOff, setShowOff] = useState(false);
  const load = () =>
    api
      .get("/app-requests/keys")
      .then((r) => setD(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  const create = async (replaces) => {
    try {
      const { data } = await api.post("/app-requests/keys", {
        name: name || (replaces ? `${replaces.name} (new)` : "Customer app"),
        scopes: readOnly ? ["read"] : ["read", "write"],
        ...(replaces ? { replaces: replaces._id } : {}),
      });
      setShown(data);
      setName("");
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const doRevoke = async () => {
    await api
      .post(`/app-requests/keys/${revoke._id}/revoke`)
      .catch((e) => toast(errMsg(e), "error"));
    setRevoke(null);
    load();
  };
  if (!d) return <Spinner />;
  return (
    <div className="card">
      <p className="muted small" style={{ marginTop: 0 }}>
        This is the <strong>{d.env === "test" ? "TEST" : "LIVE"}</strong>{" "}
        server: keys made here start with <code>oxk_{d.env}_</code> and work
        only here. A key is shown once — OrdexaGo keeps only a fingerprint of
        it. Switching a key off stops it at once.
      </p>
      <div
        style={{
          display: "flex",
          gap: 8,
          flexWrap: "wrap",
          alignItems: "end",
          marginBottom: 12,
        }}
      >
        <Field label="Name">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Customer app (India)"
          />
        </Field>
        <label className="small">
          <input
            type="checkbox"
            checked={readOnly}
            onChange={(e) => setReadOnly(e.target.checked)}
          />{" "}
          Read only
        </label>
        <button className="btn btn-primary" onClick={() => create(null)}>
          Create key
        </button>
      </div>
      <table className="table">
        <thead>
          <tr>
            <th>Name</th>
            <th>Key starts</th>
            <th>Access</th>
            <th>Last used</th>
            <th>State</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {d.keys
            .filter((k) => showOff || k.active)
            .map((k) => (
              <tr key={k._id} style={{ opacity: k.active ? 1 : 0.5 }}>
                <td>
                  {k.name}
                  <div className="muted small">
                    by {k.createdByName || "system"} · {when(k.createdAt)}
                  </div>
                </td>
                <td>
                  <code>{k.prefix}…</code>
                </td>
                <td>{k.scopes.join(" + ")}</td>
                <td className="small">{when(k.lastUsedAt)}</td>
                <td>
                  {k.active ? (
                    <span className="pill pill-green">On</span>
                  ) : (
                    <span className="small">Off {when(k.revokedAt)}</span>
                  )}
                </td>
                <td style={{ whiteSpace: "nowrap" }}>
                  {k.active && (
                    <>
                      <button
                        className="link-btn small"
                        onClick={() => create(k)}
                      >
                        Replace
                      </button>
                      {" · "}
                      <button
                        className="link-btn small"
                        onClick={() => setRevoke(k)}
                      >
                        Switch off
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
        </tbody>
      </table>
      {!d.keys.some((k) => k.active) && !showOff && (
        <p className="muted">No key is switched on.</p>
      )}
      {d.keys.some((k) => !k.active) && (
        <button className="link-btn small" onClick={() => setShowOff(!showOff)}>
          {showOff
            ? "Hide switched-off keys"
            : `Show ${d.keys.filter((k) => !k.active).length} switched-off keys`}
        </button>
      )}
      <Modal
        open={!!shown}
        title="Copy this key now"
        onClose={() => setShown(null)}
        footer={
          <button className="btn btn-primary" onClick={() => setShown(null)}>
            I've copied it
          </button>
        }
      >
        {shown && (
          <>
            <p className="small">
              It won't be shown again. Paste it straight into the app side's
              secret settings — not into chat, email or a document.
            </p>
            <div style={{ display: "flex", gap: 8 }}>
              <input
                readOnly
                value={shown.key}
                style={{ fontFamily: "monospace", flex: 1 }}
                onFocus={(e) => e.target.select()}
              />
              <button
                className="btn"
                onClick={() =>
                  navigator.clipboard
                    .writeText(shown.key)
                    .then(() => toast("Copied"))
                }
              >
                Copy
              </button>
            </div>
          </>
        )}
      </Modal>
      <Confirm
        open={!!revoke}
        title={`Switch off "${revoke?.name}"?`}
        text="Every request with this key fails from now on. This can't be undone — make a new key instead."
        confirmLabel="Switch off"
        onConfirm={doRevoke}
        onCancel={() => setRevoke(null)}
      />
    </div>
  );
}

function Webhooks() {
  const [d, setD] = useState(null);
  const [showOff, setShowOff] = useState(false);
  const load = () =>
    api
      .get("/app-requests/webhooks")
      .then((r) => setD(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  const toggle = async (h) => {
    await api
      .post(
        `/app-requests/webhooks/${h._id}/${h.active ? "disable" : "enable"}`,
      )
      .catch((e) => toast(errMsg(e), "error"));
    load();
  };
  if (!d) return <Spinner />;
  return (
    <div className="card">
      <p className="muted small" style={{ marginTop: 0 }}>
        The app registers its webhook URLs through the API. Each event is signed
        (HMAC-SHA256) and retried for 24 hours if the app doesn't answer.
      </p>
      {!d.hooks.filter((h) => showOff || h.active).length ? (
        <p className="muted">
          {d.hooks.length
            ? "No webhook is switched on."
            : "No webhooks registered."}
        </p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th>URL</th>
              <th>Events</th>
              <th>Last OK</th>
              <th>State</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {d.hooks
              .filter((h) => showOff || h.active)
              .map((h) => (
                <tr key={h._id}>
                  <td className="small" style={{ wordBreak: "break-all" }}>
                    {h.url}
                  </td>
                  <td className="small">{h.events.join(", ")}</td>
                  <td className="small">
                    {when(h.lastOkAt)}
                    {h.lastError && (
                      <div style={{ color: "#b91c1c" }}>{h.lastError}</div>
                    )}
                  </td>
                  <td>
                    {h.active ? (
                      <span className="pill pill-green">On</span>
                    ) : (
                      "Off"
                    )}
                  </td>
                  <td>
                    <button
                      className="link-btn small"
                      onClick={() => toggle(h)}
                    >
                      {h.active ? "Switch off" : "Switch on"}
                    </button>
                  </td>
                </tr>
              ))}
          </tbody>
        </table>
      )}
      {d.hooks.some((h) => !h.active) && (
        <button className="link-btn small" onClick={() => setShowOff(!showOff)}>
          {showOff
            ? "Hide switched-off webhooks"
            : `Show ${d.hooks.filter((h) => !h.active).length} switched-off webhooks`}
        </button>
      )}
      <h4 className="section-title">Recent deliveries</h4>
      <table className="table compact">
        <tbody>
          {d.recent.slice(0, 40).map((x) => (
            <tr key={x._id}>
              <td className="small">{when(x.at)}</td>
              <td className="small">{x.event}</td>
              <td className="small">
                {x.state === "ok"
                  ? "delivered"
                  : x.state === "pending"
                    ? `retrying (${x.attempts})`
                    : `failed: ${x.lastError}`}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// Per-reason settings (R1 engine, screens in R3): window, types, refund methods, shipping, restocking fee, bonus,
// help text for the customer, internal note. Blank window = the general window. Auto-approve stays off.
function ReasonPolicies({ admin, policy, onSaved }) {
  const reasons = policy.returns.reasons || [];
  const init = () => Object.fromEntries(reasons.map((r) => [r.code, { code: r.code, active: true, helpText: "", internalNote: "", windowDays: null, types: [], refundMethods: [], refundShipping: false, fee: { kind: "none", value: 0, tiers: [] }, storeCreditBonusPct: 0, ...((policy.returns.reasonPolicies || []).find((x) => x.code === r.code) || {}) }]));
  const [rows, setRows] = useState(init);
  const [busy, setBusy] = useState(false);
  const upd = (code, patch) => setRows({ ...rows, [code]: { ...rows[code], ...patch } });
  const tog = (code, k, v) => {
    const cur = rows[code][k] || [];
    upd(code, { [k]: cur.includes(v) ? cur.filter((x) => x !== v) : [...cur, v] });
  };
  const save = async () => {
    setBusy(true);
    try {
      const list = Object.values(rows).map((r, i) => ({
        code: r.code,
        active: r.active !== false,
        helpText: r.helpText || "",
        internalNote: r.internalNote || "",
        windowDays: r.windowDays === "" || r.windowDays == null ? null : Number(r.windowDays),
        ...(r.types?.length ? { types: r.types } : {}), // none ticked = all allowed
        ...(r.refundMethods?.length ? { refundMethods: r.refundMethods } : {}),
        refundShipping: !!r.refundShipping,
        fee: { kind: r.fee?.kind || "none", value: Number(r.fee?.value) || 0, tiers: r.fee?.tiers || [] },
        storeCreditBonusPct: Number(r.storeCreditBonusPct) || 0,
        autoApprove: false,
        sort: i,
      }));
      await api.put("/app-requests/policy", { returns: { reasonPolicies: list } });
      toast("Reason settings saved");
      onSaved();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <h4 className="section-title" style={{ marginTop: 0 }}>
        Settings per reason
      </h4>
      <p className="muted small">Blank window = the general window above. No type / refund method ticked = all allowed. Auto-approve is off until the owner approves it.</p>
      {reasons.map((r) => {
        const x = rows[r.code];
        return (
          <div key={r.code} className="card" style={{ marginBottom: 8 }}>
            <label className="check">
              <input type="checkbox" disabled={!admin} checked={x.active !== false} onChange={(e) => upd(r.code, { active: e.target.checked })} /> <strong>{r.label}</strong> <span className="muted small">({r.code})</span>
            </label>
            <div className="row-2">
              <Field label="Window (days after delivery)">
                <input type="number" min="0" disabled={!admin} aria-label={`Window for ${r.label}`} value={x.windowDays ?? ""} placeholder={String(policy.returns.windowDays)} onChange={(e) => upd(r.code, { windowDays: e.target.value })} />
              </Field>
              <Field label="Store-credit bonus (%)">
                <input type="number" min="0" max="100" disabled={!admin} value={x.storeCreditBonusPct || 0} onChange={(e) => upd(r.code, { storeCreditBonusPct: e.target.value })} />
              </Field>
            </div>
            <div className="small" style={{ display: "flex", gap: 12, flexWrap: "wrap", margin: "4px 0" }}>
              <span>Types:</span>
              {["return", "replacement", "exchange"].map((t) => (
                <label key={t} className="check">
                  <input type="checkbox" disabled={!admin} checked={(x.types || []).includes(t)} onChange={() => tog(r.code, "types", t)} /> {t}
                </label>
              ))}
              <span>Refund by:</span>
              {[
                ["store_credit", "store credit"],
                ["bank", "bank"],
              ].map(([t, l]) => (
                <label key={t} className="check">
                  <input type="checkbox" disabled={!admin} checked={(x.refundMethods || []).includes(t)} onChange={() => tog(r.code, "refundMethods", t)} /> {l}
                </label>
              ))}
              <label className="check">
                <input type="checkbox" disabled={!admin} checked={!!x.refundShipping} onChange={(e) => upd(r.code, { refundShipping: e.target.checked })} /> refund shipping (whole order only)
              </label>
            </div>
            <div className="row-2">
              <Field label="Restocking fee">
                <div style={{ display: "flex", gap: 6 }}>
                  <select disabled={!admin} value={x.fee?.kind || "none"} onChange={(e) => upd(r.code, { fee: { ...(x.fee || {}), kind: e.target.value } })} style={{ width: "auto" }}>
                    <option value="none">None</option>
                    <option value="percent">Percent</option>
                    <option value="fixed">Fixed ₹</option>
                  </select>
                  {x.fee?.kind && x.fee.kind !== "none" && <input type="number" min="0" disabled={!admin} aria-label={`Fee for ${r.label}`} value={x.fee.value || 0} onChange={(e) => upd(r.code, { fee: { ...x.fee, value: e.target.value } })} />}
                </div>
              </Field>
              <Field label="Help text for the customer">
                <input disabled={!admin} value={x.helpText || ""} onChange={(e) => upd(r.code, { helpText: e.target.value })} />
              </Field>
            </div>
            <Field label="Internal note (staff only)">
              <input disabled={!admin} value={x.internalNote || ""} onChange={(e) => upd(r.code, { internalNote: e.target.value })} />
            </Field>
          </div>
        );
      })}
      {admin && (
        <button className="btn btn-primary" disabled={busy} onClick={save}>
          Save reason settings
        </button>
      )}
    </div>
  );
}

// Product rules: the most specific match wins (SKU → tag / sale → collection → default).
function ProductRules({ admin, policy, onSaved }) {
  const [rows, setRows] = useState(() => (policy.returns.rules || []).map((r) => ({ ...r, values: (r.match?.values || []).join(", "), kind: r.match?.kind || "tag", reasonsText: (r.reasons || []).join(", ") })));
  const [busy, setBusy] = useState(false);
  const upd = (i, patch) => setRows(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const save = async () => {
    setBusy(true);
    try {
      const rules = rows.map((r, i) => ({
        name: String(r.name || "").trim(),
        active: r.active !== false,
        match: { kind: r.kind, values: r.kind === "default" ? [] : String(r.values || "").split(",").map((x) => x.trim()).filter(Boolean) },
        action: r.action || "normal",
        reasons: String(r.reasonsText || "").split(",").map((x) => x.trim()).filter(Boolean),
        windowDays: r.windowDays === "" || r.windowDays == null ? null : Number(r.windowDays),
        message: r.message || "",
        sort: i,
      }));
      await api.put("/app-requests/policy", { returns: { rules } });
      toast("Product rules saved");
      onSaved();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <h4 className="section-title" style={{ marginTop: 0 }}>
        Product rules
      </h4>
      <p className="muted small">
        When several rules match a product, the most specific wins: SKU, then tag or sale, then collection, then default. With no rules saved, the sale and custom-made tags above apply. Collection rules work once order lines carry their collections (R5); use tags or SKUs until then. A rule can be switched off; it isn't deleted.
      </p>
      {rows.map((r, i) => (
        <div key={i} className="card" style={{ marginBottom: 8 }}>
          <div className="row-2">
            <Field label="Rule name" required>
              <input disabled={!admin} aria-label={`Rule ${i + 1} name`} value={r.name || ""} onChange={(e) => upd(i, { name: e.target.value })} />
            </Field>
            <Field label="Action">
              <select disabled={!admin} value={r.action || "normal"} onChange={(e) => upd(i, { action: e.target.value })}>
                <option value="normal">Normal (as the reasons allow)</option>
                <option value="replacement_only">Replacement only (damage / defect / wrong item)</option>
                <option value="exclude">Can't be returned</option>
              </select>
            </Field>
          </div>
          <div className="row-2">
            <Field label="Matches">
              <select disabled={!admin} value={r.kind} onChange={(e) => upd(i, { kind: e.target.value })}>
                <option value="sku">SKU</option>
                <option value="tag">Product tag</option>
                <option value="sale">On sale (discounted, or these tags)</option>
                <option value="collection">Collection</option>
                <option value="default">Every other product</option>
              </select>
            </Field>
            {r.kind !== "default" && (
              <Field label="Values (comma-separated)">
                <input disabled={!admin} aria-label={`Rule ${i + 1} values`} value={r.values || ""} onChange={(e) => upd(i, { values: e.target.value })} />
              </Field>
            )}
          </div>
          <div className="row-2">
            <Field label="Only these reasons (codes, optional)">
              <input disabled={!admin} value={r.reasonsText || ""} onChange={(e) => upd(i, { reasonsText: e.target.value })} />
            </Field>
            <Field label="Window (days, optional)">
              <input type="number" min="0" disabled={!admin} value={r.windowDays ?? ""} onChange={(e) => upd(i, { windowDays: e.target.value })} />
            </Field>
          </div>
          <Field label="Message to the customer">
            <input disabled={!admin} value={r.message || ""} onChange={(e) => upd(i, { message: e.target.value })} />
          </Field>
          <label className="check small">
            <input type="checkbox" disabled={!admin} checked={r.active !== false} onChange={(e) => upd(i, { active: e.target.checked })} /> On
          </label>
          {!r._saved && r.isNew && admin && (
            <button className="link-btn small" style={{ marginLeft: 12 }} onClick={() => setRows(rows.filter((_, j) => j !== i))}>
              Remove (not saved yet)
            </button>
          )}
        </div>
      ))}
      {admin && (
        <div style={{ display: "flex", gap: 8 }}>
          <button className="btn" onClick={() => setRows([...rows, { isNew: true, name: "", kind: "tag", values: "", action: "replacement_only", active: true }])}>
            Add rule
          </button>
          <button className="btn btn-primary" disabled={busy || rows.some((r) => !String(r.name || "").trim() || (!["default", "sale"].includes(r.kind) && !String(r.values || "").trim()))} onClick={save}>
            Save product rules
          </button>
        </div>
      )}
    </div>
  );
}

// R7: returns analytics — read-only figures for a period (by the date the request was made).
const TYPE_LABEL = { return: "Refund", replacement: "Replacement", exchange: "Exchange", refund_only: "Refund only" };
const METHOD_LABEL = { store_credit: "Store credit", bank: "Bank / original payment", none: "No refund", "—": "Not set" };
function Bars({ rows, total, label = (r) => r.label || r.key, value = (r) => r.count, fmt = (v) => v }) {
  const max = Math.max(1, ...rows.map(value));
  return (
    <div className="ra-bars">
      {rows.map((r) => (
        <div key={r.key} className="ra-bar">
          <span className="ra-bar-l">{label(r)}</span>
          <span className="ra-bar-t"><span style={{ width: `${(value(r) / max) * 100}%` }} /></span>
          <span className="ra-bar-v">{fmt(value(r))}{total ? <span className="muted"> · {Math.round((value(r) / total) * 100)}%</span> : null}</span>
        </div>
      ))}
      {!rows.length && <p className="muted small">Nothing in this period.</p>}
    </div>
  );
}
function ReturnsAnalytics() {
  const ymd = (d) => d.toISOString().slice(0, 10);
  const [range, setRange] = useState(() => {
    const t = new Date();
    return { from: ymd(new Date(t.getFullYear(), t.getMonth() - 5, 1)), to: ymd(t) };
  });
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    setD(null);
    setErr("");
    api
      .get("/app-requests/analytics", { params: { from: `${range.from}T00:00:00+05:30`, to: `${range.to}T23:59:59+05:30` } })
      .then((r) => setD(r.data))
      .catch((e) => setErr(errMsg(e)));
  }, [range.from, range.to]);
  const preset = (months) => {
    const t = new Date();
    setRange({ from: ymd(new Date(t.getFullYear(), t.getMonth() - months + 1, 1)), to: ymd(t) });
  };
  const days = (n) => (n == null ? "—" : `${n} day${n === 1 ? "" : "s"}`);
  return (
    <div>
      <div className="card" style={{ display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap", marginBottom: 12 }}>
        <Field label="From"><input type="date" value={range.from} onChange={(e) => setRange({ ...range, from: e.target.value })} /></Field>
        <Field label="To"><input type="date" value={range.to} onChange={(e) => setRange({ ...range, to: e.target.value })} /></Field>
        {[[1, "This month"], [3, "3 months"], [6, "6 months"], [12, "12 months"]].map(([m, l]) => (
          <button key={m} className="btn btn-sm" onClick={() => preset(m)}>{l}</button>
        ))}
      </div>
      {err && <p className="alert alert-warn">{err}</p>}
      {!d && !err && <Spinner />}
      {d && (
        <>
          <div className="ra-kpis">
            <div className="card"><div className="muted small">Customer returns</div><b>{d.total}</b></div>
            <div className="card"><div className="muted small">Orders delivered</div><b>{d.delivered}</b></div>
            <div className="card"><div className="muted small">Return rate</div><b>{d.returnRate == null ? "—" : `${d.returnRate}%`}</b></div>
            <div className="card"><div className="muted small">RTO (not counted above)</div><b>{d.rto}</b></div>
            <div className="card"><div className="muted small">Refunds issued</div><b>{money(d.refunds.issued)}</b><div className="muted small">{d.refunds.issuedCount} returns</div></div>
            <div className="card"><div className="muted small">Refunds to issue</div><b>{money(d.refunds.toIssue)}</b><div className="muted small">{d.refunds.toIssueCount} returns</div></div>
          </div>

          <div className="card" style={{ marginBottom: 12 }}>
            <h4 className="section-title" style={{ marginTop: 0 }}>By month</h4>
            <table className="table">
              <thead><tr><th>Month</th><th className="num">Customer returns</th><th className="num">Units</th><th className="num">Delivered orders</th><th className="num">Return rate</th><th className="num">RTO</th></tr></thead>
              <tbody>
                {d.months.map((m) => (
                  <tr key={m.month}>
                    <td>{new Date(`${m.month}-01T00:00:00`).toLocaleDateString("en-IN", { month: "short", year: "numeric" })}</td>
                    <td className="num">{m.returns}</td>
                    <td className="num">{m.units}</td>
                    <td className="num">{m.delivered}</td>
                    <td className="num">{m.rate == null ? "—" : `${m.rate}%`}</td>
                    <td className="num">{m.rto}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted small">Return rate = requests made that month ÷ Shopify orders delivered that month (a rough guide: a return can be for an order delivered the month before). Converted returns count once.</p>
          </div>

          <div className="ra-grid">
            <div className="card"><h4 className="section-title" style={{ marginTop: 0 }}>Reasons</h4><Bars rows={d.byReason} total={d.total} /></div>
            <div className="card"><h4 className="section-title" style={{ marginTop: 0 }}>Where they are now</h4><Bars rows={d.byStage} total={d.total} /></div>
            <div className="card"><h4 className="section-title" style={{ marginTop: 0 }}>What customers asked for</h4><Bars rows={d.byType} total={d.total} label={(r) => TYPE_LABEL[r.key] || r.key} /></div>
            <div className="card"><h4 className="section-title" style={{ marginTop: 0 }}>Where requests came from</h4><Bars rows={d.bySource} total={d.total} label={(r) => SOURCE[r.key] || r.key} /></div>
            <div className="card">
              <h4 className="section-title" style={{ marginTop: 0 }}>Refunds issued by method</h4>
              <Bars rows={d.refunds.byMethod} value={(r) => r.amount} label={(r) => METHOD_LABEL[r.key] || r.key} fmt={money} />
              <p className="muted small">Store-credit bonus given: {money(d.refunds.bonus)} · Bank deductions kept: {money(d.refunds.bankDeduction)}</p>
            </div>
            <div className="card">
              <h4 className="section-title" style={{ marginTop: 0 }}>Quality check and speed</h4>
              <p className="small">{d.qc.checked} returns checked: <b>{d.qc.good}</b> good · <b>{d.qc.damaged}</b> damaged · <b>{d.qc.missing}</b> missing units</p>
              <p className="small">Average from request to: decision <b>{days(d.avgDays.decided)}</b> · received <b>{days(d.avgDays.received)}</b> · refund issued <b>{days(d.avgDays.refunded)}</b></p>
            </div>
          </div>

          <div className="card" style={{ marginTop: 12 }}>
            <h4 className="section-title" style={{ marginTop: 0 }}>Top 10 products returned</h4>
            <table className="table">
              <thead><tr><th>Product</th><th>SKU</th><th className="num">Units returned</th><th className="num">Requests</th><th className="num">Value</th><th className="num">Units delivered</th><th className="num">Return rate</th></tr></thead>
              <tbody>
                {d.topSkus.map((x) => (
                  <tr key={`${x.sku}-${x.title}`}>
                    <td>{x.title || "—"}</td><td>{x.sku || "—"}</td><td className="num">{x.units}</td><td className="num">{x.returns}</td><td className="num">{money(x.value)}</td><td className="num">{x.delivered}</td><td className="num">{x.rate == null ? "—" : `${x.rate}%`}</td>
                  </tr>
                ))}
                {!d.topSkus.length && <tr><td colSpan={7} className="muted">No returns in this period.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

// Owner (22 Dec): the scan closes a return like today — stock back and credit note at once — or leaves it for the QC.
function ScanCloses({ admin }) {
  const [on, setOn] = useState(null);
  useEffect(() => {
    api.get("/app-requests/policy").then((r) => setOn(r.data.returns?.scanCloses !== false));
  }, []);
  if (on === null) return null;
  const save = async (v) => {
    try {
      await api.put("/app-requests/policy", { returns: { scanCloses: v } });
      setOn(v);
      toast("Saved");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <h4 className="section-title" style={{ marginTop: 0 }}>Closing a return</h4>
      <label className="small" style={{ display: "block", marginBottom: 6 }}>
        <input type="radio" name="scanCloses" disabled={!admin} checked={on} onChange={() => save(true)} /> <b>Scan closes the return</b> (like today): scanning the parcel in Store → Returns puts every unit back in stock and makes the credit note at once.
      </label>
      <label className="small" style={{ display: "block" }}>
        <input type="radio" name="scanCloses" disabled={!admin} checked={!on} onChange={() => save(false)} /> <b>Quality check first:</b> the scan only receives the parcel; staff check each unit (good / damaged / missing) and the QC puts stock back and makes the credit note.
      </label>
    </div>
  );
}

// R6: the website return portal — customers request returns from the store's website with a one-time code.
function WebsitePortal({ admin }) {
  const [f, setF] = useState(null);
  const [tries, setTries] = useState([]);
  const load = () => {
    api.get("/app-requests/policy").then((r) => setF({ enabled: false, waTemplate: "", waLanguage: "en", emailCodes: true, title: "", slug: "", logoUrl: "", color: "", siteUrl: "", ...(r.data.portal || {}) }));
    api.get("/app-requests/portal/attempts").then((r) => setTries(r.data)).catch(() => {});
  };
  useEffect(() => {
    load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!f) return null;
  const save = async () => {
    try {
      await api.put("/app-requests/policy", { portal: { enabled: !!f.enabled, waTemplate: f.waTemplate || "", waLanguage: f.waLanguage || "en", emailCodes: !!f.emailCodes, title: f.title || "", logoUrl: f.logoUrl || "", color: f.color || "", siteUrl: f.siteUrl || "" } });
      toast("Saved");
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const link = f.slug ? `${window.location.origin}/r/${f.slug}` : "";
  return (
    <div className="card" style={{ marginBottom: 16 }}>
      <h4 className="section-title" style={{ marginTop: 0 }}>Website return portal</h4>
      <p className="muted small" style={{ marginTop: 0 }}>
        Customers open the link from your website, enter the order number and the phone or email on the order, get a one-time code, and request a return,
        replacement or exchange with photos. The same rules as the app apply, and requests land in Return requests (source: website). It only takes requests
        while the "New returns process" switch is on.
      </p>
      <label className="small" style={{ display: "block", marginBottom: 8 }}>
        <input type="checkbox" disabled={!admin} checked={!!f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} /> Portal on
      </label>
      {link && (
        <p className="small">
          Link for your website menu / footer: <a href={link} target="_blank" rel="noreferrer"><code>{link}</code></a>
        </p>
      )}
      <div className="row-2">
        <Field label="Heading (optional)" hint="Shown at the top; your company name if empty">
          <input disabled={!admin} value={f.title} maxLength={80} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="WoodenTwist" />
        </Field>
        <Field label="Logo (https link)" hint="Shown at the top of the portal">
          <input disabled={!admin} value={f.logoUrl} onChange={(e) => setF({ ...f, logoUrl: e.target.value })} placeholder="https://woodentwist.com/cdn/shop/files/…logo.png" />
        </Field>
        <Field label="Colour" hint="Buttons and headings; empty = deep brown like the website">
          <input disabled={!admin} value={f.color} maxLength={7} onChange={(e) => setF({ ...f, color: e.target.value })} placeholder="#3a2c2f" />
        </Field>
        <Field label="Website link" hint="For the logo and “Back to shop”">
          <input disabled={!admin} value={f.siteUrl} onChange={(e) => setF({ ...f, siteUrl: e.target.value })} placeholder="https://woodentwist.com" />
        </Field>
        <Field label="WhatsApp code template" hint="An approved Authentication template whose body is the code ({{1}}). Empty = codes go by email.">
          <input disabled={!admin} value={f.waTemplate} maxLength={200} onChange={(e) => setF({ ...f, waTemplate: e.target.value })} placeholder="login_code" />
        </Field>
        <Field label="Template language">
          <input disabled={!admin} value={f.waLanguage} maxLength={5} onChange={(e) => setF({ ...f, waLanguage: e.target.value })} placeholder="en" />
        </Field>
      </div>
      <label className="small" style={{ display: "block", marginBottom: 10 }}>
        <input type="checkbox" disabled={!admin} checked={!!f.emailCodes} onChange={(e) => setF({ ...f, emailCodes: e.target.checked })} /> Send codes by email (when WhatsApp isn't set, or the customer typed their email)
      </label>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {admin && <button className="btn btn-primary" onClick={save}>Save Portal</button>}
        {admin && (
          <button
            className="btn"
            onClick={async () => {
              try {
                const r = await api.post("/app-requests/portal/wa-template");
                toast(r.data.status === "SANDBOX" ? "Test copy: template not sent to WhatsApp" : r.data.status === "EXISTS" ? `Using the existing template ${r.data.name}` : `Template ${r.data.name} sent to WhatsApp for approval (${r.data.status})`);
                load();
              } catch (e) {
                toast(errMsg(e), "error");
              }
            }}
          >
            Create WhatsApp Code Template
          </button>
        )}
      </div>
      <p className="muted small">Makes an Authentication template on your WhatsApp ("123456 is your verification code…" with a Copy code button, valid 10 minutes) and sets it here. WhatsApp usually approves these within minutes; until then codes go by email.</p>
      <h5 style={{ margin: "16px 0 6px" }}>Latest code requests</h5>
      {!tries.length ? (
        <p className="muted small">None yet.</p>
      ) : (
        <table className="table">
          <thead><tr><th>When</th><th>Order</th><th>Code sent by</th><th>Signed in</th><th>Why / notes</th></tr></thead>
          <tbody>
            {tries.map((t, i) => (
              <tr key={i}>
                <td>{new Date(t.at).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}</td>
                <td>{t.matched ? t.order : <span className="muted">no match{t.typed ? ` (${t.typed})` : ""}</span>}</td>
                <td>{t.via === "whatsapp" ? "WhatsApp" : t.via === "email" ? "Email" : t.matched ? <b style={{ color: "#b42318" }}>Not sent</b> : "—"}</td>
                <td>{t.signedIn ? "Yes" : "No"}</td>
                <td className="small">{t.note || ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

function Policy({ admin }) {
  const [p, setP] = useState(null);
  const [ver, setVer] = useState(0);
  const reload = () => api.get("/app-requests/policy").then((r) => (setP(r.data), setVer((v) => v + 1)));
  useEffect(() => {
    reload();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  if (!p) return <Spinner />;
  const set = (sec, k, v) => setP({ ...p, [sec]: { ...p[sec], [k]: v } });
  const num = (sec, k) => ({
    type: "number",
    value: p[sec][k],
    disabled: !admin,
    onChange: (e) => set(sec, k, Number(e.target.value)),
  });
  const chk = (sec, k) => ({
    type: "checkbox",
    checked: !!p[sec][k],
    disabled: !admin,
    onChange: (e) => set(sec, k, e.target.checked),
  });
  const tags = (sec, k) => ({
    value: (p[sec][k] || []).join(", "),
    disabled: !admin,
    onChange: (e) =>
      set(
        sec,
        k,
        e.target.value
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
  });
  const save = async () => {
    try {
      const { returns, cancel, uploads, reviews, delivery } = p;
      await api.put("/app-requests/policy", {
        returns: {
          windowDays: returns.windowDays,
          saleNoReturn: returns.saleNoReturn,
          saleTags: returns.saleTags,
          nonReturnableTags: returns.nonReturnableTags,
          reasons: returns.reasons,
          videoRequired: returns.videoRequired,
          videoAllowed: returns.videoAllowed,
          photoRequired: returns.photoRequired,
          minPhotos: Number(returns.minPhotos) || 1,
          photosAllowed: returns.photosAllowed,
          bankDeductionPct: returns.bankDeductionPct,
          replacementPosting: returns.replacementPosting || "challan",
          policyText: returns.policyText,
        },
        cancel,
        uploads,
        reviews,
        delivery,
      });
      toast("Saved — the app uses it straight away");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  return (
    <div className="card">
      {!admin && <p className="muted small">Only admins can change these.</p>}
      <h4 className="section-title" style={{ marginTop: 0 }}>
        Returns, replacements, exchanges
      </h4>
      <div className="row-2">
        <Field label="Request within (days after delivery)" hint="0 = no limit">
          <input {...num("returns", "windowDays")} />
        </Field>
        <Field
          label="Bank refund deduction %"
          hint="Bank refunds are a staff exception; store credit is the default"
        >
          <input {...num("returns", "bankDeductionPct")} />
        </Field>
      </div>
      <Field
        label="Replacement parcels are booked as"
        hint="A free replacement is never invoiced. The accountant decides how it is booked."
      >
        <select
          disabled={!admin}
          value={p.returns.replacementPosting || "challan"}
          onChange={(e) =>
            setP({ ...p, returns: { ...p.returns, replacementPosting: e.target.value } })
          }
        >
          <option value="challan">Zero-value delivery challan</option>
          <option value="none">Nothing (no document)</option>
        </select>
      </Field>
      <label className="small" style={{ display: "block" }}>
        <input {...chk("returns", "saleNoReturn")} /> Sale / discounted
        products: no change-of-mind return (replacement for damage / defect
        only)
      </label>
      <label className="small" style={{ display: "block" }}>
        <input {...chk("returns", "photoRequired")} /> Photos required — at
        least{" "}
        <input
          {...num("returns", "minPhotos")}
          min={1}
          max={6}
          style={{ width: 56, display: "inline-block" }}
        />{" "}
        on every request
      </label>
      <label className="small" style={{ display: "block" }}>
        <input {...chk("returns", "videoAllowed")} /> Accept videos (off: video
        uploads are refused)
      </label>
      {p.returns.videoAllowed && (
        <label className="small" style={{ display: "block" }}>
          <input {...chk("returns", "videoRequired")} /> Video required on every
          request
        </label>
      )}
      <div style={{ marginBottom: 8 }} />
      <div className="row-2">
        <Field
          label="Product tags that mean SALE"
          hint="Any discount on the line also counts"
        >
          <input {...tags("returns", "saleTags")} />
        </Field>
        <Field
          label="Product tags that mean custom-made / non-returnable"
          hint="Replacement for damage / defect only"
        >
          <input {...tags("returns", "nonReturnableTags")} />
        </Field>
      </div>
      <Field label="Reasons (code = label, one per line)">
        <textarea
          rows={5}
          disabled={!admin}
          value={p.returns.reasons
            .map((r) => `${r.code} = ${r.label}`)
            .join("\n")}
          onChange={(e) =>
            set(
              "returns",
              "reasons",
              e.target.value
                .split("\n")
                .map((l) => l.split("="))
                .filter((x) => x[0]?.trim())
                .map(([c, l]) => ({
                  code: c
                    .trim()
                    .toLowerCase()
                    .replace(/[^a-z0-9_]/g, "_"),
                  label: (l || c).trim(),
                })),
            )
          }
        />
      </Field>
      <Field label="Policy text shown in the app (optional)">
        <textarea
          rows={3}
          disabled={!admin}
          value={p.returns.policyText}
          onChange={(e) => set("returns", "policyText", e.target.value)}
        />
      </Field>
      <ReasonPolicies key={`rp${ver}`} admin={admin} policy={p} onSaved={reload} />
      <ProductRules key={`pr${ver}`} admin={admin} policy={p} onSaved={reload} />
      <h4 className="section-title">Cancelling</h4>
      <div className="row-2">
        <Field
          label="Can cancel within (minutes of ordering)"
          hint="0 = any time"
        >
          <input {...num("cancel", "windowMinutes")} />
        </Field>
        <div>
          <label className="small" style={{ display: "block" }}>
            <input {...chk("cancel", "beforeBookingOnly")} /> Only before a
            courier is booked
          </label>
          <label className="small" style={{ display: "block" }}>
            <input {...chk("cancel", "saleNoCancel")} /> No cancelling orders
            with sale / discounted products
          </label>
        </div>
      </div>
      <h4 className="section-title">Uploads, reviews, delivery estimate</h4>
      <div className="row-4">
        <Field label="Photo max MB (up to 20)">
          <input {...num("uploads", "imageMaxMb")} min={1} max={20} />
        </Field>
        <Field label="Video max MB (up to 300)">
          <input {...num("uploads", "videoMaxMb")} min={1} max={300} />
        </Field>
        <Field label="Files per request">
          <input {...num("uploads", "maxFilesPerRequest")} />
        </Field>
        <Field label="Photos per review">
          <input {...num("reviews", "maxPhotos")} />
        </Field>
        <Field label="Delivery days from">
          <input {...num("delivery", "minDays")} />
        </Field>
        <Field label="to">
          <input {...num("delivery", "maxDays")} />
        </Field>
      </div>
      <label className="small" style={{ display: "block", marginBottom: 10 }}>
        <input {...chk("reviews", "enabled")} /> Reviews on
      </label>
      {admin && (
        <button className="btn btn-primary" onClick={save}>
          Save rules
        </button>
      )}
    </div>
  );
}

export default function CustomerApp() {
  const { user } = useAuth();
  const admin = !!(user?.superadmin || user?.role === "admin");
  // A role may have only some parts of the Customer App (e.g. "Inwarding & QC"): show just those tabs.
  const P = user?.permissions || {};
  const has = (k) => admin || (P[k] && P[k] !== "none");
  const main = has("app_requests");
  const tabs = [
    ["requests", "Return requests", main],
    ["inward", "Inwarding & QC", has("app_requests.inward")],
    ["damaged", "Damaged stock", has("app_requests.damaged")],
    ["claims", "Claims", has("app_requests.claims")],
    ["cancels", "Cancellations", main || has("app_requests.refunds")],
    ["reviews", "Reviews", has("app_requests.reviews")],
    ["analytics", "Analytics", has("app_requests.analytics")],
    ["policy", "Rules", main],
    ...(admin
      ? [
          ["switches", "Switches", true],
          ["keys", "API keys", true],
          ["webhooks", "Webhooks", true],
        ]
      : []),
  ].filter((t) => t[2]);
  const [tab, setTab] = useState(() => tabs[0]?.[0] || "requests");
  return (
    <div className="page">
      <PageHeader
        title="Customer App"
        subtitle="Requests from the Wooden Twist app, and its connection to OrdexaGo"
      />
      <div
        style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 14 }}
      >
        {tabs.map(([k, l]) => (
          <button
            key={k}
            className={`btn btn-sm${tab === k ? " btn-primary" : ""}`}
            onClick={() => setTab(k)}
          >
            {l}
          </button>
        ))}
      </div>
      {tab === "requests" && <Requests />}
      {tab === "inward" && <Inwarding />}
      {tab === "damaged" && <DamagedStock />}
      {tab === "claims" && <Claims />}
      {tab === "cancels" && <Cancels />}
      {tab === "reviews" && <Reviews />}
      {tab === "analytics" && <ReturnsAnalytics />}
      {tab === "policy" && (
        <>
          <ScanCloses admin={admin} />
          <WebsitePortal admin={admin} />
          <Policy admin={admin} />
        </>
      )}
      {tab === "switches" && admin && <Switches />}
      {tab === "keys" && admin && <Keys />}
      {tab === "webhooks" && admin && <Webhooks />}
    </div>
  );
}
