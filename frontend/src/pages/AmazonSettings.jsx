import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Field, toast } from "../components/ui";
import SearchSelect from "../components/SearchSelect";
import { useAuth } from "../lib/auth";

// Store → Amazon: connect the Amazon seller account (Selling Partner API) so self-ship and Easy Ship orders
// come into Store → Orders, tracking goes back to Amazon, and orders are invoiced when shipped.

const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : "");

function Guide() {
  return (
    <div className="card" style={{ marginBottom: 18 }}>
      <h4 className="section-title" style={{ marginTop: 0 }}>
        How to get your Amazon API keys (one time, about 15 minutes)
      </h4>
      <ol className="small" style={{ lineHeight: 1.7, paddingLeft: 18, margin: 0 }}>
        <li>
          Sign in to <strong>Seller Central (sellercentral.amazon.in)</strong> as the <em>primary account user</em>. Open <strong>Apps and Services → Develop Apps</strong>. The first time, Amazon asks you to register as a developer: choose <em>Private developer — I build apps for my own company</em>, fill in your contact details and tick these roles:
          <div style={{ margin: "4px 0 4px 10px" }}>
            <strong>Inventory and Order Tracking</strong> (orders, tracking), <strong>Amazon Fulfillment</strong> (Easy Ship pickups and labels), <strong>Selling Partner Insights</strong>, and the restricted role <strong>Direct-to-Consumer Shipping</strong> (buyer name, phone and address — needed to book your own couriers).
          </div>
          For the restricted role Amazon asks how you protect customer data: OrdexaGo stores addresses only to ship the order, on your own encrypted server, with role-based staff logins. Approval takes a few days; orders still come in meanwhile, just without addresses.
        </li>
        <li>
          Once approved, in <strong>Develop Apps</strong> click <strong>Add new app client</strong>: name it "OrdexaGo", API type <strong>SP API</strong>, tick the same roles, and save.
        </li>
        <li>
          On the app's row click <strong>View</strong> under <em>LWA credentials</em> and copy the <strong>Client identifier</strong> (amzn1.application-oa2-client…) and <strong>Client secret</strong>.
        </li>
        <li>
          Click the arrow next to <strong>Edit App</strong> → <strong>Authorize</strong> → <strong>Authorize app</strong>. Copy the <strong>Refresh token</strong> (starts with Atzr|). It doesn't expire unless you revoke it.
        </li>
        <li>
          Your <strong>Seller ID (Merchant Token)</strong> is under <strong>Settings → Account Info → Your Merchant Token</strong> (needed for Easy Ship labels).
        </li>
        <li>Paste all four below and click Save &amp; Connect. OrdexaGo checks them with Amazon straight away.</li>
      </ol>
      <p className="muted small" style={{ marginBottom: 0 }}>
        Treat the client secret and refresh token like a password. If they were ever shared, rotate the secret in Develop Apps and authorise again.
      </p>
    </div>
  );
}

// Stock to Amazon: the company's available stock to its self-ship Amazon listings (matched by SKU), every 15 min.
function StockToAmazon({ a, onSaved }) {
  const st = a.stockSync || {};
  const [buffer, setBuffer] = useState(String(st.buffer ?? 0));
  const [rows, setRows] = useState(null);
  const [items, setItems] = useState([]);
  const [filter, setFilter] = useState("send");
  const [linking, setLinking] = useState(null); // Amazon SKU being linked
  const [pick, setPick] = useState("");
  const [busy, setBusy] = useState("");
  const preview = async () => {
    setBusy("preview");
    try {
      const { data } = await api.post("/amazon-orders/stock/preview");
      setRows(data.rows);
      setItems(data.items || []);
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy("");
  };
  const save = async (on) => {
    if (on && !st.on && !window.confirm("OrdexaGo will now change the quantity on your self-ship Amazon listings every 15 minutes, as in the preview. Go ahead?")) return;
    setBusy("save");
    try {
      const { data } = await api.put("/amazon-orders/stock", { on, buffer: Math.max(0, parseInt(buffer, 10) || 0) });
      onSaved(data);
      toast(on ? "Stock to Amazon is on" : st.on ? "Stock to Amazon is off" : "Saved");
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy("");
  };
  const link = async (amazonSku, itemId) => {
    setBusy("link");
    try {
      const { data } = await api.post("/amazon-orders/stock/link", { amazonSku, itemId });
      setRows(data.rows);
      setItems(data.items || items);
      setLinking(null);
      setPick("");
      toast(itemId ? `${amazonSku} linked` : `${amazonSku} unlinked`);
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy("");
  };
  const fromShopify = async () => {
    const skus = rows.filter((r) => r.mfn && !r.item).map((r) => r.sku);
    if (!window.confirm(`Look up these ${skus.length} Amazon SKUs on Shopify and create the OrdexaGo items for the ones found (with no stock)?`)) return;
    setBusy("shopify");
    try {
      const { data } = await api.post("/amazon-orders/stock/from-shopify", { skus });
      setRows(data.rows);
      setItems(data.items || items);
      toast(`${data.created} items created from Shopify; ${data.notOnShopify} SKUs aren't on Shopify`);
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy("");
  };
  const send = rows?.filter((r) => !r.skip) || [];
  const skipped = rows?.filter((r) => r.skip) || [];
  const reasons = skipped.reduce((m, r) => ((m[r.skip] = (m[r.skip] || 0) + 1), m), {});
  const shown = !rows ? [] : filter === "send" ? send : filter === "all" ? rows : rows.filter((r) => r.skip === filter);
  const itemOptions = items.map((i) => ({ value: i._id, label: i.name, sub: `${i.sku || "no SKU"} · ${i.sync ? `Shopify gets ${i.available}` : i.tracked ? `available ${i.available}` : "no stock tracking, no Shopify sync — won't get stock"}`, search: i.sku }));
  return (
    <div className="card" style={{ marginTop: 18 }}>
      <h4 className="section-title" style={{ marginTop: 0 }}>
        Stock to Amazon
        <span className={`pill ${st.on ? "pill-green" : ""}`}>{st.on ? "On — every 15 min" : "Off"}</span>
      </h4>
      <p className="small muted" style={{ marginTop: 0 }}>
        Sends each self-ship Amazon listing the same quantity OrdexaGo sends to Shopify for its item (items with Shopify sync on — stock, or virtual stock for made-to-order items), or the item's available stock if it doesn't sync to Shopify; less the number below. FBA listings, SKUs with no OrdexaGo item and items with neither stock tracking nor Shopify sync are never changed. Needs the Seller ID (Merchant Token) above.
      </p>
      <div style={{ display: "flex", gap: 10, alignItems: "end", flexWrap: "wrap" }}>
        <Field label="Keep back (pieces per SKU)">
          <input type="number" min="0" value={buffer} onChange={(e) => setBuffer(e.target.value)} style={{ width: 120 }} />
        </Field>
        <button type="button" className="btn" disabled={!!busy} onClick={preview}>
          {busy === "preview" ? "Reading Amazon listings…" : "Preview"}
        </button>
        {st.on ? (
          <>
            <button type="button" className="btn" disabled={!!busy} onClick={() => save(true)}>
              Save buffer
            </button>
            <button type="button" className="btn" disabled={!!busy} onClick={() => save(false)}>
              Turn off
            </button>
          </>
        ) : (
          <button type="button" className="btn btn-primary" disabled={!!busy || !rows} title={rows ? "" : "Preview first"} onClick={() => save(true)}>
            Turn on
          </button>
        )}
      </div>
      {st.finishedAt && (
        <div className="small" style={{ marginTop: 8 }}>
          Last run {new Date(st.finishedAt).toLocaleString("en-IN")}: {st.updated || 0} updated{st.failed ? `, ${st.failed} failed` : ""}
          {st.error && <div className="text-red">{st.error}</div>}
          {(st.errors || []).map((e) => (
            <div key={e} className="text-red">
              {e}
            </div>
          ))}
        </div>
      )}
      {rows && (
        <div style={{ marginTop: 12 }}>
          <div className="small" style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            Show:
            {[["send", `Will get stock (${send.length})`], ...Object.entries(reasons).map(([k, n]) => [k, `${k} (${n})`]), ["all", `All (${rows.length})`]].map(([k, l]) => (
              <button key={k} type="button" className={`btn btn-sm ${filter === k ? "btn-primary" : ""}`} onClick={() => setFilter(k)}>
                {l}
              </button>
            ))}
          </div>
          {filter === "No OrdexaGo item with this SKU" && (
            <p className="small muted" style={{ margin: "6px 0 0" }}>
              No OrdexaGo item has this SKU. If the product is on Shopify with the same SKU but was never ordered since OrdexaGo started, it has no item yet: <strong>Create from Shopify</strong> makes those items (with no stock). If Amazon's SKU differs, click <strong>Link to an item</strong> and choose the item it is.
              <br />
              <button type="button" className="btn btn-sm" style={{ marginTop: 6 }} disabled={!!busy} onClick={fromShopify}>
                {busy === "shopify" ? "Creating from Shopify…" : `Create from Shopify (${rows.filter((r) => r.mfn && !r.item).length} SKUs)`}
              </button>
            </p>
          )}
          <div className="table-wrap" style={{ maxHeight: 460, overflow: "auto", marginTop: 6 }}>
            <table className="table small">
              <thead>
                <tr>
                  <th>Amazon SKU</th>
                  <th>OrdexaGo item</th>
                  <th className="num">OrdexaGo qty</th>
                  <th className="num">Will send</th>
                  <th className="num">Amazon now</th>
                </tr>
              </thead>
              <tbody>
                {shown.slice(0, 500).map((r) => (
                  <tr key={r.sku} className={r.skip && r.skip !== "No OrdexaGo item with this SKU" ? "muted" : ""}>
                    <td>
                      {r.sku}
                      {r.title && <div className="muted">{r.title.slice(0, 60)}</div>}
                    </td>
                    <td style={{ minWidth: 260 }}>
                      {linking === r.sku ? (
                        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                          <div style={{ flex: 1 }}>
                            <SearchSelect value={pick} options={itemOptions} onChange={setPick} placeholder="Type the item's name or SKU…" autoFocus />
                          </div>
                          <button type="button" className="btn btn-sm btn-primary" disabled={!pick || busy === "link"} onClick={() => link(r.sku, pick)}>
                            Link
                          </button>
                          <button type="button" className="btn btn-sm" onClick={() => (setLinking(null), setPick(""))}>
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <>
                          {r.item || "—"}
                          {r.itemSku && r.itemSku !== r.sku && <div className="muted">OrdexaGo SKU {r.itemSku}</div>}
                          {r.linked ? (
                            <div>
                              <span className="pill">Linked</span>{" "}
                              <button type="button" className="link-btn small" disabled={!!busy} onClick={() => link(r.sku, "")}>
                                Unlink
                              </button>
                            </div>
                          ) : (
                            r.mfn &&
                            !r.item && (
                              <div>
                                <button type="button" className="link-btn small" disabled={!!busy} onClick={() => (setLinking(r.sku), setPick(""))}>
                                  Link to an item
                                </button>
                              </div>
                            )
                          )}
                        </>
                      )}
                    </td>
                    <td className="num">
                      {r.skip ? "" : r.available}
                      {!r.skip && <div className="muted">{r.from === "shopify" ? "same as Shopify" : "stock"}</div>}
                    </td>
                    <td className="num">{r.skip ? <span className="muted">{r.skip}</span> : <strong className={r.send !== r.amazonQty ? "text-blue" : ""}>{r.send}</strong>}</td>
                    <td className="num">{r.amazonQty ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {shown.length > 500 && <div className="small muted">First 500 of {shown.length} shown.</div>}
          </div>
        </div>
      )}
    </div>
  );
}

// Seller Flex: Amazon's courier collects from your own warehouse (e.g. KNSF). One shared stock figure.
function SellerFlex({ a, onSaved }) {
  const f = a.flex || {};
  const [loc, setLoc] = useState(f.locationId || "");
  const [buffer, setBuffer] = useState(String(f.buffer ?? 0));
  const [orders, setOrders] = useState(f.orders !== false);
  const [stock, setStock] = useState(!!f.stock);
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState("");
  const save = async (on) => {
    if (on && stock && !f.stock && !window.confirm("OrdexaGo will set the quantity at your Seller Flex warehouse every 15 minutes, from the same stock as your other channels. Go ahead?")) return;
    setBusy("save");
    try {
      const { data } = await api.put("/amazon-orders/flex", { on, locationId: loc.trim(), orders, stock, buffer: Math.max(0, parseInt(buffer, 10) || 0) });
      onSaved(data);
      toast(on ? "Seller Flex is on" : f.on ? "Seller Flex is off" : "Saved");
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy("");
  };
  const preview = async () => {
    setBusy("preview");
    try {
      const { data } = await api.get("/amazon-orders/flex/stock-preview");
      setRows(data.rows);
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy("");
  };
  const run = async () => {
    setBusy("run");
    try {
      const { data } = await api.post("/amazon-orders/flex/sync");
      const o = data.orders || {};
      const s = data.stock || {};
      toast(`Orders: ${o.skipped ? "off" : `${o.created || 0} new, ${o.updated || 0} updated`} · Stock: ${s.skipped ? "off" : `${s.updated || 0} sent, ${s.unknown || 0} not at the warehouse, ${s.failed || 0} failed`}`);
      if (s.errors?.length) toast(s.errors[0], "error");
      const { data: acc } = await api.get("/amazon-orders/account");
      onSaved(acc);
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy("");
  };
  const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "never");
  return (
    <div className="card" style={{ marginTop: 18 }}>
      <h4 className="section-title" style={{ marginTop: 0 }}>
        Seller Flex {f.on ? <span className="badge badge-green">On</span> : <span className="badge">Off</span>}
      </h4>
      <p className="muted small" style={{ marginTop: 0 }}>
        Seller Flex orders come into Orders with a <strong>Seller Flex</strong> badge. Pack them with <em>Pack &amp; Amazon label</em>: Amazon gives the label and tracking, and its courier collects. OrdexaGo makes the invoice in your books as for other Amazon orders. The quantity at the Flex warehouse is the same stock figure your other channels get, minus the keep-back. This needs Amazon's <em>Direct-to-Consumer Shipping (Restricted)</em> role on the app; until Amazon approves it, runs will say access was refused.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
        <Field label="Warehouse (location) ID">
          <input value={loc} onChange={(e) => setLoc(e.target.value)} placeholder="e.g. KNSF" />
        </Field>
        <Field label="Keep back (units per SKU)">
          <input type="number" min="0" value={buffer} onChange={(e) => setBuffer(e.target.value)} />
        </Field>
        <Field label="Orders">
          <label className="row" style={{ gap: 6 }}>
            <input type="checkbox" checked={orders} onChange={(e) => setOrders(e.target.checked)} /> Bring Flex orders in
          </label>
        </Field>
        <Field label="Stock">
          <label className="row" style={{ gap: 6 }}>
            <input type="checkbox" checked={stock} onChange={(e) => setStock(e.target.checked)} /> Send stock to the warehouse
          </label>
        </Field>
      </div>
      <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
        {f.on ? (
          <>
            <button className="btn btn-primary" disabled={!!busy} onClick={() => save(true)}>
              Save
            </button>
            <button className="btn" disabled={!!busy} onClick={run}>
              {busy === "run" ? "Running…" : "Run now"}
            </button>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => save(false)}>
              Turn off
            </button>
          </>
        ) : (
          <button className="btn btn-primary" disabled={!!busy || !loc.trim()} onClick={() => save(true)}>
            Turn Seller Flex on
          </button>
        )}
        <button className="btn" disabled={!!busy} onClick={preview}>
          {busy === "preview" ? "Working…" : "Preview stock"}
        </button>
      </div>
      {f.on && (
        <p className="muted small" style={{ marginBottom: 0 }}>
          Orders last checked: {when(f.ordersRun?.at)}
          {f.ordersRun?.error ? ` — ${f.ordersRun.error}` : ""} · Stock last sent: {when(f.stockRun?.at)}
          {f.stockRun ? ` (${f.stockRun.updated || 0} sent, ${f.stockRun.failed || 0} failed)` : ""} · {f.pushedCount || 0} SKUs at the warehouse
          {f.unknownCount ? `, ${f.unknownCount} SKUs Amazon doesn't stock there (skipped)` : ""}
        </p>
      )}
      {rows && (
        <div className="table-wrap" style={{ maxHeight: 360, overflow: "auto", marginTop: 10 }}>
          <table className="table small">
            <thead>
              <tr>
                <th>SKU</th>
                <th>Item</th>
                <th className="num">Send</th>
                <th>From</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.sku}>
                  <td>{r.sku}</td>
                  <td>{r.item}</td>
                  <td className="num">{r.send}</td>
                  <td className="muted">{r.from === "shopify" ? "same as Shopify" : "stock"}</td>
                </tr>
              ))}
              {!rows.length && (
                <tr>
                  <td colSpan={4} className="muted">
                    No items to send.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default function AmazonSettings() {
  const { organization } = useAuth();
  const [a, setA] = useState(undefined);
  const [f, setF] = useState(null);
  const [ledgers, setLedgers] = useState([]);
  const [busy, setBusy] = useState(false);
  const poll = useRef();
  const [uris, setUris] = useState(null);
  const [check, setCheck] = useState(null);
  const runCheck = async () => {
    setCheck({ running: true });
    try {
      const orderId = (window.prompt("Optional: an Amazon order number from Seller Central to look up (e.g. 403-1234567-1234567). Leave blank to skip.") || "").trim();
      const { data } = await api.post("/amazon-orders/check", { orderId });
      setCheck(data);
    } catch (err) {
      setCheck(null);
      toast(errMsg(err), "error");
    }
  };
  const connectAmazon = async () => {
    setBusy(true);
    try {
      const { data } = await api.post("/amazon-orders/oauth/start", { appId: f.appId, clientId: f.clientId, clientSecret: f.clientSecret });
      window.location.href = data.url; // Seller Central: log in with the selling account and confirm
    } catch (err) {
      toast(errMsg(err), "error");
      setBusy(false);
    }
  };
  const fill = (x) => {
    setA(x);
    setF({ name: x?.name || "Amazon.in", sellerId: x?.sellerId || "", clientId: x?.clientId || "", appId: x?.appId || "", clientSecret: "", refreshToken: "", syncFrom: day(x?.syncFrom) || day(Date.now() - 7 * 86400000), autoSync: x?.autoSync !== false, invoiceBy: x?.invoiceBy || "ordexago", invoiceStatus: x?.invoiceStatus || "sent", invoiceWhen: x?.invoiceWhen || "staff", ledger: x?.ledger || "", shippingSac: x?.shippingSac || "996812" });
  };
  const load = () => api.get("/amazon-orders/account").then((r) => (fill(r.data), r.data));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
    api
      .get("/accounts")
      .then((r) => setLedgers(r.data.filter((x) => x.ledgerKind === "sales" || (x.group === "Income" && x.active !== false))))
      .catch(() => {});
    api
      .get("/amazon-orders/oauth/uris")
      .then((r) => setUris(r.data))
      .catch(() => {});
    // back from "Connect with Amazon"
    const q = new URLSearchParams(window.location.search);
    if (q.get("amazon") === "connected") toast("Amazon connected — orders are coming in");
    if (q.get("amazon") === "error") toast(`Connect with Amazon: ${q.get("why") || "didn't finish"}`, "error");
    if (q.get("amazon")) window.history.replaceState(null, "", window.location.pathname);
    return () => clearTimeout(poll.current);
  }, []);
  const watch = () => {
    poll.current = setTimeout(async () => {
      const x = await load();
      if (x?.sync?.running) watch();
      else if (x?.sync?.error) toast(`Amazon sync failed: ${x.sync.error}`, "error");
      else if (x) toast(`Amazon: ${x.sync.created} new, ${x.sync.updated} updated${x.sync.invoiced ? `, ${x.sync.invoiced} invoiced` : ""}`);
    }, 1500);
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.value });
  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    try {
      const { data } = await api.put("/amazon-orders/account", { ...f, syncFrom: f.syncFrom || null });
      fill(data);
      toast(data.connected ? "Amazon connected" : "Saved");
      if (data.sync?.running || (data.connected && !a?.connected)) watch();
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy(false);
  };
  const sync = async (full) => {
    try {
      await api.post("/amazon-orders/sync", { full });
      setA({ ...a, sync: { ...(a.sync || {}), running: true } });
      watch();
    } catch (err) {
      toast(errMsg(err), "error");
    }
  };
  if (a === undefined || !f) return <Spinner />;
  const s = a?.sync || {};
  return (
    <>
      <PageHeader title="Amazon" subtitle={`Self-ship and Easy Ship orders of ${organization?.name || "this company"} in Store → Orders`} back="/shopify-orders">
        {a?.connected && (
          <>
            <button className="btn" disabled={s.running} onClick={() => sync(true)} title="Fetch every order from the 'bring in orders from' date again">
              Full re-sync
            </button>
            <button className="btn btn-primary" disabled={s.running} onClick={() => sync(false)}>
              {s.running ? `Syncing… ${s.fetched || 0}` : "Sync Orders"}
            </button>
          </>
        )}
      </PageHeader>
      {!a?.connected && <Guide />}
      {a?.connected && (
        <div className="card" style={{ marginBottom: 18 }}>
          <div>
            <span className="pill pill-green">Connected</span> {a.lastSyncAt ? `Last synced ${new Date(a.lastSyncAt).toLocaleString("en-IN")}` : "Not synced yet"}
            {a.autoSync ? " · syncs every 15 min" : ""} · <Link to="/shopify-orders?tab=new">See orders</Link>
          </div>
          {!s.running && s.finishedAt && !s.error && (
            <div className="muted small">
              Last run: {s.fetched} orders read, {s.created} new, {s.updated} updated{s.invoiced ? `, ${s.invoiced} invoiced` : ""}
            </div>
          )}
          {s.error && <div className="text-red small">Last sync failed: {s.error}</div>}
          {a.ordersApi?.version === "v0" && (
            <div className="muted small">Orders come through Amazon's Orders API v0 (Amazon refuses the newer 2026-01-01 version for this app; OrdexaGo tries it again daily). Amazon doesn't give tracking numbers for orders shipped from Seller Central through v0.</div>
          )}
          {a.pii && !a.pii.ok && a.pii.checkedAt && (
            <div className="alert alert-warn small" style={{ marginTop: 8 }}>
              Amazon isn't giving buyer names, phones and addresses yet, so self-ship orders can't be booked with your couriers. Add the restricted <strong>Direct-to-Consumer Shipping</strong> role to the app in Seller Central (Develop Apps), then authorise it again and paste the new refresh token here. Easy Ship orders work without it.
            </div>
          )}
        </div>
      )}
      <form className="card form" onSubmit={save}>
        <h4 className="section-title" style={{ marginTop: 0 }}>
          Connection
          <span className={`pill ${a?.connected ? "pill-green" : ""}`}>{a?.connected ? "Connected" : "Not connected"}</span>
        </h4>
        <div className="form-grid">
          <div className="row-2">
            <Field label="LWA client ID" required hint="Develop Apps → your app → LWA credentials">
              <input value={f.clientId} onChange={set("clientId")} autoComplete="off" placeholder="amzn1.application-oa2-client…" />
            </Field>
            <Field label="LWA client secret" required={!a?.hasSecret} hint={a?.hasSecret ? "Saved. Leave blank to keep it." : ""}>
              <input type="password" value={f.clientSecret} onChange={set("clientSecret")} autoComplete="new-password" />
            </Field>
          </div>
          <div className="card" style={{ background: "var(--bg-soft, #f6f7f9)" }}>
            <strong>Connect with Amazon</strong>
            <p className="small muted" style={{ margin: "4px 0 8px" }}>
              For an app registered in the Solution Provider Portal: your selling account authorises it on Amazon's page and OrdexaGo keeps the refresh token — nothing to copy. Once, paste these two addresses in the Solution Provider Portal → your app → Edit App (OAuth Login URI and OAuth Redirect URI).
            </p>
            {uris && (
              <div className="small" style={{ display: "grid", gap: 4, marginBottom: 8 }}>
                {[
                  ["OAuth Login URI", uris.loginUri],
                  ["OAuth Redirect URI", uris.redirectUri],
                ].map(([l, v]) => (
                  <div key={l} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                    <span style={{ minWidth: 140 }}>{l}</span>
                    <code style={{ wordBreak: "break-all" }}>{v}</code>
                    <button type="button" className="link-btn small" onClick={() => navigator.clipboard?.writeText(v).then(() => toast("Copied"))}>
                      Copy
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="row-2">
              <Field label="App ID" hint="Solution Provider Portal → app list (amzn1.sp.solution…)">
                <input value={f.appId} onChange={set("appId")} autoComplete="off" placeholder="amzn1.sp.solution…" />
              </Field>
              <div style={{ alignSelf: "end", paddingBottom: 6 }}>
                <button type="button" className="btn btn-primary" disabled={busy || !f.appId || !f.clientId || (!a?.hasSecret && !f.clientSecret)} onClick={connectAmazon}>
                  Connect with Amazon
                </button>
              </div>
            </div>
            {a?.oauth?.connectedAt && <p className="small muted">Connected through Amazon on {new Date(a.oauth.connectedAt).toLocaleString("en-IN")}{a.oauth.by ? ` by ${a.oauth.by}` : ""}.</p>}
          </div>
          <div className="row-2">
            <Field label="Refresh token" required={!a?.hasRefreshToken} hint={a?.hasRefreshToken ? "Saved. Leave blank to keep it." : "From Authorize app (starts with Atzr|)"}>
              <input type="password" value={f.refreshToken} onChange={set("refreshToken")} autoComplete="new-password" />
            </Field>
            <Field label="Seller ID (Merchant Token)" hint="Settings → Account Info. Needed for Easy Ship labels.">
              <input value={f.sellerId} onChange={set("sellerId")} autoComplete="off" />
            </Field>
          </div>
          <div className="row-2">
            <Field label="Bring in orders from" hint="Self-ship (MFN) and Easy Ship orders placed from this date. FBA orders are not brought in.">
              <input type="date" value={f.syncFrom} onChange={set("syncFrom")} />
            </Field>
            <label className="check" style={{ alignSelf: "end", paddingBottom: 10 }}>
              <input type="checkbox" checked={f.autoSync} onChange={set("autoSync")} /> Sync new orders every 15 minutes
            </label>
          </div>
        </div>

        <h4 className="section-title">Invoices</h4>
        <div className="form-grid">
          <Field label="Who issues the invoice to the buyer">
            <select value={f.invoiceBy} onChange={set("invoiceBy")}>
              <option value="ordexago">OrdexaGo — invoice the orders here</option>
              <option value="amazon">Amazon (Amazon tax invoicing) — bring them in with the monthly MTR import</option>
            </select>
          </Field>
          {f.invoiceBy === "ordexago" ? (
            <div className="alert alert-info small">
              Orders placed from {a?.invoiceFrom ? new Date(a.invoiceFrom).toLocaleDateString("en-IN") : "today"} are invoiced in this company — {f.invoiceWhen === "auto" ? "by themselves when you book the courier or schedule the Easy Ship pickup (or when Amazon reports them shipped)" : "by staff with Invoice in Store → Orders, as for Shopify orders"}. Each line goes to the Invoice Sale ledger for its GST rate (registered or not, UP or outside UP), as Store invoices. Consumers go to customer "Amazon B2C", Amazon Business buyers to their GSTIN. The monthly MTR import (Sales → Amazon Sales) then skips these orders and only tags them with Amazon's invoice number for the GSTR-1 check. If Amazon also issues invoices for you (Amazon tax invoicing is on in Seller Central), choose Amazon instead so the sale isn't invoiced twice.
            </div>
          ) : (
            <div className="alert alert-info small">Orders are processed here but not invoiced; import Amazon's MTR every month under Sales → Amazon Sales.</div>
          )}
          {f.invoiceBy === "ordexago" && (
            <div className="row-2">
              <Field label="Sales ledger for lines without a GST-rate ledger" hint="Lines normally go to their Invoice Sale @ x% ledger; blank uses (or creates) Amazon Sales">
                <select value={f.ledger} onChange={set("ledger")}>
                  <option value="">Amazon Sales</option>
                  {ledgers
                    .filter((l) => l.name !== "Amazon Sales")
                    .map((l) => (
                      <option key={l.code || l._id} value={l.code || l._id}>
                        {l.name}
                      </option>
                    ))}
                </select>
              </Field>
              <Field label="When to invoice">
                <select value={f.invoiceWhen} onChange={set("invoiceWhen")}>
                  <option value="staff">Staff press Invoice (as Shopify orders)</option>
                  <option value="auto">By itself when the order ships</option>
                </select>
              </Field>
              <Field label="Create invoices as">
                <select value={f.invoiceStatus} onChange={set("invoiceStatus")}>
                  <option value="sent">Final (posted)</option>
                  <option value="draft">Draft</option>
                </select>
              </Field>
            </div>
          )}
        </div>
        {check?.steps && (
          <div className="card small" style={{ marginTop: 12 }}>
            <strong>Amazon access check</strong>
            {check.steps.map((s) => (
              <div key={s.name} style={{ marginTop: 6 }}>
                <span className={`pill ${s.ok ? "pill-green" : "pill-red"}`}>{s.ok ? "OK" : "Refused"}</span> {s.name}
                {s.detail && <div className={s.ok ? "muted" : "text-red"} style={{ wordBreak: "break-word" }}>{s.detail}</div>}
              </div>
            ))}
          </div>
        )}
        <div className="form-footer">
          <button className="btn btn-primary" disabled={busy}>
            {busy ? "Checking with Amazon…" : "Save & Connect"}
          </button>
          {a?.hasSecret && a?.hasRefreshToken && (
            <button type="button" className="btn" disabled={busy || check?.running} onClick={runCheck} title="Only reads from Amazon; changes nothing">
              {check?.running ? "Checking…" : "Check Amazon access"}
            </button>
          )}
          {a && (
            <button type="button" className="btn btn-ghost" onClick={() => window.confirm("Disconnect Amazon? Orders already in OrdexaGo stay.") && api.delete("/amazon-orders/account").then(() => load())}>
              Disconnect
            </button>
          )}
        </div>
      </form>
      {a?.connected && <StockToAmazon a={a} onSaved={(d) => (fill(d), setA(d))} />}
      {a?.connected && <SellerFlex a={a} onSaved={(d) => (fill(d), setA(d))} />}
      {a?.connected && (
        <div className="card small" style={{ marginTop: 18 }}>
          <h4 className="section-title" style={{ marginTop: 0 }}>
            How Amazon orders work in OrdexaGo
          </h4>
          <ul style={{ paddingLeft: 18, margin: 0, lineHeight: 1.7 }}>
            <li>
              <strong>Self-ship</strong> orders: book them like Shopify orders (Ship → courier). The AWB and courier are sent to Amazon at once, so the buyer can track it. If that fails the order shows <em>Confirm on Amazon</em>.
            </li>
            <li>
              <strong>Easy Ship</strong> orders: click <em>Easy Ship</em>, choose the package and a pickup slot. Amazon's courier collects it; print <em>Amazon label</em> from the order.
            </li>
            <li>Cancellations and orders you ship from Seller Central update here on the next sync. Pending (payment not confirmed) orders appear once Amazon releases them.</li>
            <li>Returns: mark the return as with Shopify orders; if OrdexaGo made the invoice, closing the return makes the credit note.</li>
          </ul>
        </div>
      )}
    </>
  );
}
