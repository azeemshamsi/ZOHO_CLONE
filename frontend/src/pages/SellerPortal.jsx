import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { stateName } from "../lib/constants";
import { money, amount, date } from "../lib/format";
import {
  PageHeader,
  Spinner,
  Empty,
  Modal,
  Field,
  SearchBox,
  useDebounced,
  toast,
} from "../components/ui";
import Icon from "../components/Icon";
import SellerTickets from "../components/SellerTickets";
import SellerListings from "../components/SellerListings";

// A marketplace seller's own dashboard: their orders and labels, their Shopify stock, purchase orders and penalties.

const STATUS = {
  new: "New",
  packed: "Packed",
  ready_to_ship: "Ready to ship",
  shipped: "Shipped",
  delivered: "Delivered",
  rto: "RTO",
  return_created: "Return requested",
  returned: "Returned",
  cancelled: "Cancelled",
};
const STATUS_CLS = {
  new: "status-draft",
  packed: "status-sent",
  ready_to_ship: "status-sent",
  shipped: "status-open",
  delivered: "status-paid",
  rto: "status-overdue",
  return_created: "status-partially_paid",
  returned: "status-overdue",
  cancelled: "status-cancelled",
};
const TRACK = {
  pending: "Awaiting pickup",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  rto: "RTO",
  cancelled: "Cancelled by courier",
};

async function openLabel(id, box) {
  const w = window.open("", "_blank");
  try {
    const r = await api.get(`/seller-portal/orders/${id}/label`, {
      responseType: "blob",
      params: box ? { box } : {},
    });
    if (r.data.type === "application/json") {
      const j = JSON.parse(await r.data.text());
      if (j.url) {
        if (w) w.location = j.url;
        else window.open(j.url, "_blank");
        return;
      }
    }
    const u = URL.createObjectURL(r.data);
    if (w) w.location = u;
    else window.open(u, "_blank");
  } catch (e) {
    if (w) w.close();
    let m = errMsg(e);
    if (e?.response?.data instanceof Blob)
      m = JSON.parse(await e.response.data.text()).message || m;
    toast(m, "error");
  }
}

export default function SellerPortal() {
  const [me, setMe] = useState(null);
  const [tab, setTab] = useState(() =>
    new URLSearchParams(window.location.search).get("tab") === "support"
      ? "support"
      : "orders",
  );
  const loadMe = () =>
    api
      .get("/seller-portal/me")
      .then((r) => setMe(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    loadMe();
  }, []);
  if (!me) return <Spinner />;
  const s = me.seller;
  return (
    <>
      <PageHeader
        title={s.name}
        subtitle={`Seller dashboard · brands: ${s.brands.join(", ")}`}
      />
      <div
        className="seller-stats"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(170px, 1fr))",
          gap: 12,
          marginBottom: 16,
        }}
      >
        <Stat
          label="Open orders"
          value={me.counts.open}
          onClick={() => setTab("orders")}
        />
        <Stat
          label="To ship (not booked)"
          value={(me.counts.new || 0) + (me.counts.packed || 0)}
        />
        <Stat
          label="Deductions pending"
          value={money(me.penaltiesPending)}
          onClick={() => setTab("penalties")}
        />
        <Stat
          label="Support tickets open"
          value={me.tickets?.open || 0}
          sub={
            me.tickets?.unread
              ? `${me.tickets.unread} new repl${me.tickets.unread === 1 ? "y" : "ies"}`
              : ""
          }
          onClick={() => setTab("support")}
        />
      </div>
      <div className="tabs">
        {[
          ["orders", "Orders"],
          ["stock", "Stock"],
          ["listings", "Listings"],
          ["pos", "Purchase orders"],
          ["penalties", "Deductions"],
          ["profile", "Pickup address"],
          ["support", "Support"],
        ].map(([k, l]) => (
          <button
            key={k}
            className={`tab ${tab === k ? "active" : ""}`}
            onClick={() => setTab(k)}
          >
            {l}
            {k === "support" && me.tickets?.unread > 0 && (
              <span className="tab-count">{me.tickets.unread}</span>
            )}
          </button>
        ))}
      </div>
      {tab === "orders" && <Orders counts={me.counts} />}
      {tab === "stock" && <Stock />}
      {tab === "listings" && <SellerListings brands={s.brands} />}
      {tab === "pos" && <Pos />}
      {tab === "penalties" && <Penalties />}
      {tab === "support" && <SellerTickets onCount={loadMe} />}
      {tab === "profile" && (
        <div className="card">
          <dl className="details">
            <dt>Pickup address</dt>
            <dd>
              {s.pickup?.address
                ? [
                    s.pickup.name,
                    s.pickup.address,
                    s.pickup.city,
                    stateName(s.pickup.state),
                    s.pickup.pincode,
                  ]
                    .filter(Boolean)
                    .join(", ")
                : "Not set"}
            </dd>
            <dt>Pickup phone</dt>
            <dd>{s.pickup?.phone || s.phone || "—"}</dd>
            <dt>GSTIN</dt>
            <dd>{s.gstin || "—"}</dd>
            <dt>Transfer price</dt>
            <dd>
              The price agreed for each product; where a product has none,{" "}
              {s.rate}% (GST included)
            </dd>
          </dl>
          <p className="small muted">
            To change your pickup address or details, contact the marketplace.
          </p>
        </div>
      )}
    </>
  );
}

function Stat({ label, value, sub, onClick }) {
  return (
    <div
      className="card"
      style={{ padding: 14, cursor: onClick ? "pointer" : "default" }}
      onClick={onClick}
    >
      <div className="small muted">{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, marginTop: 4 }}>{value}</div>
      {sub && <div className="small muted">{sub}</div>}
    </div>
  );
}

function Orders({ counts }) {
  const [status, setStatus] = useState("open");
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 300);
  const [page, setPage] = useState(1);
  const [data, setData] = useState(null);
  useEffect(() => {
    let live = true;
    api
      .get("/seller-portal/orders", {
        params: { status, q: dq || undefined, page },
      })
      .then((r) => live && setData(r.data))
      .catch((e) => toast(errMsg(e), "error"));
    return () => {
      live = false;
    };
  }, [status, dq, page]);
  const pages = data ? Math.ceil(data.total / data.limit) : 1;
  return (
    <>
      <div
        style={{ display: "flex", gap: 8, flexWrap: "wrap", marginBottom: 12 }}
      >
        <select
          value={status}
          onChange={(e) => (setStatus(e.target.value), setPage(1))}
          style={{ width: "auto" }}
        >
          <option value="open">Open ({counts.open})</option>
          <option value="all">All ({counts.all})</option>
          {Object.entries(STATUS).map(([k, l]) => (
            <option key={k} value={k}>
              {l} ({counts[k] || 0})
            </option>
          ))}
        </select>
        <SearchBox
          value={q}
          onChange={(v) => (setQ(v), setPage(1))}
          placeholder="Order no, SKU, product, AWB, pincode"
        />
      </div>
      {!data ? (
        <Spinner />
      ) : !data.rows.length ? (
        <Empty title="No orders here" />
      ) : (
        <div className="card" style={{ padding: 0, overflowX: "auto" }}>
          <table className="table">
            <thead>
              <tr>
                <th>Order</th>
                <th>Your products</th>
                <th>Ship to</th>
                <th>Status</th>
                <th className="num">Transfer price</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.rows.map((o) => (
                <tr key={o._id}>
                  <td>
                    <div className="strong">{o.name}</div>
                    <div className="small muted">{date(o.orderDate)}</div>
                    <div className="small muted">
                      {o.paymentMode === "cod"
                        ? "COD"
                        : o.paymentMode === "partial"
                          ? "Part COD"
                          : "Prepaid"}
                    </div>
                  </td>
                  <td>
                    {o.lines.map((l, i) => (
                      <div
                        key={i}
                        style={{
                          display: "flex",
                          gap: 8,
                          alignItems: "center",
                          marginBottom: 4,
                        }}
                      >
                        {l.image && (
                          <img
                            src={l.image}
                            alt=""
                            width={34}
                            height={34}
                            style={{ objectFit: "cover", borderRadius: 4 }}
                          />
                        )}
                        <div className="small">
                          <div>
                            {l.quantity} × {l.title}
                            {l.variantTitle ? ` - ${l.variantTitle}` : ""}
                          </div>
                          <div className="muted">
                            {l.sku}
                            {l.transfer ? ` · ${money(l.transfer)} each` : ""}
                          </div>
                        </div>
                      </div>
                    ))}
                    {o.otherItems > 0 && (
                      <div className="small muted">
                        + {o.otherItems} item(s) from other sellers
                      </div>
                    )}
                  </td>
                  <td className="small">
                    {o.shipTo.name}
                    <div className="muted">
                      {[o.shipTo.city, o.shipTo.pincode]
                        .filter(Boolean)
                        .join(" ")}
                    </div>
                  </td>
                  <td className="small">
                    <span className={`status ${STATUS_CLS[o.status] || ""}`}>
                      {STATUS[o.status] || o.status}
                    </span>
                    {o.boxes?.length > 1 &&
                      o.boxes.map((b) => (
                        <div key={b.box} style={{ marginTop: 4 }}>
                          Box {b.box}/{b.of}: {b.courierName} ·{" "}
                          {b.trackingUrl ? (
                            <a href={b.trackingUrl} target="_blank" rel="noreferrer">
                              {b.awb}
                            </a>
                          ) : (
                            b.awb
                          )}
                          {b.trackStatus && <div className="muted">{TRACK[b.trackStatus] || b.trackStatus}</div>}
                        </div>
                      ))}
                    {o.shipment && !(o.boxes?.length > 1) && (
                      <div style={{ marginTop: 4 }}>
                        {o.shipment.courierName} ·{" "}
                        {o.shipment.trackingUrl ? (
                          <a
                            href={o.shipment.trackingUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {o.shipment.awb}
                          </a>
                        ) : (
                          o.shipment.awb
                        )}
                        {o.shipment.trackStatus && (
                          <div className="muted">
                            {TRACK[o.shipment.trackStatus] ||
                              o.shipment.trackStatus}
                          </div>
                        )}
                      </div>
                    )}
                    {o.settled && (
                      <div className="muted">
                        {o.settled.excluded
                          ? "Settled earlier"
                          : `On PO ${o.settled.number}`}
                      </div>
                    )}
                  </td>
                  <td className="num">{money(o.payout)}</td>
                  <td className="num">
                    {o.boxes?.length > 1 ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: 4, alignItems: "flex-end" }}>
                        {o.boxes.map((b) => (
                          <button key={b.box} className="btn btn-sm" onClick={() => openLabel(o._id, b.box)} title={`${b.courierName || ""} ${b.awb}`}>
                            <Icon name="down" size={14} /> Label box {b.box}/{b.of}
                          </button>
                        ))}
                      </div>
                    ) : o.boxes?.length === 1 ? (
                      <button className="btn btn-sm" onClick={() => openLabel(o._id, o.boxes[0].box)}>
                        <Icon name="down" size={14} /> Label
                      </button>
                    ) : o.shipment?.fromYou ? (
                      <button
                        className="btn btn-sm"
                        onClick={() => openLabel(o._id)}
                      >
                        <Icon name="down" size={14} /> Label
                      </button>
                    ) : !o.shipment && ["new", "packed"].includes(o.status) ? (
                      <span className="small muted">Awaiting booking</span>
                    ) : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {pages > 1 && (
        <div
          style={{
            display: "flex",
            gap: 8,
            justifyContent: "center",
            marginTop: 12,
          }}
        >
          <button
            className="btn btn-sm"
            disabled={page <= 1}
            onClick={() => setPage(page - 1)}
          >
            Previous
          </button>
          <span className="small muted" style={{ alignSelf: "center" }}>
            Page {page} of {pages}
          </span>
          <button
            className="btn btn-sm"
            disabled={page >= pages}
            onClick={() => setPage(page + 1)}
          >
            Next
          </button>
        </div>
      )}
    </>
  );
}

function Stock() {
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 400);
  const [list, setList] = useState(null);
  const [next, setNext] = useState(null);
  const [edits, setEdits] = useState({});
  const [saving, setSaving] = useState("");
  const load = (after) =>
    api
      .get("/seller-portal/products", { params: { q: dq || undefined, after } })
      .then((r) => {
        setList((cur) =>
          after ? [...(cur || []), ...r.data.products] : r.data.products,
        );
        setNext(r.data.next);
      })
      .catch((e) => {
        toast(errMsg(e), "error");
        setList([]);
      });
  useEffect(() => {
    setList(null);
    load();
  }, [dq]);
  const save = async (v) => {
    const qty = Number(edits[v.id]);
    if (!Number.isInteger(qty) || qty < 0)
      return toast("Enter a whole number", "error");
    setSaving(v.id);
    try {
      await api.post("/seller-portal/products/stock", {
        variantId: v.id,
        quantity: qty,
      });
      setList((cur) =>
        cur.map((p) => ({
          ...p,
          variants: p.variants.map((x) =>
            x.id === v.id ? { ...x, available: qty } : x,
          ),
        })),
      );
      setEdits((e) => {
        const n = { ...e };
        delete n[v.id];
        return n;
      });
      toast(`Stock of ${v.sku || "product"} set to ${qty} on the store`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setSaving("");
  };
  return (
    <>
      <div style={{ marginBottom: 12 }}>
        <SearchBox
          value={q}
          onChange={setQ}
          placeholder="Search your products by name or SKU"
        />
      </div>
      <p className="small muted" style={{ marginTop: 0 }}>
        The quantity available on the marketplace store. Changing it here
        updates the store straight away.
      </p>
      {!list ? (
        <Spinner />
      ) : !list.length ? (
        <Empty
          title="No products found"
          text="Your products are those whose Vendor on the store is your brand."
        />
      ) : (
        <div className="card" style={{ padding: 0, overflowX: "auto" }}>
          <table className="table">
            <thead>
              <tr>
                <th>Product</th>
                <th>SKU</th>
                <th className="num">Transfer price</th>
                <th className="num">Available</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.flatMap((p) =>
                p.variants.map((v, i) => (
                  <tr key={v.id}>
                    <td>
                      <div
                        style={{
                          display: "flex",
                          gap: 8,
                          alignItems: "center",
                        }}
                      >
                        {(v.image || p.image) && (
                          <img
                            src={v.image || p.image}
                            alt=""
                            width={34}
                            height={34}
                            style={{
                              objectFit: "cover",
                              borderRadius: 4,
                              visibility: i && !v.image ? "hidden" : "visible",
                            }}
                          />
                        )}
                        <div>
                          <div className={i ? "small" : "strong"}>
                            {i ? "" : p.title}
                          </div>
                          {v.title && (
                            <div className="small muted">{v.title}</div>
                          )}
                          {!i && p.status !== "ACTIVE" && (
                            <span className="status status-draft">
                              {String(p.status).toLowerCase()}
                            </span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td className="small">{v.sku || "—"}</td>
                    <td className="num">{v.transfer != null ? amount(v.transfer) : "—"}</td>
                    <td className="num">
                      <input
                        type="number"
                        min="0"
                        step="1"
                        style={{ width: 90, textAlign: "right" }}
                        value={edits[v.id] ?? v.available ?? ""}
                        placeholder={v.available === null ? "—" : ""}
                        onChange={(e) =>
                          setEdits({ ...edits, [v.id]: e.target.value })
                        }
                      />
                    </td>
                    <td className="num">
                      {edits[v.id] !== undefined &&
                        String(edits[v.id]) !== String(v.available) && (
                          <button
                            className="btn btn-sm btn-primary"
                            disabled={saving === v.id}
                            onClick={() => save(v)}
                          >
                            {saving === v.id ? "Saving…" : "Save"}
                          </button>
                        )}
                    </td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      )}
      {next && (
        <div style={{ textAlign: "center", marginTop: 12 }}>
          <button className="btn" onClick={() => load(next)}>
            Load more
          </button>
        </div>
      )}
    </>
  );
}

const INVOICE_STATE = {
  awaiting_invoice: ["Awaiting your invoice", "status-draft"],
  under_review: ["Invoice received — under review", "status-sent"],
  approved: ["Invoice approved — payment due", "status-open"],
  part_paid: ["Part paid", "status-partially_paid"],
  paid: ["Paid", "status-paid"],
  cancelled: ["Cancelled", "status-cancelled"],
};

function Pos() {
  const [list, setList] = useState(null);
  const [open, setOpen] = useState(null);
  const [upload, setUpload] = useState(null);
  const load = () =>
    api
      .get("/seller-portal/purchase-orders")
      .then((r) => setList(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  const show = (id) =>
    api
      .get(`/seller-portal/purchase-orders/${id}`)
      .then((r) => setOpen(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  return (
    <>
      <p className="small muted" style={{ marginTop: 0 }}>
        On the 8th of each month a purchase order is raised for your orders
        delivered by the end of the previous month, at least 7 days ago and not
        returned. Deductions are already taken off it. Make your invoice for the
        PO amount and upload it here; payment follows once it's approved.
      </p>
      {!list ? (
        <Spinner />
      ) : !list.length ? (
        <Empty title="No purchase orders yet" />
      ) : (
        <div className="card" style={{ padding: 0, overflowX: "auto" }}>
          <table className="table table-click">
            <thead>
              <tr>
                <th>PO #</th>
                <th>Date</th>
                <th>For</th>
                <th>Status</th>
                <th className="num">Amount</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {list.map((p) => {
                const [label, cls] = INVOICE_STATE[p.invoiceState] || [
                  p.invoiceState,
                  "",
                ];
                return (
                  <tr key={p._id} onClick={() => show(p._id)}>
                    <td className="link strong">{p.number}</td>
                    <td>{date(p.date)}</td>
                    <td className="small">{p.reference}</td>
                    <td className="small">
                      <span className={`status ${cls}`}>{label}</span>
                      {p.invoice && (
                        <div className="muted">
                          Your invoice {p.invoice.number}
                          {p.invoice.paid > 0
                            ? ` · paid ${money(p.invoice.paid)}`
                            : ""}
                        </div>
                      )}
                    </td>
                    <td className="num">{money(p.total)}</td>
                    <td className="num" onClick={(e) => e.stopPropagation()}>
                      {p.invoiceState === "awaiting_invoice" && (
                        <button
                          className="btn btn-sm btn-primary"
                          onClick={() => setUpload(p)}
                        >
                          <Icon name="upload" size={14} /> Upload invoice
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {open && <PoView po={open} onClose={() => setOpen(null)} />}
      {upload && (
        <UploadInvoice
          po={upload}
          onClose={() => setUpload(null)}
          onDone={() => {
            setUpload(null);
            load();
          }}
        />
      )}
    </>
  );
}

const readFile = (file) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(new Error("Couldn't read the file"));
    r.readAsDataURL(file);
  });

function UploadInvoice({ po, onClose, onDone }) {
  const today = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
  const [f, setF] = useState({
    invoiceNumber: "",
    invoiceDate: today,
    amount: String(po.total),
    note: "",
  });
  const [file, setFile] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const diff = Math.round((Number(f.amount || 0) - po.total) * 100) / 100;
  const save = async () => {
    setError("");
    if (!file) return setError("Choose your invoice file (PDF or photo)");
    if (file.size > 10 * 1024 * 1024)
      return setError("The file can be up to 10 MB");
    setBusy(true);
    try {
      const data = await readFile(file);
      await api.post(`/seller-portal/purchase-orders/${po._id}/invoice`, {
        ...f,
        amount: Number(f.amount),
        name: file.name,
        type: file.type,
        data,
      });
      toast(`Invoice ${f.invoiceNumber} sent against ${po.number}`);
      onDone();
    } catch (e) {
      setError(errMsg(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      title={`Upload invoice for ${po.number}`}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || !f.invoiceNumber.trim() || !file}
            onClick={save}
          >
            {busy ? "Uploading…" : "Send invoice"}
          </button>
        </>
      }
    >
      <div className="form-grid">
        <p className="small" style={{ margin: 0 }}>
          PO amount: <strong>{money(po.total)}</strong> — your invoice should be
          for this amount.
        </p>
        <div className="row-2">
          <Field label="Your invoice number" required>
            <input
              autoFocus
              value={f.invoiceNumber}
              onChange={set("invoiceNumber")}
            />
          </Field>
          <Field label="Invoice date" required>
            <input
              type="date"
              max={today}
              value={f.invoiceDate}
              onChange={set("invoiceDate")}
            />
          </Field>
        </div>
        <Field
          label="Invoice amount (₹)"
          required
          hint={
            diff
              ? `Differs from the PO by ${money(diff)} — the accounts team will check it`
              : "Matches the PO"
          }
        >
          <input
            type="number"
            min="0"
            step="0.01"
            value={f.amount}
            onChange={set("amount")}
          />
        </Field>
        <Field
          label="Invoice file"
          required
          hint="PDF or photo (JPG / PNG), up to 10 MB"
        >
          <input
            type="file"
            accept="application/pdf,image/jpeg,image/png,image/webp"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
          />
        </Field>
        <Field label="Note (optional)">
          <input value={f.note} onChange={set("note")} />
        </Field>
        {error && <div className="alert alert-error">{error}</div>}
      </div>
    </Modal>
  );
}

function PoView({ po, onClose }) {
  const b = po.buyer || {};
  return (
    <Modal
      open
      wide
      title={`Purchase order ${po.number}`}
      onClose={onClose}
      footer={
        <button className="btn" onClick={() => window.print()}>
          <Icon name="print" size={16} /> Print / PDF
        </button>
      }
    >
      <div className="print-area">
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            gap: 12,
            flexWrap: "wrap",
          }}
        >
          <div>
            <div className="strong">{b.name}</div>
            <div className="small muted">
              {[
                b.address?.street,
                b.address?.city,
                stateName(b.state),
                b.address?.pincode,
              ]
                .filter(Boolean)
                .join(", ")}
            </div>
            {b.gstin && <div className="small">GSTIN {b.gstin}</div>}
          </div>
          <div className="small" style={{ textAlign: "right" }}>
            <div>
              PO <strong>{po.number}</strong>
            </div>
            <div>Date {date(po.date)}</div>
            <div className="muted">{po.reference}</div>
          </div>
        </div>
        <table className="table" style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>Item</th>
              <th className="num">Qty</th>
              <th className="num">Rate</th>
              <th className="num">GST</th>
              <th className="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            {po.lineItems.map((l, i) => (
              <tr key={i}>
                <td>
                  {l.name}
                  {l.description && (
                    <div className="small muted">{l.description}</div>
                  )}
                </td>
                <td className="num">{l.quantity}</td>
                <td className="num">{amount(l.rate)}</td>
                <td className="num">{l.taxRate}%</td>
                <td className="num">
                  {amount(l.amount ?? l.quantity * l.rate)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div style={{ display: "flex", justifyContent: "flex-end" }}>
          <table
            className="table compact"
            style={{ width: "auto", minWidth: 260 }}
          >
            <tbody>
              <tr>
                <td>Sub total</td>
                <td className="num">{amount(po.subTotal)}</td>
              </tr>
              {po.cgst > 0 && (
                <tr>
                  <td>CGST</td>
                  <td className="num">{amount(po.cgst)}</td>
                </tr>
              )}
              {po.sgst > 0 && (
                <tr>
                  <td>SGST</td>
                  <td className="num">{amount(po.sgst)}</td>
                </tr>
              )}
              {po.igst > 0 && (
                <tr>
                  <td>IGST</td>
                  <td className="num">{amount(po.igst)}</td>
                </tr>
              )}
              {po.adjustment !== 0 && (
                <tr>
                  <td>Deductions / rounding</td>
                  <td className="num">{amount(po.adjustment)}</td>
                </tr>
              )}
              <tr className="row-total">
                <td>Total</td>
                <td className="num">{money(po.total)}</td>
              </tr>
            </tbody>
          </table>
        </div>
        {po.customerNotes && (
          <p className="small" style={{ whiteSpace: "pre-wrap" }}>
            {po.customerNotes}
          </p>
        )}
      </div>
    </Modal>
  );
}

function Penalties() {
  const [list, setList] = useState(null);
  useEffect(() => {
    api
      .get("/seller-portal/penalties")
      .then((r) => setList(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  }, []);
  if (!list) return <Spinner />;
  if (!list.length) return <Empty title="No deductions" />;
  return (
    <div className="card" style={{ padding: 0, overflowX: "auto" }}>
      <table className="table">
        <thead>
          <tr>
            <th>Date</th>
            <th>Reason</th>
            <th>Order</th>
            <th>Status</th>
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {list.map((p) => (
            <tr key={p._id}>
              <td>{date(p.date)}</td>
              <td>{p.reason}</td>
              <td>{p.orderName || "—"}</td>
              <td className="small">
                {p.purchaseOrderNumber
                  ? `Deducted on PO ${p.purchaseOrderNumber}`
                  : "To be deducted from your next PO"}
              </td>
              <td className="num">{money(p.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
