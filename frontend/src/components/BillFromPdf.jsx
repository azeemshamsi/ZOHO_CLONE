import { useEffect, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { money } from "../lib/format";
import { STATES, GST_RATES } from "../lib/constants";
import { Modal, Field, Spinner, toast } from "./ui";
import SearchSelect, { partyOptions, itemOptions } from "./SearchSelect";

const readB64 = (file) =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(new Error("Couldn't read the file"));
    r.readAsDataURL(file);
  });
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
// TDS sections for a new TDS ledger: [section, label, usual rate].
const TDS_SECTIONS = [
  ["194C", "Contractors / advertising / freight (194C)", 2],
  ["194H", "Commission or brokerage (194H)", 2],
  ["194J", "Professional or technical fees (194J)", 10],
  ["194I", "Rent (194I)", 10],
  ["194Q", "Purchase of goods (194Q)", 0.1],
];
const isTdsLedger = (a) => a.active !== false && /tds/i.test(a.name) && ["Other Current Liability", "Other Liability", "Current Liability"].includes(a.group);

// Upload a supplier's bill (PDF) → check what was read → create a purchase bill or an expense, with the PDF attached.
export default function BillFromPdf({ kind = "bill", onClose }) {
  const nav = useNavigate();
  const [file, setFile] = useState(null);
  const [data, setData] = useState(null);
  const [reading, setReading] = useState(false);
  const [f, setF] = useState(null);
  const [vendors, setVendors] = useState([]);
  const [cats, setCats] = useState([]);
  const [busy, setBusy] = useState(false);
  const [tdsLedgers, setTdsLedgers] = useState([]);
  const [ledgers, setLedgers] = useState({ purchase: [], expense: [] });
  useEffect(() => {
    api.get("/vendors").then((r) => setVendors(r.data)).catch(() => {});
    if (kind === "bill")
      api
        .get("/accounts")
        .then((r) => {
          setTdsLedgers(r.data.filter(isTdsLedger).map((a) => ({ code: a.code, name: a.name })));
          const live = r.data.filter((a) => a.active !== false);
          setLedgers({
            purchase: live.filter((a) => a.ledgerKind === "purchase"),
            expense: live.filter((a) => a.ledgerKind !== "purchase" && ["Expense", "Other Expense", "Cost Of Goods Sold"].includes(a.group) && a.code !== "cogs"),
          });
        })
        .catch(() => {});
    if (kind === "expense") api.get("/expenses/categories").then((r) => setCats(r.data)).catch(() => {});
  }, [kind]);
  // Fill in what the vendor's earlier bills / expenses used (ledger, description, HSN, narration, due days, TDS).
  const applyLearned = (base, learned, tdsHint, { replace = false } = {}) => {
    const n = { ...base, learnedFrom: learned ? `${learned.number ? `bill ${learned.number} of ` : ""}${learned.from}` : "" };
    if (tdsHint?.account && (replace || !n.tdsAccount)) Object.assign(n, { tdsAccount: tdsHint.account, tdsRate: tdsHint.rate !== null && tdsHint.rate !== undefined ? String(tdsHint.rate) : "", tdsAmount: "" });
    else if (replace) Object.assign(n, { tdsAccount: "", tdsRate: "", tdsAmount: "" });
    if (!learned) return n;
    if (learned.description && (replace || !n.description)) n.description = learned.description;
    if (kind === "bill") {
      if (learned.hsn && (replace || !n.hsn)) n.hsn = learned.hsn;
      if (replace || !n.ledgerSel) n.ledgerSel = learned.ledger ? `ledger:${learned.ledger}` : learned.account ? `account:${learned.account}` : "";
      if (learned.narration && (replace || !n.narration)) n.narration = learned.narration;
      if (!n.dueDate && learned.dueDays > 0 && n.date) n.dueDate = new Date(new Date(`${n.date}T12:00:00`).getTime() + learned.dueDays * 86400000).toISOString().slice(0, 10);
    } else {
      if (learned.category) n.account = learned.category;
      if (learned.paidThrough) n.paidThrough = learned.paidThrough;
    }
    if ((!n.rate && n.rate !== 0) || (!base.taxable && learned.taxRate !== null && learned.taxRate !== undefined)) n.rate = learned.taxRate;
    return n;
  };
  const chooseVendor = async (id) => {
    const nf = { ...f, vendorId: id, vendorName: id ? vendors.find((v) => v._id === id)?.displayName || "" : f.vendorName };
    setF(nf);
    if (!id) return;
    try {
      const { data: l } = await api.get("/bill-scan/learn", { params: { vendor: id, date: nf.date, kind } });
      setF((cur) => applyLearned({ ...cur, vendorId: id }, l.learned, l.tds, { replace: true }));
    } catch {
      /* nothing learned */
    }
  };
  const pick = async (fl, ai = false) => {
    if (!fl) return;
    setFile(fl);
    setReading(true);
    if (ai) setF(null);
    try {
      const b64 = ai && data ? data : await readB64(fl);
      setData(b64);
      const { data: p } = await api.post("/bill-scan/read", { name: fl.name, data: b64, ai, kind });
      const today = new Date().toISOString().slice(0, 10);
      setF(applyLearned({
        scanned: !!p.scanned,
        ai: !!p.ai,
        aiAvailable: !!p.aiAvailable,
        lines: (p.lines || []).length > 1 ? p.lines : [],
        message: p.message || "",
        notes: p.notes || [],
        vendorId: p.vendor?._id || "",
        vendorName: p.vendor?.name || p.supplierName || "",
        vendorGstin: p.supplierGstin || "",
        billNumber: p.billNumber || "",
        date: p.date || today,
        dueDate: p.dueDate || "",
        placeOfSupply: p.placeOfSupply || "",
        description: "",
        hsn: p.hsn || "",
        taxable: p.taxable || "",
        rate: p.rate ?? 18,
        adjustment: p.adjustment || 0,
        total: p.total || 0,
        cgst: p.cgst,
        sgst: p.sgst,
        igst: p.igst,
        account: "",
        // TDS: the vendor's usual TDS ledger and rate (from earlier bills), if any.
        tdsAccount: p.tds?.account || "",
        tdsRate: p.tds?.account && p.tds?.rate !== null && p.tds?.rate !== undefined ? String(p.tds.rate) : "",
        tdsMentioned: p.tds?.mentioned ?? null,
        tdsAmount: "",
        paidThrough: "bank",
        status: "draft",
        ledgerSel: "",
        narration: "",
      }, p.learned, null));
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setReading(false);
  };
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  const multi = f && f.lines.length > 1;
  const taxable = !f ? 0 : multi ? r2(f.lines.reduce((s, l) => s + (Number(l.taxable) || 0), 0)) : Number(f.taxable) || 0;
  const tax = !f ? 0 : multi ? r2(f.lines.reduce((s, l) => s + ((Number(l.taxable) || 0) * (Number(l.rate) || 0)) / 100, 0)) : r2((taxable * (Number(f.rate) || 0)) / 100);
  const total = f ? r2(taxable + tax + (Number(f.adjustment) || 0)) : 0;
  // TDS is on the taxable value (not on GST); the amount can be typed over.
  const tdsAuto = f && f.tdsAccount ? Math.round((taxable * (Number(f.tdsRate) || 0)) / 100) : 0;
  const tds = !f || !f.tdsAccount ? 0 : f.tdsAmount !== "" ? Number(f.tdsAmount) || 0 : tdsAuto;
  const pickTds = async (v) => {
    if (!v) return setF({ ...f, tdsAccount: "", tdsRate: "", tdsAmount: "" });
    let code = v;
    let rate = f.tdsRate;
    if (v.startsWith("new:")) {
      const sec = TDS_SECTIONS.find((x) => x[0] === v.slice(4));
      try {
        const { data: a } = await api.post("/accounts", { name: `TDS Payable u/s ${sec[0]}`, group: "Other Current Liability", description: `TDS deducted (${sec[0]})` });
        const made = { code: String(a._id || a.code), name: a.name };
        setTdsLedgers((l) => [...l, made]);
        code = made.code;
        rate = String(sec[2]);
      } catch (e) {
        return toast(errMsg(e), "error");
      }
    }
    if (rate === "") {
      const nm = (tdsLedgers.find((a) => a.code === code)?.name || "").toUpperCase();
      rate = String(f.tdsMentioned ?? TDS_SECTIONS.find((x) => nm.includes(x[0]))?.[2] ?? "");
    }
    setF({ ...f, tdsAccount: code, tdsRate: rate, tdsAmount: "" });
  };
  const setLine = (i, k) => (e) => setF({ ...f, lines: f.lines.map((l, j) => (j === i ? { ...l, [k]: e.target.value } : l)) });
  const create = async () => {
    setBusy(true);
    try {
      const { data: r } = await api.post("/bill-scan/create", { kind, ...f, ai: undefined, aiAvailable: undefined, scanned: undefined, message: undefined, notes: undefined, total: undefined, cgst: undefined, sgst: undefined, igst: undefined, lines: kind === "bill" && multi ? f.lines.map((l) => ({ description: l.description || "", hsn: l.hsn || "", quantity: Number(l.quantity) || 1, unit: l.unit || "", taxable: Number(l.taxable) || 0, rate: Number(l.rate) || 0 })) : [], taxable: multi ? taxable : Number(f.taxable) || 0, rate: Number(f.rate) || 0, adjustment: kind === "bill" ? Number(f.adjustment) || 0 : 0, tdsAccount: kind === "bill" && tds > 0 ? f.tdsAccount : "", tds: kind === "bill" ? tds : 0, tdsRate: undefined, tdsAmount: undefined, tdsMentioned: undefined, ledgerSel: undefined, learnedFrom: undefined, ledger: kind === "bill" && f.ledgerSel?.startsWith("ledger:") ? f.ledgerSel.slice(7) : "", lineAccount: kind === "bill" && f.ledgerSel?.startsWith("account:") ? f.ledgerSel.slice(8) : "", narration: f.narration || "", dueDate: f.dueDate || null, name: file?.name, data, paidThrough: f.paidThrough === "cash" ? "cash" : "bank" });
      toast(`${r.docType === "bill" ? "Bill" : "Expense"} created${r.attachment ? " with the PDF attached" : ""}`);
      onClose();
      nav(r.docType === "bill" ? `/bills/${r._id}` : `/expenses/${r._id}/edit`);
    } catch (e) {
      toast(errMsg(e), "error");
      setBusy(false);
    }
  };
  return (
    <Modal
      open
      wide
      title={kind === "bill" ? "New bill from PDF" : "New expense from a bill"}
      onClose={onClose}
      footer={
        f && (
          <>
            <button className="btn" onClick={onClose}>
              Cancel
            </button>
            <button className="btn btn-primary" disabled={busy || !(taxable > 0) || (kind === "bill" && !f.vendorId && !f.vendorName)} onClick={create}>
              {busy ? "Creating…" : kind === "bill" ? "Create Bill" : "Create Expense"}
            </button>
          </>
        )
      }
    >
      {!f ? (
        <label className="dropzone" style={{ display: "flex" }}>
          {reading ? <Spinner /> : <>{file ? <strong>{file.name}</strong> : "Choose the supplier's bill (PDF), or take a photo"}</>}
          <span className="muted small">PDFs, scans and phone photos are read automatically (scans and photos need Gemini under Settings → Integrations). The file is attached to what you create.</span>
          <input type="file" hidden accept="application/pdf,image/*" onChange={(e) => pick(e.target.files[0])} />
        </label>
      ) : (
        <div className="form-grid">
          {f.scanned && (
            <div className="alert alert-warn">
              {f.message} {!f.aiAvailable && <Link to="/settings#integrations" onClick={onClose}>Set up Gemini</Link>}
            </div>
          )}
          {!f.scanned && (
            <div className="alert alert-info">
              {f.ai ? "Read by Google Gemini" : "Read"} from {file?.name}. Check each field before creating.{f.notes.length ? ` ${f.notes.join(". ")}.` : ""}
              {f.learnedFrom && <div>Ledger, description, narration{kind === "bill" ? ", HSN and TDS" : " and account"} filled the same way as your last one from this supplier ({f.learnedFrom}).</div>}
              {!f.ai && f.aiAvailable && (
                <>
                  {" "}
                  <button type="button" className="link-btn" onClick={() => pick(file, true)}>
                    Read again with Gemini
                  </button>
                </>
              )}
            </div>
          )}
          <div className="row-2">
            <Field label="Supplier" required={kind === "bill"} hint={f.vendorId ? "Existing vendor" : f.vendorName ? "Will be created as a new vendor" : ""}>
              <SearchSelect
                value={f.vendorId}
                options={partyOptions(vendors)}
                onChange={chooseVendor}
                placeholder={f.vendorName ? `New: ${f.vendorName} — or search vendors` : "Search vendors by name or GSTIN"}
              />
            </Field>
            {!f.vendorId && (
              <div className="row-2">
                <Field label="New supplier name">
                  <input value={f.vendorName} onChange={set("vendorName")} />
                </Field>
                <Field label="GSTIN">
                  <input value={f.vendorGstin} onChange={(e) => setF({ ...f, vendorGstin: e.target.value.toUpperCase() })} />
                </Field>
              </div>
            )}
          </div>
          <div className="row-3">
            <Field label="Bill number">
              <input value={f.billNumber} onChange={set("billNumber")} />
            </Field>
            <Field label="Bill date" required>
              <input type="date" value={f.date} onChange={set("date")} />
            </Field>
            {kind === "bill" ? (
              <Field label="Due date">
                <input type="date" value={f.dueDate} onChange={set("dueDate")} />
              </Field>
            ) : (
              <Field label="Paid through">
                <select value={f.paidThrough} onChange={set("paidThrough")}>
                  <option value="bank">Bank</option>
                  <option value="cash">Cash</option>
                </select>
              </Field>
            )}
          </div>
          <div className="row-3">
            {!multi && (
              <Field label={kind === "bill" ? "Item / description" : "Description"}>
                <input value={f.description} onChange={set("description")} placeholder={`As per bill ${f.billNumber}`} />
              </Field>
            )}
            {kind === "expense" ? (
              <Field label="Expense account">
                <select value={f.account} onChange={set("account")}>
                  {cats.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </Field>
            ) : (
              !multi && (
                <Field label="HSN/SAC">
                  <input value={f.hsn} onChange={set("hsn")} />
                </Field>
              )
            )}
            <Field label="Place of supply">
              <select value={f.placeOfSupply} onChange={set("placeOfSupply")}>
                <option value="">From supplier GSTIN</option>
                {STATES.map(([c, n]) => (
                  <option key={c} value={c}>
                    {n}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          {multi && (
            <div className="line-table-wrap">
              <table className="table bill-lines">
                <thead>
                  <tr>
                    <th>Item</th>
                    <th>HSN</th>
                    <th className="num">Qty</th>
                    <th className="num">Taxable</th>
                    <th className="num">GST %</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {f.lines.map((l, i) => (
                    <tr key={i}>
                      <td data-label="Item"><input value={l.description} onChange={setLine(i, "description")} /></td>
                      <td data-label="HSN"><input value={l.hsn} onChange={setLine(i, "hsn")} style={{ width: 90 }} /></td>
                      <td data-label="Qty" className="num"><input type="number" value={l.quantity} onChange={setLine(i, "quantity")} style={{ width: 70 }} /></td>
                      <td data-label="Taxable" className="num"><input type="number" step="0.01" value={l.taxable} onChange={setLine(i, "taxable")} style={{ width: 110 }} /></td>
                      <td data-label="GST %" className="num">
                        <select value={l.rate} onChange={setLine(i, "rate")}>
                          {GST_RATES.concat([40]).map((r) => (
                            <option key={r} value={r}>{r}%</option>
                          ))}
                        </select>
                      </td>
                      <td className="line-del">
                        <button type="button" className="icon-btn" title="Remove line" onClick={() => setF({ ...f, lines: f.lines.filter((_, j) => j !== i) })}>×</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {multi ? (
            <div className="row-3">
              <Field label="Taxable value">
                <input readOnly value={money(taxable)} />
              </Field>
              {kind === "bill" && (
                <Field label="Round-off / other">
                  <input type="number" step="0.01" value={f.adjustment} onChange={set("adjustment")} />
                </Field>
              )}
              <Field label="Total">
                <input readOnly value={money(total)} />
              </Field>
            </div>
          ) : (
            <div className="row-4">
            <Field label="Taxable value" required>
              <input type="number" step="0.01" value={f.taxable} onChange={set("taxable")} />
            </Field>
            <Field label="GST %">
              <select value={f.rate} onChange={set("rate")}>
                {GST_RATES.concat([40]).map((r) => (
                  <option key={r} value={r}>
                    {r}%
                  </option>
                ))}
              </select>
            </Field>
            {kind === "bill" && (
              <Field label="Round-off / other">
                <input type="number" step="0.01" value={f.adjustment} onChange={set("adjustment")} />
              </Field>
            )}
            <Field label="Total">
              <input readOnly value={money(total)} />
            </Field>
          </div>
          )}
          {kind === "bill" && (
            <div className="row-2">
              <Field label="Ledger" hint="Where the bill posts (blank = Purchases / Cost of Goods Sold)">
                <select value={f.ledgerSel || ""} onChange={set("ledgerSel")}>
                  <option value="">Purchases (default)</option>
                  {ledgers.purchase.length > 0 && (
                    <optgroup label="Purchase ledgers">
                      {ledgers.purchase.map((a) => (
                        <option key={a.code} value={`ledger:${a.code}`}>
                          {a.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  <optgroup label="Expense ledgers (advertising, freight, rent…)">
                    {ledgers.expense.map((a) => (
                      <option key={a.code} value={`account:${a.code}`}>
                        {a.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
              </Field>
              <Field label="Narration">
                <input value={f.narration || ""} onChange={set("narration")} placeholder="e.g. Meta ads for Nov-26" />
              </Field>
            </div>
          )}
          {kind === "bill" && (
            <div className="card" style={{ padding: 10 }}>
              <div className="row-4" style={{ alignItems: "end" }}>
                <Field label="TDS" hint={f.tdsMentioned !== null && !f.tdsAccount ? `The bill mentions TDS at ${f.tdsMentioned}%` : ""}>
                  <select value={f.tdsAccount} onChange={(e) => pickTds(e.target.value)}>
                    <option value="">No TDS</option>
                    {tdsLedgers.map((a) => (
                      <option key={a.code} value={a.code}>
                        {a.name}
                      </option>
                    ))}
                    <optgroup label="Create a TDS ledger">
                      {TDS_SECTIONS.filter((x) => !tdsLedgers.some((a) => a.name.toUpperCase().includes(x[0]))).map((x) => (
                        <option key={x[0]} value={`new:${x[0]}`}>
                          + {x[1]}
                        </option>
                      ))}
                    </optgroup>
                  </select>
                </Field>
                {f.tdsAccount && (
                  <>
                    <Field label={`Rate % on ${money(taxable)}`}>
                      <input type="number" step="0.01" min="0" value={f.tdsRate} onChange={(e) => setF({ ...f, tdsRate: e.target.value, tdsAmount: "" })} />
                    </Field>
                    <Field label="TDS deducted (₹)">
                      <input type="number" step="1" min="0" value={f.tdsAmount !== "" ? f.tdsAmount : tdsAuto} onChange={(e) => setF({ ...f, tdsAmount: e.target.value })} />
                    </Field>
                    <Field label="Payable to vendor">
                      <input readOnly value={money(r2(total - tds))} />
                    </Field>
                  </>
                )}
              </div>
              {f.tdsAccount && <p className="muted small" style={{ margin: "4px 0 0" }}>The bill stays at {money(total)}; {money(tds)} goes to the TDS ledger (you deposit it with the government) and the vendor is owed {money(r2(total - tds))}.</p>}
            </div>
          )}
          {f.total > 0 && Math.abs(total - f.total) > 0.5 && <div className="alert alert-warn">The bill says {money(f.total)}; these fields make {money(total)}.</div>}
          {(f.igst > 0 || f.cgst > 0) && (
            <p className="muted small">
              On the bill: {f.igst > 0 ? `IGST ${money(f.igst)}` : `CGST ${money(f.cgst)} + SGST ${money(f.sgst)}`} · total {money(f.total)}
            </p>
          )}
          {kind === "bill" && (
            <label className="check">
              <input type="checkbox" checked={f.status === "open"} onChange={(e) => setF({ ...f, status: e.target.checked ? "open" : "draft" })} /> Save as open (post to the books now) — otherwise it's saved as a draft to check
            </label>
          )}
        </div>
      )}
    </Modal>
  );
}
