import { useState } from "react";
import { Link } from "react-router-dom";
import * as XLSX from "xlsx";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import { money } from "../lib/format";
import { Modal, toast } from "./ui";

// Inventory → Import stock: an export from another inventory app (SKU, Warehouse, Rack, Actual Inventory).
// Rack rows → that rack; VIRTUAL / Unassigned rows → virtual stock. Preview first; nothing changes until Import.
const readB64 = (file) =>
  new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(file);
  });
const saveXlsx = (name, rows) => {
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), "Sheet1");
  XLSX.writeFile(wb, name);
};

export default function StockImport({ open, onClose, onDone }) {
  const { user } = useAuth();
  const isAdmin = !!(user?.superadmin || user?.role === "admin");
  const [file, setFile] = useState(null);
  const [p, setP] = useState(null);
  const [done, setDone] = useState(null);
  const [busy, setBusy] = useState(false);
  const [ok, setOk] = useState(false);
  const run = async (f, real) => {
    setBusy(true);
    try {
      const body = { name: f.name, data: await readB64(f) };
      const { data } = await api.post(real ? "/stock/import" : "/stock/import/preview", body);
      if (real) {
        setDone(data);
        toast("Stock imported");
        onDone?.();
      } else setP(data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const close = () => {
    setFile(null);
    setP(null);
    setDone(null);
    setOk(false);
    onClose();
  };
  const r = done || p;
  return (
    <Modal open={open} title="Import stock from another app" onClose={close} wide>
      {!r && (
        <div style={{ display: "grid", gap: 10 }}>
          <p className="small muted" style={{ margin: 0 }}>
            Excel with <strong>SKU</strong>, <strong>Warehouse</strong>, <strong>Rack</strong> and <strong>Actual Inventory</strong>. Stock on a rack goes to the same rack here (racks are created if missing).
            Rows on rack <strong>VIRTUAL</strong> or <strong>Unassigned</strong> become the item's virtual stock. You'll see a preview first — nothing changes until you click Import.
          </p>
          <input
            type="file"
            accept=".xlsx,.xls,.csv"
            onChange={(e) => {
              const f = e.target.files?.[0];
              setFile(f || null);
              if (f) run(f, false);
            }}
          />
          {busy && <span className="small muted">Reading…</span>}
        </div>
      )}
      {r && (
        <div style={{ display: "grid", gap: 12 }} className="small">
          {done && (
            <div className="card" style={{ padding: 10, borderColor: "#15803d" }}>
              <strong style={{ color: "#15803d" }}>Imported.</strong> Virtual stock set on {done.done.virtualSet} item(s) · {done.done.racksCreated} rack(s) created · {done.done.rackMoves} rack put-away(s).
              {done.done.drafts.map((d) => (
                <div key={d._id}>
                  Draft adjustment <Link to={`/inventory-adjustments/${d._id}`}>{d.number}</Link> ({d.warehouseName}): {d.qty} units, {money(d.value)} — open it, check the cost, then save it as <em>Adjusted</em> to add the rack stock to the books.
                </div>
              ))}
            </div>
          )}
          <div>
            <strong>{r.rows}</strong> rows · <strong>{r.skus}</strong> SKUs · <strong>{r.matched}</strong> found in OrdexaGo ·{" "}
            <strong style={{ color: r.missing.length ? "#b91c1c" : undefined }}>{r.missing.length}</strong> not in OrdexaGo
            {r.warehouses.length > 0 && <div className="muted">Warehouses: {r.warehouses.map((w) => `${w.from} → ${w.to}`).join(" · ")}</div>}
          </div>

          <div className="card" style={{ padding: 10 }}>
            <strong>Virtual stock</strong> (VIRTUAL + Unassigned rows): {r.virtual.items} item(s), {r.virtual.total} units in total — the item's virtual stock is <em>replaced</em> by the file's figure.
            <div>{r.virtual.changes.length} item(s) change{r.virtual.changes.length ? "" : " (already the same)"}.</div>
            {r.shopifySync && <div style={{ color: "#b45309" }}>Shopify inventory sync is on: items synced to Shopify will show this virtual stock on Shopify straight after the import.</div>}
            {r.virtual.changes.length > 0 && (
              <button className="link-btn small" onClick={() => saveXlsx("virtual-stock-changes.xlsx", [["SKU", "Item", "Virtual now", "Virtual after import"], ...r.virtual.changes.map((v) => [v.sku, v.name, v.from, v.to])])}>
                Download the list
              </button>
            )}
          </div>

          <div className="card" style={{ padding: 10 }}>
            <strong>Racks</strong>: {r.racks.total} units on racks in the file.
            {r.racks.create.length > 0 && <div>New racks: {r.racks.create.map((x) => `${x.code} (${x.warehouseName})`).join(", ")}</div>}
            {r.racks.moves.length ? (
              <table className="table" style={{ marginTop: 6 }}>
                <thead>
                  <tr>
                    <th>SKU</th>
                    <th>Rack</th>
                    <th className="num">On rack now</th>
                    <th className="num">After</th>
                    <th className="num">From stock not on a rack</th>
                    <th className="num">New stock (draft adjustment)</th>
                  </tr>
                </thead>
                <tbody>
                  {r.racks.moves.map((m) => (
                    <tr key={`${m.item}|${m.rack}`}>
                      <td>
                        {m.sku}
                        <div className="muted">{m.name}</div>
                      </td>
                      <td>{m.rack}</td>
                      <td className="num">{m.now}</td>
                      <td className="num">{m.target}</td>
                      <td className="num">{m.fromFree || ""}</td>
                      <td className="num">{m.added || ""}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <div className="muted">Racks already match the file.</div>
            )}
            {r.adjustments.length > 0 && !done && (
              <div style={{ marginTop: 6 }}>
                Stock that isn't in OrdexaGo's books yet goes on a <strong>draft</strong> inventory adjustment ({r.adjustments.map((a) => `${a.warehouseName}: ${a.qty} units, ${money(a.value)} at the items' purchase price`).join("; ")}). A draft changes nothing in the accounts — you check it and save it as Adjusted. Until then those racks show only the stock the books have.
              </div>
            )}
          </div>

          {r.missing.length > 0 && (
            <div className="card" style={{ padding: 10, borderColor: "#b91c1c" }}>
              <strong style={{ color: "#b91c1c" }}>{r.missing.length} SKUs are not in OrdexaGo</strong> ({r.missingQty} units) — skipped. Create the items you want, then import the same file again (what's already imported isn't repeated).
              <div>
                <button className="link-btn small" onClick={() => saveXlsx("skus-not-in-ordexago.xlsx", [["SKU", "Product name", "Quantity", "Racks"], ...r.missing.map((m) => [m.sku, m.name, m.qty, m.racks.join(", ")])])}>
                  Download the list
                </button>
              </div>
              <div className="muted" style={{ maxHeight: 120, overflow: "auto" }}>
                {r.missing.slice(0, 30).map((m) => `${m.sku} (${m.qty})`).join(", ")}
                {r.missing.length > 30 ? "…" : ""}
              </div>
            </div>
          )}

          {r.skipped.length > 0 && (
            <div className="card" style={{ padding: 10 }}>
              <strong>Skipped rows</strong>
              {r.skipped.map((s, i) => (
                <div key={i}>
                  {s.sku} · {s.rack} · {s.qty} — {s.reason}
                </div>
              ))}
            </div>
          )}

          {!done && (
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              {isAdmin ? (
                <>
                  <label style={{ display: "flex", gap: 6, alignItems: "center" }}>
                    <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} /> I've checked the preview
                  </label>
                  <button className="btn btn-primary" disabled={!ok || busy} onClick={() => run(file, true)}>
                    {busy ? "Importing…" : "Import"}
                  </button>
                </>
              ) : (
                <span className="muted">Only an admin can import.</span>
              )}
              <button className="btn" onClick={() => (setP(null), setFile(null), setOk(false))}>
                Choose another file
              </button>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
