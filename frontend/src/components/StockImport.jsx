import { useState } from "react";
import { Link } from "react-router-dom";
import * as XLSX from "xlsx";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import { money } from "../lib/format";
import { Modal, toast } from "./ui";

// Inventory → Import stock: an export from another inventory app (SKU, Warehouse, Rack, Actual Inventory).
// Rack rows → that rack, the stock the books lack added as opening stock at a % (default 30%) of the selling
// price; VIRTUAL / Unassigned rows → virtual stock. Preview first; nothing changes until Import.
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
  const [step, setStep] = useState(""); // progress of a running import
  const [opt, setOpt] = useState({ percent: "30", date: new Date(Date.now() + 19800000).toISOString().slice(0, 10) });
  const run = async (f, real, o = opt) => {
    setBusy(true);
    try {
      const body = { name: f.name, data: await readB64(f), percent: Number(o.percent) || 30, date: o.date };
      const { data } = await api.post(real ? "/stock/import" : "/stock/import/preview", body);
      if (real) {
        // Runs on the server in the background: ask for its progress every 2 seconds.
        setStep("Starting…");
        for (;;) {
          await new Promise((res) => setTimeout(res, 2000));
          let j;
          try {
            j = (await api.get(`/stock/import/job/${data.job}`)).data;
          } catch (e) {
            if (e.response?.status === 404) throw e;
            continue; // a blip: ask again
          }
          if (j.status === "running") {
            setStep(j.step);
            continue;
          }
          if (j.status === "failed") throw new Error(j.error || "The import failed");
          setOk(false);
          setStep("");
          setDone(j.result);
          toast("Stock imported");
          onDone?.();
          break;
        }
      } else setP(data);
    } catch (e) {
      toast(errMsg(e), "error");
      setStep("");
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
            Stock the books don't have yet is added as the item's <strong>opening stock</strong>, valued at a % of the selling price. Rows on rack <strong>VIRTUAL</strong> or{" "}
            <strong>Unassigned</strong> become the item's virtual stock (not in the accounts). You'll see a preview first — nothing changes until you click Import.
          </p>
          <Opts opt={opt} setOpt={setOpt} />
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
              <strong style={{ color: "#15803d" }}>Imported.</strong> {done.done.trackingOn ? `Tracking turned on for ${done.done.trackingOn} item(s) · ` : ""}{done.done.itemsCreated ? `${done.done.itemsCreated} item(s) created from Shopify · ` : ""}ZC set on {done.done.zakatSet} item(s) · opening stock added on {done.done.openingSet} item(s), worth {money(done.done.openingValue)} ·{done.done.openingCut ? ` opening stock reduced by ${done.done.openingCut} unit(s) (${money(done.done.openingCutValue)}) for blocked units ·` : ""} virtual stock set on {done.done.virtualSet} item(s) ·{" "}
              {done.done.racksCreated} rack(s) created · {done.done.rackMoves} rack put-away(s).
              {done.done.draftsRemoved?.length > 0 && <div>Draft adjustment(s) {done.done.draftsRemoved.join(", ")} from the earlier import were replaced by the opening stock.</div>}
            </div>
          )}
          {!done && file && (
            <div style={{ display: "flex", gap: 8, alignItems: "end", flexWrap: "wrap" }}>
              <Opts opt={opt} setOpt={setOpt} />
              <button className="btn btn-sm" disabled={busy} onClick={() => run(file, false)}>
                {busy ? "Working…" : "Recalculate"}
              </button>
            </div>
          )}
          <div>
            <strong>{r.rows}</strong> rows · <strong>{r.skus}</strong> SKUs · <strong>{r.matched}</strong> found in OrdexaGo ·{" "}
            {r.fromShopify?.length > 0 && (
              <>
                <strong style={{ color: "#1d4ed8" }}>{r.fromShopify.length}</strong> to create from Shopify ·{" "}
              </>
            )}
            <strong style={{ color: r.missing.length ? "#b91c1c" : undefined }}>{r.missing.length}</strong> neither in OrdexaGo nor on Shopify
            {r.shopifyError && <div style={{ color: "#b45309" }}>{r.shopifyError}</div>}
            {r.warehouses.length > 0 && <div className="muted">Warehouses: {r.warehouses.map((w) => `${w.from} → ${w.to}`).join(" · ")}</div>}
          </div>

          {r.blocked?.units > 0 && (
            <div className="card" style={{ padding: 10 }}>
              <strong>Blocked / reserved for orders — not imported</strong>: {r.blocked.units} unit(s) on {r.blocked.items} item(s). Only the available quantity (total − blocked) is imported; the blocked units come off the
              item's VIRTUAL / Unassigned rows first, then its racks.{" "}
              <button className="link-btn small" onClick={() => saveXlsx("blocked-not-imported.xlsx", [["SKU", "Item", "Blocked", "Taken off"], ...r.blocked.rows.map((b) => [b.sku, b.name, b.blocked, b.from.join(", ")])])}>
                Download list
              </button>
            </div>
          )}
          {r.openingCuts?.rows.length > 0 && (
            <div className="card" style={{ padding: 10, borderColor: "#b91c1c" }}>
              <strong>Opening stock reduced</strong> (blocked units an earlier import put on racks): {r.openingCuts.qty} unit(s) on {r.openingCuts.rows.length} item(s), worth {money(r.openingCuts.value)} — Inventory and Opening Balance
              Equity both go down by this.
              <div className="small">{r.openingCuts.rows.map((c) => `${c.sku}: ${c.from} → ${c.to}`).join(" · ")}</div>
            </div>
          )}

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
                    <th className="num">New stock (opening)</th>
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
          </div>

          {!r.zakat.hidden && (
          <div className="card" style={{ padding: 10 }}>
            <strong>ZC</strong> (the file's Cost Price): {r.zakat.inFile} item(s) have one in the file; {r.zakat.changes.length} will be saved as the item's ZC (private: Settings → ZV). It's used for your private profit and sent to Shopify as the cost per item — never in the accounts.
            {r.zakat.changes.length > 0 && (
              <div>
                <button className="link-btn small" onClick={() => saveXlsx("zc-changes.xlsx", [["SKU", "Item", "ZC now", "After import"], ...r.zakat.changes.map((z) => [z.sku, z.name, z.from, z.to])])}>
                  Download the list
                </button>
              </div>
            )}
          </div>
          )}

          <div className="card" style={{ padding: 10, borderColor: "#1d4ed8" }}>
            <strong>Opening stock (accounts)</strong>: {r.opening.qty} unit(s) on {r.opening.rows.length} item(s), at {r.percent}% of the selling price.
            <div style={{ fontSize: 15, margin: "6px 0" }}>
              Your accounts will {r.accounts.inventory < 0 ? "decrease" : "increase"} by <strong>{money(Math.abs(r.accounts.inventory))}</strong>: Inventory (asset) +{money(r.accounts.inventory)} and Opening Balance Equity +{money(r.accounts.openingEquity)}.
            </div>
            {r.opening.noPrice > 0 && <div style={{ color: "#b91c1c" }}>{r.opening.noPrice} item(s) have no selling price — valued at ₹0. Set their price first, or they go in at zero value.</div>}
            {r.oldDrafts?.length > 0 && <div style={{ color: "#b45309" }}>The earlier import's draft adjustment(s) {r.oldDrafts.join(", ")} will be deleted and replaced by this opening stock.</div>}
            {r.opening.rows.length > 0 && (
              <>
                <table className="table" style={{ marginTop: 6 }}>
                  <thead>
                    <tr>
                      <th>SKU</th>
                      <th>Warehouse</th>
                      <th className="num">Qty added</th>
                      <th className="num">Selling price</th>
                      <th className="num">Cost ({r.percent}%)</th>
                      <th className="num">Value</th>
                      <th className="num">Opening after</th>
                      <th>Date</th>
                    </tr>
                  </thead>
                  <tbody>
                    {r.opening.rows.map((o) => (
                      <tr key={o.item}>
                        <td>
                          {o.sku}
                          <div className="muted">{o.name}</div>
                          {o.sold > 0 && <div style={{ color: "#b45309" }}>incl. {o.sold} already sold in OrdexaGo (stock was negative)</div>}
                        </td>
                        <td>{o.warehouseName}</td>
                        <td className="num">{o.addQty}</td>
                        <td className="num">
                          {money(o.price)}
                          <div className="muted">{o.priceFrom === "file" ? "from file" : "OrdexaGo price"}</div>
                        </td>
                        <td className="num">{money(o.cost)}</td>
                        <td className="num">
                          <strong>{money(o.value)}</strong>
                        </td>
                        <td className="num">
                          {o.newOpening}
                          {o.existing > 0 && <div className="muted">had {o.existing} @ {money(o.existingRate)}</div>}
                        </td>
                        <td>{o.date}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <button className="link-btn small" onClick={() => saveXlsx("opening-stock.xlsx", [["SKU", "Item", "Warehouse", "Qty added", "Selling price", `Cost (${r.percent}%)`, "Value", "Opening qty after", "Opening rate after", "Date"], ...r.opening.rows.map((o) => [o.sku, o.name, o.warehouseName, o.addQty, o.price, o.cost, o.value, o.newOpening, o.newRate, o.date])])}>
                  Download the list
                </button>
              </>
            )}
          </div>

          {r.fromShopify?.length > 0 && (
            <div className="card" style={{ padding: 10, borderColor: "#1d4ed8" }}>
              <strong style={{ color: "#1d4ed8" }}>{r.fromShopify.length} SKUs are on Shopify but not in OrdexaGo</strong> ({r.fromShopify.reduce((s, m) => s + m.qty, 0)} units) — {done ? "created from Shopify and imported" : "Import creates them from their Shopify products (name, SKU, price, HSN, image) and imports their stock — already counted in the figures above."}
              <div>
                <button className="link-btn small" onClick={() => saveXlsx("skus-from-shopify.xlsx", [["SKU", "Name in file", "Shopify product", "Quantity", "Racks"], ...r.fromShopify.map((m) => [m.sku, m.name, m.shopifyTitle, m.qty, m.racks.join(", ")])])}>
                  Download the list
                </button>
              </div>
            </div>
          )}

          {r.missing.length > 0 && (
            <div className="card" style={{ padding: 10, borderColor: "#b91c1c" }}>
              <strong style={{ color: "#b91c1c" }}>⚠ {r.missing.length} SKUs are neither in OrdexaGo nor on Shopify</strong> ({r.missingQty} units) — skipped. Check these SKUs; once the items exist, import the same file again (what's already imported isn't repeated).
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

          {r.trackOn?.length > 0 && (
            <div className="card" style={{ padding: 10 }}>
              <strong>Inventory tracking will be turned on</strong> for {r.trackOn.length} item(s) that have stock on racks ({r.trackOn.map((t) => t.sku).join(", ")}). From then on, their invoices take stock out and post their cost.
            </div>
          )}

          {r.negatives?.length > 0 && (
            <div className="card" style={{ padding: 10 }}>
              <strong>{r.negatives.length} row(s) with negative stock</strong> → 10 units of virtual stock each ({r.negatives.map((n) => `${n.sku}: ${n.qty}`).join(", ")}).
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
                  {busy && step && <span className="small muted">{step}</span>}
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

function Opts({ opt, setOpt }) {
  return (
    <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }} className="small">
      <label>
        Cost = % of selling price
        <input type="number" min="1" max="100" step="0.5" value={opt.percent} onChange={(e) => setOpt({ ...opt, percent: e.target.value })} style={{ display: "block", width: 90 }} />
      </label>
      <label>
        Opening stock date
        <input type="date" value={opt.date} onChange={(e) => setOpt({ ...opt, date: e.target.value })} style={{ display: "block" }} />
      </label>
    </div>
  );
}
