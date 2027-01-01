/**
 * Courier Charges (Store → Courier Charges): what each booked AWB should cost (charge at booking, with weight and
 * size) against what the courier billed. Upload the courier's bill (PDF / CSV / Excel): each AWB is matched, the
 * difference shown, and the AWB marked billed. RTO doubles the expected charge (forward + return); an AWB written
 * with "R" at the end ("12345678R") or a line saying RTO / return is the return leg. An AWB billed again for a leg
 * that's already billed is flagged "Billed twice".
 */
const XLSX = require("xlsx");
const ShopifyOrder = require("../../models/ShopifyOrder");
const CourierAccount = require("../../models/CourierAccount");
const { round2 } = require("../http");

const DAY = 86400000;
const up = (s) => String(s || "").trim().toUpperCase();
const ymd = (d) => (d ? new Date(new Date(d).getTime() + 5.5 * 3600000).toISOString().slice(0, 10) : "");
const RTO_STATUS = new Set(["rto"]);
const PROJ = { name: 1, orderDate: 1, status: 1, paymentMode: 1, total: 1, shipment: 1, extraShipments: 1, "lines.sku": 1, "lines.quantity": 1 };

// Every box of an order with an AWB: [{ sh, path }] — path = "shipment" or "extraShipments.<i>".
function boxes(o) {
  const out = [];
  if (o.shipment?.awb) out.push({ sh: o.shipment, path: "shipment" });
  (o.extraShipments || []).forEach((x, i) => x?.awb && out.push({ sh: x, path: `extraShipments.${i}` }));
  return out;
}

function rowOf(o, { sh, path }, accs, factor = 1, freightOnly = false) {
  const lines = (sh.bill?.lines || []).filter(Boolean);
  const real = lines.filter((l) => !l.dup);
  // Amount paid per AWB: with fuel surcharge and GST (gross) unless comparing freight only.
  const amt = (l) => Number(freightOnly ? l.amount : l.gross ?? l.amount) || 0;
  const billed = round2(real.reduce((s, l) => s + amt(l), 0));
  const rto = RTO_STATUS.has(o.status) || real.some((l) => l.kind === "rto");
  const charge = sh.charge === undefined || sh.charge === null ? null : Number(sh.charge);
  // factor 1.18 when booking charges are before GST and the courier bills with GST.
  const expected = charge === null ? null : round2(charge * factor * (rto ? 2 : 1));
  const diff = real.length && expected !== null ? round2(billed - expected) : null;
  // More than ₹5 apart is a difference — unless an admin accepted it.
  const accepted = sh.bill?.accepted || null;
  const off = diff !== null && Math.abs(diff) > 5 && !accepted;
  return {
    id: `${o._id}|${path}`,
    order: o._id,
    path,
    name: o.name,
    orderDate: o.orderDate,
    status: o.status,
    payment: o.paymentMode === "cod" ? "COD" : o.paymentMode === "partial" ? "Part-paid" : "Prepaid",
    bookedAt: sh.bookedAt || o.orderDate,
    account: (sh.account && accs.get(String(sh.account))) || sh.carrier || "—",
    courier: sh.courierName || sh.carrier || "",
    awb: sh.awb,
    rto,
    box: sh.of > 1 ? `${sh.box || 1}/${sh.of}` : "",
    packageName: sh.packageName || "",
    weight: sh.weight ?? null,
    dims: [sh.length, sh.breadth, sh.height].every((x) => x) ? `${sh.length}×${sh.breadth}×${sh.height}` : "",
    sizeSource: sh.sizeSource || "",
    weightSource: sh.weightSource || "",
    // Size known: from the booking / typed in, or the package type used for the rate-card estimate.
    sized: [sh.length, sh.breadth, sh.height].every((x) => x) || !!sh.chargeBasis?.dims,
    charge,
    chargeSource: sh.chargeSource || "",
    chargeBasis: sh.chargeBasis || null,
    expected,
    billed: real.length ? billed : null,
    diff,
    off,
    twice: lines.some((l) => l.dup),
    accepted: accepted ? { diff: accepted.diff, at: accepted.at, byName: accepted.byName || "" } : null,
    billedWeight: real.map((l) => l.weight).filter((w) => w).pop() ?? null,
    bills: lines.map((l) => ({ billNo: l.billNo, billDate: l.billDate, amount: amt(l), freight: l.amount, kind: l.kind, weight: l.weight ?? null, dup: !!l.dup, dupOf: l.dupOf || "" })),
  };
}

async function accountNames(org) {
  return new Map((await CourierAccount.find({ organization: org }, { name: 1 }).lean()).map((a) => [String(a._id), a.name]));
}

async function report(org, q = {}) {
  const to = /^\d{4}-\d{2}-\d{2}$/.test(q.to || "") && !String(q.bill || "").trim() ? new Date(`${q.to}T23:59:59.999+05:30`) : new Date();
  const bill = String(q.bill || "").trim();
  // Looking at one courier bill: its AWBs whatever their booking date (up to 400 days back).
  const from = bill ? new Date(Date.now() - 400 * DAY) : /^\d{4}-\d{2}-\d{2}$/.test(q.from || "") ? new Date(`${q.from}T00:00:00+05:30`) : new Date(to.getTime() - 30 * DAY);
  // Booked orders: pick by order date with a margin, then by booking date in the app.
  const list = await ShopifyOrder.find({ organization: org, orderDate: { $gte: new Date(from.getTime() - 60 * DAY), $lte: to } }, PROJ).lean();
  const accs = await accountNames(org);
  const term = up(q.q).replace(/^#/, "");
  let rows = [];
  const factor = q.gst === "add" ? 1.18 : 1;
  const lineOf = new Map();
  for (const o of list)
    for (const b of boxes(o)) {
      const r = rowOf(o, b, accs, factor, q.billed === "freight");
      rows.push(r);
      if (!r.sized && !(o.extraShipments || []).length) lineOf.set(r.id, o.lines || []);
    }
  rows = rows.filter((r) => {
    const t = new Date(r.bookedAt);
    return t >= from && t <= to;
  });
  // No box size on the AWB (shipped outside OrdexaGo, older orders): the package type of its product(s), when
  // OrdexaGo has one (owner, 1 Jan 2027) — shown and counted as sized; weight too when there's none.
  const orgs = await itemOrgsOf(org);
  for (const r of rows) {
    if (r.sized || !lineOf.has(r.id)) continue;
    const p = await itemsWeight(org, lineOf.get(r.id), orgs).catch(() => null);
    if (!p?.dims?.length) continue;
    r.dims = `${p.dims.length}×${p.dims.breadth}×${p.dims.height}`;
    r.packageName = r.packageName || p.packageName;
    if (r.weight == null && p.weight) r.weight = p.weight;
    r.sizeSource = "package type";
    r.sized = true;
  }
  const all = rows;
  rows = rows.filter((r) => {
    if (bill && !r.bills.some((b) => String(b.billNo).toUpperCase() === bill.toUpperCase())) return false;
    if (q.account && r.account !== q.account) return false;
    if (q.courier && r.courier !== q.courier) return false;
    if (term && !(up(r.name).replace(/^#/, "") === term || up(r.awb).includes(term.replace(/R$/, "")))) return false;
    switch (q.state || "all") {
      case "not_billed": return r.billed === null;
      case "billed": return r.billed !== null;
      case "difference": return r.off;
      case "accepted": return !!r.accepted;
      case "twice": return r.twice;
      case "no_charge": return r.charge === null;
      case "no_size": return !r.sized;
      case "rto": return r.rto;
      default: return true;
    }
  });
  rows.sort((a, b) => new Date(b.bookedAt) - new Date(a.bookedAt));
  const sum = (l, k) => round2(l.reduce((s, r) => s + (Number(r[k]) || 0), 0));
  return {
    rows: rows.slice(0, 3000),
    more: rows.length > 3000 ? rows.length - 3000 : 0,
    summary: {
      shown: rows.length,
      expected: sum(rows, "expected"),
      billed: sum(rows.filter((r) => r.billed !== null), "billed"),
      expectedOfBilled: sum(rows.filter((r) => r.billed !== null), "expected"),
      notBilled: all.filter((r) => r.billed === null).length,
      difference: all.filter((r) => r.off).length,
      twice: all.filter((r) => r.twice).length,
      noCharge: all.filter((r) => r.charge === null).length,
      noSize: all.filter((r) => !r.sized).length,
      rto: all.filter((r) => r.rto).length,
      total: all.length,
    },
    accounts: [...new Set(all.map((r) => r.account))].sort(),
    billNos: [...new Set(all.flatMap((r) => r.bills.map((b) => b.billNo)))].sort(),
    couriers: [...new Set(all.map((r) => r.courier).filter(Boolean))].sort(),
    from: ymd(from),
    to: ymd(to),
  };
}

// Find the order + box for an AWB (also "…R" for the return leg).
async function findBox(org, awb) {
  const a = up(awb);
  const tries = [a, a.toLowerCase()];
  const o = await ShopifyOrder.findOne({ organization: org, $or: [{ "shipment.awb": { $in: tries } }, { "extraShipments.awb": { $in: tries } }] });
  if (!o) return null;
  const b = boxes(o).find((x) => up(x.sh.awb) === a);
  return b ? { o, ...b } : null;
}

// Charge at booking typed in (or from an Excel of AWB + charge).
async function setCharge(org, { awb, charge, weight }) {
  const f = await findBox(org, awb);
  if (!f) return false;
  const sh = f.path === "shipment" ? f.o.shipment : f.o.extraShipments[Number(f.path.split(".")[1])];
  sh.charge = charge === null || charge === "" ? undefined : round2(Number(charge));
  sh.chargeSource = sh.charge === undefined ? "" : "manual";
  if (weight !== undefined && weight !== null && weight !== "") sh.weight = Number(weight);
  if (f.path === "shipment") f.o.markModified("shipment");
  else f.o.markModified("extraShipments");
  await f.o.save();
  return true;
}

// Box size (and weight) for an AWB booked outside OrdexaGo or without a size: a package type, or L × B × H typed
// in. Charges worked out from the rate card are then recalculated with the volumetric weight; charges from the
// courier at booking or typed in are kept.
async function setPackage(org, { awb, packageType, length, breadth, height, weight }) {
  const f = await findBox(org, awb);
  if (!f) return null;
  const sh = f.path === "shipment" ? f.o.shipment : f.o.extraShipments[Number(f.path.split(".")[1])];
  let pt = null;
  if (packageType) {
    const PackageType = require("../../models/PackageType");
    pt = await PackageType.findOne({ _id: packageType, organization: { $in: await itemOrgsOf(org) } }).lean();
    if (!pt) throw new Error("Package type not found");
  }
  const L = Number(length) || pt?.length || 0;
  const B = Number(breadth) || pt?.breadth || 0;
  const H = Number(height) || pt?.height || 0;
  if (!(L > 0 && B > 0 && H > 0)) throw new Error("Enter length, breadth and height (cm), or pick a package type");
  sh.length = L;
  sh.breadth = B;
  sh.height = H;
  sh.packageName = pt?.name || "";
  sh.sizeSource = "manual";
  const w = Number(weight) || 0;
  if (w > 0) {
    sh.weight = w;
    sh.weightSource = "manual";
  } else if (pt?.weight && !sh.weight) {
    sh.weight = pt.weight;
    sh.weightSource = "manual";
  }
  f.o.markModified(f.path === "shipment" ? "shipment" : "extraShipments");
  await f.o.save();
  const id = `${f.o._id}|${f.path}`;
  const estimated = sh.charge === undefined || sh.charge === null || /^rate card \(estimated\)/.test(sh.chargeSource || "");
  const est = estimated ? await estimateCharges(org, [id], { recalc: true }) : null;
  const fresh = await ShopifyOrder.findById(f.o._id).lean();
  const b = boxes(fresh).find((x) => x.path === f.path);
  return { recalculated: !!est?.set, kept: !estimated ? sh.chargeSource || "booking" : "", estimate: est, row: b ? rowOf(fresh, b, await accountNames(org)) : null };
}

/* ---------- reading a courier's bill ---------- */
const num = (v) => {
  const n = Number(String(v ?? "").replace(/[₹,\s]/g, "").replace(/^rs\.?/i, ""));
  return Number.isFinite(n) ? n : null;
};
const isRtoText = (s) => /\brto\b|return to origin|\breturn\b|\brev(erse)?\b|\brt\b/i.test(String(s || ""));

const cellText = (v) => {
  if (typeof v === "number") return Number.isInteger(v) ? v.toLocaleString("fullwide", { useGrouping: false }) : String(v);
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v ?? "");
};

function sheetRows(buffer) {
  const wb = XLSX.read(buffer, { type: "buffer", cellDates: true });
  let best = [];
  for (const n of wb.SheetNames) {
    // raw values: long numeric AWBs (12–15 digits) would otherwise come out as "5.09412E+13".
    const r = XLSX.utils.sheet_to_json(wb.Sheets[n], { header: 1, raw: true, defval: "" }).map((row) => row.map(cellText));
    if (r.length > best.length) best = r;
  }
  return best;
}

// CSV / Excel: AWB column + amount (total / net / freight…) + optional weight and type / remarks.
function fromTable(rows) {
  const AWB = /awb|waybill|way bill|airway|docket|tracking|cn\s*no|consignment|shipment\s*(no|id)/i;
  const hi = rows.findIndex((r) => r.some((c) => AWB.test(String(c))));
  if (hi === -1) return null;
  // "total_amount", "charged_weight" (Delhivery's CSV) read like "total amount", "charged weight"
  const h = rows[hi].map((c) => String(c).toLowerCase().replace(/[_.]+/g, " ").replace(/\s+/g, " ").trim());
  const find = (res, not) => {
    for (const re of res) {
      const i = h.findIndex((c) => re.test(c) && !(not && not.test(c)));
      if (i !== -1) return i;
    }
    return -1;
  };
  const cAwb = h.findIndex((c) => AWB.test(c));
  let cAmt = find([/grand\s*total|total\s*amount|net\s*amount|invoice\s*amount|amount\s*payable|total\s*charges?|^total$/, /freight|shipping|courier\s*(charge|cost|fee)|charges?|amount|total|cost|fee|price|rate|value|^rs\.?$|inr|₹/], /\bcod\b|weight|qty|count|tax\s*%|rate\s*%|\border\b|\bpin(\s*code)?\b|pincode|zip|\bdate\b|\bid$/);
  const cW = find([/charged\s*weight|billed\s*weight|chargeable\s*weight/, /weight|wt/]);
  if (cAmt === -1) {
    // No recognisable heading: the right-most column (not the AWB / weight) that holds numbers in most rows.
    const data = rows.slice(hi + 1, hi + 51).filter((r) => r[cAwb]);
    for (let i = h.length - 1; i >= 0 && cAmt === -1; i--) {
      if (i === cAwb || i === cW || /\border\b|\bpin(\s*code)?\b|pincode|zip|\bdate\b|phone|mobile/.test(h[i])) continue;
      const n = data.filter((r) => num(r[i]) !== null && !/^\d{9,}$/.test(String(r[i]).trim())).length;
      if (data.length && n >= data.length * 0.6) cAmt = i;
    }
  }
  // Delhivery bills a returned parcel on one line with its forward and RTO charges (charge RTO column) and
  // status "RTO": that line is the whole shipment, not an RTO leg.
  const combined = h.some((c) => /^charge rto$/.test(c));
  const cType = combined ? -1 : find([/rto|return|direction|type|mode|remark|status|movement/], /payment|cod|pay\s*type|package\s*type/);
  // Weight in grams (Delhivery's charged_weight, e.g. 23007.22 = 23 kg): a "g / gm / gram" heading, or weights too
  // big to be kg.
  let wDiv = 1;
  if (cW >= 0) {
    const ws = rows.slice(hi + 1).map((r) => num(r[cW])).filter((x) => x != null && x > 0).sort((a, b) => a - b);
    const med = ws.length ? ws[Math.floor(ws.length / 2)] : 0;
    if (/\b(g|gm|gms|gram|grams)\b/.test(h[cW]) || (!/\bkg/.test(h[cW]) && med > 300)) wDiv = 1000;
  }
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const raw = up(r[cAwb]).replace(/[^A-Z0-9]/g, "");
    if (!raw || raw.length < 6) continue;
    const amount = cAmt >= 0 ? num(r[cAmt]) : null;
    if (amount === null) continue;
    const w = cW >= 0 ? num(r[cW]) : null;
    out.push({ awb: raw, amount, weight: w == null ? null : Math.round((w / wDiv) * 1000) / 1000, rtoHint: cType >= 0 && isRtoText(r[cType]) });
  }
  return out;
}

// PDF: lines that contain one of our AWBs; the last money figure on the line is the charge.
function fromPdfLines(lines, known) {
  const out = [];
  for (const l of lines) {
    const toks = up(l).match(/[A-Z0-9]{6,}/g) || [];
    const t = toks.find((x) => known.has(x) || (x.endsWith("R") && known.has(x.slice(0, -1))));
    if (!t) continue;
    const money = (l.match(/\d[\d,]*\.\d{2}\b/g) || []).map(num).filter((x) => x !== null);
    if (!money.length) continue;
    const w = l.match(/(\d+(?:\.\d+)?)\s*(kg|kgs)\b/i);
    out.push({ awb: t, amount: money[money.length - 1], weight: w ? Number(w[1]) : null, rtoHint: isRtoText(l.replace(t, "")) });
  }
  return out;
}

// A courier bill's AWB table: a line starting with a serial number, then the AWB (letters / digits, 8+ with a digit),
// ending with the amount.
function fromPdfTable(lines) {
  const out = [];
  for (const l of lines) {
    const m = String(l).match(/^\s*\d{1,5}[.)]?\s+([A-Z0-9-]{8,20}R?)\s+(.*)$/i);
    if (!m || !/\d/.test(m[1])) continue;
    const money = (m[2].match(/\d[\d,]*\.\d{2}\b/g) || []).map(num).filter((x) => x !== null);
    if (!money.length) continue;
    // "… D71  54.330  0.00  783.47": weight, other charges, amount — the weight is the third figure from the end.
    const figs = (m[2].match(/\b\d+\.\d{2,3}\b/g) || []).map(Number);
    const weight = figs.length >= 3 ? figs[figs.length - 3] : null;
    out.push({ awb: up(m[1]).replace(/-/g, ""), amount: money[money.length - 1], weight: weight && weight < 1000 ? weight : null, rtoHint: isRtoText(m[2]) });
  }
  return out;
}

async function importBill(org, user, { buffer, fileName, billNo, billDate }) {
  billNo = String(billNo || "").trim() || String(fileName || "").replace(/\.[a-z0-9]+$/i, "");
  const at = billDate ? new Date(`${billDate}T12:00:00+05:30`) : new Date();
  let items;
  const isPdf = /\.pdf$/i.test(fileName || "") || buffer.slice(0, 4).toString() === "%PDF";
  if (isPdf) {
    const { pdfText } = require("../billparse");
    const lines = await pdfText(buffer, { maxPages: 300 }); // courier bills run to many pages
    // AWBs booked in the last 200 days
    const recent = await ShopifyOrder.find({ organization: org, orderDate: { $gte: new Date(Date.now() - 200 * DAY) } }, { "shipment.awb": 1, "extraShipments.awb": 1 }).lean();
    const known = new Set(recent.flatMap((o) => boxes(o).map((b) => up(b.sh.awb))));
    items = fromPdfLines(lines, known);
    // Also read the bill's AWB table on its own ("1  7D138941310  01-10-2026 … 783.47"), so AWBs that aren't in
    // OrdexaGo are listed as not found instead of the whole bill failing.
    const seen = new Map(items.map((i) => [i.awb, i]));
    for (const it of fromPdfTable(lines)) {
      const had = seen.get(it.awb);
      // The table also gives the weight the courier charged ("… D71  33.840  0.00  478.97").
      if (had) {
        if (had.weight == null && it.weight) had.weight = it.weight;
      } else (seen.set(it.awb, it), items.push(it));
    }
    if (!items.length) throw new Error("No AWB-wise lines found in this PDF — if it's a scan, ask the courier for the bill's Excel / CSV annexure");
    // Lines are often freight only; fuel surcharge and GST come on the summary. Spread them proportionally so each
    // AWB also has the amount actually paid (gross).
    const grand = (() => {
      for (const l of lines) {
        const m = String(l).match(/\b(grand\s*total|net\s*amount|invoice\s*amount|total\s*amount\s*payable)\b[^0-9]*([\d,]+\.\d{2})/i);
        if (m) return num(m[2]);
      }
      return null;
    })();
    const sumLines = items.reduce((t, x) => t + x.amount, 0);
    if (grand && sumLines && grand > sumLines * 1.005 && grand < sumLines * 1.6) {
      const f = grand / sumLines;
      for (const it of items) it.gross = round2(it.amount * f);
    }
  } else {
    items = fromTable(sheetRows(buffer));
    if (!items) throw new Error("No AWB column found — the file needs a column named AWB / Waybill / Docket / Tracking number, and an amount column");
  }
  const res = { billNo, lines: items.length, matched: 0, rto: 0, alreadyImported: 0, billedTwice: [], notFound: [], differences: [] };
  const touched = new Map(); // order id → { o, paths }
  for (const it of items) {
    let f = await findBox(org, it.awb);
    let kind = it.rtoHint ? "rto" : "forward";
    if (!f && it.awb.endsWith("R")) {
      f = await findBox(org, it.awb.slice(0, -1));
      if (f) kind = "rto";
    }
    if (!f) {
      res.notFound.push(it.awb);
      res.notFoundAmount = round2((res.notFoundAmount || 0) + (it.gross ?? it.amount));
      continue;
    }
    const key = String(f.o._id);
    const cur = touched.get(key)?.o || f.o;
    const sh = f.path === "shipment" ? cur.shipment : cur.extraShipments[Number(f.path.split(".")[1])];
    sh.bill = sh.bill || { lines: [] };
    sh.bill.lines = sh.bill.lines || [];
    // Same bill uploaded again: skip. A leg already billed on another bill: billed twice.
    const same = sh.bill.lines.find((l) => l.billNo === billNo && l.kind === kind && Number(l.amount) === it.amount);
    if (same) {
      // Same bill again: only fill in what an earlier reading missed (weight, amount with fuel & GST).
      if (same.weight == null && it.weight) same.weight = it.weight;
      if (same.gross == null && it.gross) same.gross = it.gross;
      res.alreadyImported++;
      touched.set(key, { o: cur, paths: new Set([...(touched.get(key)?.paths || []), f.path]) });
      continue;
    }
    const prior = sh.bill.lines.find((l) => !l.dup && l.kind === kind && l.billNo !== billNo);
    const line = { billNo, billDate: at, amount: round2(it.amount), ...(it.gross ? { gross: it.gross } : {}), kind, weight: it.weight ?? null, file: String(fileName || "").slice(0, 200), at: new Date(), byName: user?.name || "" };
    if (prior) {
      line.dup = true;
      line.dupOf = prior.billNo;
      res.billedTwice.push({ awb: sh.awb, order: cur.name, kind, amount: line.amount, earlierBill: prior.billNo });
    }
    sh.bill.lines.push(line);
    res.matched++;
    if (kind === "rto") res.rto++;
    touched.set(key, { o: cur, paths: new Set([...(touched.get(key)?.paths || []), f.path]) });
  }
  const accs = await accountNames(org);
  for (const { o, paths } of touched.values()) {
    if ([...paths].some((p) => p === "shipment")) o.markModified("shipment");
    if ([...paths].some((p) => p !== "shipment")) o.markModified("extraShipments");
    await o.save();
    for (const p of paths) {
      const sh = p === "shipment" ? o.shipment : o.extraShipments[Number(p.split(".")[1])];
      const r = rowOf(o.toObject(), { sh: sh.toObject ? sh.toObject() : sh, path: p }, accs);
      if (r.off) res.differences.push({ awb: r.awb, order: r.name, expected: r.expected, billed: r.billed, diff: r.diff });
    }
  }
  // Rate-card charge where the booking had none, then statuses (in the background).
  const ids = [];
  for (const { o, paths } of touched.values()) for (const p of paths) ids.push(`${o._id}|${p}`);
  try {
    const est = await estimateCharges(org, ids, { recalc: true }); // estimates redone with the billed weight
    res.estimated = est.set;
    res.noRateCard = est.noRateCard;
  } catch (e) {
    console.warn(`[courier bill] estimate: ${e.message}`);
  }
  const orderIds = [...touched.keys()];
  setImmediate(() => refreshStatuses(org, orderIds).catch(() => {}));
  res.statusCheck = orderIds.length;
  res.notFoundCount = res.notFound.length;
  res.notFound = res.notFound.slice(0, 200);
  res.billTotal = round2(items.reduce((t, x) => t + (x.gross ?? x.amount), 0));
  return res;
}

// Take one bill back out (uploaded by mistake).
async function removeBill(org, billNo) {
  let list;
  try {
    list = await ShopifyOrder.find({ organization: org, $or: [{ "shipment.bill.lines.billNo": billNo }, { "extraShipments.bill.lines.billNo": billNo }] });
  } catch {
    list = (await ShopifyOrder.find({ organization: org, orderDate: { $gte: new Date(Date.now() - 400 * DAY) } })).filter((o) => boxes(o).some(({ sh }) => (sh.bill?.lines || []).some((l) => l.billNo === billNo)));
  }
  let n = 0;
  for (const o of list) {
    for (const { sh, path } of boxes(o)) {
      const before = sh.bill?.lines?.length || 0;
      if (!before) continue;
      sh.bill.lines = sh.bill.lines.filter((l) => l.billNo !== billNo);
      if (sh.bill.lines.length !== before) {
        n += before - sh.bill.lines.length;
        o.markModified(path === "shipment" ? "shipment" : "extraShipments");
      }
    }
    await o.save();
  }
  return { removed: n };
}

// Excel of booking charges: AWB + charge (+ weight).
async function importCharges(org, buffer) {
  const rows = sheetRows(buffer);
  const items = fromTable(rows);
  if (!items) throw new Error("No AWB column found — the file needs AWB and charge columns");
  if (!items.length) throw new Error("No charge found next to the AWBs — name the charge column e.g. \"Shipping\", \"Charge\" or \"Amount\"");
  let set = 0;
  const notFound = [];
  for (const it of items) {
    if (await setCharge(org, { awb: it.awb, charge: it.amount, weight: it.weight })) set++;
    else notFound.push(it.awb);
  }
  return { set, notFound: notFound.slice(0, 200) };
}

// Accept the courier's billed amount for these AWBs (ids "orderId|path"): no longer flagged as a difference.
async function acceptDifference(org, user, ids, undo = false) {
  let n = 0;
  for (const id of ids) {
    const [orderId, path] = String(id).split("|");
    const o = await ShopifyOrder.findOne({ _id: orderId, organization: org });
    if (!o) continue;
    const sh = path === "shipment" ? o.shipment : o.extraShipments?.[Number(String(path).split(".")[1])];
    if (!sh?.bill) continue;
    const accs = await accountNames(org);
    const r = rowOf(o.toObject(), { sh: sh.toObject ? sh.toObject() : sh, path }, accs);
    sh.bill = { ...sh.bill, accepted: undo ? undefined : { diff: r.diff, at: new Date(), byName: user?.name || "" } };
    if (undo) delete sh.bill.accepted;
    o.markModified(path === "shipment" ? "shipment" : "extraShipments");
    await o.save();
    n++;
  }
  return { done: n };
}

// Packed weight of an order's products: package type × quantity, else the item weight (kg). Size: the package
// type of the box — one product line with quantity 1, or several lines that all ship in the same package type
// (the biggest box then, as the courier measures the parcel). Items are looked up in the store's company and the
// companies sharing its Shopify store.
const itemCache = new Map();
async function itemOrgsOf(org) {
  const ShopifyStore = require("../../models/ShopifyStore");
  const st = await ShopifyStore.findOne({ organization: org }, { sharedWith: 1 }).lean().catch(() => null);
  return [org, ...((st?.sharedWith || []).filter(Boolean))];
}
async function itemsWeight(org, lines, orgs) {
  const Item = require("../../models/Item");
  const PackageType = require("../../models/PackageType");
  orgs = orgs || (await itemOrgsOf(org));
  let weight = 0;
  const pts = [];
  let units = 0;
  for (const l of lines) {
    const sku = String(l.sku || "").trim();
    if (!sku) continue;
    const k = `${org}|${sku}`;
    if (!itemCache.has(k)) {
      const it = await Item.findOne({ organization: { $in: orgs }, sku }, { weight: 1, packageType: 1 }).lean();
      const pt = it?.packageType ? await PackageType.findById(it.packageType).lean() : null;
      itemCache.set(k, { w: pt?.weight || it?.weight || 0, pt });
      if (itemCache.size > 5000) itemCache.clear();
    }
    const { w, pt } = itemCache.get(k);
    const q = Number(l.quantity) || 1;
    weight += w * q;
    units += q;
    pts.push(pt || null);
  }
  let dims = {};
  let packageName = "";
  const withSize = pts.filter((pt) => pt && pt.length && pt.breadth && pt.height);
  // One box: a single unit, or every line has a size (then the biggest box).
  if (withSize.length && (units === 1 || withSize.length === pts.length)) {
    const big = withSize.sort((a, b) => b.length * b.breadth * b.height - a.length * a.breadth * a.height)[0];
    dims = { length: big.length, breadth: big.breadth, height: big.height };
    packageName = big.name || "";
  }
  return { weight: Math.round(weight * 1000) / 1000, dims, packageName };
}

const clearItemCache = () => itemCache.clear();

// Charge from the courier's rate card for AWBs booked without one (outside OrdexaGo, or before rate cards):
// the courier account is found by name (DTDC → an account named / of carrier DTDC with a rate card), the weight
// from the courier's bill when it has one, else the booking weight.
async function estimateCharges(org, ids, { recalc = false } = {}) {
  const { computeRateCard, chargeableWeight, locatePincode, rateCardOn } = require("../couriers/rates");
  const CourierPincode = require("../../models/CourierPincode");
  const accounts = (await CourierAccount.find({ organization: org })).filter(rateCardOn);
  const pick = (courier, carrier) => {
    const c = String(courier || "").toLowerCase();
    return accounts.find((a) => c && (a.name.toLowerCase().includes(c) || c.includes(a.name.toLowerCase()) || c.includes(a.carrier))) || accounts.find((a) => a.carrier === carrier) || null;
  };
  const out = { set: 0, noRateCard: new Set(), noWeight: 0, noSize: 0, notListed: 0, failed: 0 };
  const orgs = await itemOrgsOf(org);
  for (const id of ids) {
    const [orderId, path] = String(id).split("|");
    const o = await ShopifyOrder.findOne({ _id: orderId, organization: org });
    if (!o) continue;
    const sh = path === "shipment" ? o.shipment : o.extraShipments?.[Number(String(path).split(".")[1])];
    // Only AWBs with no charge — or, recalculating, those whose charge was itself worked out from the rate card.
    const estimated = /^rate card \(estimated\)/.test(sh?.chargeSource || "");
    if (!sh || (sh.charge !== undefined && sh.charge !== null && !(recalc && estimated))) continue;
    const acc = pick(sh.courierName, sh.carrier);
    if (!acc) {
      out.noRateCard.add(sh.courierName || sh.carrier || "?");
      continue;
    }
    const billLine = (sh.bill?.lines || []).filter((l) => !l.dup && l.kind !== "rto").pop();
    const billW = (sh.bill?.lines || []).map((l) => l.weight).filter((w) => w > 0).pop();
    // Dead weight: typed in here, else the courier's bill, else the booking, else the products.
    const manualW = sh.weightSource === "manual" && sh.weight > 0 ? sh.weight : 0;
    let weight = manualW || billW || sh.weight;
    const from = manualW ? "entered" : billW ? "bill" : sh.weight ? "booking" : "products";
    // Box size: from the booking (or typed in here), else the package type of the order's SKU(s) — couriers
    // charge the volumetric weight when it is more than the dead weight.
    const fromItems = !weight || !(sh.length && sh.breadth && sh.height) ? await itemsWeight(org, o.lines || [], orgs) : { weight: 0, dims: {} };
    if (!weight) weight = fromItems.weight;
    let dims = {};
    let dimsFrom = "";
    if (sh.length && sh.breadth && sh.height) {
      dims = { length: sh.length, breadth: sh.breadth, height: sh.height };
      dimsFrom = sh.sizeSource === "manual" ? `entered${sh.packageName ? ` (${sh.packageName})` : ""}` : "booking";
    } else if (fromItems.dims.length) {
      dims = fromItems.dims;
      dimsFrom = `package type${fromItems.packageName ? ` ${fromItems.packageName}` : ""}`;
    }
    if (!weight) {
      out.noWeight++;
      continue;
    }
    if (!dimsFrom) out.noSize++;
    try {
      const to = String(o.shippingAddress?.zip || "").replace(/\D/g, "");
      const rc = acc.rateCard;
      const cwt = chargeableWeight({ weight, ...dims }, rc);
      const cw = cwt.weight;
      let zone = rc.default_zone;
      const zl = await CourierPincode.findOne({ account: acc._id, kind: "zone", pincode: to }).lean();
      if (zl) zone = zl.zone;
      if (!zone) {
        out.notListed++;
        continue;
      }
      const loc = await locatePincode(to);
      const ecc = await CourierPincode.findOne({ account: acc._id, kind: "ecc", pincode: to }).lean();
      const eccConfigured = !!(await CourierPincode.exists({ account: acc._id, kind: "ecc" }));
      const ctx = { zone, cw, destState: loc.state, destDistrict: loc.district, eccListed: !!ecc, eccListConfigured: eccConfigured };
      // COD charge on the amount collected on delivery (all of it for COD, the rest for part-paid orders).
      const codValue = sh.codAmount > 0 ? sh.codAmount : o.paymentMode === "partial" ? o.codAmount || 0 : o.total || 0;
      let r = computeRateCard(rc, { ...ctx, orderValue: o.paymentMode === "prepaid" ? o.total || 0 : codValue, isCod: o.paymentMode === "cod" || o.paymentMode === "partial" });
      let codNote = "";
      // Prepaid now, but shipped as COD (e.g. a manual order marked paid once the courier's cash came in): the
      // courier's bill then carries the COD charge. Counted as COD when the bill equals the COD figure.
      if (o.paymentMode === "prepaid" && billLine && (num(rc.extras?.cod_pct) > 0 || num(rc.extras?.cod_flat) > 0)) {
        const alt = computeRateCard(rc, { ...ctx, orderValue: o.total || 0, isCod: true });
        const billed = billLine.gross ?? null;
        if (alt.total > 0 && billed != null && Math.abs(alt.total - billed) <= 1 && Math.abs(r.total - billed) > 1) {
          r = alt;
          codNote = "shipped as COD";
        }
      }
      if (!(r.total > 0)) {
        out.failed++;
        continue;
      }
      sh.charge = round2(r.total);
      sh.chargeSource = "rate card (estimated)";
      const usedDims = dimsFrom;
      sh.chargeBasis = { weight, cw, volumetric: usedDims ? cwt.volumetric || 0 : 0, dims: usedDims ? `${dims.length}×${dims.breadth}×${dims.height}` : "", dimsFrom: usedDims ? dimsFrom : "", zone, from, account: acc.name, ...(r.breakdown?.cod_charge ? { cod: r.breakdown.cod_charge } : {}), ...(codNote ? { codNote } : {}) };
      o.markModified(path === "shipment" ? "shipment" : "extraShipments");
      await o.save();
      out.set++;
    } catch {
      out.failed++;
    }
  }
  return { ...out, noRateCard: [...out.noRateCard] };
}

// After a bill: bring the AWBs' delivery status up to date (RTO legs on the bill mark RTO; the rest are tracked
// with the courier where OrdexaGo has an account for it). Runs in the background.
async function refreshStatuses(org, orderIds) {
  const { trackOrder, pushManualStatus } = require("./ship");
  const { CARRIERS } = require("../couriers");
  const accounts = await CourierAccount.find({ organization: org });
  let changed = 0;
  for (const id of orderIds) {
    try {
      const o = await ShopifyOrder.findOne({ _id: id, organization: org });
      if (!o || ["delivered", "rto", "returned", "cancelled"].includes(o.status)) continue;
      const before = o.status;
      const rtoBilled = boxes(o).some(({ sh }) => (sh.bill?.lines || []).some((l) => l.kind === "rto" && !l.dup));
      if (o.shipment?.account) await trackOrder(o);
      else {
        const c = String(o.shipment?.courierName || "").toLowerCase();
        const acc = accounts.find((a) => a.carrier !== "custom" && c && (c.includes(a.carrier) || a.name.toLowerCase().includes(c)));
        if (acc && CARRIERS[acc.carrier]?.track) {
          const t = await CARRIERS[acc.carrier].track(acc, o.shipment);
          o.shipment.trackStatus = t.status;
          o.shipment.trackedAt = new Date();
          if (t.events?.length) o.shipment.events = t.events.filter((e) => e.at).slice(0, 50);
          if (t.status === "delivered" && ["shipped", "ready_to_ship"].includes(o.status)) {
            o.status = "delivered";
            o.deliveredAt = o.deliveredAt || new Date();
          } else if (t.status === "rto" && ["shipped", "ready_to_ship"].includes(o.status)) o.status = "rto";
          if (o.status !== before) o.statusChangedAt = new Date();
          o.markModified("shipment");
          await o.save();
        }
      }
      if (rtoBilled && ["shipped", "ready_to_ship"].includes(o.status)) {
        o.status = "rto";
        o.statusChangedAt = new Date();
        await o.save();
      }
      if (o.status !== before) {
        changed++;
        if (["rto", "delivered"].includes(o.status)) await pushManualStatus(o, o.status).catch(() => {});
      }
    } catch (e) {
      console.warn(`[courier bill] status of order ${id}: ${e.message}`);
    }
  }
  if (orderIds.length) console.log(`[courier bill] statuses checked for ${orderIds.length} order(s), ${changed} updated`);
  return changed;
}

function toExcel(rep) {
  const head = ["Order", "Booked", "Status", "Courier account", "Courier", "AWB", "Box", "Package", "Weight (kg)", "Size (cm)", "Charge at booking", "Charge source", "Expected (RTO ×2)", "Billed", "Difference", "Bill no(s)", "Flags"];
  const body = rep.rows.map((r) => [
    r.name,
    ymd(r.bookedAt),
    r.status,
    r.account,
    r.courier,
    r.rto ? `${r.awb} R` : r.awb,
    r.box,
    r.packageName,
    r.weight ?? "",
    r.dims,
    r.charge ?? "",
    r.chargeSource,
    r.expected ?? "",
    r.billed ?? "",
    r.diff ?? "",
    [...new Set(r.bills.map((b) => b.billNo))].join(", "),
    [r.off && "Difference", r.twice && "Billed twice", r.charge === null && "No booking charge", r.rto && "RTO"].filter(Boolean).join(", "),
  ]);
  const ws = XLSX.utils.aoa_to_sheet([[`Courier charges — booked ${rep.from} to ${rep.to}`], [], head, ...body]);
  ws["!cols"] = [12, 11, 12, 18, 18, 18, 6, 14, 10, 14, 12, 10, 14, 10, 10, 18, 26].map((wch) => ({ wch }));
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Courier charges");
  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = { _itemsWeight: itemsWeight, clearItemCache, setPackage, _fromPdfTable: fromPdfTable, acceptDifference, estimateCharges, refreshStatuses, report, setCharge, importBill, removeBill, importCharges, toExcel, _fromTable: fromTable, _sheetRows: sheetRows, _fromPdfLines: fromPdfLines };
