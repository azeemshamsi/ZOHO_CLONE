import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { Modal, toast } from "./ui";

// "Copy from another company": couriers and/or package types from a company where you're an admin.
// Shows nothing when there's no other company to copy from — and for anyone but the OrdexaGo owner.
export default function CopyFromCompany({ what = "both", onDone, className = "btn btn-sm" }) {
  const [sources, setSources] = useState(null);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ from: "", couriers: what === "couriers" || what === "both", packages: what === "packages" || what === "both", items: what === "items" });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/shopify/copy-sources").then((r) => setSources(r.data)).catch(() => setSources([]));
  }, []);
  if (!sources?.length) return null;
  const src = sources.find((s) => String(s._id) === f.from);
  const go = async () => {
    if (!f.from) return toast("Choose a company", "error");
    setBusy(true);
    try {
      const { data } = await api.post("/shopify/copy-from", f);
      const parts = [];
      if (f.couriers) parts.push(`${data.couriers} courier(s) copied${data.couriersSkipped ? `, ${data.couriersSkipped} already here` : ""}`);
      if (f.packages) parts.push(`${data.packages} package type(s) copied${data.packagesSkipped ? `, ${data.packagesSkipped} already here` : ""}`);
      if (f.items) parts.push(`${data.items} product(s) copied${data.itemsSkipped ? `, ${data.itemsSkipped} already here` : ""}`);
      toast(parts.join(" · "));
      setOpen(false);
      onDone?.();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <>
      <button type="button" className={className} onClick={() => setOpen(true)}>
        Copy from another company
      </button>
      {open && (
        <Modal open title="Copy from another company" onClose={() => setOpen(false)} footer={<><button className="btn" onClick={() => setOpen(false)}>Cancel</button><button className="btn btn-primary" disabled={busy || !f.from || (!f.couriers && !f.packages && !f.items)} onClick={go}>{busy ? "Copying… (products can take a minute)" : "Copy"}</button></>}>
          <label className="label-sm" htmlFor="copy-from">Company to copy from</label>
          <select id="copy-from" value={f.from} onChange={(e) => setF({ ...f, from: e.target.value })} style={{ width: "100%", marginBottom: 12 }}>
            <option value="">Choose…</option>
            {sources.map((s) => (
              <option key={s._id} value={s._id}>{s.name}</option>
            ))}
          </select>
          <label className="switch-row">
            <input type="checkbox" checked={f.couriers} onChange={(e) => setF({ ...f, couriers: e.target.checked })} /> Couriers{src ? ` (${src.couriers})` : ""} — with their logins, pickup address, settings and rate cards
          </label>
          <label className="switch-row">
            <input type="checkbox" checked={f.packages} onChange={(e) => setF({ ...f, packages: e.target.checked })} /> Package types{src ? ` (${src.packages})` : ""}
          </label>
          <label className="switch-row">
            <input type="checkbox" checked={f.items} onChange={(e) => setF({ ...f, items: e.target.checked })} /> Products{src ? ` (${src.items})` : ""} — name, SKU, HSN, GST, prices, unit, description, image, category, weight, package type. No stock, no Shopify or Amazon links.
          </label>
          <p className="muted small" style={{ marginTop: 10 }}>Anything already here is skipped (products by SKU, or by name when there's no SKU; the rest by name), so copying twice adds nothing twice. A custom courier's stock of pre-printed AWB numbers isn't copied, so the same AWB is never used by both companies. Check each courier's pickup address afterwards if this company ships from somewhere else.</p>
        </Modal>
      )}
    </>
  );
}
