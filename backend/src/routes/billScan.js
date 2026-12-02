/**
 * Bills from a PDF: read the supplier's bill, then create a purchase bill or an expense with the PDF attached.
 *   POST /read   { name, data }            → what was found (nothing saved)
 *   POST /create { kind, draft…, name, data } → creates vendor (if new), the bill/expense, and the attachment
 */
const router = require("express").Router();
const Joi = require("joi");
const Organization = require("../models/Organization");
const Vendor = require("../models/Vendor");
const Branch = require("../models/Branch");
const { ah, validate, HttpError } = require("../utils/http");
const { pdfText, parseBill } = require("../utils/billparse");
const { readBillWithAI } = require("../utils/aiBill");
const { call } = require("../utils/import/commit");
const { store } = require("./attachments");

const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// TDS on a bill: the rate the bill mentions ("TDS of 2% applies…"), and the vendor's usual TDS ledger and rate
// (from their earlier bills that deducted TDS).
const TDS_RATES = [0.1, 1, 2, 5, 10, 20];
async function tdsHint(org, vendor, lines) {
  const text = (lines || []).join(" ");
  const m = text.match(/(?:\bTDS\b|tax[\s-]*deducted[\s-]*at[\s-]*source)[^%]{0,100}?(\d+(?:\.\d+)?)\s*%/i);
  const out = { mentioned: m ? Number(m[1]) : null, account: "", rate: null };
  if (vendor) {
    const Bill = require("../models/Bill");
    const { chartOfAccounts } = require("../utils/ledger");
    const tds = new Set((await chartOfAccounts(org)).filter((a) => /tds/i.test(a.name) && /liabilit/i.test(a.group)).map((a) => a.code));
    const last = (await Bill.find({ organization: org, vendor: vendor._id }, { adjustment: 1, adjustmentAccount: 1, adjustmentRoundOff: 1, subTotal: 1, date: 1 }).sort({ date: -1 }).limit(30).lean()).find((b) => tds.has(b.adjustmentAccount));
    if (last) {
      out.account = last.adjustmentAccount;
      const ded = -((last.adjustment || 0) - (last.adjustmentRoundOff || 0));
      const pct = last.subTotal ? (ded / last.subTotal) * 100 : 0;
      out.rate = TDS_RATES.find((r) => Math.abs(r - pct) < 0.05) ?? null;
    }
  }
  if (out.rate === null && out.mentioned !== null) out.rate = out.mentioned;
  return out;
}
// Learn from the vendor's earlier bills / expenses: ledger, expense account, description, HSN, GST rate,
// narration, due days and TDS — so a new upload from the same vendor comes pre-filled the same way. Month names
// in the old description / narration ("Ads Nov-26") move to the new bill's month.
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
function shiftMonth(text, from, to) {
  if (!text || !from || !to) return text || "";
  const a = new Date(new Date(from).getTime() + 19800000);
  const b = new Date(new Date(to).getTime() + 19800000);
  if (a.getUTCMonth() === b.getUTCMonth() && a.getUTCFullYear() === b.getUTCFullYear()) return text;
  const fm = a.getUTCMonth(), tm = b.getUTCMonth(), fy = a.getUTCFullYear(), ty = b.getUTCFullYear();
  const cap = (x) => x[0].toUpperCase() + x.slice(1);
  const keepCase = (src, word) => (src === src.toUpperCase() ? word.toUpperCase() : src[0] === src[0].toUpperCase() ? cap(word) : word);
  let t = text;
  // Month name (full or short) with an optional year right after it.
  t = t.replace(new RegExp(`\\b(${MONTHS[fm]}|${MONTHS[fm].slice(0, 3)})\\b(\\s*[-'’/ ]?\\s*)(${fy}|${String(fy).slice(2)})?(?!\\d)`, "gi"), (m, mon, sep, yr) => {
    const word = mon.length > 3 ? MONTHS[tm] : MONTHS[tm].slice(0, 3);
    const y = yr ? (yr.length === 4 ? String(ty) : String(ty).slice(2)) : "";
    return keepCase(mon, word) + (yr ? sep + y : sep);
  });
  // 11/2026, 11-2026
  t = t.replace(new RegExp(`\\b0?${fm + 1}([/-])${fy}\\b`, "g"), (m, sep) => `${String(tm + 1).padStart(2, "0")}${sep}${ty}`);
  return t;
}
async function learnFrom(org, vendorId, kind, date) {
  if (!vendorId) return null;
  if (kind === "expense") {
    const Expense = require("../models/Expense");
    const e = await Expense.findOne({ organization: org, vendor: vendorId }).sort({ date: -1, createdAt: -1 }).lean();
    if (!e) return null;
    return { from: iso(e.date), number: e.reference || "", category: e.category, description: shiftMonth(e.notes, e.date, date), paidThrough: e.paidThrough === "cash" ? "cash" : "bank", taxRate: e.taxRate };
  }
  const Bill = require("../models/Bill");
  const b = (await Bill.find({ organization: org, vendor: vendorId, opening: { $ne: true } }, { billNumber: 1, date: 1, dueDate: 1, ledger: 1, lineItems: 1, customerNotes: 1, status: 1 }).sort({ date: -1 }).limit(5).lean()).find((x) => x.status !== "void");
  if (!b) return null;
  const lines = b.lineItems || [];
  const accts = [...new Set(lines.map((l) => l.account || ""))];
  return {
    from: iso(b.date),
    number: b.billNumber || "",
    ledger: b.ledger || "",
    account: accts.length === 1 ? accts[0] : "",
    description: shiftMonth(lines[0]?.name || "", b.date, date),
    hsn: lines[0]?.hsnSac || "",
    taxRate: lines.length ? lines[0].taxRate : null,
    narration: shiftMonth(b.customerNotes || "", b.date, date),
    dueDays: b.dueDate && b.date ? Math.round((new Date(b.dueDate) - new Date(b.date)) / 86400000) : null,
  };
}
const iso = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10) : "");

router.post(
  "/read",
  ah(async (req, res) => {
    const d = validate(Joi.object({ name: Joi.string().required(), data: Joi.string().required(), ai: Joi.boolean().default(false), kind: Joi.string().valid("bill", "expense").default("bill") }), req.body);
    const buf = Buffer.from(d.data.replace(/^data:.*?;base64,/, ""), "base64");
    if (buf.length > 10 * 1024 * 1024) throw new HttpError(400, "Files can be up to 10 MB");
    const isPdf = buf.slice(0, 5).toString() === "%PDF-";
    const mime = isPdf ? "application/pdf" : (d.data.match(/^data:(.*?);/) || [])[1] || "image/jpeg";
    const org = await Organization.findById(req.org);
    const branches = await Branch.find({ organization: req.org }, { gstin: 1 }).lean();
    const ownGstins = [org.gstin, ...branches.map((b) => b.gstin)];
    const hasAi = Boolean(org.ai?.geminiKey || process.env.GEMINI_API_KEY);
    let lines = [];
    if (isPdf) {
      try {
        lines = await pdfText(buf);
      } catch (e) {
        if (!hasAi) throw new HttpError(400, `Couldn't read this PDF: ${e.message}`);
      }
    }
    const hasText = lines.join("").replace(/\s/g, "").length >= 40;
    let p = hasText ? parseBill(lines, { ownGstins, fileName: d.name }) : null;
    // Use Gemini for photos and scans, when asked, or when the text reader missed the essentials.
    const weak = !p || !p.taxable || !p.billNumber || (!p.supplierGstin && !p.supplierName);
    if (hasAi && (d.ai || weak)) {
      if (!isPdf && !/^image\//.test(mime)) throw new HttpError(400, "Upload a PDF or a photo of the bill");
      const r = await readBillWithAI(org, buf, mime, { ownGstins });
      if (r) p = r;
    }
    if (!p) {
      return res.send({
        scanned: true,
        aiAvailable: hasAi,
        message: isPdf
          ? "This PDF is a scanned image with no text in it. Fill in the details below (or add a Gemini API key under Settings → Integrations to read scans automatically); the PDF will be attached."
          : "This is a photo, so there's no text to read. Fill in the details below (or add a Gemini API key under Settings → Integrations to read photos automatically); the file will be attached.",
      });
    }
    let vendor = null;
    if (p.supplierGstin) vendor = await Vendor.findOne({ organization: req.org, gstin: p.supplierGstin }).lean();
    if (!vendor && p.supplierName) vendor = await Vendor.findOne({ organization: req.org, displayName: new RegExp(`^${esc(p.supplierName)}$`, "i") }).lean();
    const tds = await tdsHint(req.org, vendor, lines).catch(() => null);
    const learned = vendor ? await learnFrom(req.org, vendor._id, req.body.kind === "expense" ? "expense" : "bill", p.date || new Date()).catch(() => null) : null;
    res.send({ ...p, tds, learned, date: iso(p.date), dueDate: iso(p.dueDate), vendor: vendor ? { _id: vendor._id, name: vendor.displayName, gstin: vendor.gstin } : null, preview: lines.slice(0, 60), aiAvailable: hasAi });
  })
);

// What the vendor's earlier bills / expenses suggest (when the vendor is chosen by hand).
router.get(
  "/learn",
  ah(async (req, res) => {
    const vendorId = String(req.query.vendor || "");
    if (!/^[0-9a-f]{24}$/i.test(vendorId)) return res.send({ learned: null, tds: null });
    const vendor = await Vendor.findOne({ _id: vendorId, organization: req.org }).lean();
    if (!vendor) return res.send({ learned: null, tds: null });
    const date = req.query.date ? new Date(`${req.query.date}T12:00:00+05:30`) : new Date();
    const kind = req.query.kind === "expense" ? "expense" : "bill";
    res.send({ learned: await learnFrom(req.org, vendor._id, kind, date), tds: kind === "bill" ? await tdsHint(req.org, vendor, []) : null });
  })
);

router.post(
  "/create",
  ah(async (req, res) => {
    const d = validate(
      Joi.object({
        kind: Joi.string().valid("bill", "expense").required(),
        vendorId: Joi.string().allow("", null),
        vendorName: Joi.string().allow(""),
        vendorGstin: Joi.string().allow("").uppercase(),
        billNumber: Joi.string().allow(""),
        date: Joi.date().required().label("Bill date"),
        dueDate: Joi.date().allow(null, ""),
        placeOfSupply: Joi.string().allow(""),
        description: Joi.string().allow(""),
        hsn: Joi.string().allow(""),
        taxable: Joi.number().min(0).required().label("Taxable value"),
        lines: Joi.array()
          .items(Joi.object({ description: Joi.string().allow(""), hsn: Joi.string().allow(""), quantity: Joi.number().min(0), unit: Joi.string().allow(""), taxable: Joi.number().required(), rate: Joi.number().min(0).max(100).default(0) }))
          .max(60)
          .default([]),
        rate: Joi.number().min(0).max(100).default(0),
        adjustment: Joi.number().default(0),
        // TDS deducted (taken off what the vendor is owed, credited to the TDS ledger).
        tdsAccount: Joi.string().allow("", null),
        tds: Joi.number().min(0).default(0),
        ledger: Joi.string().allow("", null), // purchase ledger (bill)
        lineAccount: Joi.string().allow("", null), // expense ledger the line posts to (bill)
        narration: Joi.string().allow("").max(2000).default(""),
        account: Joi.string().allow(""), // expense account / category
        paidThrough: Joi.string().allow(""),
        status: Joi.string().valid("draft", "open").default("draft"),
        name: Joi.string().allow(""),
        data: Joi.string().allow(""),
      }),
      req.body
    );
    const ctx = { org: req.org, user: req.user };
    const org = await Organization.findById(req.org);
    // Vendor: chosen, or found by GSTIN, or created.
    let vendor = d.vendorId ? await Vendor.findOne({ _id: d.vendorId, organization: req.org }) : null;
    if (!vendor && d.vendorGstin) vendor = await Vendor.findOne({ organization: req.org, gstin: d.vendorGstin });
    if (!vendor && d.vendorName) vendor = await Vendor.findOne({ organization: req.org, displayName: new RegExp(`^${esc(d.vendorName)}$`, "i") });
    let created = false;
    if (!vendor && (d.vendorName || d.vendorGstin)) {
      created = true;
      vendor = await Vendor.create({ organization: req.org, displayName: d.vendorName || d.vendorGstin, gstin: d.vendorGstin || "", gstTreatment: d.vendorGstin ? "registered" : "unregistered", placeOfSupply: (d.vendorGstin || "").slice(0, 2) || d.placeOfSupply || org.state, billingAddress: { state: (d.vendorGstin || "").slice(0, 2) || d.placeOfSupply || org.state } });
    }
    const pos = d.placeOfSupply || (vendor?.gstin || d.vendorGstin || "").slice(0, 2) || org.state;
    const dateIso = iso(d.date);
    let doc;
    let docType;
    if (d.kind === "bill") {
      if (!vendor) throw new HttpError(400, "Choose or enter the supplier");
      doc = await call(require("./bills"), "POST", "/", ctx, {
        vendor: String(vendor._id),
        billNumber: d.billNumber || `BILL-${dateIso}`,
        date: dateIso,
        dueDate: d.dueDate ? iso(d.dueDate) : dateIso,
        status: d.status,
        placeOfSupply: pos,
        ...(d.tdsAccount && d.tds > 0
          ? (() => {
              if (Math.abs(d.adjustment || 0) >= 5) throw new HttpError(400, "With TDS, keep the round-off under ₹5 — add other charges as a line on the bill afterwards");
              return { adjustment: Math.round(((d.adjustment || 0) - d.tds) * 100) / 100, adjustmentAccount: d.tdsAccount, adjustmentRoundOff: d.adjustment || 0 };
            })()
          : { adjustment: d.adjustment || 0 }),
        ...(d.ledger ? { ledger: d.ledger } : {}),
        ...(d.narration ? { customerNotes: d.narration } : {}),
        lineItems: d.lines.length
          ? d.lines.map((l) => {
              const q = l.quantity > 0 ? l.quantity : 1;
              return { name: (l.description || d.description || "Item").slice(0, 200), hsnSac: l.hsn || "", quantity: q, unit: l.unit || "", rate: Math.round((l.taxable / q) * 10000) / 10000, taxRate: l.rate, ...(d.lineAccount ? { account: d.lineAccount } : {}) };
            })
          : [{ name: d.description || `As per bill ${d.billNumber || ""}`.trim(), hsnSac: d.hsn || "", quantity: 1, rate: d.taxable, taxRate: d.rate, ...(d.lineAccount ? { account: d.lineAccount } : {}) }],
      });
      docType = "bill";
    } else {
      const cats = await call(require("./expenses"), "GET", "/categories", ctx);
      const category = d.account && cats.includes(d.account) ? d.account : cats[0];
      doc = await call(require("./expenses"), "POST", "/", ctx, {
        date: dateIso,
        category,
        amount: d.taxable,
        taxRate: d.rate || 0,
        taxInclusive: false,
        vendor: vendor ? String(vendor._id) : null,
        paidThrough: d.paidThrough === "cash" ? "cash" : "bank_transfer",
        reference: (d.billNumber || "").slice(0, 100),
        notes: [d.description, d.narration].filter(Boolean).join(" — "),
      });
      docType = "expense";
    }
    let attachment = null;
    if (d.data) attachment = await store(req, { docType, docId: doc._id, name: d.name || `${docType}.pdf`, type: (d.data.match(/^data:(.*?);/) || [])[1] || "application/pdf", buf: Buffer.from(d.data.replace(/^data:.*?;base64,/, ""), "base64") });
    res.status(201).send({ docType, _id: doc._id, number: doc.billNumber || doc.reference || "", total: doc.total ?? doc.amount, attachment: !!attachment, vendorCreated: created });
  })
);

module.exports = router;
module.exports._shiftMonth = shiftMonth;
