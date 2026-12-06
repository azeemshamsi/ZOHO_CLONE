import { useEffect, useMemo, useState } from "react";
import api, { errMsg } from "../lib/api";
import { money } from "../lib/format";
import { Spinner, toast } from "../components/ui";

// Settings → Zakat → Private profit (admins only): zakat cost, Shopify sale price, courier bills, Meta / Google
// spend. Nothing here touches the accounts.
const today = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
const monthStart = () => `${today().slice(0, 7)}-01`;
const pct = (n) => (n === null || n === undefined ? "—" : `${n}%`);

export default function PrivateProfit() {
  const [f, setF] = useState({ from: monthStart(), to: today(), gst: "exclude", estimate: "0", only: "all", shipping: "1" });
  const [d, setD] = useState(null);
  const [q, setQ] = useState("");
  const [view, setView] = useState("items");
  const [spend, setSpend] = useState({ date: today().slice(0, 7), channel: "meta", amount: "", note: "" });
  const [v, setV] = useState(0);
  useEffect(() => {
    setD(null);
    api
      .get("/zakat/profit", { params: f })
      .then((r) => setD(r.data))
      .catch((e) => toast(errMsg(e), "error"));
  }, [JSON.stringify(f), v]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.type === "checkbox" ? (e.target.checked ? (k === "gst" ? "include" : "1") : k === "gst" ? "exclude" : "0") : e.target.value }));
  const rows = useMemo(() => {
    const s = q.trim().toLowerCase();
    return (d?.rows || []).filter((r) => !s || r.name.toLowerCase().includes(s) || String(r.sku).toLowerCase().includes(s));
  }, [d, q]);
  const addSpend = async () => {
    try {
      await api.post("/zakat/marketing", { ...spend, amount: Number(spend.amount) });
      toast("Marketing spend added");
      setSpend((s) => ({ ...s, amount: "", note: "" }));
      setV((x) => x + 1);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const delSpend = async (id) => {
    try {
      await api.delete(`/zakat/marketing/${id}`);
      setV((x) => x + 1);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const download = async () => {
    try {
      const r = await api.get("/zakat/profit/export", { params: f, responseType: "blob" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(r.data);
      a.download = `pp-${f.from}-to-${f.to}.xlsx`;
      a.click();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const t = d?.totals;
  return (
    <>
      <div className="card" style={{ marginBottom: 14 }}>
        <p className="muted small" style={{ marginTop: 0 }}>
          Your own valuation of the business — private to admins. It is <strong>not</strong> part of the accounts, the Profit &amp; Loss or the Balance Sheet. Profit per item = Shopify sale price − ZC − courier
          charges from the courier bills. Meta and Google spend come off the total only. Cancelled orders are left out; RTO / returned orders earn nothing but their courier charges count.
        </p>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "end" }}>
          <label>
            <span className="small">Orders from</span>
            <input type="date" value={f.from} onChange={set("from")} />
          </label>
          <label>
            <span className="small">to</span>
            <input type="date" value={f.to} onChange={set("to")} />
          </label>
          <select value={f.only} onChange={set("only")}>
            <option value="all">All orders (not cancelled)</option>
            <option value="delivered">Delivered + RTO / returned only</option>
          </select>
          <label className="small">
            <input type="checkbox" checked={f.gst === "include"} onChange={set("gst")} /> Sale price incl. GST
          </label>
          <label className="small" title="Shipments whose courier bill hasn't been uploaded yet: use the charge at booking / rate card">
            <input type="checkbox" checked={f.estimate === "1"} onChange={set("estimate")} /> Add booking charge where the courier bill isn't in yet
          </label>
          <label className="small">
            <input type="checkbox" checked={f.shipping === "1"} onChange={set("shipping")} /> Add shipping charged to customers
          </label>
          <button className="btn" onClick={download}>
            Download Excel
          </button>
        </div>
      </div>

      {!d ? (
        <Spinner />
      ) : (
        <>
          <div className="card" style={{ display: "flex", gap: 24, flexWrap: "wrap", marginBottom: 14 }}>
            {[
              [`Sales (${d.options.withGst ? "incl." : "excl."} GST)`, t.revenue],
              ["ZC", -t.zakat],
              ["Courier", -t.courier],
              ["Profit on items", t.itemsProfit, true],
              ...(d.options.addShipping ? [["Shipping charged", t.shippingCollected]] : []),
              ["Meta ads", -t.meta],
              ["Google ads", -t.google],
            ].map(([l, n, b]) => (
              <div key={l}>
                <div className="muted small">{l}</div>
                <strong style={{ fontSize: b ? 18 : 16 }}>{money(n)}</strong>
              </div>
            ))}
            <div>
              <div className="muted small">Net profit</div>
              <strong style={{ fontSize: 22, color: t.net >= 0 ? "#15803d" : "#b91c1c" }}>{money(t.net)}</strong>
              <div className="muted small">{pct(t.margin)} of sales</div>
            </div>
          </div>
          <div className="small muted" style={{ marginBottom: 10 }}>
            {t.orders} order(s) · {t.sold} unit(s) sold · {t.returnedOrders} RTO / returned
            {t.replacements ? ` · ${t.replacements} free replacement(s) not counted` : ""}
            {t.unbilled > 0 && (
              <span style={{ color: "#b45309" }}>
                {" "}
                · {t.unbilled} shipment(s) without a courier bill yet ({money(t.unbilledEst)} at booking charge{d.options.estimate ? ", included" : ", not included"})
              </span>
            )}
            {t.noZakatUnits > 0 && <span style={{ color: "#b91c1c" }}> · {t.noZakatUnits} unit(s) sold have no ZC (counted as 0 — profit is overstated)</span>}
          </div>

          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            {[
              ["items", "By item"],
              ["months", "By month"],
              ["marketing", "Marketing spend"],
            ].map(([k, l]) => (
              <button key={k} className={`btn btn-sm${view === k ? " btn-primary" : ""}`} onClick={() => setView(k)}>
                {l}
              </button>
            ))}
          </div>

          {view === "items" && (
            <div className="card">
              <input placeholder="Search name or SKU" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 280, marginBottom: 10 }} />
              <div style={{ overflowX: "auto" }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Item</th>
                      <th className="num">Units sold</th>
                      <th className="num">RTO / returned</th>
                      <th className="num">Sales</th>
                      <th className="num">ZC</th>
                      <th className="num">Courier</th>
                      <th className="num">Profit</th>
                      <th className="num">Margin</th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.slice(0, 500).map((r) => (
                      <tr key={r.key}>
                        <td>
                          {r.name}
                          <div className="muted small">{r.sku}</div>
                        </td>
                        <td className="num">{r.units}</td>
                        <td className="num">{r.returnedUnits || ""}</td>
                        <td className="num">{money(r.revenue)}</td>
                        <td className="num">
                          {money(r.zakat)}
                          <div className="small" style={{ color: r.missingZakat ? "#b91c1c" : undefined }}>
                            {r.zakatCost ? `${money(r.zakatCost)} / unit` : r.units ? "no ZC" : ""}
                          </div>
                        </td>
                        <td className="num">{money(r.courier)}</td>
                        <td className="num" style={{ fontWeight: 700, color: r.profit >= 0 ? "#15803d" : "#b91c1c" }}>
                          {money(r.profit)}
                        </td>
                        <td className="num">{pct(r.margin)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {rows.length > 500 && <p className="muted small">Showing the first 500 — search or download Excel for all.</p>}
            </div>
          )}

          {view === "months" && (
            <div className="card" style={{ overflowX: "auto" }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Month</th>
                    <th className="num">Orders</th>
                    <th className="num">Sales</th>
                    <th className="num">ZC</th>
                    <th className="num">Courier</th>
                    {d.options.addShipping && <th className="num">Shipping charged</th>}
                    <th className="num">Marketing</th>
                    <th className="num">Profit</th>
                  </tr>
                </thead>
                <tbody>
                  {d.months.map((m) => (
                    <tr key={m.month}>
                      <td>{m.month}</td>
                      <td className="num">{m.orders}</td>
                      <td className="num">{money(m.revenue)}</td>
                      <td className="num">{money(m.zakat)}</td>
                      <td className="num">{money(m.courier)}</td>
                      {d.options.addShipping && <td className="num">{money(m.shipping)}</td>}
                      <td className="num">{money(m.marketing)}</td>
                      <td className="num" style={{ fontWeight: 700, color: m.profit >= 0 ? "#15803d" : "#b91c1c" }}>
                        {money(m.profit)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {view === "marketing" && (
            <div className="card">
              <p className="muted small" style={{ marginTop: 0 }}>
                Meta and Google ad spend — enter a month's total (or a day's). Used only in the total profit, never per item.
              </p>
              <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "end", marginBottom: 12 }}>
                <label>
                  <span className="small">Month</span>
                  <input type="month" value={spend.date} onChange={(e) => setSpend({ ...spend, date: e.target.value })} />
                </label>
                <select value={spend.channel} onChange={(e) => setSpend({ ...spend, channel: e.target.value })}>
                  <option value="meta">Meta (Facebook / Instagram)</option>
                  <option value="google">Google</option>
                </select>
                <label>
                  <span className="small">Amount (₹)</span>
                  <input type="number" min="0" step="0.01" value={spend.amount} onChange={(e) => setSpend({ ...spend, amount: e.target.value })} style={{ width: 130 }} />
                </label>
                <input value={spend.note} onChange={(e) => setSpend({ ...spend, note: e.target.value })} placeholder="Note (optional)" style={{ width: 180 }} />
                <button className="btn btn-primary" disabled={!(Number(spend.amount) > 0) || !spend.date} onClick={addSpend}>
                  Add
                </button>
              </div>
              {d.spends.length ? (
                <table className="table">
                  <thead>
                    <tr>
                      <th>Date</th>
                      <th>Channel</th>
                      <th className="num">Amount</th>
                      <th>Note</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {d.spends.map((s) => (
                      <tr key={s._id}>
                        <td>{s.date}</td>
                        <td>{s.channel === "meta" ? "Meta" : "Google"}</td>
                        <td className="num">{money(s.amount)}</td>
                        <td className="small">
                          {s.note}
                          {s.byName && <span className="muted"> · {s.byName}</span>}
                        </td>
                        <td>
                          <button className="link-btn small" onClick={() => delSpend(s._id)}>
                            Delete
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="muted small">No spend entered for these dates.</p>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}
