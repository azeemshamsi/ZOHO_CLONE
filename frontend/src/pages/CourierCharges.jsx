import { useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";
import { money } from "../lib/format";
import { PageHeader, Spinner, toast } from "../components/ui";

// Store → Courier Charges: charge at booking (with weight and size) for each AWB against the courier's bill.
// Upload the bill (PDF / CSV / Excel) → each AWB matched, difference highlighted, AWB marked billed. RTO = forward
// + return (about double); "R" after the AWB marks the return leg. AWBs billed again are flagged "Billed twice".
const fmt = (d) => (d ? new Date(d).toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "2-digit" }) : "");
const today = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);
const daysAgo = (n) => new Date(Date.now() + 19800000 - n * 86400000).toISOString().slice(0, 10);
const readB64 = (file) =>
  new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(new Error("Couldn't read the file"));
    r.readAsDataURL(file);
  });

const STATES = [
  ["all", "All AWBs"],
  ["not_billed", "Not billed yet"],
  ["billed", "Billed (paid)"],
  ["difference", "Difference over ₹5"],
  ["accepted", "Difference accepted"],
  ["twice", "Billed twice"],
  ["no_charge", "No booking charge"],
  ["no_size", "No box size"],
  ["rto", "RTO"],
];

export function CourierCharges() {
  const { user } = useAuth();
  const canEdit = can(user, "store_shipping", "full");
  // Filters live in the page address, so going to an order and coming Back shows the same list.
  const [sp, setSp] = useSearchParams();
  const DEF = { from: daysAgo(30), to: today(), state: "all", account: "", courier: "", q: "", gst: "", bill: "", billed: "" };
  const [f, setF] = useState(() => Object.fromEntries(Object.entries(DEF).map(([k, v]) => [k, sp.get(k) ?? v])));
  useEffect(() => {
    const p = Object.fromEntries(Object.entries(f).filter(([k, v]) => v !== "" && v !== DEF[k]));
    setSp(p, { replace: true });
  }, [JSON.stringify(f)]); // eslint-disable-line react-hooks/exhaustive-deps
  const [d, setD] = useState(null);
  const [version, setVersion] = useState(0);
  const [upload, setUpload] = useState(null); // { billNo, billDate, file }
  const [busy, setBusy] = useState(false);
  // The last bill upload's summary stays until closed (also after going to an order and back).
  const [result, setResultState] = useState(() => {
    try {
      return JSON.parse(sessionStorage.getItem("cc-last-bill") || "null");
    } catch {
      return null;
    }
  });
  const setResult = (r) => {
    setResultState(r);
    try {
      if (r) sessionStorage.setItem("cc-last-bill", JSON.stringify(r));
      else sessionStorage.removeItem("cc-last-bill");
    } catch {}
  };
  const [edit, setEdit] = useState(null); // { awb, charge, weight }
  const [pack, setPack] = useState(null); // { awb, packageType, length, breadth, height, weight } — box size form
  const [packTypes, setPackTypes] = useState(null);
  const openPack = (r) => {
    const [l, b, h] = (r.dims || r.chargeBasis?.dims || "").split("×");
    setPack({ awb: r.awb, packageType: "", length: l || "", breadth: b || "", height: h || "", weight: r.weightSource === "manual" ? r.weight ?? "" : "" });
    if (!packTypes)
      api
        .get("/shopify/package-types")
        .then((x) => setPackTypes(x.data?.rows || x.data || []))
        .catch(() => setPackTypes([]));
  };
  const savePack = async () => {
    try {
      const { data } = await api.post("/shopify/courier-charges/package", pack);
      toast(data.recalculated ? `Box size saved · charge recalculated from the rate card` : data.kept ? `Box size saved · the ${data.kept} charge is kept` : "Box size saved");
      setPack(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const [sel, setSel] = useState(new Set());
  const billFile = useRef();
  const chargeFile = useRef();
  const params = () => Object.fromEntries(Object.entries(f).filter(([, v]) => v !== "" && v !== "all"));

  useEffect(() => {
    const t = setTimeout(
      () =>
        api
          .get("/shopify/courier-charges", { params: params() })
          .then((r) => {
            setD(r.data);
            setSel(new Set());
          })
          .catch((e) => toast(errMsg(e), "error")),
      f.q ? 300 : 0,
    );
    return () => clearTimeout(t);
  }, [JSON.stringify(f), version]); // eslint-disable-line react-hooks/exhaustive-deps
  const set = (k) => (e) => setF((x) => ({ ...x, [k]: e.target.type === "checkbox" ? (e.target.checked ? "add" : "") : e.target.value }));
  const reload = () => setVersion((v) => v + 1);

  const download = async () => {
    try {
      const r = await api.get("/shopify/courier-charges/export", { params: params(), responseType: "blob" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(r.data);
      a.download = `courier-charges-${f.from}-to-${f.to}.xlsx`;
      a.click();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const sendBill = async () => {
    if (!upload?.file) return toast("Choose the courier's bill file", "error");
    setBusy(true);
    try {
      const { data } = await api.post("/shopify/courier-charges/bill", { name: upload.file.name, data: await readB64(upload.file), billNo: upload.billNo, billDate: upload.billDate });
      setResult(data);
      setF((x) => ({ ...x, bill: data.billNo, state: "all" })); // show this bill's AWBs straight away
      setUpload(null);
      reload();
    } catch (e) {
      setUpload((u) => (u ? { ...u, error: errMsg(e) } : u)); // stays on screen, not just a toast
    }
    setBusy(false);
  };
  const sendCharges = async (file) => {
    if (!file) return;
    setBusy(true);
    try {
      const { data } = await api.post("/shopify/courier-charges/charges-file", { name: file.name, data: await readB64(file) });
      toast(
        `Booking charge set on ${data.set} AWB(s)` +
          (data.notFound.length ? ` · ${data.notFound.length} not in OrdexaGo: ${data.notFound.slice(0, 8).join(", ")}${data.notFound.length > 8 ? "…" : ""}` : ""),
        data.set ? "success" : "error",
      );
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
    if (chargeFile.current) chargeFile.current.value = "";
  };
  const saveCharge = async () => {
    try {
      await api.post("/shopify/courier-charges/charge", { awb: edit.awb, charge: edit.charge === "" ? null : Number(edit.charge), weight: edit.weight === "" ? null : Number(edit.weight) });
      setEdit(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const accept = async (ids, undo = false) => {
    try {
      const { data } = await api.post("/shopify/courier-charges/accept", { ids, undo });
      toast(undo ? `${data.done} acceptance(s) undone` : `Difference accepted on ${data.done} AWB(s)`);
      setSel(new Set());
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  const estimate = async () => {
    setBusy(true);
    try {
      const { data } = await api.post("/shopify/courier-charges/estimate", params());
      toast(
        `Rate card charge worked out for ${data.set} of ${data.tried} AWB(s)` +
          (data.noRateCard.length ? ` · no rate card for: ${data.noRateCard.join(", ")}` : "") +
          (data.noWeight ? ` · ${data.noWeight} without weight` : "") +
          (data.noSize ? ` · ${data.noSize} without a box size (dead weight only — set the package)` : "") +
          (data.notListed ? ` · ${data.notListed} pincode(s) not in the zone list` : ""),
        data.set ? "success" : "error",
      );
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const removeBill = async (billNo) => {
    if (!window.confirm(`Take bill ${billNo} out? Its AWBs go back to "not billed" (for that bill).`)) return;
    try {
      const { data } = await api.delete("/shopify/courier-charges/bill", { params: { billNo } });
      toast(`${data.removed} line(s) of bill ${billNo} removed`);
      setResult(null);
      reload();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };

  const s = d?.summary;
  if (!(user?.superadmin || user?.role === "admin"))
    return (
      <div className="card" style={{ padding: 24 }}>
        <p style={{ margin: 0 }}>Courier Charges is for admins only.</p>
      </div>
    );
  return (
    <div>
      <PageHeader title="Courier Charges" subtitle="Charge at booking for every AWB, checked against the courier's bill.">
        {canEdit && (
          <>
            <input ref={chargeFile} type="file" accept=".csv,.xls,.xlsx" style={{ display: "none" }} onChange={(e) => sendCharges(e.target.files[0])} />
            <button className="btn" disabled={busy} onClick={() => chargeFile.current?.click()} title="Excel / CSV with AWB and charge columns (and weight): sets the booking charge where none was stored">
              Upload booking charges
            </button>
            <button className="btn" disabled={busy} onClick={estimate} title="AWBs with no booking charge — and charges worked out earlier from the rate card — get the charge from that courier's rate card as it is now (Store Settings → Couriers), using the billed weight, else the booked or product weight">
              Charges from rate card
            </button>
            <button className="btn btn-primary" disabled={busy} onClick={() => setUpload({ billNo: "", billDate: today(), file: null })}>
              Upload courier bill
            </button>
          </>
        )}
        <button className="btn" onClick={download}>
          Download Excel
        </button>
      </PageHeader>

      {upload && (
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <strong>Upload the courier's bill</strong>
          <p className="muted small" style={{ margin: "4px 0 10px" }}>
            PDF, CSV or Excel with the AWB-wise charges. Each AWB is matched to its booking; "R" after an AWB, or a line saying RTO / return, is the return leg. Uploading the same bill again changes nothing; an AWB already billed on another bill is flagged "Billed twice".
          </p>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input value={upload.billNo} onChange={(e) => setUpload({ ...upload, billNo: e.target.value })} placeholder="Courier bill / invoice no." style={{ width: 190 }} />
            <input type="date" value={upload.billDate} onChange={(e) => setUpload({ ...upload, billDate: e.target.value })} title="Bill date" />
            <input ref={billFile} type="file" accept=".pdf,.csv,.xls,.xlsx" onChange={(e) => setUpload({ ...upload, file: e.target.files[0] || null, error: "" })} />
            <button className="btn btn-primary" disabled={busy || !upload.file} onClick={sendBill}>
              {busy ? "Matching…" : "Match bill"}
            </button>
            <button className="link-btn" onClick={() => setUpload(null)}>
              Cancel
            </button>
          </div>
          {upload.error && (
            <p className="small" style={{ color: "#b91c1c", margin: "10px 0 0" }}>
              ⚠ {upload.error}
            </p>
          )}
        </div>
      )}

      {result && (
        <div className="alert" style={{ marginBottom: 16, background: "#f8fafc" }}>
          <div>
            <strong>Bill {result.billNo}:</strong> {result.lines} line(s) read · <strong>{result.matched}</strong> matched{result.rto ? ` (${result.rto} RTO)` : ""}
            {result.alreadyImported ? ` · ${result.alreadyImported} already imported` : ""}
            {result.notFoundCount ? ` · ${result.notFoundCount} AWB(s) not in OrdexaGo (${money(result.notFoundAmount || 0)})` : ""}
            {result.billTotal ? ` · bill total ${money(result.billTotal)}` : ""}
            {result.estimated ? ` · ${result.estimated} booking charge(s) worked out from the rate card` : ""}
            {result.noRateCard?.length ? ` · no rate card for ${result.noRateCard.join(", ")}` : ""}
            {result.statusCheck ? ` · checking delivery status of ${result.statusCheck} order(s) — refresh in a minute` : ""}{" "}
            {canEdit && (
              <button className="link-btn" onClick={() => removeBill(result.billNo)}>
                Undo this bill
              </button>
            )}{" "}
            <button className="btn btn-sm" onClick={() => setF((x) => ({ ...x, bill: result.billNo, state: "all" }))}>
              Show this bill's AWBs
            </button>{" "}
            <button className="link-btn" onClick={() => setResult(null)}>
              Close
            </button>
          </div>
          {result.billedTwice.length > 0 && (
            <div className="small" style={{ color: "#b91c1c", marginTop: 4 }}>
              ⚠ Billed twice: {result.billedTwice.slice(0, 15).map((x) => `${x.awb}${x.kind === "rto" ? " R" : ""} (${x.order}, already in bill ${x.earlierBill})`).join(" · ")}
            </div>
          )}
          {result.differences.length > 0 && (
            <div className="small" style={{ color: "#b45309", marginTop: 4 }}>
              ⚠ Different from booking: {result.differences.slice(0, 15).map((x) => `${x.order} ${x.awb}: expected ${money(x.expected)}, billed ${money(x.billed)}`).join(" · ")}
            </div>
          )}
          {result.notFound.length > 0 && (
            <div className="small muted" style={{ marginTop: 4 }}>
              Not booked through OrdexaGo (or booked in the other company): {result.notFound.slice(0, 20).join(", ")}
              {result.notFoundCount > 20 ? ` … and ${result.notFoundCount - 20} more` : ""}
            </div>
          )}
        </div>
      )}

      {s && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(160px, 1fr))", gap: 12, marginBottom: 16 }}>
          {[
            ["all", "AWBs booked", s.total],
            ["not_billed", "Not billed yet", s.notBilled],
            ["difference", "Difference", s.difference, "#b45309"],
            ["twice", "Billed twice", s.twice, "#b91c1c"],
            ["no_charge", "No booking charge", s.noCharge, "#6b7280"],
            ["no_size", "No box size", s.noSize, "#6b7280"],
            ["rto", "RTO", s.rto, "#6d28d9"],
          ].map(([k, label, n, color]) => (
            <button key={k} className="card" onClick={() => setF((x) => ({ ...x, state: k }))} style={{ padding: 12, textAlign: "left", cursor: "pointer", border: f.state === k ? "2px solid var(--brand, #1d4ed8)" : undefined }}>
              <div className="muted small">{label}</div>
              <div style={{ fontSize: 20, fontWeight: 700, color }}>{n}</div>
            </button>
          ))}
        </div>
      )}

      <div className="card" style={{ padding: 12, marginBottom: 12, display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <span className="small muted">Booked</span>
        <input type="date" value={f.from} onChange={set("from")} disabled={!!f.bill} />
        <span className="muted">to</span>
        <input type="date" value={f.to} onChange={set("to")} disabled={!!f.bill} />
        <select value={f.state} onChange={set("state")}>
          {STATES.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <select value={f.account} onChange={set("account")}>
          <option value="">All courier accounts</option>
          {(d?.accounts || []).map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <select value={f.courier} onChange={set("courier")}>
          <option value="">All couriers</option>
          {(d?.couriers || []).map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
        <input value={f.q} onChange={set("q")} placeholder="Order no. / AWB" style={{ width: 160 }} />
        <input list="cc-bills" value={f.bill} onChange={set("bill")} placeholder="Courier bill no." style={{ width: 150 }} title="Only the AWBs on this courier bill (any booking date)" />
        <datalist id="cc-bills">
          {(d?.billNos || []).map((b) => (
            <option key={b} value={b} />
          ))}
        </datalist>
        {f.bill && (
          <button className="link-btn" onClick={() => setF((x) => ({ ...x, bill: "" }))}>
            Clear bill
          </button>
        )}
        <select value={f.billed} onChange={set("billed")} title="Courier bills often list freight per AWB and add fuel surcharge and GST on the summary">
          <option value="">Billed: with fuel & GST (as paid)</option>
          <option value="freight">Billed: freight only</option>
        </select>
        <label className="small" style={{ display: "flex", gap: 4, alignItems: "center" }} title="Tick if booking charges are before GST and the courier's bill includes 18% GST">
          <input type="checkbox" checked={f.gst === "add"} onChange={set("gst")} /> Add 18% GST to booking charges
        </label>
      </div>

      {s && (
        <p className="small muted" style={{ margin: "0 0 6px" }}>
          {s.shown} AWB(s) · expected {money(s.expected)} · billed {money(s.billed)} (expected for those {money(s.expectedOfBilled)}, difference {money(s.billed - s.expectedOfBilled)})
        </p>
      )}

      {canEdit && sel.size > 0 && (
        <div className="bulk-bar" style={{ marginBottom: 8, display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <strong>{sel.size} selected</strong>
          <button className="btn btn-sm btn-primary" onClick={() => accept([...sel])}>
            Accept bill difference
          </button>
          <button className="btn btn-sm" onClick={() => accept([...sel], true)}>
            Undo accept
          </button>
          <button className="link-btn" onClick={() => setSel(new Set())}>
            Clear
          </button>
        </div>
      )}

      {!d ? (
        <Spinner />
      ) : !d.rows.length ? (
        <div className="card" style={{ padding: 24 }}>
          <p className="muted" style={{ margin: 0 }}>No AWBs for these filters.</p>
        </div>
      ) : (
        <div className="card flush" style={{ overflowX: "auto" }}>
          <table className="table">
            <thead>
              <tr>
                {canEdit && (
                  <th style={{ width: 34 }}>
                    <input
                      type="checkbox"
                      checked={d.rows.length > 0 && d.rows.every((r) => sel.has(r.id))}
                      onChange={(e) => setSel(e.target.checked ? new Set(d.rows.map((r) => r.id)) : new Set())}
                      aria-label="Select all"
                    />
                  </th>
                )}
                <th>Order</th>
                <th>Courier</th>
                <th>AWB</th>
                <th>Package</th>
                <th className="num">At booking</th>
                <th className="num">Expected</th>
                <th className="num">Billed</th>
                <th className="num">Difference</th>
                <th>Bill</th>
              </tr>
            </thead>
            <tbody>
              {d.rows.map((r) => (
                <tr key={r.id} style={{ background: r.twice ? "#fef2f2" : r.off ? "#fffbeb" : undefined }}>
                  {canEdit && (
                    <td>
                      <input
                        type="checkbox"
                        checked={sel.has(r.id)}
                        onChange={() =>
                          setSel((x) => {
                            const n = new Set(x);
                            n.has(r.id) ? n.delete(r.id) : n.add(r.id);
                            return n;
                          })
                        }
                      />
                    </td>
                  )}
                  <td>
                    <a href={`/shopify-orders?tab=all&q=${encodeURIComponent(r.name)}`}>
                      <strong>{r.name}</strong>
                    </a>
                    <div className="muted small">
                      {fmt(r.bookedAt)} · {r.status.replace(/_/g, " ")}
                    </div>
                  </td>
                  <td className="small">
                    {r.account}
                    {r.courier && r.courier !== r.account && <div className="muted">{r.courier}</div>}
                  </td>
                  <td className="mono small">
                    {r.awb}
                    {r.rto && (
                      <strong style={{ color: "#6d28d9" }} title="RTO — forward + return charge">
                        {" "}
                        R
                      </strong>
                    )}
                    {r.box && <div className="muted">box {r.box}</div>}
                  </td>
                  <td className="small">
                    {pack?.awb === r.awb ? (
                      <div style={{ display: "grid", gap: 4, minWidth: 200 }}>
                        <select
                          value={pack.packageType}
                          onChange={(e) => {
                            const pt = (packTypes || []).find((x) => x._id === e.target.value);
                            setPack({ ...pack, packageType: e.target.value, ...(pt ? { length: pt.length || "", breadth: pt.breadth || "", height: pt.height || "" } : {}) });
                          }}
                        >
                          <option value="">{packTypes === null ? "Loading package types…" : "Package type (or type the size)"}</option>
                          {(packTypes || []).map((pt) => (
                            <option key={pt._id} value={pt._id}>
                              {pt.name} · {pt.length}×{pt.breadth}×{pt.height} cm{pt.weight ? ` · ${pt.weight} kg` : ""}
                            </option>
                          ))}
                        </select>
                        <span style={{ display: "inline-flex", gap: 3, alignItems: "center" }}>
                          {["length", "breadth", "height"].map((k) => (
                            <input key={k} type="number" min="0" step="0.1" value={pack[k]} onChange={(e) => setPack({ ...pack, [k]: e.target.value, packageType: "" })} placeholder={k[0].toUpperCase()} title={`${k} (cm)`} style={{ width: 48 }} />
                          ))}
                          <span className="muted">cm</span>
                        </span>
                        <span style={{ display: "inline-flex", gap: 3, alignItems: "center" }}>
                          <input type="number" min="0" step="0.01" value={pack.weight} onChange={(e) => setPack({ ...pack, weight: e.target.value })} placeholder="kg" title="Dead weight (kg) — leave empty to keep the bill / booking weight" style={{ width: 60 }} />
                          <span className="muted">kg (optional)</span>
                        </span>
                        <span style={{ display: "inline-flex", gap: 4 }}>
                          <button className="btn btn-sm btn-primary" onClick={savePack}>
                            Save size
                          </button>
                          <button className="btn btn-sm" onClick={() => setPack(null)}>
                            Cancel
                          </button>
                        </span>
                      </div>
                    ) : (
                      <>
                        {r.packageName}
                        <div className="muted">
                          {r.weight !== null ? `${r.weight} kg` : ""}
                          {r.dims ? ` · ${r.dims} cm` : r.chargeBasis?.dims ? ` · ${r.chargeBasis.dims} cm` : ""}
                          {r.dims && r.sizeSource === "manual" ? " (entered)" : r.dims && r.sizeSource === "package type" ? " (product's package type)" : !r.dims && r.chargeBasis?.dims ? ` (${r.chargeBasis.dimsFrom || "package type"})` : ""}
                          {r.billedWeight && r.billedWeight !== r.weight ? <div style={{ color: "#b45309" }}>billed {r.billedWeight} kg</div> : null}
                        </div>
                        {!r.sized && <div style={{ color: "#b45309" }}>No box size</div>}
                        {canEdit && (
                          <button className="link-btn small" onClick={() => openPack(r)} title="Pick a package type or type L × B × H — couriers charge the volumetric weight when it is more">
                            {r.sized ? "Change size" : "Set package / size"}
                          </button>
                        )}
                      </>
                    )}
                  </td>
                  <td className="num">
                    {edit?.awb === r.awb ? (
                      <span style={{ display: "inline-flex", gap: 4 }}>
                        <input type="number" min="0" step="0.01" value={edit.charge} onChange={(e) => setEdit({ ...edit, charge: e.target.value })} style={{ width: 80 }} placeholder="₹" autoFocus />
                        <input type="number" min="0" step="0.01" value={edit.weight} onChange={(e) => setEdit({ ...edit, weight: e.target.value })} style={{ width: 60 }} placeholder="kg" />
                        <button className="btn btn-sm btn-primary" onClick={saveCharge}>
                          ✓
                        </button>
                        <button className="btn btn-sm" onClick={() => setEdit(null)}>
                          ✕
                        </button>
                      </span>
                    ) : (
                      <>
                        {r.charge !== null ? money(r.charge) : <span className="muted">—</span>}
                        {canEdit && (
                          <button className="link-btn small" style={{ marginLeft: 6 }} onClick={() => setEdit({ awb: r.awb, charge: r.charge ?? "", weight: r.weight ?? "" })} title="Enter / change the booking charge">
                            {r.charge === null ? "Add" : "Edit"}
                          </button>
                        )}
                        {r.chargeSource && <div className="muted small">{r.chargeSource}</div>}
                        {r.chargeBasis && (
                          <div
                            className="muted small"
                            title={`${r.chargeBasis.account || ""}: dead weight ${r.chargeBasis.weight} kg from the ${r.chargeBasis.from}${r.chargeBasis.dims ? `; volumetric ${r.chargeBasis.volumetric} kg from ${r.chargeBasis.dims} cm (${r.chargeBasis.dimsFrom})` : "; no box size, so dead weight only"}; charged on the higher`}
                          >
                            {r.chargeBasis.cw ?? r.chargeBasis.weight} kg
                            {r.chargeBasis.volumetric > r.chargeBasis.weight ? " (volumetric)" : r.chargeBasis.from === "bill" ? " (courier's bill)" : ` (${r.chargeBasis.from})`} · zone {r.chargeBasis.zone}
                            {r.chargeBasis.cod > 0 && ` · COD ₹${r.chargeBasis.cod}${r.chargeBasis.codNote ? ` (${r.chargeBasis.codNote})` : ""}`}
                          </div>
                        )}
                      </>
                    )}
                  </td>
                  <td className="num">{r.expected !== null ? money(r.expected) : <span className="muted">—</span>}</td>
                  <td className="num">{r.billed !== null ? <strong>{money(r.billed)}</strong> : <span className="muted">not billed</span>}</td>
                  <td className="num" style={{ color: r.off ? (r.diff > 0 ? "#b91c1c" : "#15803d") : undefined, fontWeight: r.off ? 700 : undefined }}>
                    {r.diff !== null ? `${r.diff > 0 ? "+" : ""}${money(r.diff)}` : ""}
                    {r.accepted && (
                      <div className="small" style={{ color: "#15803d", fontWeight: 400 }} title={r.accepted.byName ? `by ${r.accepted.byName}` : ""}>
                        accepted
                      </div>
                    )}
                    {r.off && canEdit && (
                      <div>
                        <button className="link-btn small" onClick={() => accept([r.id])}>
                          Accept
                        </button>
                      </div>
                    )}
                  </td>
                  <td className="small">
                    {r.bills.map((b, i) => (
                      <div key={i} style={{ color: b.dup ? "#b91c1c" : undefined }}>
                        {b.billNo}
                        {b.kind === "rto" ? " (RTO)" : ""} · {money(b.amount)}
                        {b.weight ? ` · ${b.weight} kg` : ""}
                        {b.dup && <strong> — billed twice (already in {b.dupOf})</strong>}
                      </div>
                    ))}
                    {r.billed !== null && !r.twice && <span className="tag" style={{ color: "#15803d", borderColor: "#15803d" }}>Paid</span>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {d.more > 0 && <p className="small muted" style={{ padding: 8 }}>{d.more} more — narrow the dates or download the Excel.</p>}
        </div>
      )}
    </div>
  );
}
