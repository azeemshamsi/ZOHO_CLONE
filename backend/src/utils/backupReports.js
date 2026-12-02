/**
 * Readable copy of a company's books for the accountant: one Excel workbook with every report (this financial
 * year) and every transaction (all dates), each on its own sheet, sorted by date. Made with the nightly backup and
 * on demand (Superadmin → Backups). Opens in Excel on any computer — nothing to install or restore.
 */
const XLSX = require("xlsx");
const { round2 } = require("./http");

const ymd = (d) => (d ? new Date(new Date(d).getTime() + 19800000).toISOString().slice(0, 10) : "");
const byDate = (a, b) => new Date(a.date || 0) - new Date(b.date || 0) || String(a.n || "").localeCompare(String(b.n || ""), undefined, { numeric: true });
// Reports that need a person / project chosen, or aren't about the books.
const SKIP = new Set(["party-ledger", "timesheet-details", "project-summary", "unbilled-time", "email-log"]);
const TITLES = {
  "pl-schedule-iii": "Profit & Loss",
  "bs-schedule-iii": "Balance Sheet",
  "cash-flow": "Cash Flow",
  "movement-of-equity": "Movement of Equity",
  "account-type-summary": "Trial Balance (by type)",
  "general-ledger": "General Ledger",
  "detailed-general-ledger": "Ledger Entries (detailed)",
  "journal-report": "Journal Report",
  "day-book": "Day Book",
  "tax-summary": "GST Summary",
  "sales-summary": "Sales Summary",
  "product-sales": "Sales by Item",
  "customer-balances": "Customer Balances",
  "ar-aging-details": "Receivables Ageing",
  "vendor-balances": "Vendor Balances",
  "ap-aging-details": "Payables Ageing",
  "purchases-by-vendor": "Purchases by Vendor",
  "purchases-by-item": "Purchases by Item",
  "bills-180-days": "Bills Unpaid 180+ Days",
  "expense-details": "Expense Details",
  "expenses-by-vendor": "Expenses by Vendor",
  "inventory-summary": "Inventory Summary",
  "stock-summary": "Stock Summary",
  "inventory-valuation": "Inventory Valuation",
  "fifo-cost-lots": "FIFO Cost Lots",
  "stock-movement": "Stock Movement",
  "committed-stock": "Committed Stock",
  "reorder-report": "Reorder Report",
  "warehouse-stock": "Warehouse Stock",
  "reconciliation-status": "Bank Reconciliation",
  "recurring-profiles": "Recurring Profiles",
  "fixed-asset-register": "Fixed Asset Register",
  "depreciation-schedule": "Depreciation Schedule",
};

const cell = (v, type) => {
  if (v === null || v === undefined) return "";
  if (type === "date" && v) return ymd(v);
  if (v instanceof Date) return ymd(v);
  if (typeof v === "object") return v.label || v.name || JSON.stringify(v).slice(0, 200);
  return v;
};

// Report shapes → rows for a sheet.
function reportRows(r) {
  if (!r) return null;
  if (r.kind === "table") {
    const cols = (r.columns || []).filter((c) => !c.hidden);
    const out = [cols.map((c) => c.label)];
    for (const row of r.rows || []) out.push(cols.map((c) => cell(row[c.key], c.type)));
    const sums = cols.map((c) => (c.sum ? round2((r.rows || []).reduce((s, x) => s + (Number(x[c.key]) || 0), 0)) : ""));
    if (sums.some((x) => x !== "")) out.push(sums.map((x, i) => (i === 0 && x === "" ? "Total" : x)));
    return out;
  }
  const lines = (ls) => (ls || []).map((l) => [`${"   ".repeat(l.indent || (l.style === "item" ? 1 : 0))}${l.label || ""}`, l.amount === undefined || l.amount === null ? "" : l.amount]);
  if (r.kind === "statement") return [["Particulars", "Amount"], ...lines(r.lines)];
  if (r.kind === "horizontal") return [[r.left?.title || "", ""], ...lines(r.left?.lines), [], [r.right?.title || "", ""], ...lines(r.right?.lines)];
  return null;
}

function addSheet(wb, name, rows, widths) {
  if (!rows || !rows.length) return;
  let n = name.replace(/[\\/?*[\]:]/g, " ").slice(0, 31);
  for (let i = 2; wb.SheetNames.includes(n); i++) n = `${name.slice(0, 28)} ${i}`;
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws["!cols"] = (widths || rows[0].map((h, i) => Math.min(48, Math.max(10, String(h).length + 2, ...rows.slice(1, 200).map((r) => String(r[i] ?? "").length + 1))))).map((wch) => ({ wch }));
  if (rows.length > 1) ws["!autofilter"] = { ref: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: rows[0].length - 1 } }) };
  XLSX.utils.book_append_sheet(wb, ws, n);
}

async function workbook(orgId) {
  const Organization = require("../models/Organization");
  const org = await Organization.findById(orgId).lean();
  const { REPORTS } = require("./reportCatalog");
  const { store } = require("../config/baseCurrency");
  const { fiscalYear, chartOfAccounts, buildEntries, movements } = require("./ledger");
  const fy = fiscalYear();
  const q = { from: ymd(fy.from), to: ymd(new Date()) };
  const req = { org: orgId, storeOrg: orgId, user: { superadmin: true, role: "admin", name: "Backup" }, query: q };
  const wb = XLSX.utils.book_new();
  const contents = [];

  // Reports (this financial year, in ₹).
  const reports = [];
  await store.run({ base: true }, async () => {
    for (const [key, fn] of Object.entries(REPORTS)) {
      if (SKIP.has(key)) continue;
      try {
        const rows = reportRows(await fn(req, { ...q }));
        if (rows && rows.length > 1) reports.push([TITLES[key] || key, rows]);
      } catch {
        /* a report that can't run for this company is left out */
      }
    }
  });

  // Trial balance as on today (every account with a balance).
  const accounts = await chartOfAccounts(orgId);
  const mv = movements(await buildEntries(orgId, {}), {});
  const tb = [["Code", "Account", "Group", "Debit", "Credit"]];
  let dr = 0;
  let cr = 0;
  for (const a of accounts) {
    const m = mv[a.code];
    if (!m) continue;
    const bal = round2(m.debit - m.credit);
    if (!bal) continue;
    tb.push([a.code, a.name, a.group, bal > 0 ? bal : "", bal < 0 ? -bal : ""]);
    bal > 0 ? (dr += bal) : (cr -= bal);
  }
  tb.push(["", "Total", "", round2(dr), round2(cr)]);
  const accName = new Map(accounts.map((a) => [a.code, a.name]));

  // Transactions (all dates, oldest first).
  const M = (n) => require(`../models/${n}`);
  const live = { organization: orgId };
  const [inv, cns, pays, bills, vcs, vps, exps, jns, adjs, custs, vends, items] = await Promise.all([
    M("Invoice").find(live).lean(),
    M("CreditNote").find(live).lean(),
    M("Payment").find(live).lean(),
    M("Bill").find(live).lean(),
    M("VendorCredit").find(live).lean(),
    M("VendorPayment").find(live).lean(),
    M("Expense").find(live).lean(),
    M("Journal").find(live).lean(),
    M("InventoryAdjustment").find(live).lean(),
    M("Customer").find(live).lean(),
    M("Vendor").find(live).lean(),
    M("Item").find(live).lean(),
  ]);
  const docRows = (list, num, party) =>
    list
      .map((d) => ({ ...d, n: d[num] }))
      .sort(byDate)
      .map((d) => [ymd(d.date), d[num], d.status, d[`${party}Name`], d[`${party}Gstin`] || "", d.placeOfSupply || "", d.subTotal, d.cgst, d.sgst, d.igst, d.shippingCharge || 0, d.adjustment || 0, d.total, d.balance ?? "", d.orderNumber || d.reference || "", d.einvoice?.irn ? "Yes" : ""]);
  const docHead = (party) => ["Date", "Number", "Status", party, "GSTIN", "Place of supply", "Taxable", "CGST", "SGST", "IGST", "Shipping", "Adjustment", "Total", "Balance due", "Reference", "e-Invoice"];
  const lineRows = (list, num, party) =>
    list
      .map((d) => ({ ...d, n: d[num] }))
      .sort(byDate)
      .flatMap((d) => (d.lineItems || []).map((l) => [ymd(d.date), d[num], d.status, d[`${party}Name`], l.name, l.hsnSac || "", l.quantity, l.unit || "", l.rate, l.discount || 0, l.amount, l.taxRate, round2((l.cgst || 0) + (l.sgst || 0) + (l.igst || 0)), round2((l.amount || 0) + (l.cgst || 0) + (l.sgst || 0) + (l.igst || 0))]));
  const lineHead = (party) => ["Date", "Number", "Status", party, "Item", "HSN/SAC", "Qty", "Unit", "Rate", "Discount", "Taxable", "GST %", "GST", "Line total"];

  addSheet(wb, "Read me", [
    [`${org?.name || "Company"} — books in Excel`],
    [`Made ${new Date(Date.now() + 19800000).toISOString().slice(0, 16).replace("T", " ")} (IST) by OrdexaGo with the nightly backup.`],
    [`Reports: financial year ${q.from} to ${q.to}. Transactions: all dates, oldest first. Amounts in ₹.`],
    ["Every sheet has filters on its header row (click the arrows to sort or filter)."],
    [],
    ["Sheet", "What it holds"],
    ["Trial Balance", "Every account with its balance today"],
    ...reports.map(([t]) => [t, "Report"]),
    ["Sales Invoices / Invoice Lines", "Every invoice and each of its lines"],
    ["Credit Notes", "Sales returns / credit notes"],
    ["Payments Received", "Money received from customers"],
    ["Purchase Bills / Bill Lines", "Every bill and each of its lines"],
    ["Vendor Credits", "Purchase returns / debit notes"],
    ["Payments Made", "Money paid to vendors"],
    ["Expenses", "Direct expenses"],
    ["Journal Entries", "Each journal line with its account"],
    ["Stock Adjustments", "Inventory adjustments, line by line"],
    ["Customers / Vendors / Items", "Masters with GSTIN, contact and balances / stock settings"],
  ]);
  addSheet(wb, "Trial Balance", tb);
  for (const [t, rows] of reports) addSheet(wb, t, rows);
  addSheet(wb, "Sales Invoices", [docHead("Customer"), ...docRows(inv, "invoiceNumber", "customer")]);
  addSheet(wb, "Invoice Lines", [lineHead("Customer"), ...lineRows(inv, "invoiceNumber", "customer")]);
  addSheet(wb, "Credit Notes", [docHead("Customer"), ...docRows(cns, "number", "customer")]);
  addSheet(wb, "Payments Received", [["Date", "Number", "Customer", "Amount", "Mode", "Reference", "Against invoices", "Unused", "Notes"], ...pays.map((p) => ({ ...p, n: p.paymentNumber })).sort(byDate).map((p) => [ymd(p.date), p.paymentNumber, p.customerName, p.amount, p.mode, p.reference || "", (p.allocations || []).map((a) => `${a.invoiceNumber}: ${a.amount}`).join(", "), p.unusedAmount || 0, p.notes || ""])]);
  addSheet(wb, "Purchase Bills", [docHead("Vendor"), ...docRows(bills, "billNumber", "vendor")]);
  addSheet(wb, "Bill Lines", [lineHead("Vendor"), ...lineRows(bills, "billNumber", "vendor")]);
  addSheet(wb, "Vendor Credits", [docHead("Vendor"), ...docRows(vcs, "number", "vendor")]);
  addSheet(wb, "Payments Made", [["Date", "Number", "Vendor", "Amount", "Mode", "Reference", "Against bills", "Unused", "Notes"], ...vps.map((p) => ({ ...p, n: p.paymentNumber })).sort(byDate).map((p) => [ymd(p.date), p.paymentNumber, p.vendorName, p.amount, p.mode, p.reference || "", (p.allocations || []).map((a) => `${a.billNumber}: ${a.amount}`).join(", "), p.unusedAmount || 0, p.notes || ""])]);
  addSheet(wb, "Expenses", [["Date", "Account", "Vendor", "Amount (before GST)", "GST %", "CGST", "SGST", "IGST", "Total", "Paid through", "Reference", "Notes"], ...[...exps].sort(byDate).map((e) => [ymd(e.date), accName.get(e.account) || e.category || e.account || "", e.vendorName || "", e.amount, e.taxRate, e.cgst, e.sgst, e.igst, e.total, accName.get(e.paidThrough) || e.paidThrough || "", e.reference || "", e.notes || ""])]);
  addSheet(wb, "Journal Entries", [["Date", "Number", "Account", "Party", "Description", "Debit", "Credit", "Reference", "Notes"], ...jns.map((j) => ({ ...j, n: j.number })).sort(byDate).flatMap((j) => (j.lines || []).map((l) => [ymd(j.date), j.number, accName.get(l.account) || l.account, l.contactName || "", l.description || "", l.debit || "", l.credit || "", j.reference || "", j.notes || ""]))]);
  const itemName = new Map(items.map((i) => [String(i._id), i]));
  addSheet(wb, "Stock Adjustments", [["Date", "Number", "Status", "Reason", "Item", "SKU", "Qty change", "Cost / unit", "Value"], ...adjs.map((a) => ({ ...a, n: a.number })).sort(byDate).flatMap((a) => (a.lines || []).map((l) => [ymd(a.date), a.number, a.status, a.reason || "", l.name || itemName.get(String(l.item))?.name || "", itemName.get(String(l.item))?.sku || "", l.quantityAdjusted ?? "", l.costPrice ?? "", l.quantityAdjusted && l.costPrice ? round2(l.quantityAdjusted * l.costPrice) : ""]))]);
  const balOf = (list, party) => {
    const m = new Map();
    for (const d of list) if (d[party] && !["draft", "void"].includes(d.status)) m.set(String(d[party]), round2((m.get(String(d[party])) || 0) + (Number(d.balance) || 0)));
    return m;
  };
  const cb = balOf(inv, "customer");
  const vb = balOf(bills, "vendor");
  const addr = (a) => [a?.street, a?.city, a?.state, a?.pincode].filter(Boolean).join(", ");
  addSheet(wb, "Customers", [["Name", "GSTIN", "Phone", "Email", "Billing address", "Invoices due"], ...[...custs].sort((a, b) => String(a.displayName || a.name).localeCompare(String(b.displayName || b.name))).map((c) => [c.displayName || c.name || "", c.gstin || "", c.phone || "", c.email || "", addr(c.billingAddress), cb.get(String(c._id)) || 0])]);
  addSheet(wb, "Vendors", [["Name", "GSTIN", "Phone", "Email", "Address", "Bills due"], ...[...vends].sort((a, b) => String(a.displayName || a.name).localeCompare(String(b.displayName || b.name))).map((v) => [v.displayName || v.name || "", v.gstin || "", v.phone || "", v.email || "", addr(v.billingAddress), vb.get(String(v._id)) || 0])]);
  addSheet(wb, "Items", [["SKU", "Name", "HSN/SAC", "GST %", "Unit", "Selling price", "Cost price", "Tracks stock", "Opening qty", "Opening rate", "Active"], ...[...items].sort((a, b) => String(a.sku || a.name).localeCompare(String(b.sku || b.name), undefined, { numeric: true })).map((i) => [i.sku || "", i.name, i.hsnSac || "", i.taxRate ?? "", i.unit || "", i.rate || 0, i.purchaseRate || 0, i.trackInventory ? "Yes" : "No", i.openingStock || 0, i.openingStockRate || 0, i.active === false ? "No" : "Yes"])]);
  contents.push(...wb.SheetNames);
  return { buffer: XLSX.write(wb, { type: "buffer", bookType: "xlsx", compression: true }), name: org?.name || "Company", sheets: contents.length };
}

module.exports = { workbook, reportRows };
