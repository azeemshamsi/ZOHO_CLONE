import { useEffect, useState } from "react";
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

function Requests() {
  const [status, setStatus] = useState("requested");
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const [act, setAct] = useState(null); // { action, note, refundMethod, refundAmount, courier, awb }
  const load = () =>
    api
      .get("/app-requests/returns", { params: { status } })
      .then((r) => setList(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    setList(null);
    load();
  }, [status]); // eslint-disable-line react-hooks/exhaustive-deps
  const show = async (id) => {
    try {
      setOpen((await api.get(`/app-requests/returns/${id}`)).data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const doAct = async () => {
    try {
      const body = { note: act.note || "" };
      if (["approve", "closed"].includes(act.action) && act.refundMethod) {
        body.refundMethod = act.refundMethod;
        if (act.refundAmount !== "" && act.refundAmount != null)
          body.refundAmount = Number(act.refundAmount);
      }
      if (act.action === "pickup_booked")
        Object.assign(body, { courier: act.courier || "", awb: act.awb || "" });
      await api.post(`/app-requests/returns/${open._id}/${act.action}`, body);
      toast("Saved — the customer app is told");
      setAct(null);
      await show(open._id);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const refunded = async (undo = false) => {
    try {
      await api.post(`/app-requests/returns/${open._id}/refund-issued`, {
        undo,
        ref: act?.ref || "",
      });
      await show(open._id);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const gross = open
    ? open.items.reduce((a, i) => a + (i.unitPrice || 0) * i.quantity, 0)
    : 0;
  return (
    <div className="card">
      <div
        style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}
      >
        {[
          "requested",
          "approved",
          "pickup_booked",
          "picked_up",
          "closed",
          "rejected",
          "cancelled",
          "all",
        ].map((s) => (
          <button
            key={s}
            className={`btn btn-sm${status === s ? " btn-primary" : ""}`}
            onClick={() => setStatus(s)}
          >
            {STATUS[s] || "All"}
          </button>
        ))}
      </div>
      {!list ? (
        <Spinner />
      ) : !list.length ? (
        <p className="muted">Nothing here.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Request</th>
                <th>Order</th>
                <th>Type / reason</th>
                <th>Items</th>
                <th>Status</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.map((r) => (
                <tr key={r._id}>
                  <td>
                    <button
                      className="link-btn"
                      style={{ fontWeight: 600 }}
                      onClick={() => show(r._id)}
                    >
                      {r.number}
                    </button>
                    <div className="muted small">{when(r.createdAt)}</div>
                  </td>
                  <td>
                    {r.orderName}
                    <div className="muted small">{r.phoneNorm}</div>
                  </td>
                  <td>
                    {r.type}
                    <div className="muted small">
                      {r.reason.replace(/_/g, " ")}
                    </div>
                  </td>
                  <td className="small">
                    {r.items.map((i) => `${i.quantity} × ${i.sku}`).join(", ")}
                  </td>
                  <td>
                    <span className={`pill ${CLS[r.status] || ""}`}>
                      {STATUS[r.status]}
                    </span>
                    {r.decision?.refundMethod &&
                      r.decision.refundMethod !== "none" && (
                        <div className="small muted">
                          {r.decision.refundIssued
                            ? "refund issued"
                            : `refund to issue: ${money(r.decision.refundAmount)}`}
                        </div>
                      )}
                  </td>
                  <td>
                    <button
                      className="link-btn small"
                      onClick={() => show(r._id)}
                    >
                      Open
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Modal
        open={!!open}
        wide
        title={open ? `${open.number} · ${open.orderName}` : ""}
        onClose={() => (setOpen(null), setAct(null))}
      >
        {open && (
          <>
            <p>
              <span className={`pill ${CLS[open.status] || ""}`}>
                {STATUS[open.status]}
              </span>{" "}
              <strong>{open.type}</strong> — {open.reason.replace(/_/g, " ")}
              {open.exchangeFor && <> · wants: {open.exchangeFor}</>}
            </p>
            <p className="small">
              {open.orderInfo?.customer?.name} · {open.phoneNorm} · order{" "}
              {open.orderInfo?.paymentMode} {money(open.orderInfo?.total)} ·
              delivered {when(open.orderInfo?.deliveredAt)}
            </p>
            <div className="table-wrap">
              <table className="table compact">
                <tbody>
                  {open.items.map((i) => (
                    <tr key={i.lineId}>
                      <td>{i.title}</td>
                      <td>{i.sku}</td>
                      <td className="num">{i.quantity}</td>
                      <td className="num">{money(i.unitPrice * i.quantity)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {open.note && <p className="small">Customer: “{open.note}”</p>}
            <Media list={open.media} />
            {open.pickup?.awb && (
              <p className="small">
                Pickup: {open.pickup.courier} {open.pickup.awb}
              </p>
            )}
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
                {money(open.decision.refundAmount)} ·{" "}
                {open.decision.refundIssued ? (
                  <>
                    issued
                    {open.decision.refundRef
                      ? ` (${open.decision.refundRef})`
                      : ""}{" "}
                    <button
                      className="link-btn small"
                      onClick={() => refunded(true)}
                    >
                      undo
                    </button>
                  </>
                ) : open.decision.refundMethod !== "none" ? (
                  <button
                    className="link-btn small"
                    onClick={() => refunded(false)}
                  >
                    I've issued it in Shopify / Cashfree
                  </button>
                ) : null}
              </p>
            )}
            <div className="small muted" style={{ margin: "8px 0" }}>
              {open.history.map((h, i) => (
                <div key={i}>
                  {when(h.at)} · {STATUS[h.status] || h.status} · {h.by}
                  {h.note ? ` — ${h.note}` : ""}
                </div>
              ))}
            </div>
            {!act ? (
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                {open.status === "requested" && (
                  <>
                    <button
                      className="btn btn-primary"
                      onClick={() =>
                        setAct({
                          action: "approve",
                          refundMethod:
                            open.type === "return" ? "store_credit" : "",
                          refundAmount: "",
                        })
                      }
                    >
                      Approve…
                    </button>
                    <button
                      className="btn btn-danger"
                      onClick={() => setAct({ action: "reject", note: "" })}
                    >
                      Reject…
                    </button>
                  </>
                )}
                {open.status === "approved" && (
                  <button
                    className="btn"
                    onClick={() =>
                      setAct({ action: "pickup_booked", courier: "", awb: "" })
                    }
                  >
                    Pickup booked…
                  </button>
                )}
                {["approved", "pickup_booked"].includes(open.status) && (
                  <button
                    className="btn"
                    onClick={() => setAct({ action: "picked_up", note: "" })}
                  >
                    Picked up
                  </button>
                )}
                {["approved", "pickup_booked", "picked_up"].includes(
                  open.status,
                ) && (
                  <button
                    className="btn"
                    onClick={() =>
                      setAct({
                        action: "closed",
                        note: "",
                        refundMethod: open.decision?.refundMethod || "",
                      })
                    }
                  >
                    Close (received / replaced)…
                  </button>
                )}
              </div>
            ) : (
              <div className="card" style={{ marginTop: 8 }}>
                {["approve", "closed"].includes(act.action) && (
                  <div className="row-2">
                    <Field
                      label="Refund"
                      hint="Recorded only — issue it yourself in Shopify (store credit) or Cashfree"
                    >
                      <select
                        value={act.refundMethod}
                        onChange={(e) =>
                          setAct({ ...act, refundMethod: e.target.value })
                        }
                      >
                        <option value="">
                          No refund (replacement / exchange)
                        </option>
                        <option value="store_credit">
                          Store credit (wallet) — policy
                        </option>
                        <option value="bank">
                          Bank — exception, 5% deducted
                        </option>
                        <option value="none">None</option>
                      </select>
                    </Field>
                    {act.refundMethod && act.refundMethod !== "none" && (
                      <Field
                        label="Amount (₹)"
                        hint={`Blank = ${money(act.refundMethod === "bank" ? gross * 0.95 : gross)}`}
                      >
                        <input
                          type="number"
                          min="0"
                          value={act.refundAmount}
                          onChange={(e) =>
                            setAct({ ...act, refundAmount: e.target.value })
                          }
                        />
                      </Field>
                    )}
                  </div>
                )}
                {act.action === "pickup_booked" && (
                  <div className="row-2">
                    <Field label="Courier">
                      <input
                        value={act.courier}
                        onChange={(e) =>
                          setAct({ ...act, courier: e.target.value })
                        }
                      />
                    </Field>
                    <Field label="AWB">
                      <input
                        value={act.awb}
                        onChange={(e) =>
                          setAct({ ...act, awb: e.target.value })
                        }
                      />
                    </Field>
                  </div>
                )}
                <Field
                  label={
                    act.action === "reject"
                      ? "Why (the customer sees this)"
                      : "Note for the customer (optional)"
                  }
                >
                  <textarea
                    rows={2}
                    value={act.note || ""}
                    onChange={(e) => setAct({ ...act, note: e.target.value })}
                  />
                </Field>
                <div style={{ display: "flex", gap: 8 }}>
                  <button
                    className={`btn ${act.action === "reject" ? "btn-danger" : "btn-primary"}`}
                    disabled={act.action === "reject" && !act.note?.trim()}
                    onClick={doAct}
                  >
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

function Policy({ admin }) {
  const [p, setP] = useState(null);
  useEffect(() => {
    api.get("/app-requests/policy").then((r) => setP(r.data));
  }, []);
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
  const tabs = [
    ["requests", "Return requests"],
    ["cancels", "Cancellations"],
    ["reviews", "Reviews"],
    ["policy", "Rules"],
    ...(admin
      ? [
          ["keys", "API keys"],
          ["webhooks", "Webhooks"],
        ]
      : []),
  ];
  const [tab, setTab] = useState("requests");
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
      {tab === "cancels" && <Cancels />}
      {tab === "reviews" && <Reviews />}
      {tab === "policy" && <Policy admin={admin} />}
      {tab === "keys" && admin && <Keys />}
      {tab === "webhooks" && admin && <Webhooks />}
    </div>
  );
}
