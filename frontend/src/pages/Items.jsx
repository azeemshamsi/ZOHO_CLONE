import { useEffect, useState } from "react";
import { leaveTo } from "../lib/backNav";
import { Link, useNavigate, useParams } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { GST_RATES, UNITS } from "../lib/constants";
import { money, date, isoDate } from "../lib/format";
import { docLink } from "./Accounts";
import { useLocations } from "../lib/locations";
import { PageHeader, Spinner, Empty, Field, SearchBox, useDebounced, toast, Confirm } from "../components/ui";
import ShopifyLookup from "../components/ShopifyLookup";
import PackagePicker from "../components/PackagePicker";
import Icon from "../components/Icon";
import { LinkPicker } from "./Inventory";
import MergeItems from "../components/MergeItems";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";
import CopyFromCompany from "../components/CopyFromCompany";

export function ItemList() {
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("active");
  // Store (Shopify) items vs the rest, or by where they came from (remembered on this device).
  const [source, setSourceState] = useState(() => {
    try {
      return localStorage.getItem("itemSource") || "";
    } catch {
      return "";
    }
  });
  const setSource = (v) => {
    setSourceState(v);
    try {
      localStorage.setItem("itemSource", v);
    } catch {}
  };
  const dq = useDebounced(q);
  const navigate = useNavigate();
  const { user } = useAuth();
  const [merging, setMerging] = useState(false);
  const [v, setV] = useState(0);
  // Codes linked to another item that still show (they should be hidden behind the item they're linked to)
  const [linkedDup, setLinkedDup] = useState(null);
  useEffect(() => {
    if (user?.superadmin || user?.role === "admin") api.get("/items/linked-duplicates").then((r) => setLinkedDup(r.data)).catch(() => {});
  }, [v]);
  const hideLinked = async () => {
    const n = linkedDup?.retired?.length || 0;
    if (!window.confirm(`Hide ${n} code${n > 1 ? "s" : ""} already linked to another item?\n\n${linkedDup.retired.slice(0, 15).map((x) => `${x.sku || x.name} → ${x.into}`).join("\n")}${n > 15 ? "\n…" : ""}\n\nThey become inactive ("Linked to …"); their open orders move to the linked item. Nothing is deleted.`)) return;
    try {
      const { data } = await api.post("/items/linked-duplicates");
      toast(`${data.retired.length} linked code${data.retired.length === 1 ? "" : "s"} hidden`);
      setV((x) => x + 1);
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  useEffect(() => {
    api.get("/items", { params: { q: dq, status, source } }).then((r) => setRows(r.data));
  }, [dq, status, source, v]);

  return (
    <>
      <PageHeader title="Items">
        <select className="select-inline" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="active">Active Items</option>
          <option value="inactive">Inactive Items</option>
          <option value="">All Items</option>
        </select>
        <select
          className="select-inline"
          value={source}
          onChange={(e) => setSource(e.target.value)}
          title="Store items or where items came from"
        >
          <option value="">All sources</option>
          <option value="store">Shopify store items</option>
          <option value="not_store">Not on the store</option>
          <option value="from_shopify">Created from Shopify orders</option>
          <option value="tally">Imported from Tally</option>
          <option value="ordexago">Created in OrdexaGo</option>
          <option value="copy">Copied from another company</option>
          <option value="imported">Imported (Zoho / spreadsheet)</option>
          <option value="seller">Marketplace sellers' items</option>
        </select>
        <SearchBox value={q} onChange={setQ} placeholder="Search items" />
        {(user?.superadmin || user?.role === "admin") && (
          <button className="btn" onClick={() => setMerging(true)} title="Merge duplicates, e.g. a Tally item named AFR1449 into the Shopify SKU AFR1449">
            Merge duplicates
          </button>
        )}
        {linkedDup?.retired?.length > 0 && (
          <button className="btn" onClick={hideLinked} title="Codes already linked to another item that still show in the list">
            Hide linked codes ({linkedDup.retired.length})
          </button>
        )}
        <CopyFromCompany what="items" className="btn" onDone={() => setV((x) => x + 1)} />
        <Link to="/items/new" className="btn btn-primary">
          <Icon name="plus" size={16} /> New
        </Link>
      </PageHeader>
      {merging && <MergeItems onClose={() => setMerging(false)} onDone={() => setV((x) => x + 1)} />}
      {!rows ? (
        <Spinner />
      ) : rows.length === 0 ? (
        <>
        {q && (
          <div className="card">
            <strong>No items match “{q}”.</strong>
            <ShopifyLookup q={dq} onCreated={() => api.get("/items", { params: { q: dq, status, source } }).then((r) => setRows(r.data))} />
          </div>
        )}
        {!q && <Empty
          icon="box"
          title={q ? "No items match your search" : "Add the goods and services you sell"}
          text="Save prices, HSN/SAC codes and GST rates once, then pick them on invoices."
          action={
            <Link to="/items/new" className="btn btn-primary">
              New Item
            </Link>
          }
        />}
        </>
      ) : (
        <div className="card flush">
          <table className="table table-click">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>SKU</th>
                <th>HSN/SAC</th>
                <th>GST</th>
                <th className="num">Rate</th>
                <th className="num">Stock on Hand</th>
                <th className="num" title="Made to order / supplier stock shown on Shopify. Not in inventory or the books.">
                  Virtual stock
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((i) => (
                <tr key={i._id} onClick={() => navigate(`/items/${i._id}`)}>
                  <td className="strong link">
                    {i.name}
                    <SourceTag i={i} />
                    {i.description && <div className="muted small clamp">{i.description}</div>}
                  </td>
                  <td>{i.type === "goods" ? "Goods" : "Service"}</td>
                  <td>{i.sku}</td>
                  <td className="mono">{i.hsnSac}</td>
                  <td>{i.taxRate}%</td>
                  <td className="num">
                    {money(i.rate)}
                    {i.unit && <span className="muted small"> /{i.unit}</span>}
                  </td>
                  <td className="num">
                    {i.trackInventory ? (
                      <span className={i.stockOnHand <= (i.reorderLevel || 0) ? "text-danger strong" : ""} title={i.stockOnHand <= (i.reorderLevel || 0) ? "At or below reorder level" : ""}>
                        {i.stockOnHand} {i.unit}
                      </span>
                    ) : (
                      <span className="muted">—</span>
                    )}
                  </td>
                  <td className="num" onClick={(e) => e.stopPropagation()}>
                    {i.type === "goods" && !i.seller ? <VirtualStock item={i} /> : <span className="muted">—</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}

// Virtual stock, set right in the list: shown on Shopify (made to order / supplier stock), no effect on
// inventory or accounts.
function VirtualStock({ item }) {
  const [v, setV] = useState(item.virtualStock || 0);
  const [edit, setEdit] = useState(null);
  const save = async () => {
    const n = Math.max(0, Math.floor(Number(edit) || 0));
    setEdit(null);
    if (n === v) return;
    try {
      await api.put(`/items/${item._id}/virtual-stock`, { virtualStock: n });
      setV(n);
      toast(`Virtual stock ${n} for ${item.sku || item.name}`, "success");
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  if (edit !== null)
    return (
      <input
        type="number"
        min="0"
        autoFocus
        value={edit}
        style={{ width: 80, textAlign: "right" }}
        onChange={(e) => setEdit(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.target.blur();
          if (e.key === "Escape") setEdit(null);
        }}
      />
    );
  return (
    <button type="button" className="link-btn" title="Set virtual stock" onClick={() => setEdit(String(v))}>
      {v || "Add"}
    </button>
  );
}

const SOURCE_LABEL = { shopify: "Shopify", tally: "Tally", zoho: "Zoho", sheet: "Sheet", ordexago: "OrdexaGo" };
function SourceTag({ i }) {
  const src = i.source || (i.shopifyVariantId ? "shopify" : "");
  const linked = !i.shopifyVariantId && (i.shopifyLinks || []).length > 0;
  return (
    <>
      {SOURCE_LABEL[src] && (
        <span className="badge" style={{ marginLeft: 6, padding: "1px 7px", fontSize: 11 }} title="Where this item came from">
          {SOURCE_LABEL[src]}
        </span>
      )}
      {linked && (
        <span className="badge" style={{ marginLeft: 4, padding: "1px 7px", fontSize: 11 }} title="Linked to a Shopify listing">
          On store
        </span>
      )}
    </>
  );
}

export function ItemForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const [form, setForm] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const { warehouses } = useLocations();
  const [packages, setPackages] = useState([]);
  useEffect(() => {
    api.get("/shopify/package-types").then((r) => setPackages(r.data)).catch(() => {});
  }, []);

  useEffect(() => {
    if (id) {
      api.get(`/items/${id}`).then(({ data }) => {
        const { type, name, sku, unit, hsnSac, rate, purchaseRate, taxRate, description, active, trackInventory, openingStock, openingStockRate, openingStockDate, reorderLevel } = data;
        setForm({ type, name, sku, unit, hsnSac, rate, purchaseRate, taxRate, description, active, trackInventory: !!trackInventory, openingStock: openingStock || "", openingStockRate: openingStockRate || "", openingStockDate: openingStockDate ? openingStockDate.slice(0, 10) : "", reorderLevel: reorderLevel || "", openingWarehouse: data.openingWarehouse || "", packageType: data.packageType || "" });
      });
    } else {
      setForm({ type: "goods", name: "", sku: "", unit: "pcs", hsnSac: "", rate: "", purchaseRate: "", taxRate: 18, description: "", active: true, trackInventory: true, openingStock: "", openingStockRate: "", openingStockDate: isoDate(), reorderLevel: "", packageType: "" });
    }
  }, [id]);

  if (!form) return <Spinner />;
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });

  const submit = async (e) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const body = {
        ...form,
        rate: Number(form.rate || 0),
        purchaseRate: Number(form.purchaseRate || 0),
        taxRate: Number(form.taxRate),
        openingStock: Number(form.openingStock || 0),
        openingWarehouse: form.openingWarehouse || null,
        openingStockRate: Number(form.openingStockRate || 0),
        reorderLevel: Number(form.reorderLevel || 0),
        packageType: form.packageType || null,
      };
      if (id) await api.put(`/items/${id}`, body);
      else await api.post("/items", body);
      toast(id ? "Item updated" : "Item created");
      navigate(id ? `/items/${id}` : "/items");
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  const remove = async () => {
    try {
      await api.delete(`/items/${id}`);
      toast("Item deleted");
      leaveTo(navigate, "/items");
    } catch (e) {
      setConfirm(false);
      toast(errMsg(e), "error");
    }
  };

  return (
    <>
      <PageHeader title={id ? "Edit Item" : "New Item"} back="/items">
        {id && (
          <button className="icon-btn" title="Delete" onClick={() => setConfirm(true)}>
            <Icon name="trash" />
          </button>
        )}
      </PageHeader>
      <form className="card form" onSubmit={submit}>
        <div className="form-grid">
          <Field label="Type">
            <div className="radio-row">
              {["goods", "service"].map((t) => (
                <label key={t} className="radio">
                  <input type="radio" checked={form.type === t} onChange={() => setForm({ ...form, type: t })} />
                  {t === "goods" ? "Goods" : "Service"}
                </label>
              ))}
            </div>
          </Field>
          <Field label="Name" required>
            <input required autoFocus value={form.name} onChange={set("name")} />
          </Field>
          <div className="row-2">
            <Field label="SKU">
              <input value={form.sku} onChange={set("sku")} />
            </Field>
            <Field label="Unit">
              <input list="units" value={form.unit} onChange={set("unit")} />
              <datalist id="units">
                {UNITS.map((u) => (
                  <option key={u} value={u} />
                ))}
              </datalist>
            </Field>
          </div>
          <AiItemHelp form={form} setForm={setForm} />
          <div className="row-2">
            <Field label={form.type === "goods" ? "HSN Code" : "SAC Code"}>
              <input value={form.hsnSac} onChange={set("hsnSac")} className="mono" />
            </Field>
            <Field label="GST Rate" required>
              <select value={form.taxRate} onChange={set("taxRate")}>
                {GST_RATES.map((r) => (
                  <option key={r} value={r}>
                    GST {r}%
                  </option>
                ))}
              </select>
            </Field>
          </div>
        </div>
        <h4 className="section-title">Sales & Purchase</h4>
        <div className="form-grid">
          <div className="row-2">
            <Field label="Selling Price (₹)" required hint="Excluding GST">
              <input type="number" step="0.01" min="0" required value={form.rate} onChange={set("rate")} />
            </Field>
            <Field label="Cost Price (₹)">
              <input type="number" step="0.01" min="0" value={form.purchaseRate} onChange={set("purchaseRate")} />
            </Field>
          </div>
          <Field label="Description" hint="Shown on invoices under the item name">
            <textarea rows={3} value={form.description} onChange={set("description")} />
          </Field>
          {id && (
            <label className="check">
              <input type="checkbox" checked={form.active} onChange={set("active")} /> Active
            </label>
          )}
        </div>
        {form.type === "goods" && (
          <>
            <h4 className="section-title">Shipping</h4>
            <div className="form-grid">
              <Field label="Package type" hint={packages.length ? "Its packed weight and size are used when booking couriers and for courier rates" : "Add package types in Store → Package Types"}>
                <PackagePicker value={form.packageType} packages={packages} onChange={(v) => setForm((x) => ({ ...x, packageType: v }))} />
              </Field>
            </div>
            <h4 className="section-title">Inventory</h4>
            <div className="form-grid">
              <label className="check">
                <input type="checkbox" checked={form.trackInventory} onChange={set("trackInventory")} /> Track inventory for this item
              </label>
              {form.trackInventory && (
                <>
                  <p className="muted small">Bills add stock, invoices remove it, and its cost (FIFO) moves to Cost of Goods Sold when it's sold.</p>
                  <div className="row-2">
                    <Field label="Opening Stock" hint={form.unit ? `in ${form.unit}` : ""}>
                      <input type="number" step="any" min="0" value={form.openingStock} onChange={set("openingStock")} />
                    </Field>
                    <Field label="Opening Stock Rate per Unit (₹)">
                      <input type="number" step="0.01" min="0" value={form.openingStockRate} onChange={set("openingStockRate")} />
                    </Field>
                  </div>
                  <div className="row-2">
                    <Field label="Opening Stock As Of">
                      <input type="date" value={form.openingStockDate} onChange={set("openingStockDate")} />
                    </Field>
                    <Field label="Reorder Level" hint="Flagged when stock falls to this level">
                      <input type="number" step="any" min="0" value={form.reorderLevel} onChange={set("reorderLevel")} />
                    </Field>
                  </div>
                  {warehouses.length > 1 && (
                    <Field label="Opening Stock Warehouse">
                      <select value={form.openingWarehouse || ""} onChange={set("openingWarehouse")}>
                        <option value="">{warehouses.find((w) => w.primary)?.name} (primary)</option>
                        {warehouses
                          .filter((w) => !w.primary)
                          .map((w) => (
                            <option key={w._id} value={w._id}>
                              {w.name}
                            </option>
                          ))}
                      </select>
                    </Field>
                  )}
                </>
              )}
            </div>
          </>
        )}
        {error && <div className="alert alert-error">{error}</div>}
        <div className="form-footer">
          <button className="btn btn-primary" disabled={busy}>
            Save
          </button>
          <button type="button" className="btn" onClick={() => navigate("/items")}>
            Cancel
          </button>
        </div>
      </form>
      <Confirm open={confirm} title="Delete item?" text="This can't be undone." onConfirm={remove} onCancel={() => setConfirm(false)} />
    </>
  );
}

export function ItemDetail() {
  const { id } = useParams();
  const { warehouses } = useLocations();
  const [item, setItem] = useState(null);
  const [stock, setStock] = useState(null);
  useEffect(() => {
    api.get(`/items/${id}`).then((r) => setItem(r.data));
    api.get(`/items/${id}/stock`).then((r) => setStock(r.data));
  }, [id]);
  if (!item) return <Spinner />;
  const low = item.trackInventory && item.stockOnHand <= (item.reorderLevel || 0);
  const stat = (label, value, cls = "") => (
    <div className="stat">
      <div className="muted small">{label}</div>
      <div className={`stat-value ${cls}`}>{value}</div>
    </div>
  );
  return (
    <>
      <PageHeader title={item.name} subtitle={[item.type === "goods" ? "Goods" : "Service", item.sku && `SKU ${item.sku}`, item.hsnSac && `HSN/SAC ${item.hsnSac}`].filter(Boolean).join(" · ")} back="/items">
        {item.trackInventory && (
          <Link to={`/inventory-adjustments/new?item=${item._id}`} className="btn">
            Adjust Stock
          </Link>
        )}
        <Link to={`/items/${id}/edit`} className="btn btn-primary">
          Edit
        </Link>
      </PageHeader>
      <div className="card">
        <div className="stats-row">
          {stat("Selling Price", money(item.rate))}
          {stat("Cost Price", money(item.purchaseRate))}
          {stat("GST", `${item.taxRate}%`)}
          {item.trackInventory && (
            <>
              {stat("Stock on Hand", `${item.stockOnHand} ${item.unit}`, low ? "text-danger" : "")}
              {stat("Committed", `${item.committed} ${item.unit}`)}
              {stat("Available for Sale", `${item.available} ${item.unit}`)}
              {stat("Stock Value", money(item.stockValue))}
              {stat("Reorder Level", `${item.reorderLevel || 0} ${item.unit}`)}
            </>
          )}
        </div>
        {low && <div className="alert alert-warn">Stock is at or below the reorder level.</div>}
        {item.trackInventory && warehouses.length > 1 && (
          <table className="table" style={{ marginTop: 14, maxWidth: 520 }}>
            <thead>
              <tr>
                <th>Warehouse</th>
                <th className="num">Stock on Hand</th>
              </tr>
            </thead>
            <tbody>
              {warehouses.map((w) => (
                <tr key={w._id}>
                  <td>
                    {w.name} {w.primary && <span className="muted small">(primary)</span>}
                  </td>
                  <td className="num">
                    {item.byWarehouse?.[w._id] ?? 0} {item.unit}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {item.type === "goods" && <ShopifyLinks itemId={item._id} />}
      {item.trackInventory &&
        (!stock ? (
          <Spinner />
        ) : (
          <div className="card flush">
            <h3 className="card-title pad">Stock Movements</h3>
            <table className="table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Transaction</th>
                  <th>Number</th>
                  <th>Party / Reason</th>
                  <th className="num">In</th>
                  <th className="num">Out</th>
                  <th className="num">Cost / Unit</th>
                  <th className="num">Value</th>
                  <th className="num">Stock</th>
                  <th className="num">Stock Value</th>
                </tr>
              </thead>
              <tbody>
                {stock.moves.map((m, i) => (
                  <tr key={i}>
                    <td>{date(m.date)}</td>
                    <td>{m.type}</td>
                    <td>{m.type === "Opening Stock" ? "" : <Link to={m.type === "Inventory Adjustment" ? `/inventory-adjustments/${m.id}` : m.type === "Transfer Order" ? `/transfer-orders/${m.id}` : docLink(m.type, m.id)}>{m.number}</Link>}</td>
                    <td>{m.type === "Transfer Order" ? `${warehouses.find((w) => w._id === m.from)?.name || "?"} → ${warehouses.find((w) => w._id === m.to)?.name || "?"} (${m.transfer})` : m.party}</td>
                    <td className="num">{m.qtyIn || ""}</td>
                    <td className="num">{m.qtyOut || ""}</td>
                    <td className="num">{m.unitCost ? money(m.unitCost) : ""}</td>
                    <td className="num">{money(m.value)}</td>
                    <td className={`num ${m.qty < 0 ? "text-danger" : ""}`}>{m.qty}</td>
                    <td className="num">{money(m.stockValue)}</td>
                  </tr>
                ))}
                {!stock.moves.length && (
                  <tr>
                    <td colSpan={10} className="muted center">
                      No stock movements yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        ))}
    </>
  );
}

// Shopify listings that sell this item (its own listing plus linked ones, e.g. the same table listed 4 ways).
function ShopifyLinks({ itemId }) {
  const { user } = useAuth();
  const [d, setD] = useState(null);
  const [open, setOpen] = useState(false);
  const load = () => api.get(`/stock/${itemId}`).then((r) => setD(r.data)).catch(() => setD(false));
  useEffect(() => {
    if (can(user, "inventory")) load();
  }, [itemId]);
  if (!d) return null;
  return (
    <div className="card" style={{ marginTop: 14 }}>
      <div className="card-head">
        <h3 style={{ margin: 0, fontSize: 15 }}>Shopify listings</h3>
        {can(user, "inventory", "full") && (
          <button className="btn btn-sm" onClick={() => setOpen(true)}>
            Manage links
          </button>
        )}
      </div>
      <p className="muted small" style={{ margin: "4px 0 8px" }}>
        {d.shopifyVariantId ? "Has its own Shopify listing" : "No own Shopify listing"} · {d.links.length} linked listing{d.links.length === 1 ? "" : "s"}. Orders for linked listings use this item's stock, and its stock is pushed to all of them.
      </p>
      {d.links.length > 0 && (
        <ul className="plain-list small">
          {d.links.map((l) => (
            <li key={l.variantId}>
              {l.title} <span className="muted">{l.sku}</span> {d.pushed?.[l.variantId] !== undefined && <span className="muted">· Shopify stock {d.pushed[l.variantId]}</span>}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <LinkPicker
          item={{ _id: itemId, name: d.name, sku: d.sku, links: d.links, shopifyVariantId: d.shopifyVariantId }}
          onClose={() => setOpen(false)}
          onSaved={() => {
            setOpen(false);
            load();
          }}
        />
      )}
    </div>
  );
}

// ✨ AI: description, HSN code and GST rate suggested from the item's name (the user reviews before saving).
function AiItemHelp({ form, setForm }) {
  const { user } = useAuth();
  const [busy, setBusy] = useState(false);
  const [s, setS] = useState(null);
  const run = async () => {
    if (!String(form.name || "").trim()) return toast("Enter the item name first", "error");
    setBusy(true);
    try {
      const { data } = await api.post("/ai/item-suggest", { name: form.name, sku: form.sku || "", description: form.description || "", unit: form.unit || "", type: form.type || "" });
      setS(data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const apply = (what) => {
    setForm((f) => ({
      ...f,
      ...(what.includes("description") && s.description ? { description: s.description } : {}),
      ...(what.includes("hsn") && s.hsn ? { hsnSac: s.hsn } : {}),
      ...(what.includes("gst") && s.gstRate !== null && GST_RATES.includes(s.gstRate) ? { taxRate: s.gstRate } : {}),
    }));
    toast("Filled in — check it before saving");
  };
  if (!(user?.role === "admin" || user?.superadmin)) return null; // AI is for admins
  return (
    <div style={{ border: "1px dashed var(--border, #d1d5db)", borderRadius: 8, padding: "8px 12px", fontSize: 13.5 }}>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <button type="button" className="btn btn-sm" disabled={busy} onClick={run}>
          {busy ? "Thinking…" : "✨ Suggest description, HSN & GST"}
        </button>
        {!s && <span className="muted small">AI suggests from the item name — you check before saving.</span>}
      </div>
      {s && (
        <div style={{ marginTop: 8, display: "grid", gap: 6 }}>
          {s.description && (
            <div>
              <span className="muted small">Description:</span> {s.description}{" "}
              <button type="button" className="link-btn small" onClick={() => apply(["description"])}>
                Use
              </button>
            </div>
          )}
          {s.hsn && (
            <div>
              <span className="muted small">HSN:</span> <span className="mono">{s.hsn}</span> {s.hsnTitle && <span className="muted">— {s.hsnTitle}</span>} ·{" "}
              <span className="muted small">GST:</span> {s.gstRate}%{" "}
              <button type="button" className="link-btn small" onClick={() => apply(["hsn", "gst"])}>
                Use
              </button>
              <span className="muted small"> ({Math.round(s.confidence * 100)}% sure)</span>
            </div>
          )}
          {s.note && <div className="muted small">{s.note} Confirm HSN and GST rate with your CA if unsure.</div>}
          <div>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => apply(["description", "hsn", "gst"])}>
              Use all
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
