import { useEffect, useMemo, useState } from "react";
import {
  Link,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { useAuth } from "../lib/auth";
import {
  STATES,
  GST_RATES,
  PAYMENT_TERMS,
  PAYMENT_MODES,
  stateName,
} from "../lib/constants";
import BankAccountSelect from "./BankAccountSelect";
import { CREDIT_REASONS, VENDOR_CREDIT_REASONS } from "../lib/docKinds";
import {
  money,
  amount,
  date,
  isoDate,
  addDays,
  round2,
  inWords,
} from "../lib/format";
import {
  PageHeader,
  Spinner,
  Empty,
  Field,
  SearchBox,
  useDebounced,
  toast,
  Status,
} from "./ui";
import Icon from "./Icon";
import { useLocations } from "../lib/locations";
import { QrImage } from "./GstPanel";
import SearchSelect, { partyOptions, itemOptions } from "./SearchSelect";
import { useBack } from "../lib/backNav";

/* ======================= List ======================= */
export function DocList({
  kind,
  filters,
  columns,
  emptyText,
  summary,
  headerExtra,
}) {
  const [rows, setRows] = useState(null);
  const [q, setQ] = useState("");
  const [status, setStatus] = useState("all");
  const [party, setParty] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const dq = useDebounced(q);
  const navigate = useNavigate();
  const goBack = useBack();
  const nameOf = (r) => r.customerName || r.vendorName || "";
  const parties = useMemo(
    () =>
      [...new Set((rows || []).map(nameOf).filter(Boolean))].sort((a, b) =>
        a.localeCompare(b),
      ),
    [rows],
  );
  const day = (d) =>
    d
      ? new Date(new Date(d).getTime() + 5.5 * 3600000)
          .toISOString()
          .slice(0, 10)
      : "";
  const shown = (rows || []).filter(
    (r) =>
      (!party || nameOf(r) === party) &&
      (!from || day(r.date) >= from) &&
      (!to || day(r.date) <= to),
  );
  const narrowed = !!(party || from || to);

  useEffect(() => {
    setRows(null);
    api
      .get(kind.api, { params: { q: dq, status } })
      .then((r) => setRows(r.data));
  }, [dq, status, kind.api]);

  return (
    <>
      <PageHeader title={kind.plural}>
        <select
          className="select-inline"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
        >
          {filters.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        <select
          className="select-inline"
          value={party}
          onChange={(e) => setParty(e.target.value)}
          style={{ maxWidth: 220 }}
          title={kind.party === "vendor" ? "Vendor" : "Customer"}
        >
          <option value="">
            {kind.party === "vendor" ? "All vendors" : "All customers"}
          </option>
          {parties.map((p) => (
            <option key={p} value={p}>
              {p}
            </option>
          ))}
        </select>
        <input
          type="date"
          value={from}
          max={to || undefined}
          onChange={(e) => setFrom(e.target.value)}
          title="From date"
        />
        <input
          type="date"
          value={to}
          min={from || undefined}
          onChange={(e) => setTo(e.target.value)}
          title="To date"
        />
        {narrowed && (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => (setParty(""), setFrom(""), setTo(""))}
          >
            Clear
          </button>
        )}
        <SearchBox
          value={q}
          onChange={setQ}
          placeholder={`Search ${kind.plural.toLowerCase()}`}
        />
        {headerExtra}
        <Link to={`${kind.route}/new`} className="btn btn-primary">
          <Icon name="plus" size={16} /> New
        </Link>
      </PageHeader>
      {!rows ? (
        <Spinner />
      ) : shown.length === 0 ? (
        <Empty
          icon="doc"
          title={
            q || status !== "all" || narrowed
              ? `No ${kind.plural.toLowerCase()} found`
              : `Create your first ${kind.label.toLowerCase()}`
          }
          text={emptyText}
          action={
            <Link to={`${kind.route}/new`} className="btn btn-primary">
              New {kind.label}
            </Link>
          }
        />
      ) : (
        <>
          {summary && <div className="summary-strip">{summary(shown)}</div>}
          <div className="card flush">
            <table className="table table-click">
              <thead>
                <tr>
                  {columns.map((c) => (
                    <th key={c.label} className={c.num ? "num" : ""}>
                      {c.label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr
                    key={r._id}
                    onClick={() => navigate(`${kind.route}/${r._id}`)}
                  >
                    {columns.map((c) => (
                      <td
                        key={c.label}
                        className={`${c.num ? "num" : ""} ${c.cls || ""}`}
                      >
                        {c.render(r)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </>
  );
}

/* ======================= Form ======================= */
const blankLine = () => ({
  item: "",
  name: "",
  description: "",
  hsnSac: "",
  unit: "",
  quantity: 1,
  rate: 0,
  discount: 0,
  taxRate: 18,
});
// Half a paisa rounds up (as GST, Tally and the server do).
const taxRound = (n) => Math.round(Number((Number(n) * 100).toFixed(6))) / 100;
// A GST-inclusive line (cartage incl. GST): the amount entered includes the tax; the rate is the part before it.
const netRate = (l) =>
  l.taxInclusive && Number(l.grossRate) > 0
    ? Math.round(
        (Number(l.grossRate) / (1 + (Number(l.taxRate) || 0) / 100)) * 10000,
      ) / 10000
    : Number(l.rate) || 0;
const lineAmount = (l) =>
  taxRound(
    (Number(l.quantity) || 0) *
      netRate(l) *
      (1 - (Number(l.discount) || 0) / 100),
  );
const CARTAGE = {
  cartage_excl: "Cartage (Exclusive of GST)",
  cartage_incl: "Cartage (Inclusive of GST)",
};
const cleanLine = (l) => ({
  item: l.item || "",
  name: l.name,
  description: l.description || "",
  hsnSac: l.hsnSac || "",
  unit: l.unit || "",
  quantity: l.quantity,
  rate: netRate(l),
  ...(l.taxInclusive
    ? { taxInclusive: true, grossRate: Number(l.grossRate) || 0 }
    : {}),
  discount: l.discount || 0,
  taxRate: l.taxRate || 0,
  ...(l.account ? { account: l.account } : {}), // imported purchase lines keep their expense account
  ...(l.racks?.length ? { racks: l.racks.map((x) => ({ rack: String(x.rack?._id || x.rack), qty: x.qty })) } : {}),
});

function calc(lines, orgState, pos, shipping, adjustment) {
  const inter = Boolean(pos) && Boolean(orgState) && pos !== orgState;
  let sub = 0;
  const taxByRate = {};
  for (const l of lines) {
    const amt = lineAmount(l);
    sub += amt;
    const r = Number(l.taxRate) || 0;
    if (!r) continue;
    const tax = (amt * r) / 100;
    taxByRate[r] = taxByRate[r] || { cgst: 0, sgst: 0, igst: 0 };
    if (inter) taxByRate[r].igst += taxRound(tax);
    else {
      taxByRate[r].cgst += taxRound(tax / 2);
      taxByRate[r].sgst += taxRound(tax / 2);
    }
  }
  const taxTotal = round2(
    Object.values(taxByRate).reduce((s, t) => s + t.cgst + t.sgst + t.igst, 0),
  );
  const total = round2(
    sub + taxTotal + (Number(shipping) || 0) + (Number(adjustment) || 0),
  );
  return { inter, sub: round2(sub), taxByRate, total };
}

// Purchase order for a marketplace seller: add one of their store orders by its number (e.g. to match a PO from the
// old software). Its lines are priced at the seller's rate; on save the order is marked as on this PO.
function SellerOrderAdder({ vendor, onAdd }) {
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const add = async () => {
    if (!vendor) return toast("Choose the vendor (the seller) first", "error");
    if (!q.trim()) return;
    setBusy(true);
    try {
      const { data } = await api.get("/purchase-orders/seller-order", {
        params: { vendor, q: q.trim() },
      });
      if (
        data.warnings.length &&
        !window.confirm(
          `${data.order.name}: ${data.warnings.join(". ")}.\n\nAdd it to this purchase order anyway?`,
        )
      ) {
        setBusy(false);
        return;
      }
      onAdd(data);
      toast(
        `${data.order.name} added — ${data.lineItems.length} line${data.lineItems.length === 1 ? "" : "s"}, ₹${data.amount}`,
      );
      setQ("");
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div
      style={{
        display: "flex",
        gap: 8,
        alignItems: "center",
        flexWrap: "wrap",
        marginTop: 8,
      }}
    >
      <span className="small muted">Seller's order:</span>
      <input
        style={{ width: 180 }}
        placeholder="Order number, e.g. 199359"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add();
          }
        }}
      />
      <button
        type="button"
        className="btn btn-sm"
        disabled={busy}
        onClick={add}
      >
        {busy ? "Finding…" : "Add order"}
      </button>
    </div>
  );
}

export function DocForm({ kind, recurring = false }) {
  const { id } = useParams();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const goBack = useBack();
  const { organization } = useAuth();
  const [customers, setCustomers] = useState([]);
  const [items, setItems] = useState([]);
  const [custInvoices, setCustInvoices] = useState([]);
  const [form, setForm] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [autoNumber, setAutoNumber] = useState("");
  // New invoice paid on the spot (a cash sale): record the receipt with it.
  const [paidNow, setPaidNow] = useState({
    on: false,
    mode: "cash",
    bankAccount: "",
    reference: "",
  });
  const canPayNow = kind.key === "invoice" && !id && !recurring;
  const { branches, warehouses } = useLocations();
  const [currencies, setCurrencies] = useState([]);
  const [ledgers, setLedgers] = useState([]);
  const [ledgerGroups, setLedgerGroups] = useState([]);
  // Sales ledger (invoices, credit notes) / purchase ledger (bills, vendor credits), as in Tally.
  const [expenseLedgers, setExpenseLedgers] = useState([]);
  const [tdsLedgers, setTdsLedgers] = useState([]);
  const [tdsRate, setTdsRate] = useState("");
  const ledgerKind = recurring
    ? ""
    : ["invoice", "creditNote"].includes(kind.key)
      ? "sales"
      : ["bill", "vendorCredit"].includes(kind.key)
        ? "purchase"
        : "";
  useEffect(() => {
    if (!ledgerKind) return;
    api
      .get("/accounts")
      .then((r) => {
        const live = r.data.filter((a) => a.active !== false);
        setLedgers(live.filter((a) => a.ledgerKind === ledgerKind));
        // Bills: expense ledgers too (Amazon commission, freight…), and TDS ledgers for the TDS line.
        if (ledgerKind === "purchase") {
          // Tally's Direct Expenses come in as Cost Of Goods Sold, Indirect Expenses as Expense.
          setExpenseLedgers(
            live.filter(
              (a) =>
                a.ledgerKind !== "purchase" &&
                ["Expense", "Other Expense", "Cost Of Goods Sold"].includes(
                  a.group,
                ) &&
                a.code !== "cogs",
            ),
          );
          setTdsLedgers(
            live.filter(
              (a) =>
                [
                  "Other Current Liability",
                  "Other Liability",
                  "Current Liability",
                ].includes(a.group) && /tds/i.test(a.name),
            ),
          );
        }
      })
      .catch(() => {});
    api
      .get("/accounts/ledger-groups", { params: { kind: ledgerKind } })
      .then((r) => setLedgerGroups(r.data))
      .catch(() => {});
  }, [ledgerKind]);
  useEffect(() => {
    api
      .get("/currencies")
      .then((r) => setCurrencies(r.data))
      .catch(() => {});
  }, []);
  const stockKind = [
    "invoice",
    "bill",
    "creditNote",
    "vendorCredit",
    "salesOrder",
    "purchaseOrder",
  ].includes(kind.key);
  // Credit notes (customers) and vendor credits (vendors) can point at an invoice / bill.
  const isCN = kind.key === "creditNote" || kind.key === "vendorCredit";
  const second = kind.second;
  const party = kind.party || "customer";
  const isVendor = party === "vendor";
  const partyApi = isVendor ? "/vendors" : "/customers";
  const linkKey = isVendor ? "bill" : "invoice";
  const linkApi = isVendor ? "/bills" : "/invoices";
  const linkNumber = isVendor ? "billNumber" : "invoiceNumber";

  useEffect(() => {
    api
      .get(partyApi, { params: { status: "active" } })
      .then((r) => setCustomers(r.data));
    api
      .get("/items", { params: { status: "active" } })
      .then((r) => setItems(r.data));
  }, [partyApi]);

  useEffect(() => {
    if (id && recurring) {
      api.get(`/recurring/${id}`).then(({ data: p }) => {
        const t = p.template;
        setForm({
          customer: t[party],
          number: t.billNumber || "",
          ref: t[kind.refField] || "",
          date: isoDate(),
          paymentTerms: p.paymentTerms,
          second: "",
          placeOfSupply: t.placeOfSupply || "",
          lineItems: (t.lineItems || []).map(cleanLine),
          branch: t.branch || "",
          warehouse: t.warehouse || "",
          shippingCharge: t.shippingCharge || 0,
          adjustment: t.adjustment || 0,
          customerNotes: t.customerNotes || "",
          terms: t.terms || "",
          status: "draft",
          invoice: "",
          reason: "",
          sched: {
            name: p.name,
            every: p.every,
            unit: p.unit,
            startDate: isoDate(p.startDate),
            endDate: p.endDate ? isoDate(p.endDate) : "",
            never: !p.endDate,
            createAs: p.createAs,
          },
        });
      });
      return;
    }
    // Edit (id) or duplicate (?copy=<id>, Tally's Alt+2): the voucher's own fields; a copy gets a new number,
    // starts as a draft and isn't linked to payments.
    const copyOf = !id && params.get("copy");
    if (id || copyOf) {
      api.get(`${kind.api}/${id || copyOf}`).then(({ data }) => {
        const f = {
          customer: data[party],
          number: data[kind.numberField] || "",
          ref: data[kind.refField] || "",
          poNumber: data.poNumber || "",
          ewayBillNo: copyOf ? "" : data.eway?.ewbNo || "",
          vehicleNo: data.eway?.vehicleNo || "",
          // Bills (like Tally): the form's date is the supplier's bill date; txnDate is the date the books and ITC
          // use (blank = same as the bill date). Saved as billDate + date.
          date: isoDate(kind.txnDate && data.billDate ? data.billDate : data.date),
          ...(kind.txnDate ? { txnDate: data.billDate && !copyOf ? isoDate(data.date) : "" } : {}),
          paymentTerms: data.paymentTerms ?? 0,
          second:
            second && data[second.field] ? isoDate(data[second.field]) : "",
          placeOfSupply: data.placeOfSupply,
          billingAddress: addrOf(data.billingAddress),
          shipTo: {
            name: data.shipTo?.name || "",
            phone: data.shipTo?.phone || "",
            ...addrOf(data.shipTo),
          },
          lineItems: data.lineItems.map(cleanLine),
          shippingCharge: data.shippingCharge,
          // A purchase adjustment on its own ledger (TDS) keeps its round-off apart.
          adjustment: data.adjustmentAccount
            ? Math.round(((data.adjustment || 0) - (data.adjustmentRoundOff || 0)) * 100) / 100
            : data.adjustment,
          roundOff: data.adjustmentAccount ? data.adjustmentRoundOff || 0 : 0,
          adjustmentAccount: data.adjustmentAccount || "",
          // Imported Tally invoices carry their sales ledger on the lines: show it when every line uses the same one.
          ledger:
            data.ledger ||
            (["invoice", "creditNote"].includes(kind.key) &&
            data.lineItems.length &&
            data.lineItems.every(
              (l) => l.account && l.account === data.lineItems[0].account,
            )
              ? data.lineItems[0].account
              : ""),
          customerNotes: data.customerNotes,
          terms: data.terms,
          status: data.status,
          invoice: data.invoice || data.bill || "",
          reason: data.reason || "",
          branch: data.branch || "",
          warehouse: data.warehouse || "",
          exchangeRate: data.exchangeRate || 1,
        };
        if (copyOf) {
          // New number (a vendor's bill number is typed in), draft, not tied to the original's PO.
          Object.assign(f, {
            number: "",
            status: "draft",
            purchaseOrder: "",
            copiedFrom: data[kind.numberField] || "copy",
          });
        }
        setForm(f);
      });
      return;
    }
    const terms = organization?.defaultPaymentTerms ?? 15;
    const today = isoDate();
    const base = {
      customer: params.get(party) || "",
      number: params.get("number") || "",
      ref: "",
      date: today,
      paymentTerms: terms,
      second: second?.terms
        ? addDays(today, terms)
        : second?.defaultDays
          ? addDays(today, second.defaultDays)
          : "",
      placeOfSupply: "",
      lineItems: [blankLine()],
      shippingCharge: 0,
      adjustment: 0,
      customerNotes: isCN || isVendor ? "" : organization?.defaultNotes || "",
      terms: isCN || isVendor ? "" : organization?.defaultTerms || "",
      status: "draft",
      invoice: "",
      reason: isCN ? (isVendor ? "Purchase Return" : "Sales Return") : "",
      purchaseOrder: "",
      branch: "",
      warehouse: "",
      sched: recurring
        ? {
            name: "",
            every: 1,
            unit: "month",
            startDate: today,
            endDate: "",
            never: true,
            createAs: "final",
          }
        : null,
    };
    // From GSTR-2B reconciliation ("Record bill"): the supplier's date, taxable value, GST rate (from the tax) and
    // total. One line; pick the item / ledger and split it into lines if the bill has more than one rate.
    if ((kind.key === "bill" || kind.key === "vendorCredit") && params.get("from2b")) {
      const taxable = Number(params.get("taxable")) || 0;
      const taxAmt = Number(params.get("tax")) || 0;
      const value = Number(params.get("value")) || 0;
      const raw = taxable ? (taxAmt / taxable) * 100 : 0;
      const rate = [0, 0.25, 3, 5, 12, 18, 28, 40].reduce((b, r) => (Math.abs(r - raw) < Math.abs(b - raw) ? r : b), 18);
      const d = /^\d{4}-\d{2}-\d{2}$/.test(params.get("date") || "") ? params.get("date") : today;
      base.date = d;
      if (second?.terms) base.second = addDays(d, terms);
      else if (second?.defaultDays) base.second = addDays(d, second.defaultDays);
      base.lineItems = [{ ...blankLine(), name: kind.key === "vendorCredit" ? "As per supplier's credit note" : "As per supplier's bill", description: `GSTR-2B: taxable ₹${taxable}, GST ₹${taxAmt}${Math.abs(raw - rate) > 0.5 ? " (more than one GST rate — split into lines)" : ""}`, rate: taxable, taxRate: rate }];
      const diff = value ? Math.round((value - taxable - taxAmt) * 100) / 100 : 0;
      if (Math.abs(diff) > 0 && Math.abs(diff) <= 5) base.adjustment = diff;
      base.customerNotes = `Recorded from GSTR-2B (${params.get("number") || ""})`;
    }
    const fromInvoice = isCN && params.get(linkKey);
    const fromPO = kind.key === "bill" && params.get("po");
    if (fromInvoice) {
      api.get(`${linkApi}/${fromInvoice}`).then(({ data }) =>
        setForm({
          ...base,
          customer: data[party],
          invoice: data._id,
          placeOfSupply: data.placeOfSupply,
          lineItems: data.lineItems.map(cleanLine),
        }),
      );
    } else if (fromPO) {
      api.get(`/purchase-orders/${fromPO}`).then(({ data }) =>
        setForm({
          ...base,
          customer: data.vendor,
          ref: data.number,
          purchaseOrder: data._id,
          placeOfSupply: data.placeOfSupply,
          lineItems: data.lineItems.map(cleanLine),
          shippingCharge: data.shippingCharge,
          adjustment: data.adjustment,
          adjustmentAccount: data.adjustmentAccount || "", // e.g. a marketplace seller's deduction: stays with the purchase
        }),
      );
    } else setForm(base);
  }, [
    id,
    kind,
    organization,
    params,
    second,
    isCN,
    party,
    isVendor,
    linkKey,
    linkApi,
    recurring,
  ]);

  // Customer picked from the URL: apply their defaults once customers load.
  useEffect(() => {
    if (
      !id &&
      form &&
      form.customer &&
      !form.placeOfSupply &&
      customers.length
    ) {
      const c = customers.find((x) => x._id === form.customer);
      if (c)
        setForm((f) => ({
          ...f,
          placeOfSupply: c.placeOfSupply || organization?.state || "",
          paymentTerms: c.paymentTerms,
          second: second?.terms ? addDays(f.date, c.paymentTerms) : f.second,
          ...(f.billingAddress && hasAddr(f.billingAddress)
            ? {}
            : addressesFor(c)),
        }));
    }
  }, [customers, form, id, organization, second]);

  // Credit notes / vendor credits: load the party's invoices or bills to reference.
  useEffect(() => {
    if (!isCN || !form?.customer) return setCustInvoices([]);
    api
      .get(linkApi, { params: { [party]: form.customer } })
      .then((r) => setCustInvoices(r.data.filter((i) => i.status !== "draft")));
  }, [isCN, form?.customer, linkApi, party]);

  // The next number depends on the branch (branches can have their own series).
  const branchForNumber = form?.branch || "";
  // Invoices: a series naming the financial year follows the invoice date (SH/27-28/… from 1 April 2027).
  const dateForNumber = kind.key === "invoice" ? form?.date || "" : "";
  useEffect(() => {
    if (id || recurring || kind.numberAuto === false) return;
    api
      .get(`${kind.api}/next-number`, {
        params: { branch: branchForNumber || undefined, date: dateForNumber || undefined },
      })
      .then((r) => setAutoNumber(r.data.number));
  }, [id, recurring, kind, branchForNumber, dateForNumber]);

  const totals = useMemo(() => {
    if (!form) return null;
    const home =
      branches.find((b) => b._id === form.branch)?.state || organization?.state; // GST from the branch's state
    return calc(
      form.lineItems,
      home,
      form.placeOfSupply || home,
      form.shippingCharge,
      (Number(form.adjustment) || 0) + (Number(form.roundOff) || 0),
    );
  }, [form, organization, branches]);

  // Amount being typed per line (the rate follows it); cleared when the box is left.
  const [amtEdit, setAmtEdit] = useState({});
  // Bills from an unregistered vendor (no GSTIN): no GST on the lines, and the Bill# comes from the company's own
  // consecutive URD series when left empty (unregistered suppliers give no invoice number).
  const isUrd = (c) => kind.key === "bill" && !!c && !String(c.gstin || "").trim() && c.gstTreatment !== "overseas";
  const urd = isUrd(customers.find((x) => x._id === form?.customer));
  const [urdNext, setUrdNext] = useState("");
  useEffect(() => {
    if (!urd || id) return setUrdNext("");
    api
      .get("/bills/next-unregistered-number", { params: { date: form?.date } })
      .then((r) => setUrdNext(r.data.number))
      .catch(() => setUrdNext(""));
  }, [urd, id, form?.date]);
  if (!form) return <Spinner />;
  const set = (k) => (e) => setForm({ ...form, [k]: e.target.value });
  const customer = customers.find((c) => c._id === form.customer);
  const partyOpts = partyOptions(customers);
  const itemOpts = itemOptions(items);
  const cur = customer?.currency || "INR";
  const curRate = currencies.find((c) => c.code === cur)?.rate;

  const pickCustomer = (e) => {
    const c = customers.find((x) => x._id === e.target.value);
    setForm({
      ...form,
      ...(isUrd(c) ? { lineItems: form.lineItems.map((l) => ({ ...l, taxRate: 0 })) } : {}),
      customer: e.target.value,
      invoice: "",
      ...addressesFor(c),
      placeOfSupply: c?.placeOfSupply || organization?.state || "",
      paymentTerms: c ? c.paymentTerms : form.paymentTerms,
      second:
        second?.terms && c ? addDays(form.date, c.paymentTerms) : form.second,
    });
  };

  const setLine = (i, patch) =>
    setForm({
      ...form,
      lineItems: form.lineItems.map((l, j) =>
        j === i ? { ...l, ...patch } : l,
      ),
    });
  const pickItem = (i, itemId) => {
    const it = items.find((x) => x._id === itemId);
    if (!it) return setLine(i, { item: "" });
    // Bills: the item's cost price. Unregistered vendor and no cost price on the item (owner, 26 Dec 2026): 30% of
    // its selling price — change it if the vendor charged something else.
    const cost = Number(it.purchaseRate) || 0;
    const rate = isVendor ? (cost > 0 ? cost : urd && Number(it.rate) > 0 ? Math.round(it.rate * 0.3 * 100) / 100 : it.rate) : it.rate;
    setLine(i, {
      item: it._id,
      name: it.name,
      description: it.description,
      hsnSac: it.hsnSac,
      unit: it.unit,
      rate,
      taxRate: urd ? 0 : it.taxRate,
    });
  };

  const submit = async (status) => {
    const formEl = document.querySelector(".doc-form");
    if (formEl && !formEl.reportValidity()) return;
    setBusy(true);
    setError("");
    try {
      const body = {
        [party]: form.customer,
        [kind.numberField]: form.number,
        [kind.refField]: form.ref,
        ...(kind.key === "invoice" ? { poNumber: form.poNumber || "", ewayBillNo: (form.ewayBillNo || "").trim(), vehicleNo: (form.vehicleNo || "").trim().toUpperCase() } : {}),
        date: kind.txnDate && form.txnDate ? form.txnDate : form.date,
        ...(kind.txnDate ? { billDate: form.txnDate && form.txnDate !== form.date ? form.date : null } : {}),
        placeOfSupply: form.placeOfSupply,
        ...(!isVendor && form.billingAddress
          ? { billingAddress: form.billingAddress, shipTo: form.shipTo }
          : {}),
        shippingCharge: Number(form.shippingCharge || 0),
        // Round off is part of the adjustment; with a TDS ledger it's kept apart and posts to Rounding.
        adjustment:
          Math.round((Number(form.adjustment || 0) + Number(form.roundOff || 0)) * 100) / 100,
        ...(isVendor && form.adjustmentAccount
          ? {
              adjustmentAccount: form.adjustmentAccount,
              adjustmentRoundOff: Number(form.roundOff || 0),
            }
          : {}),
        ...(ledgerKind ? { ledger: form.ledger || "" } : {}),
        customerNotes: form.customerNotes,
        terms: form.terms,
        branch: form.branch || null,
        warehouse: form.warehouse || null,
        ...(cur !== "INR"
          ? { exchangeRate: Number(form.exchangeRate) || undefined }
          : {}),
        status,
        lineItems: form.lineItems
          .filter((l) => l.name.trim())
          .map((l) => ({
            ...l,
            item: l.item || null,
            quantity: Number(l.quantity),
            rate: netRate(l),
            discount: Number(l.discount || 0),
            taxRate: Number(l.taxRate || 0),
            ...(l.taxInclusive ? { grossRate: Number(l.grossRate) || 0 } : {}),
            // Bills: the racks the bought stock goes on.
            racks:
              kind.key === "bill" && l.item
                ? (l.racks || []).filter((x) => x.rack && Number(x.qty) > 0).map((x) => ({ rack: x.rack, qty: Number(x.qty) }))
                : undefined,
          })),
      };
      if (second) body[second.field] = form.second || null;
      if (second?.terms) body.paymentTerms = Number(form.paymentTerms);
      if (isCN) {
        body[linkKey] = form.invoice || null;
        body.reason = form.reason;
      }
      if (form.purchaseOrder) body.purchaseOrder = form.purchaseOrder;
      if (kind.key === "purchaseOrder" && form.sellerOrders?.length)
        body.sellerOrders = form.sellerOrders;
      if (recurring) {
        const sc = form.sched;
        const template = { ...body };
        ["date", "status", "dueDate", "paymentTerms", "invoiceNumber"].forEach(
          (k) => delete template[k],
        );
        if (kind.key === "bill") template.billNumber = form.number || "RB";
        const rbody = {
          kind: kind.key,
          name: sc.name,
          every: Number(sc.every),
          unit: sc.unit,
          startDate: sc.startDate,
          endDate: sc.never ? null : sc.endDate,
          paymentTerms: Number(form.paymentTerms || 0),
          createAs: sc.createAs,
          template,
        };
        const { data } = id
          ? await api.put(`/recurring/${id}`, rbody)
          : await api.post("/recurring", rbody);
        toast(
          `Recurring ${kind.label.toLowerCase()} ${id ? "updated" : "created"}`,
        );
        navigate(`/recurring-${kind.key}s/${data._id}`);
        return;
      }
      const { data } = id
        ? await api.put(`${kind.api}/${id}`, body)
        : await api.post(kind.api, body);
      if (canPayNow && paidNow.on && status !== "draft" && data.total > 0) {
        try {
          const { data: p } = await api.post("/payments", {
            customer: form.customer,
            date: kind.txnDate && form.txnDate ? form.txnDate : form.date,
            amount: data.total,
            mode: paidNow.mode,
            bankAccount: paidNow.bankAccount || "",
            reference: paidNow.reference || "",
            allocations: [{ invoice: data._id, amount: data.total }],
          });
          toast(
            `${kind.label} ${data.invoiceNumber} created and marked paid (${p.paymentNumber})`,
          );
        } catch (e) {
          toast(
            `${kind.label} created, but the payment wasn't recorded: ${errMsg(e)}`,
            "error",
          );
        }
      } else toast(`${kind.label} ${id ? "updated" : "created"}`);
      navigate(`${kind.route}/${data._id}`);
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  const isDraft = !recurring && (!id || form.status === "draft");
  const title = recurring
    ? id
      ? `Edit ${form.sched.name}`
      : `New Recurring ${kind.label}`
    : id
      ? `Edit ${form.number}`
      : form.copiedFrom
        ? `New ${kind.label} (copy of ${form.copiedFrom})`
        : `New ${kind.label}`;
  const setSched = (k, v) =>
    setForm({ ...form, sched: { ...form.sched, [k]: v } });

  return (
    <>
      <PageHeader
        title={title}
        back={
          recurring
            ? `/recurring-${kind.key}s${id ? `/${id}` : ""}`
            : id
              ? `${kind.route}/${id}`
              : kind.route
        }
      />
      <form className="card form doc-form" onSubmit={(e) => e.preventDefault()}>
        <div className="form-grid">
          <Field label={isVendor ? "Vendor Name" : "Customer Name"} required>
            <div className="inline-add">
              <SearchSelect
                required
                value={form.customer}
                options={partyOpts}
                onChange={(v) => pickCustomer({ target: { value: v } })}
                placeholder={`Search ${party}s by name, GSTIN or phone`}
                emptyText={`No ${party} found — add one with +`}
              />
              <Link
                to={`${partyApi}/new`}
                className="btn btn-sm"
                title={`New ${party}`}
              >
                <Icon name="plus" size={14} />
              </Link>
            </div>
          </Field>
          {customer && (
            <div className="customer-chip">
              {customer.gstin && (
                <span>
                  GSTIN: <b className="mono">{customer.gstin}</b>
                </span>
              )}
              <span>
                {isVendor ? "Payables" : "Receivables"}:{" "}
                <b>
                  {money(
                    isVendor ? customer.payables : customer.receivables,
                    customer.currency,
                  )}
                </b>
              </span>
            </div>
          )}
          {customer && !isVendor && form.billingAddress && (
            <div className="row-2 addr-row">
              <AddressEditor
                label="Bill To"
                value={form.billingAddress}
                onChange={(v) => setForm({ ...form, billingAddress: v })}
              />
              <AddressEditor
                label="Ship To"
                withName
                value={form.shipTo}
                onChange={(v) => setForm({ ...form, shipTo: v })}
              />
            </div>
          )}
          <div className={ledgerKind ? "row-2" : ""}>
            <Field
              label={isVendor ? "Source of Supply" : "Place of Supply"}
              required
            >
              <select
                value={form.placeOfSupply}
                onChange={set("placeOfSupply")}
                required
              >
                <option value="">Select</option>
                {STATES.map(([c, n]) => (
                  <option key={c} value={c}>
                    [{c}] {n}
                  </option>
                ))}
              </select>
            </Field>
            {ledgerKind && (
              <Field
                label={
                  ledgerKind === "sales" ? "Sales Ledger" : "Purchase Ledger"
                }
                hint={
                  ledgers.length ? undefined : (
                    <>
                      None yet —{" "}
                      <Link
                        to={
                          ledgerKind === "sales"
                            ? "/sales-ledgers"
                            : "/purchase-ledgers"
                        }
                      >
                        create ledgers
                      </Link>
                    </>
                  )
                }
              >
                <select
                  value={form.ledger || ""}
                  onChange={(e) =>
                    // Picking a ledger on a sales document moves every line to it (imported lines can carry their own).
                    setForm({
                      ...form,
                      ledger: e.target.value,
                      ...(ledgerKind === "sales"
                        ? {
                            lineItems: form.lineItems.map(
                              ({ account, ...l }) =>
                                CARTAGE[account] ? { ...l, account } : l,
                            ),
                          }
                        : {}),
                    })
                  }
                >
                  <option value="">
                    {ledgerKind === "sales"
                      ? "Sales (default)"
                      : "Cost of Goods Sold (default)"}
                  </option>
                  {/* Grouped under their master ledger (e.g. "Invoice Sale"), then the rest. */}
                  {ledgerGroups.map((g) => (
                    <optgroup key={g._id} label={g.name}>
                      {ledgers
                        .filter((a) => g.members.includes(a.code))
                        .map((a) => (
                          <option key={a.code} value={a.code}>
                            {a.name}
                          </option>
                        ))}
                    </optgroup>
                  ))}
                  {(() => {
                    const rest = ledgers.filter(
                      (a) =>
                        !ledgerGroups.some((g) => g.members.includes(a.code)),
                    );
                    const opts = rest.map((a) => (
                      <option key={a.code} value={a.code}>
                        {a.name}
                      </option>
                    ));
                    return ledgerGroups.length && rest.length ? (
                      <optgroup label="Other ledgers">{opts}</optgroup>
                    ) : (
                      opts
                    );
                  })()}
                  {expenseLedgers.length > 0 && (
                    <optgroup label="Expense ledgers (direct and indirect expenses)">
                      {expenseLedgers.map((a) => (
                        <option key={a.code} value={a.code}>
                          {a.name}
                        </option>
                      ))}
                    </optgroup>
                  )}
                  {form.ledger &&
                    !ledgers.some((a) => a.code === form.ledger) &&
                    !expenseLedgers.some((a) => a.code === form.ledger) && (
                      <option value={form.ledger}>(current ledger)</option>
                    )}
                </select>
              </Field>
            )}
          </div>
          {(branches.some((b) => b.active) ||
            (stockKind && warehouses.length > 1)) && (
            <div className="row-2">
              {branches.some((b) => b.active) && (
                <Field
                  label="Branch"
                  hint="GST is worked out from the branch's state"
                >
                  <select value={form.branch || ""} onChange={set("branch")}>
                    <option value="">Head Office</option>
                    {branches
                      .filter((b) => b.active || b._id === form.branch)
                      .map((b) => (
                        <option key={b._id} value={b._id}>
                          {b.name}
                        </option>
                      ))}
                  </select>
                </Field>
              )}
              {stockKind && warehouses.length > 1 && (
                <Field label="Warehouse">
                  <select
                    value={form.warehouse || ""}
                    onChange={set("warehouse")}
                  >
                    <option value="">
                      {warehouses.find((w) => w.primary)?.name || "Primary"}{" "}
                      (primary)
                    </option>
                    {warehouses
                      .filter(
                        (w) =>
                          !w.primary && (w.active || w._id === form.warehouse),
                      )
                      .map((w) => (
                        <option key={w._id} value={w._id}>
                          {w.name}
                        </option>
                      ))}
                  </select>
                </Field>
              )}
            </div>
          )}
          {cur !== "INR" && (
            <div className="row-2">
              <Field
                label={`Exchange Rate (1 ${cur} = ₹)`}
                required
                hint={
                  curRate
                    ? `Current rate in Settings: ₹${curRate}`
                    : `Add ${cur} in Settings → Currencies`
                }
              >
                <input
                  type="number"
                  step="0.0001"
                  min="0"
                  value={
                    form.exchangeRate && form.exchangeRate !== 1
                      ? form.exchangeRate
                      : curRate || ""
                  }
                  onChange={set("exchangeRate")}
                />
              </Field>
              <div className="customer-chip" style={{ alignSelf: "end" }}>
                <span>
                  Amounts are in <b>{cur}</b>. Your books record them in ₹ at
                  this rate.
                </span>
              </div>
            </div>
          )}
          {isCN && (
            <div className="row-2">
              <Field
                label={isVendor ? "Bill#" : "Invoice#"}
                hint={`The ${linkKey} this credit is for (optional)`}
              >
                <select value={form.invoice} onChange={set("invoice")}>
                  <option value="">None</option>
                  {custInvoices.map((i) => (
                    <option key={i._id} value={i._id}>
                      {i[linkNumber]} — {money(i.total, i.currency)}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Reason">
                <select value={form.reason} onChange={set("reason")}>
                  {(isVendor ? VENDOR_CREDIT_REASONS : CREDIT_REASONS).map(
                    (r) => (
                      <option key={r}>{r}</option>
                    ),
                  )}
                </select>
              </Field>
            </div>
          )}
          {recurring && (
            <>
              <Field label="Profile Name" required>
                <input
                  required
                  value={form.sched.name}
                  onChange={(e) => setSched("name", e.target.value)}
                  placeholder="e.g. Monthly AMC"
                />
              </Field>
              <div className="row-3">
                <Field label="Repeat Every" required>
                  <div className="inline-add">
                    <input
                      type="number"
                      min="1"
                      max="365"
                      required
                      value={form.sched.every}
                      onChange={(e) => setSched("every", e.target.value)}
                      style={{ width: 80 }}
                    />
                    <select
                      value={form.sched.unit}
                      onChange={(e) => setSched("unit", e.target.value)}
                    >
                      {[
                        ["day", "Day(s)"],
                        ["week", "Week(s)"],
                        ["month", "Month(s)"],
                        ["year", "Year(s)"],
                      ].map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </div>
                </Field>
                <Field
                  label="Start On"
                  required
                  hint={
                    form.sched.startDate < isoDate()
                      ? "Past dates are created straight away"
                      : ""
                  }
                >
                  <input
                    type="date"
                    required
                    value={form.sched.startDate}
                    onChange={(e) => setSched("startDate", e.target.value)}
                  />
                </Field>
                <Field label="Ends On">
                  {form.sched.never ? (
                    <label className="check">
                      <input
                        type="checkbox"
                        checked
                        onChange={() => setSched("never", false)}
                      />{" "}
                      Never expires
                    </label>
                  ) : (
                    <div className="inline-add">
                      <input
                        type="date"
                        required
                        value={form.sched.endDate}
                        min={form.sched.startDate}
                        onChange={(e) => setSched("endDate", e.target.value)}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        title="Never expires"
                        onClick={() =>
                          setForm({
                            ...form,
                            sched: { ...form.sched, never: true, endDate: "" },
                          })
                        }
                      >
                        <Icon name="x" size={14} />
                      </button>
                    </div>
                  )}
                </Field>
              </div>
              <div className="row-3">
                {kind.key !== "expense" && !kind.noTerms && (
                  <Field label="Payment Terms">
                    <select
                      value={form.paymentTerms}
                      onChange={set("paymentTerms")}
                    >
                      {PAYMENT_TERMS.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                      {!PAYMENT_TERMS.some(
                        ([v]) => v === Number(form.paymentTerms),
                      ) && (
                        <option value={form.paymentTerms}>
                          Net {form.paymentTerms}
                        </option>
                      )}
                    </select>
                  </Field>
                )}
                <Field label={`Create ${kind.plural} As`}>
                  <select
                    value={form.sched.createAs}
                    onChange={(e) => setSched("createAs", e.target.value)}
                  >
                    <option value="final">
                      {kind.key === "invoice" ? "Sent (unpaid)" : "Open"}
                    </option>
                    <option value="draft">Draft</option>
                  </select>
                </Field>
                {kind.key === "bill" && (
                  <Field
                    label="Bill# Prefix"
                    hint="Each bill gets this plus its date, e.g. RENT-20261101"
                  >
                    <input
                      value={form.number}
                      onChange={set("number")}
                      placeholder="RB"
                    />
                  </Field>
                )}
              </div>
            </>
          )}
          {!recurring && (
            <>
              <div className="row-2">
                <Field label={kind.numberLabel} required={!urd} hint={urd && !id ? "Unregistered vendor: leave empty for the next number in your unregistered-purchase series" : undefined}>
                  <input
                    value={form.number}
                    required={kind.numberAuto === false && !urd}
                    placeholder={
                      urd
                        ? urdNext
                          ? `Automatic: ${urdNext}`
                          : "Automatic"
                        : kind.numberAuto === false
                          ? ""
                          : autoNumber || "Auto-generated"
                    }
                    onChange={set("number")}
                  />
                </Field>
                <Field label={kind.refLabel}>
                  <input value={form.ref} onChange={set("ref")} />
                </Field>
              </div>
              {kind.key === "invoice" && (
                <div className="row-3">
                  <Field label="PO Number" hint="The buyer's purchase order, if any">
                    <input value={form.poNumber || ""} onChange={set("poNumber")} maxLength={100} />
                  </Field>
                  <Field label="E-way Bill No" hint="12 digits, if one was made">
                    <input value={form.ewayBillNo || ""} onChange={(e) => setForm({ ...form, ewayBillNo: e.target.value.replace(/\D/g, "").slice(0, 12) })} inputMode="numeric" />
                  </Field>
                  <Field label="Vehicle No">
                    <input value={form.vehicleNo || ""} onChange={(e) => setForm({ ...form, vehicleNo: e.target.value.toUpperCase().replace(/\s/g, "") })} placeholder="e.g. UP11AB1234" maxLength={15} />
                  </Field>
                </div>
              )}
              <div className={second?.terms && !kind.noTerms ? "row-3" : "row-2"}>
                <Field label={kind.dateLabel} required>
                  <input
                    type="date"
                    required
                    value={form.date}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        date: e.target.value,
                        second: second?.terms
                          ? addDays(e.target.value, form.paymentTerms)
                          : form.second,
                      })
                    }
                  />
                </Field>
                {second?.terms && !kind.noTerms && (
                  <Field label="Terms">
                    <select
                      value={form.paymentTerms}
                      onChange={(e) =>
                        setForm({
                          ...form,
                          paymentTerms: e.target.value,
                          second: addDays(form.date, e.target.value),
                        })
                      }
                    >
                      {PAYMENT_TERMS.map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                      {!PAYMENT_TERMS.some(
                        ([v]) => v === Number(form.paymentTerms),
                      ) && (
                        <option value={form.paymentTerms}>
                          Net {form.paymentTerms}
                        </option>
                      )}
                    </select>
                  </Field>
                )}
                {kind.txnDate && (
                  <Field label="Transaction Date" hint="When it goes in the books and its ITC is claimed (e.g. the month it shows in GSTR-2B). Blank = the bill date">
                    <input type="date" value={form.txnDate || ""} min={form.date} onChange={set("txnDate")} />
                  </Field>
                )}
                {second && !kind.noTerms && (
                  <Field label={second.label} required={second.required}>
                    <input
                      type="date"
                      required={second.required}
                      value={form.second}
                      min={form.date}
                      onChange={set("second")}
                    />
                  </Field>
                )}
              </div>
            </>
          )}
        </div>

        <h4 className="section-title">
          Item Table
          <span className="muted small">
            {totals.inter
              ? "Inter-state supply · IGST"
              : "Intra-state supply · CGST + SGST"}
          </span>
        </h4>
        <div className="line-table-wrap">
          <table className="line-table">
            <thead>
              <tr>
                <th style={{ width: "34%" }}>Item Details</th>
                <th>Quantity</th>
                <th>Rate ({cur})</th>
                <th>Discount %</th>
                <th>GST</th>
                <th className="num">Amount</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {form.lineItems.map((l, i) => (
                <tr key={i}>
                  <td>
                    <SearchSelect
                      className="item-pick"
                      value={l.item}
                      options={itemOpts}
                      onChange={(v) => pickItem(i, v)}
                      placeholder="Search items by name, SKU or HSN…"
                      emptyText="No item found — type the name below"
                    />
                    <input
                      placeholder="Item name"
                      value={l.name}
                      onChange={(e) => setLine(i, { name: e.target.value })}
                      required={i === 0}
                    />
                    <input
                      className="small-input"
                      placeholder="Description"
                      value={l.description}
                      onChange={(e) =>
                        setLine(i, { description: e.target.value })
                      }
                    />
                    <input
                      className="small-input mono"
                      placeholder="HSN/SAC"
                      value={l.hsnSac}
                      onChange={(e) => setLine(i, { hsnSac: e.target.value })}
                    />
                    {CARTAGE[l.account] && (
                      <span className="pill pill-blue small">
                        {CARTAGE[l.account]}
                      </span>
                    )}
                    {kind.key === "bill" && l.item && items.find((x) => x._id === l.item)?.trackInventory && (
                      <RackSplit
                        value={l.racks || []}
                        qty={Number(l.quantity) || 0}
                        warehouse={form.warehouse || warehouses.find((w) => w.primary)?._id || ""}
                        onChange={(racks) => setLine(i, { racks })}
                      />
                    )}
                  </td>
                  <td data-label="Quantity">
                    <input
                      type="number"
                      step="any"
                      min="0"
                      value={l.quantity}
                      onChange={(e) => setLine(i, { quantity: e.target.value })}
                    />
                    {l.unit && <span className="muted small">{l.unit}</span>}
                    {(() => {
                      const it = l.item && items.find((x) => x._id === l.item);
                      if (!it || !it.trackInventory) return null;
                      const pw = warehouses.find((w) => w.primary)?._id;
                      const wid = form.warehouse || pw;
                      const here =
                        warehouses.length > 1 && wid
                          ? (it.byWarehouse?.[wid] ?? 0)
                          : it.stockOnHand;
                      const short = Number(l.quantity || 0) > here;
                      return (
                        <div
                          className={`small ${short ? "text-danger" : "muted"}`}
                          title="Stock on hand"
                        >
                          Stock: {here} {it.unit}
                          {warehouses.length > 1 && " here"}
                        </div>
                      );
                    })()}
                  </td>
                  <td data-label={`Rate (${cur})`}>
                    {l.taxInclusive ? (
                      <>
                        <input
                          type="number"
                          step="any"
                          min="0"
                          value={l.grossRate}
                          onChange={(e) =>
                            setLine(i, { grossRate: e.target.value })
                          }
                          title="Amount including GST"
                        />
                        <div className="muted small">
                          incl. GST · {amount(netRate(l))} + GST
                        </div>
                      </>
                    ) : (
                      <input
                        type="number"
                        step="any"
                        min="0"
                        value={l.rate}
                        onChange={(e) => setLine(i, { rate: e.target.value })}
                      />
                    )}
                  </td>
                  <td data-label="Discount %">
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      max="100"
                      value={l.discount}
                      onChange={(e) => setLine(i, { discount: e.target.value })}
                    />
                  </td>
                  <td data-label="GST">
                    <select
                      value={l.taxRate}
                      onChange={(e) => setLine(i, { taxRate: e.target.value })}
                    >
                      {GST_RATES.map((r) => (
                        <option key={r} value={r}>
                          {r}%
                        </option>
                      ))}
                    </select>
                  </td>
                  <td className="num strong" data-label="Amount">
                    {/* Like Tally: type the line's taxable amount and the rate per unit is worked out from it. */}
                    <input
                      type="number"
                      step="any"
                      min="0"
                      className="num strong"
                      title="Taxable amount — type it and the rate per unit is worked out (amount ÷ quantity)"
                      value={amtEdit[i] ?? taxRound(lineAmount(l))}
                      onChange={(e) => {
                        const v = e.target.value;
                        setAmtEdit({ ...amtEdit, [i]: v });
                        const qty = Number(l.quantity) || 0;
                        const keep = 1 - (Number(l.discount) || 0) / 100;
                        if (v === "" || !(qty > 0) || !(keep > 0)) return;
                        const rate = Math.round((Number(v) / (qty * keep)) * 1e8) / 1e8;
                        if (l.taxInclusive)
                          setLine(i, {
                            grossRate: String(Math.round(rate * (1 + (Number(l.taxRate) || 0) / 100) * 1e8) / 1e8),
                          });
                        else setLine(i, { rate: String(rate) });
                      }}
                      onBlur={() => {
                        const { [i]: _, ...rest } = amtEdit;
                        setAmtEdit(rest);
                      }}
                      style={{ maxWidth: 130 }}
                    />
                  </td>
                  <td className="line-del">
                    {form.lineItems.length > 1 && (
                      <button
                        type="button"
                        className="icon-btn"
                        title="Remove row"
                        onClick={() =>
                          setForm({
                            ...form,
                            lineItems: form.lineItems.filter((_, j) => j !== i),
                          })
                        }
                      >
                        <Icon name="x" size={16} />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          type="button"
          className="link-btn add-row"
          onClick={() =>
            setForm({ ...form, lineItems: [...form.lineItems, { ...blankLine(), ...(urd ? { taxRate: 0 } : {}) }] })
          }
        >
          <Icon name="plus" size={14} /> Add another line
        </button>
        {["invoice", "bill", "creditNote", "vendorCredit"].includes(
          kind.key,
        ) && (
          <CartageAdder
            onAdd={(line) =>
              setForm((f) => ({
                ...f,
                lineItems: [
                  ...f.lineItems.filter((x) => x.name.trim() || x.item),
                  line,
                ],
              }))
            }
          />
        )}
        {kind.key === "purchaseOrder" && !recurring && (
          <SellerOrderAdder
            vendor={form.customer}
            onAdd={(r) =>
              setForm((f) => ({
                ...f,
                lineItems: [
                  ...f.lineItems.filter((l) => l.name.trim()),
                  ...r.lineItems.map((l) => ({ ...blankLine(), ...l })),
                ],
                sellerOrders: [
                  ...(f.sellerOrders || []).filter(
                    (x) => x.order !== String(r.order.id),
                  ),
                  {
                    order: String(r.order.id),
                    seller: String(r.seller.id),
                    amount: r.amount,
                  },
                ],
              }))
            }
          />
        )}

        <div className="invoice-bottom">
          <div className="stack">
            <Field
              label={isVendor ? "Notes" : "Customer Notes"}
              hint={
                isVendor ? "Internal note, not shown to the vendor" : undefined
              }
            >
              <textarea
                rows={3}
                value={form.customerNotes}
                onChange={set("customerNotes")}
              />
            </Field>
            {!isVendor && (
              <Field label="Terms & Conditions">
                <textarea rows={3} value={form.terms} onChange={set("terms")} />
              </Field>
            )}
          </div>
          <div className="totals-box">
            <div className="tot-row">
              <span>Sub Total</span>
              <span>{amount(totals.sub)}</span>
            </div>
            {Object.entries(totals.taxByRate).map(([r, t]) =>
              totals.inter ? (
                <div className="tot-row muted" key={r}>
                  <span>IGST [{r}%]</span>
                  <span>{amount(t.igst)}</span>
                </div>
              ) : (
                <div key={r}>
                  <div className="tot-row muted">
                    <span>CGST [{r / 2}%]</span>
                    <span>{amount(t.cgst)}</span>
                  </div>
                  <div className="tot-row muted">
                    <span>SGST [{r / 2}%]</span>
                    <span>{amount(t.sgst)}</span>
                  </div>
                </div>
              ),
            )}
            <div className="tot-row">
              <span>Shipping Charges</span>
              <input
                type="number"
                step="0.01"
                min="0"
                value={form.shippingCharge}
                onChange={set("shippingCharge")}
              />
            </div>
            {kind.key === "bill" && (
              <TdsRow
                form={form}
                setForm={setForm}
                taxable={totals.sub}
                ledgers={tdsLedgers}
                rate={tdsRate}
                setRate={setTdsRate}
                onCreated={(a) => setTdsLedgers([...tdsLedgers, a])}
              />
            )}
            {!(
              kind.key === "bill" &&
              tdsLedgers.some((a) => a.code === form.adjustmentAccount)
            ) && (
              <div className="tot-row">
                <span>
                  Adjustment / Round off{" "}
                  <RoundBtn
                    total={totals.total}
                    onRound={(d) =>
                      setForm((f) => ({
                        ...f,
                        adjustment:
                          Math.round(((Number(f.adjustment) || 0) + d) * 100) / 100,
                      }))
                    }
                  />
                </span>
                <input
                  type="number"
                  step="0.01"
                  value={form.adjustment}
                  onChange={set("adjustment")}
                />
              </div>
            )}
            {kind.key === "bill" &&
              tdsLedgers.some((a) => a.code === form.adjustmentAccount) && (
                <div className="tot-row">
                  <span>
                    Round off{" "}
                    <RoundBtn
                      total={totals.total}
                      onRound={(d) =>
                        setForm((f) => ({
                          ...f,
                          roundOff:
                            Math.round(((Number(f.roundOff) || 0) + d) * 100) / 100,
                        }))
                      }
                    />
                  </span>
                  <input
                    type="number"
                    step="0.01"
                    value={form.roundOff ?? 0}
                    onChange={set("roundOff")}
                    title="Up (+) or down (−), under ₹5; posts to Rounding & Adjustments"
                  />
                </div>
              )}
            {kind.key === "bill" &&
              !form.adjustmentAccount &&
              Number(form.adjustment) <= -1 && (
                <div
                  className="small text-amber"
                  style={{ textAlign: "right" }}
                >
                  A deduction here goes to Rounding & Adjustments. If it's TDS,
                  use the TDS row above so it goes to the TDS ledger.
                </div>
              )}
            <div className="tot-row tot-total">
              <span>Total ({cur})</span>
              <span>{amount(totals.total)}</span>
            </div>
          </div>
        </div>

        {canPayNow && (
          <div className="card" style={{ marginTop: 16, padding: 14 }}>
            <label className="check">
              <input
                type="checkbox"
                checked={paidNow.on}
                onChange={(e) =>
                  setPaidNow({ ...paidNow, on: e.target.checked })
                }
              />{" "}
              Payment received now (cash sale / paid on the spot)
            </label>
            {paidNow.on && (
              <div className="row-3" style={{ marginTop: 10 }}>
                <Field label="Mode">
                  <select
                    value={paidNow.mode}
                    onChange={(e) =>
                      setPaidNow({ ...paidNow, mode: e.target.value })
                    }
                  >
                    {PAYMENT_MODES.map(([v, l]) => (
                      <option key={v} value={v}>
                        {l}
                      </option>
                    ))}
                  </select>
                </Field>
                <BankAccountSelect
                  label="Received In"
                  value={paidNow.bankAccount}
                  mode={paidNow.mode}
                  onChange={(v) => setPaidNow({ ...paidNow, bankAccount: v })}
                />
                <Field label="Reference#">
                  <input
                    value={paidNow.reference}
                    onChange={(e) =>
                      setPaidNow({ ...paidNow, reference: e.target.value })
                    }
                  />
                </Field>
                <p
                  className="muted small"
                  style={{ gridColumn: "1 / -1", margin: 0 }}
                >
                  The full total ({amount(totals.total)}) is recorded as
                  received against this invoice. For a walk-in buyer, pick a
                  customer named "Cash" — you can change the customer later from
                  the invoice's ⋯ menu.
                </p>
              </div>
            )}
          </div>
        )}
        {error && <div className="alert alert-error">{error}</div>}
        <div className="form-footer sticky-footer">
          {isDraft ? (
            kind.saveButtons.map((b) => (
              <button
                key={b.status}
                type="button"
                className={`btn ${b.primary ? "btn-primary" : ""}`}
                disabled={busy}
                onClick={() => submit(b.status)}
              >
                {b.label}
              </button>
            ))
          ) : (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => submit(undefined)}
            >
              Save
            </button>
          )}
          <button type="button" className="btn btn-ghost" onClick={goBack}>
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}

/* ======================= Printable document ======================= */
const hasAddr = (a) => Boolean(a && (a.street || a.city || a.pincode));
const addrOf = (a = {}) => ({
  street: a.street || "",
  city: a.city || "",
  state: a.state || "",
  pincode: a.pincode || "",
  country: a.country || "India",
});
// Bill To / Ship To from a customer's saved addresses.
const addressesFor = (c) =>
  c
    ? {
        billingAddress: addrOf(c.billingAddress),
        shipTo: {
          name: c.displayName,
          phone: c.phone || "",
          ...addrOf(
            hasAddr(c.shippingAddress) ? c.shippingAddress : c.billingAddress,
          ),
        },
      }
    : {
        billingAddress: addrOf(),
        shipTo: { name: "", phone: "", ...addrOf() },
      };

function AddressEditor({ label, value, onChange, withName }) {
  const [open, setOpen] = useState(false);
  const set = (k) => (e) => onChange({ ...value, [k]: e.target.value });
  return (
    <div className="addr-box">
      <div className="addr-head">
        <span className="doc-label">{label}</span>
        <button
          type="button"
          className="link-btn small"
          onClick={() => setOpen(!open)}
        >
          {open ? "Done" : "Change"}
        </button>
      </div>
      {!open ? (
        <div className="doc-small">
          {withName && value.name && <strong>{value.name}</strong>}
          {hasAddr(value) ? (
            <Addr a={value} />
          ) : (
            <div className="muted">No address</div>
          )}
          {withName && value.phone && <div>{value.phone}</div>}
        </div>
      ) : (
        <div className="addr-edit">
          {withName && (
            <div className="row-2">
              <input
                placeholder="Name"
                value={value.name || ""}
                onChange={set("name")}
              />
              <input
                placeholder="Phone"
                value={value.phone || ""}
                onChange={set("phone")}
              />
            </div>
          )}
          <input
            placeholder="Street address"
            value={value.street || ""}
            onChange={set("street")}
          />
          <div className="row-3">
            <input
              placeholder="City"
              value={value.city || ""}
              onChange={set("city")}
            />
            <select value={value.state || ""} onChange={set("state")}>
              <option value="">State</option>
              {STATES.map(([c, n]) => (
                <option key={c} value={c}>
                  {n}
                </option>
              ))}
            </select>
            <input
              placeholder="Pincode"
              value={value.pincode || ""}
              onChange={set("pincode")}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function Addr({ a = {} }) {
  const lines = [
    a.street,
    a.city,
    [stateName(a.state), a.pincode].filter(Boolean).join(" "),
    a.country,
  ].filter(Boolean);
  return lines.map((l, i) => <div key={i}>{l}</div>);
}

export function DocPaper({
  doc,
  org: baseOrg,
  title,
  number,
  meta = [],
  ribbon,
  balance,
  extraTotals = [],
  extraInfo = [],
  partyLabel = "Bill To",
}) {
  const { branches } = useLocations();
  const br = doc.branch && branches.find((b) => b._id === doc.branch);
  const org = br
    ? {
        ...baseOrg,
        gstin: br.gstin || baseOrg.gstin,
        address: br.address,
        phone: br.phone || baseOrg.phone,
        email: br.email || baseOrg.email,
      }
    : baseOrg;
  const taxRows = {};
  doc.lineItems.forEach((l) => {
    if (!l.taxRate) return;
    taxRows[l.taxRate] = taxRows[l.taxRate] || { cgst: 0, sgst: 0, igst: 0 };
    taxRows[l.taxRate].cgst += l.cgst;
    taxRows[l.taxRate].sgst += l.sgst;
    taxRows[l.taxRate].igst += l.igst;
  });
  return (
    <div className="invoice-doc">
      {ribbon && (
        <div className={`ribbon ribbon-${ribbon.cls}`}>{ribbon.text}</div>
      )}
      {doc.einvoice?.status === "generated" && (
        <div className="doc-irn">
          <div>
            <div>
              <b>IRN:</b> <span className="mono">{doc.einvoice.irn}</span>
            </div>
            <div>
              <b>Ack No:</b> {doc.einvoice.ackNo} &nbsp; <b>Ack Date:</b>{" "}
              {doc.einvoice.ackDate &&
                new Date(doc.einvoice.ackDate).toLocaleString("en-IN")}
            </div>
            {doc.eway?.status === "generated" && (
              <div>
                <b>E-Way Bill No:</b> {doc.eway.ewbNo}
              </div>
            )}
          </div>
          {doc.einvoice.signedQr && (
            <QrImage text={doc.einvoice.signedQr} size={96} />
          )}
        </div>
      )}
      {doc.einvoice?.status !== "generated" &&
        doc.eway?.status === "generated" && (
          <div className="doc-irn">
            <div>
              <b>E-Way Bill No:</b> {doc.eway.ewbNo}
            </div>
          </div>
        )}
      <div className="doc-head">
        <div className="doc-brand">
          <div>
            <h2>{org.name}</h2>
            <div className="doc-small">
              <Addr a={org.address} />
              {org.gstin && <div>GSTIN {org.gstin}</div>}
              {org.phone && <div>{org.phone}</div>}
              {org.email && <div>{org.email}</div>}
            </div>
          </div>
        </div>
        <div className="doc-title">
          <h1>{title}</h1>
          <div className="doc-small"># {number}</div>
          {balance && (
            <div className="doc-balance">
              <span>{balance.label}</span>
              <strong>{money(balance.value, doc.currency)}</strong>
            </div>
          )}
        </div>
      </div>

      <div className="doc-meta">
        <div>
          <div className="doc-label">{partyLabel}</div>
          <strong>{doc.customerName || doc.vendorName}</strong>
          <div className="doc-small">
            <Addr a={doc.billingAddress} />
            {(doc.customerGstin || doc.vendorGstin) && (
              <div>GSTIN {doc.customerGstin || doc.vendorGstin}</div>
            )}
          </div>
        </div>
        {!doc.vendorName && hasAddr(doc.shipTo) && (
          <div>
            <div className="doc-label">Ship To</div>
            <strong>{doc.shipTo.name || doc.customerName}</strong>
            <div className="doc-small">
              <Addr a={doc.shipTo} />
              {doc.shipTo.phone && <div>Phone {doc.shipTo.phone}</div>}
            </div>
          </div>
        )}
        <table className="doc-kv">
          <tbody>
            {meta
              .filter(([, v]) => v)
              .map(([k, v]) => (
                <tr key={k}>
                  <td>{k} :</td>
                  <td>{v}</td>
                </tr>
              ))}
            <tr>
              <td>
                {doc.vendorName ? "Source of Supply" : "Place of Supply"} :
              </td>
              <td>
                {stateName(doc.placeOfSupply)} ({doc.placeOfSupply})
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <table className="doc-items">
        <thead>
          <tr>
            <th>#</th>
            <th>Item & Description</th>
            <th>HSN/SAC</th>
            <th className="num">Qty</th>
            <th className="num">Rate</th>
            {doc.isInterState ? (
              <th className="num">IGST</th>
            ) : (
              <>
                <th className="num">CGST</th>
                <th className="num">SGST</th>
              </>
            )}
            <th className="num">Amount</th>
          </tr>
        </thead>
        <tbody>
          {doc.lineItems.map((l, i) => (
            <tr key={i}>
              <td className="di-no">{i + 1}</td>
              <td className="di-name">
                <strong>{l.name}</strong>
                {l.description && (
                  <div className="doc-small">{l.description}</div>
                )}
                {l.sku && !String(l.description || "").includes(l.sku) && (
                  <div className="doc-small">SKU: {l.sku}</div>
                )}
                {l.discount > 0 && (
                  <div className="doc-small">Discount {l.discount}%</div>
                )}
              </td>
              <td data-label="HSN/SAC">{l.hsnSac}</td>
              <td className="num" data-label="Qty">
                {l.quantity} {l.unit}
              </td>
              <td className="num" data-label="Rate">
                {amount(l.rate)}
              </td>
              {doc.isInterState ? (
                <td className="num" data-label="IGST">
                  {amount(l.igst)}
                  <div className="doc-small">{l.taxRate}%</div>
                </td>
              ) : (
                <>
                  <td className="num" data-label="CGST">
                    {amount(l.cgst)}
                    <div className="doc-small">{l.taxRate / 2}%</div>
                  </td>
                  <td className="num" data-label="SGST">
                    {amount(l.sgst)}
                    <div className="doc-small">{l.taxRate / 2}%</div>
                  </td>
                </>
              )}
              <td className="num di-amt" data-label="Amount">
                {amount(l.amount)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="doc-foot">
        <div className="doc-words">
          <div className="doc-label">Total In Words</div>
          <em>
            {doc.currency && doc.currency !== "INR"
              ? inWords(doc.total)
                  .replace("Indian Rupee", doc.currency)
                  .replace("Paise", "Cents")
              : inWords(doc.total)}
          </em>
          {doc.currency && doc.currency !== "INR" && (
            <div className="doc-small">
              Amounts in {doc.currency}. Exchange rate 1 {doc.currency} = ₹
              {doc.exchangeRate} (₹{amount(doc.total * doc.exchangeRate)})
            </div>
          )}
          {extraInfo.map(([k, v]) => (
            <div key={k}>
              <div className="doc-label">{k}</div>
              <p>{v}</p>
            </div>
          ))}
          {doc.customerNotes && (
            <>
              <div className="doc-label">Notes</div>
              <p>{doc.customerNotes}</p>
            </>
          )}
          {doc.terms && (
            <>
              <div className="doc-label">Terms & Conditions</div>
              <p className="pre">{doc.terms}</p>
            </>
          )}
        </div>
        <table className="doc-totals">
          <tbody>
            <tr>
              <td>Sub Total</td>
              <td>{amount(doc.subTotal)}</td>
            </tr>
            {Object.entries(taxRows).map(([r, t]) =>
              doc.isInterState ? (
                <tr key={r}>
                  <td>
                    IGST{r} ({r}%)
                  </td>
                  <td>{amount(t.igst)}</td>
                </tr>
              ) : (
                [
                  <tr key={`c${r}`}>
                    <td>
                      CGST{r / 2} ({r / 2}%)
                    </td>
                    <td>{amount(t.cgst)}</td>
                  </tr>,
                  <tr key={`s${r}`}>
                    <td>
                      SGST{r / 2} ({r / 2}%)
                    </td>
                    <td>{amount(t.sgst)}</td>
                  </tr>,
                ]
              ),
            )}
            {doc.shippingCharge ? (
              <tr>
                <td>Shipping Charge</td>
                <td>{amount(doc.shippingCharge)}</td>
              </tr>
            ) : null}
            {doc.adjustment ? (
              <tr>
                <td>Adjustment</td>
                <td>{amount(doc.adjustment)}</td>
              </tr>
            ) : null}
            <tr className="doc-grand">
              <td>Total</td>
              <td>{money(doc.total, doc.currency)}</td>
            </tr>
            {extraTotals.map(([k, v, cls]) => (
              <tr key={k} className={cls || ""}>
                <td>{k}</td>
                <td>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="doc-sign">Authorized Signature</div>
    </div>
  );
}

/* Reusable list table for a small set of related records. */
export function MiniTable({ title, columns, rows, empty = "None" }) {
  return (
    <div className="card no-print payments-panel">
      <h3>{title}</h3>
      <table className="table">
        <thead>
          <tr>
            {columns.map((c) => (
              <th key={c.label} className={c.num ? "num" : ""}>
                {c.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={r._id || i}>
              {columns.map((c) => (
                <td key={c.label} className={c.num ? "num" : ""}>
                  {c.render(r)}
                </td>
              ))}
            </tr>
          ))}
          {!rows.length && (
            <tr>
              <td colSpan={columns.length} className="muted center">
                {empty}
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

export const dateCol = (label = "Date", field = "date") => ({
  label,
  render: (r) => date(r[field]),
});
export const statusCol = {
  label: "Status",
  render: (r) => <Status value={r.displayStatus || r.status} />,
};
export const moneyCol = (label, field) => ({
  label,
  num: true,
  render: (r) => money(r[field]),
});

// TDS deducted on a bill (commission, freight, professional fees…): taken off what the vendor is owed and credited
// to a TDS payable ledger (the bill's adjustment, posted to that ledger). TDS is on the taxable value, not on GST.
const TDS_SECTIONS = [
  [
    "194C",
    "Contractors / freight (194C)",
    2,
    "1% for an individual or HUF, 2% for others",
  ],
  ["194H", "Commission or brokerage (194H)", 2, ""],
  [
    "194J",
    "Professional or technical fees (194J)",
    10,
    "2% for technical services",
  ],
  ["194I", "Rent (194I)", 10, "2% for plant and machinery"],
  ["194Q", "Purchase of goods (194Q)", 0.1, ""],
];
function TdsRow({ form, setForm, taxable, ledgers, rate, setRate, onCreated }) {
  const on = ledgers.some((a) => a.code === form.adjustmentAccount);
  const [busy, setBusy] = useState(false);
  const amountOf = (r) =>
    -Math.round(((Number(taxable) || 0) * (Number(r) || 0)) / 100);
  // Keep the TDS in step with the bill's taxable value.
  useEffect(() => {
    if (on && rate !== "")
      setForm((f) => ({ ...f, adjustment: amountOf(rate) }));
  }, [taxable, rate, on]);
  const pick = async (v) => {
    // TDS off: a round-off kept apart goes back into the plain Adjustment box.
    if (!v) return setForm({ ...form, adjustmentAccount: "", adjustment: on ? Number(form.roundOff) || 0 : form.adjustment, roundOff: 0 });
    let code = v;
    let r = rate;
    if (v.startsWith("new:")) {
      const sec = TDS_SECTIONS.find((x) => x[0] === v.slice(4));
      setBusy(true);
      try {
        const { data } = await api.post("/accounts", {
          name: `TDS Payable u/s ${sec[0]}`,
          group: "Other Current Liability",
          description: `TDS deducted on ${sec[1].replace(/ \(.*\)/, "").toLowerCase()} (${sec[0]})`,
        });
        const a = {
          code: String(data._id || data.code),
          name: data.name,
          group: data.group,
        };
        onCreated(a);
        code = a.code;
      } catch (e) {
        setBusy(false);
        return toast(errMsg(e), "error");
      }
      setBusy(false);
      r = String(sec[2]);
    }
    if (r === "") {
      const name = (
        ledgers.find((a) => a.code === code)?.name || ""
      ).toUpperCase();
      r = String(TDS_SECTIONS.find((x) => name.includes(x[0]))?.[2] ?? "");
    }
    setRate(r);
    // TDS on: a small round-off already in Adjustment (e.g. from GSTR-2B) is kept, apart, as the bill's round-off.
    const keep = !on && Math.abs(Number(form.adjustment) || 0) > 0 && Math.abs(Number(form.adjustment)) < 5 ? Number(form.adjustment) : 0;
    setForm({ ...form, adjustmentAccount: code, adjustment: amountOf(r), ...(on ? {} : { roundOff: Math.round(((Number(form.roundOff) || 0) + keep) * 100) / 100 }) });
    if (!on && Math.abs(Number(form.adjustment) || 0) >= 5) toast(`The adjustment of ${form.adjustment} was replaced by the TDS — add it again as a line if it's still needed`);
  };
  // The TDS choice shows on every bill (also when an adjustment or round-off is already filled in).
  if (!on)
    return (
      <div className="tot-row">
        <span>TDS</span>
        <select
          value=""
          disabled={busy}
          onChange={(e) => pick(e.target.value)}
          style={{ maxWidth: 210 }}
        >
          <option value="">No TDS</option>
          {ledgers.map((a) => (
            <option key={a.code} value={a.code}>
              {a.name}
            </option>
          ))}
          <optgroup label="Create a TDS ledger">
            {TDS_SECTIONS.filter(
              (x) => !ledgers.some((a) => a.name.toUpperCase().includes(x[0])),
            ).map((x) => (
              <option key={x[0]} value={`new:${x[0]}`}>
                + {x[1]}
              </option>
            ))}
          </optgroup>
        </select>
      </div>
    );
  if (!on) return null;
  const sec = TDS_SECTIONS.find((x) =>
    (ledgers.find((a) => a.code === form.adjustmentAccount)?.name || "")
      .toUpperCase()
      .includes(x[0]),
  );
  return (
    <>
      <div className="tot-row">
        <span>TDS</span>
        <select
          value={form.adjustmentAccount}
          onChange={(e) => pick(e.target.value)}
          style={{ maxWidth: 210 }}
        >
          <option value="">No TDS</option>
          {ledgers.map((a) => (
            <option key={a.code} value={a.code}>
              {a.name}
            </option>
          ))}
        </select>
      </div>
      <div className="tot-row">
        <span className="small">
          Rate % on {amount(taxable)}
          {sec?.[3] ? <div className="muted small">{sec[3]}</div> : null}
        </span>
        <input
          type="number"
          step="0.01"
          min="0"
          value={rate}
          onChange={(e) => setRate(e.target.value)}
          style={{ maxWidth: 90 }}
        />
      </div>
      <div className="tot-row">
        <span>TDS deducted</span>
        <input
          type="number"
          step="1"
          value={form.adjustment}
          onChange={(e) => (
            setRate(""),
            setForm({ ...form, adjustment: e.target.value })
          )}
        />
      </div>
    </>
  );
}

// Cartage as a line of its own, posted to one of the two cartage ledgers: GST added on top (exclusive), or the
// amount entered already includes GST (inclusive) and the tax is worked out of it.
function CartageAdder({ onAdd }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ kind: "cartage_excl", amount: "", taxRate: 18 });
  if (!open)
    return (
      <button
        type="button"
        className="link-btn add-row"
        style={{ marginLeft: 16 }}
        onClick={() => setOpen(true)}
      >
        <Icon name="plus" size={14} /> Add cartage
      </button>
    );
  const amt = Number(f.amount) || 0;
  const r = Number(f.taxRate) || 0;
  const incl = f.kind === "cartage_incl";
  const net = incl ? amt / (1 + r / 100) : amt;
  const add = () => {
    if (!(amt > 0)) return toast("Enter the cartage amount", "error");
    onAdd({
      ...blankLine(),
      name: "Cartage",
      hsnSac: "9965",
      quantity: 1,
      rate: Math.round(net * 10000) / 10000,
      taxRate: r,
      account: f.kind,
      ...(incl ? { taxInclusive: true, grossRate: amt } : {}),
    });
    setF({ ...f, amount: "" });
    setOpen(false);
  };
  return (
    <div
      className="card"
      style={{
        margin: "8px 0",
        padding: 12,
        display: "flex",
        gap: 10,
        flexWrap: "wrap",
        alignItems: "flex-end",
      }}
    >
      <Field label="Cartage">
        <select
          value={f.kind}
          onChange={(e) => setF({ ...f, kind: e.target.value })}
        >
          <option value="cartage_excl">
            Exclusive of GST (GST added on top)
          </option>
          <option value="cartage_incl">
            Inclusive of GST (amount includes GST)
          </option>
        </select>
      </Field>
      <Field label={incl ? "Amount incl. GST" : "Amount before GST"}>
        <input
          type="number"
          min="0"
          step="0.01"
          value={f.amount}
          onChange={(e) => setF({ ...f, amount: e.target.value })}
          style={{ width: 130 }}
          autoFocus
        />
      </Field>
      <Field label="GST">
        <select
          value={f.taxRate}
          onChange={(e) => setF({ ...f, taxRate: e.target.value })}
        >
          {GST_RATES.map((x) => (
            <option key={x} value={x}>
              {x}%
            </option>
          ))}
        </select>
      </Field>
      <div className="small muted" style={{ paddingBottom: 8 }}>
        {amt > 0 &&
          `${incl ? "Before GST" : "GST"} ₹${(incl ? net : (amt * r) / 100).toFixed(2)} · total ₹${(incl ? amt : amt * (1 + r / 100)).toFixed(2)}`}
      </div>
      <button type="button" className="btn btn-primary btn-sm" onClick={add}>
        Add
      </button>
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={() => setOpen(false)}
      >
        Cancel
      </button>
    </div>
  );
}

// Round the total to the nearest rupee: adds the difference (up or down) to the adjustment / round-off.
function RoundBtn({ total, onRound }) {
  const t = Number(total) || 0;
  const d = Math.round((Math.round(t) - t) * 100) / 100;
  if (!d) return null;
  return (
    <button
      type="button"
      className="link-btn small"
      title={`Round ${amount(t)} to ${amount(Math.round(t))}`}
      onClick={() => onRound(d)}
    >
      {d > 0 ? `round up +${d.toFixed(2)}` : `round down ${d.toFixed(2)}`}
    </button>
  );
}


// Bills: which rack(s) the bought stock goes on — e.g. 5 on GATE and 3 on T11. Racks of the bill's warehouse.
let racksCache = null;
function RackSplit({ value, qty, warehouse, onChange }) {
  const [racks, setRacks] = useState(racksCache || []);
  useEffect(() => {
    if (racksCache) return;
    api
      .get("/bills/racks")
      .then((r) => {
        racksCache = r.data;
        setRacks(r.data);
      })
      .catch(() => {});
  }, []);
  const list = racks.filter((r) => !warehouse || !r.warehouse || r.warehouse === String(warehouse));
  if (!list.length) return null;
  const used = value.reduce((s, x) => s + (Number(x.qty) || 0), 0);
  const left = Math.round((qty - used) * 1000) / 1000;
  const set = (i, patch) => onChange(value.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <div className="small" style={{ marginTop: 4 }}>
      {value.map((x, i) => (
        <div key={i} style={{ display: "flex", gap: 4, alignItems: "center", marginBottom: 2 }}>
          <select value={x.rack} onChange={(e) => set(i, { rack: e.target.value })} style={{ width: 110 }}>
            <option value="">Rack…</option>
            {list.map((r) => (
              <option key={r._id} value={r._id}>
                {r.code}
              </option>
            ))}
          </select>
          <input type="number" min="0" step="any" value={x.qty} onChange={(e) => set(i, { qty: e.target.value })} style={{ width: 64 }} placeholder="Qty" />
          <button type="button" className="link-btn small" onClick={() => onChange(value.filter((_, j) => j !== i))} title="Remove">
            ✕
          </button>
        </div>
      ))}
      <button type="button" className="link-btn small" disabled={left <= 0 && value.length > 0} onClick={() => onChange([...value, { rack: "", qty: left > 0 ? left : "" }])}>
        + {value.length ? "Another rack" : "Put on rack"}
      </button>
      {value.length > 0 && left < 0 && <span className="text-danger"> More on racks than bought</span>}
      {value.length > 0 && left > 0 && <span className="muted"> · {left} not on a rack</span>}
    </div>
  );
}
