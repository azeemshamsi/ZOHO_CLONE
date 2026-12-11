import { useEffect, useRef, useState } from "react";
import api, { errMsg } from "../lib/api";
import { date } from "../lib/format";
import { PageHeader, Spinner, Modal, SearchBox, useDebounced, toast } from "../components/ui";
import Icon from "../components/Icon";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

// Stock Room: product photos with stock on hand by rack, straight from the inventory. Nothing here edits the
// stock in the books: the only things it changes are virtual stock and which rack the stock sits on.
const BATCH = 40;

export default function StockRoom() {
  const { user } = useAuth();
  const canEdit = can(user, "stock_room", "full");
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 300);
  const [rack, setRack] = useState("");
  const [stockF, setStockF] = useState("");
  const [racks, setRacks] = useState([]);
  const [rackList, setRackList] = useState([]);
  const [totals, setTotals] = useState(null);
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState(null);
  const ask = useRef(0);

  const load = async (offset) => {
    const my = ++ask.current;
    setLoading(true);
    try {
      const { data } = await api.get("/stock-room", { params: { q: dq, rack, stock: stockF, offset, limit: BATCH } });
      if (my !== ask.current) return;
      setRows((r) => (offset ? [...r, ...data.rows] : data.rows));
      setTotal(data.total);
      setTotals(data.totals);
      setRacks(data.racks || []);
      setRackList(data.rackList || []);
      setErr("");
    } catch (e) {
      if (my === ask.current) setErr(errMsg(e));
    }
    if (my === ask.current) setLoading(false);
  };
  useEffect(() => {
    setRows([]);
    load(0);
  }, [dq, rack, stockF]); // eslint-disable-line react-hooks/exhaustive-deps

  // Next batch when the bottom comes into view.
  const end = useRef();
  useEffect(() => {
    if (!end.current || loading || rows.length >= total) return;
    const io = new IntersectionObserver((e) => e[0].isIntersecting && load(rows.length), { rootMargin: "600px" });
    io.observe(end.current);
    return () => io.disconnect();
  }, [rows.length, total, loading]);

  return (
    <div className="stock-room">
      <PageHeader title="Stock Room" subtitle="Stock on hand by rack · bills add, invoices take away · virtual stock is shown separately" />
      <div className="card" style={{ padding: 12, marginBottom: 14, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div style={{ flex: "1 1 220px" }}>
          <SearchBox value={q} onChange={setQ} placeholder="Search by name or SKU…" />
        </div>
        <select value={rack} onChange={(e) => setRack(e.target.value)} title="Rack">
          <option value="">All racks</option>
          {racks.map((c) => (
            <option key={c} value={c}>
              Rack {c}
            </option>
          ))}
          <option value="none">Not on a rack</option>
        </select>
        <select value={stockF} onChange={(e) => setStockF(e.target.value)} title="Stock">
          <option value="">All stock</option>
          <option value="in">In stock</option>
          <option value="out">Out of stock</option>
          <option value="low">Low stock (1–4)</option>
          <option value="virtual">Has virtual stock</option>
        </select>
        {totals && (
          <span className="small muted">
            {totals.items} item(s) · {totals.qty} in stock{rack && rack !== "none" ? ` on ${rack}` : ""} · {totals.virtual} virtual
          </span>
        )}
      </div>
      {err && <p className="alert alert-warn">{err}</p>}
      <div className="sr-grid">
        {rows.map((r) => (
          <div key={r._id} className="sr-card card">
            <button type="button" className="sr-img" onClick={() => setOpen(r)} title="History">
              {r.image ? <img src={r.image} alt="" loading="lazy" /> : <Icon name="box" size={42} />}
              <span className={`sr-qty ${(r.onRack ?? r.qty) > 0 ? "in" : "out"}`}>{r.onRack !== null && r.onRack !== undefined ? `On ${rack}: ${r.onRack}` : `Qty: ${r.qty}`}</span>
            </button>
            <div className="sr-body">
              <div className="sr-name" title={r.name}>
                {r.name}
              </div>
              <div className="muted small">SKU: {r.sku || "—"}</div>
              <div className="small" style={{ display: "flex", flexWrap: "wrap", gap: 4, margin: "4px 0" }}>
                {r.racks.map((x) => (
                  <span key={x.rack} className="tag" title={x.warehouse}>
                    {x.code}: {x.qty}
                  </span>
                ))}
                {r.notOnRack > 0 && <span className="tag muted">No rack: {r.notOnRack}</span>}
                {r.virtual > 0 && (
                  <span className="tag" style={{ color: "#6d28d9", borderColor: "#6d28d9" }}>
                    Virtual: {r.virtual}
                  </span>
                )}
              </div>
              <button type="button" className="btn btn-sm sr-hist" onClick={() => setOpen(r)}>
                <Icon name="clock" size={14} /> History
              </button>
            </div>
          </div>
        ))}
      </div>
      <div ref={end} className="pager">
        {loading ? (
          <Spinner />
        ) : (
          <span className="muted small">
            {total ? `Showing ${rows.length} of ${total}` : !err ? (q ? "No products match" : "No products yet") : ""}
          </span>
        )}
      </div>
      {open && <History item={open} rackList={rackList} canEdit={canEdit} onClose={() => setOpen(null)} onChanged={() => load(0)} />}
    </div>
  );
}

function History({ item, rackList, canEdit, onClose, onChanged }) {
  const [d, setD] = useState(null);
  const [err, setErr] = useState("");
  const [mv, setMv] = useState(null); // { from, to, qty }
  const [vs, setVs] = useState(null); // { add, note }
  const [busy, setBusy] = useState(false);
  const [v, setV] = useState(0);
  useEffect(() => {
    api
      .get(`/stock-room/${item._id}/history`)
      .then((r) => setD(r.data))
      .catch((e) => setErr(errMsg(e)));
  }, [item._id, v]);
  const avail = (from) => (from ? d?.racks.find((x) => x.rack === from)?.qty || 0 : d?.notOnRack || 0);
  const doMove = async () => {
    setBusy(true);
    try {
      await api.post(`/stock-room/${item._id}/move`, { from: mv.from || null, to: mv.to || null, qty: Number(mv.qty) });
      const f = d.racks.find((x) => x.rack === mv.from)?.code || "no rack";
      const t = rackList.find((x) => x._id === mv.to)?.code || "no rack";
      toast(`Moved ${mv.qty} from ${f} to ${t}`);
      setMv(null);
      setV((x) => x + 1);
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const doVirtual = async () => {
    setBusy(true);
    try {
      const n = Math.abs(Number(vs.add));
      const { data } = await api.post(`/stock-room/${item._id}/virtual`, { add: vs.remove ? -n : n, note: vs.note || "" });
      toast(`Virtual stock now ${data.virtual} — updating Shopify`);
      setVs(null);
      setV((x) => x + 1);
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <Modal open wide title={`${item.name}${item.sku ? ` · ${item.sku}` : ""}`} onClose={onClose}>
      <div style={{ display: "flex", gap: 18, alignItems: "center", marginBottom: 10, flexWrap: "wrap" }}>
        {item.image ? <img src={item.image} alt="" className="sr-thumb" /> : null}
        <div>
          <div className="muted small">In stock now</div>
          <div style={{ fontSize: 26, fontWeight: 700 }}>{d ? d.qty : item.qty}</div>
        </div>
        <div>
          <div className="muted small">Virtual stock</div>
          <div style={{ fontSize: 22, fontWeight: 700, color: "#6d28d9" }}>{d ? d.virtual : item.virtual}</div>
        </div>
        {canEdit && d && (
          <div style={{ marginLeft: "auto", display: "flex", gap: 6, flexWrap: "wrap" }}>
            {d.tracked && (
              <button className="btn btn-sm" onClick={() => setMv({ from: d.racks[0]?.rack || "", to: "", qty: "" })}>
                Move between racks
              </button>
            )}
            <button className="btn btn-sm btn-primary" onClick={() => setVs({ add: "", note: "", remove: false })}>
              Add virtual stock
            </button>
            {d.virtual > 0 && (
              <button className="btn btn-sm" onClick={() => setVs({ add: "", note: "", remove: true })}>
                Remove virtual stock
              </button>
            )}
          </div>
        )}
      </div>
      <ShopifyLine itemId={item._id} canEdit={canEdit} version={v} />
      {err && <p className="alert alert-warn">{err}</p>}
      {!d && !err && <Spinner />}
      {d && (
        <>
          {mv && (
            <div className="card" style={{ padding: 10, marginBottom: 10, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
              <label className="small">
                From
                <select value={mv.from} onChange={(e) => setMv({ ...mv, from: e.target.value })} style={{ display: "block" }}>
                  {d.racks.map((x) => (
                    <option key={x.rack} value={x.rack}>
                      {x.code} ({x.qty})
                    </option>
                  ))}
                  {d.notOnRack > 0 && <option value="">Not on a rack ({d.notOnRack})</option>}
                </select>
              </label>
              <label className="small">
                To
                <select value={mv.to} onChange={(e) => setMv({ ...mv, to: e.target.value })} style={{ display: "block" }}>
                  <option value="">{mv.from ? "Not on a rack" : "Choose a rack"}</option>
                  {rackList
                    .filter((x) => x._id !== mv.from)
                    .map((x) => (
                      <option key={x._id} value={x._id}>
                        {x.code}
                      </option>
                    ))}
                </select>
              </label>
              <label className="small">
                Qty (max {avail(mv.from)})
                <input type="number" min="1" max={avail(mv.from)} step="1" value={mv.qty} onChange={(e) => setMv({ ...mv, qty: e.target.value })} style={{ display: "block", width: 90 }} />
              </label>
              <button className="btn btn-sm btn-primary" disabled={busy || !(Number(mv.qty) > 0) || Number(mv.qty) > avail(mv.from) || (!mv.from && !mv.to)} onClick={doMove}>
                {busy ? "Moving…" : "Move"}
              </button>
              <button className="link-btn small" onClick={() => setMv(null)}>
                Cancel
              </button>
            </div>
          )}
          {vs && (
            <div className="card" style={{ padding: 10, marginBottom: 10, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end" }}>
              <label className="small">
                {vs.remove ? `Remove (max ${d.virtual})` : "Add"}
                <input type="number" min="1" max={vs.remove ? d.virtual : undefined} step="1" value={vs.add} onChange={(e) => setVs({ ...vs, add: e.target.value.replace("-", "") })} style={{ display: "block", width: 110 }} autoFocus />
              </label>
              <label className="small">
                Note
                <input value={vs.note} onChange={(e) => setVs({ ...vs, note: e.target.value })} style={{ display: "block", width: 200 }} />
              </label>
              <span className="small muted">Virtual stock is made-to-order quantity shown on Shopify (updated straight away); it isn't in the books.</span>
              <button className={`btn btn-sm ${vs.remove ? "btn-danger" : "btn-primary"}`} disabled={busy || !(Number(vs.add) > 0) || (vs.remove && Number(vs.add) > d.virtual)} onClick={doVirtual}>
                {busy ? "Saving…" : vs.remove ? `Remove ${vs.add || ""}` : `Add ${vs.add || ""}`}
              </button>
              <button className="link-btn small" onClick={() => setVs(null)}>
                Cancel
              </button>
            </div>
          )}
          <h4 className="section-title">By rack</h4>
          {d.racks.length || d.notOnRack ? (
            <table className="table compact" style={{ marginBottom: 12 }}>
              <tbody>
                {d.racks.map((x) => (
                  <tr key={x.rack}>
                    <td>
                      <strong>{x.code}</strong> <span className="muted small">{x.warehouse}</span>
                    </td>
                    <td className="num">{x.qty}</td>
                  </tr>
                ))}
                {d.notOnRack !== 0 && (
                  <tr>
                    <td className="muted">Not on a rack</td>
                    <td className="num">{d.notOnRack}</td>
                  </tr>
                )}
              </tbody>
            </table>
          ) : (
            <p className="muted small">Not on any rack.</p>
          )}
          {d.rackMoves?.length > 0 && (
            <>
              <h4 className="section-title">Rack moves</h4>
              <div className="table-wrap" style={{ marginBottom: 12 }}>
                <table className="table compact">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>From</th>
                      <th>To</th>
                      <th className="num">Qty</th>
                      <th>By</th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.rackMoves.map((m, i) => (
                      <tr key={i}>
                        <td>{date(m.at)}</td>
                        <td>{m.from || <span className="muted">no rack</span>}</td>
                        <td>{m.to || <span className="muted">no rack</span>}</td>
                        <td className="num">{m.qty}</td>
                        <td className="small">
                          {m.user}
                          {m.note && <span className="muted"> · {m.note}</span>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </>
          )}
          <h4 className="section-title">Ins and outs</h4>
        </>
      )}
      {d && !d.moves.length && <p className="muted">No ins or outs yet.</p>}
      {d && d.moves.length > 0 && (
        <div className="table-wrap">
          <table className="table compact">
            <thead>
              <tr>
                <th>Date</th>
                <th>Entry</th>
                <th>Party</th>
                <th className="num">In</th>
                <th className="num">Out</th>
                <th className="num">Balance</th>
              </tr>
            </thead>
            <tbody>
              {d.moves.map((m, i) => (
                <tr key={i}>
                  <td data-label="Date">{date(m.date)}</td>
                  <td data-label="Entry">
                    {m.type} {m.number}
                  </td>
                  <td data-label="Party" className="small">
                    {m.party}
                  </td>
                  <td data-label="In" className="num text-green">
                    {m.in || (m.transfer ? `⇄ ${m.transfer}` : "")}
                  </td>
                  <td data-label="Out" className="num text-red">
                    {m.out || ""}
                  </td>
                  <td data-label="Balance" className="num">
                    <strong>{m.balance}</strong>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {d.more && <p className="muted small">Latest 100 shown. The full history is in Items → Inventory.</p>}
        </div>
      )}
    </Modal>
  );
}

// What this item shows on Shopify: what OrdexaGo sends, what it last sent, what Shopify shows now; and a button
// to send it now (linking by exact SKU if it isn't linked yet).
function ShopifyLine({ itemId, canEdit, version }) {
  const [s, setS] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    api.get(`/stock-room/${itemId}/shopify`).then((r) => live && setS(r.data)).catch((e) => live && setS({ error: errMsg(e) }));
    return () => {
      live = false;
    };
  }, [itemId, version]);
  if (!s) return <p className="muted small">Checking Shopify…</p>;
  if (s.error) return <p className="alert alert-warn small">Couldn't check Shopify for this item: {s.error}</p>;
  if (!s.storeConnected)
    return <p className="alert alert-warn small">{s.sharedFrom ? `This company uses the Shopify store of ${s.sharedFrom}. Stock of items in this company isn't sent to Shopify — add virtual stock to this item in ${s.sharedFrom} instead.` : "This company has no Shopify store connected, so its stock isn't sent to Shopify."}</p>;
  const push = async () => {
    setBusy(true);
    try {
      const { data } = await api.post(`/stock-room/${itemId}/shopify-push`);
      setS(data.state);
      const errs = data.result?.errors || [];
      toast(errs.length ? `Shopify said: ${errs[0]}` : `${data.linkedNow ? `Linked to “${data.linkedNow}”. ` : ""}Sent — Shopify now shows ${data.state.variants.map((x) => x.shopifyNow ?? "?").join(", ")}`, errs.length ? "error" : undefined);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const mismatch = s.sync && s.variants.some((x) => x.shopifyNow != null && s.willShow != null && x.shopifyNow !== s.willShow);
  let note = "";
  if (s.seller) note = "Seller's item — the seller manages its Shopify stock.";
  else if (!s.storeSync) note = "Stock sync to Shopify is off for this company (Settings → Shopify).";
  else if (!s.linked) note = "Not linked to a Shopify product, so its stock isn't sent.";
  else if (!s.sync) note = "Stock sync is switched off for this item.";
  else if (mismatch) note = "Shopify shows a different number — something else may have changed it on Shopify.";
  return (
    <div className="card" style={{ padding: "8px 12px", marginBottom: 10, display: "flex", gap: 14, alignItems: "center", flexWrap: "wrap" }}>
      <div className="small">
        <strong>Shopify</strong>
        {s.willShow != null && <> · OrdexaGo sends <strong>{s.willShow}</strong></>}
        {s.variants.map((x) => (
          <span key={x.variantId}>
            {" · "}
            {s.variants.length > 1 && x.title ? `${x.title}: ` : ""}Shopify shows <strong>{x.shopifyNow ?? "—"}</strong>
            {x.lastSent != null && <span className="muted"> (last sent {x.lastSent})</span>}
          </span>
        ))}
        {note && <div className={mismatch || !s.linked || !s.sync ? "text-danger" : "muted"}>{note}</div>}
      </div>
      {canEdit && !s.seller && s.storeSync && (
        <button className="btn btn-sm" style={{ marginLeft: "auto" }} disabled={busy} onClick={push}>
          {busy ? "Sending…" : s.linked ? "Send to Shopify now" : "Link by SKU & send"}
        </button>
      )}
    </div>
  );
}

