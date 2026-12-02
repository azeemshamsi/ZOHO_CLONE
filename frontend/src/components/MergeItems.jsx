import { useEffect, useMemo, useState } from "react";
import api, { errMsg } from "../lib/api";
import { Modal, Spinner, toast } from "./ui";
import SearchSelect, { itemOptions } from "./SearchSelect";

// Items → Merge duplicates (admins): e.g. a Tally item named "AFR1449" merged into the Shopify item with SKU AFR1449.
export default function MergeItems({ onClose, onDone }) {
  const [rows, setRows] = useState(null);
  const [sel, setSel] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState([]);
  const [manual, setManual] = useState({ from: "", into: "" });
  const [ok, setOk] = useState(false);
  const load = () =>
    api
      .get("/items/duplicates")
      .then((r) => {
        setRows(r.data);
        setSel(new Set()); // nothing is merged unless you tick it
      })
      .catch((e) => (toast(errMsg(e), "error"), setRows([])));
  useEffect(() => {
    load();
    api.get("/items", { params: { status: "active" } }).then((r) => setItems(r.data)).catch(() => {});
  }, []);
  const opts = useMemo(() => itemOptions(items), [items]);
  const run = async (pairs) => {
    setBusy(true);
    try {
      const { data } = await api.post("/items/merge", { pairs });
      toast(`${data.merged} item(s) merged${data.failed.length ? ` · ${data.failed.length} not: ${data.failed[0].error}` : ""}`, data.failed.length ? "error" : undefined);
      setManual({ from: "", into: "" });
      setOk(false);
      onDone?.();
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const chosen = (rows || []).filter((x) => sel.has(String(x.from._id)));
  const toggle = (id) =>
    setSel((s) => {
      const n = new Set(s);
      n.has(id) ? n.delete(id) : n.add(id);
      return n;
    });
  return (
    <Modal open wide title="Merge duplicate items" onClose={onClose}>
      <p className="small muted" style={{ marginTop: 0 }}>
        Optional — nothing is merged unless you tick it. Merging moves everything from the duplicate to the item you keep: invoices, bills, credit notes, orders, stock adjustments, transfers, rack stock, opening stock and virtual stock. The duplicate stays (inactive, marked "merged") so
        its history isn't lost. Your account totals don't change — only which item the stock and its cost belong to, so the kept item's stock becomes the two added together.
      </p>
      {!rows ? (
        <Spinner />
      ) : (
        <>
          <h4 className="section-title">Suggested ({rows.length})</h4>
          {!rows.length ? (
            <p className="muted small">No items found whose name is another item's SKU.</p>
          ) : (
            <div className="table-wrap" style={{ maxHeight: 360, overflow: "auto" }}>
              <table className="table compact">
                <thead>
                  <tr>
                    <th style={{ width: 30 }}>
                      <input type="checkbox" checked={sel.size === rows.length} onChange={(e) => setSel(e.target.checked ? new Set(rows.map((x) => String(x.from._id))) : new Set())} />
                    </th>
                    <th>Duplicate (merged away)</th>
                    <th>Keep</th>
                    <th>Match</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((x) => (
                    <tr key={x.from._id}>
                      <td>
                        <input type="checkbox" checked={sel.has(String(x.from._id))} onChange={() => toggle(String(x.from._id))} />
                      </td>
                      <td>
                        {x.from.name}
                        <div className="muted small">
                          {x.from.source || "—"} · stock {x.from.qty}
                        </div>
                      </td>
                      <td>
                        <strong>{x.into.sku}</strong> {x.into.name}
                        <div className="muted small">
                          {x.into.source || "—"} · stock {x.into.qty}
                        </div>
                      </td>
                      <td className="small">{x.kind === "exact" ? "Name = SKU" : <span style={{ color: "#b45309" }}>Similar — check</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <h4 className="section-title">Merge two items by hand</h4>
          <div className="row-2">
            <label className="small">
              Duplicate (merged away)
              <SearchSelect value={manual.from} options={opts} onChange={(v) => setManual({ ...manual, from: v })} placeholder="Search items…" />
            </label>
            <label className="small">
              Keep (e.g. the Shopify SKU)
              <SearchSelect value={manual.into} options={opts} onChange={(v) => setManual({ ...manual, into: v })} placeholder="Search items…" />
            </label>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 12 }}>
            <label className="small" style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <input type="checkbox" checked={ok} onChange={(e) => setOk(e.target.checked)} /> I've checked these are the same products
            </label>
            <button className="btn btn-primary" disabled={!ok || busy || !chosen.length} onClick={() => run(chosen.map((x) => ({ from: x.from._id, into: x.into._id })))}>
              {busy ? "Merging…" : `Merge ${chosen.length} suggested`}
            </button>
            <button className="btn" disabled={!ok || busy || !manual.from || !manual.into || manual.from === manual.into} onClick={() => run([{ from: manual.from, into: manual.into }])}>
              Merge the two chosen
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
