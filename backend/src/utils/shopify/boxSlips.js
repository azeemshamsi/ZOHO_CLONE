/**
 * Box slips for an order shipped in several boxes: one page per box (A5), a delivery challan that goes with that box.
 * It names the one invoice the goods are billed on (or the order, before invoicing), the box (Box 2 of 3), its AWB,
 * what is in it (whole units, or "part 2 of 3" of a unit packed in several boxes) and the box's share of the value —
 * the value couriers ask to be declared per box. Shares add up to the order total (the last box takes the paise).
 */
const P = require("../pdf");

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function boxesOf(order) {
  const SH = require("./ship");
  const views = SH.boxViews(order) || [];
  return views.map((v, i) => ({ view: v, index: i + 1, of: views.length }));
}

async function boxSlipsPdf(orders, orgOf) {
  const Invoice = require("../../models/Invoice");
  const doc = P.setup("A5");
  let first = true;
  for (const order of orders) {
    const boxes = boxesOf(order);
    if (boxes.length < 2) continue;
    const org = await orgOf(order);
    const inv = order.invoice ? await Invoice.findById(order.invoice, { invoiceNumber: 1, date: 1, total: 1 }).lean() : null;
    const unit = (lineId) => {
      const l = (order.lines || []).find((x) => String(x.lineId) === String(lineId));
      return l?.quantity ? (Number(l.total) || 0) / l.quantity : 0;
    };
    // each box's value from its contents; scaled so the boxes add up to the order (or invoice) total
    const raw = boxes.map((b) => (b.view.shipment?.lines || b.view.lines || []).reduce((t, l) => t + (unit(l.lineId) * l.quantity) / (l.of || 1), 0));
    const total = r2(inv?.total ?? order.total ?? raw.reduce((t, v) => t + v, 0));
    const sum = raw.reduce((t, v) => t + v, 0) || 1;
    let left = total;
    const values = raw.map((v, i) => {
      if (i === raw.length - 1) return r2(left);
      const x = r2((total * v) / sum);
      left -= x;
      return x;
    });
    for (const b of boxes) {
      if (!first) doc.addPage({ size: "A5", margin: 22 });
      first = false;
      const sh = b.view.shipment || {};
      P.header(doc, org, "DELIVERY CHALLAN", `${order.name} · Box ${b.index} of ${b.of}`);
      const L = doc.page.margins.left;
      const W = doc.page.width - 2 * L;
      const a = order.shippingAddress || {};
      const top = doc.y;
      doc.font("b").fontSize(8).fillColor("#6b7280").text("DELIVER TO", L, top);
      doc.font("b").fontSize(10).fillColor("#111827").text(a.name || order.customer?.name || "", L, doc.y + 1, { width: W * 0.55 });
      doc.font("r").fontSize(8.5);
      const state = /^\d{1,2}$/.test(String(a.state || "").trim()) ? P.stateName(String(a.state).trim().padStart(2, "0")) : a.state;
      for (const x of [a.address1, a.address2, [a.city, state, a.zip].filter(Boolean).join(", "), a.phone || order.customer?.phone].filter(Boolean)) doc.text(x, L, doc.y, { width: W * 0.55 });
      const leftEnd = doc.y;
      const facts = [
        ["Invoice", inv ? `${inv.invoiceNumber} · ${P.fmtDate(inv.date)}` : "To be issued"],
        ["Order", order.name],
        ["Box", `${b.index} of ${b.of}`],
        ["AWB", sh.awb ? `${sh.awb}${sh.courierName ? ` (${sh.courierName})` : ""}` : "—"],
      ];
      let y = top;
      for (const [k, v] of facts) {
        doc.font("r").fontSize(8).fillColor("#6b7280").text(k, L + W * 0.58, y, { width: W * 0.14 });
        doc.font("b").fontSize(8.5).fillColor("#111827").text(v, L + W * 0.72, y, { width: W * 0.28 });
        y = doc.y + 2;
      }
      doc.y = Math.max(leftEnd, y) + 10;
      // contents
      const rows = (sh.lines || b.view.lines || []).map((l) => [`${l.title}${l.sku ? `  ·  ${l.sku}` : ""}`, l.of ? `part ${l.part} of ${l.of}` : String(l.quantity)]);
      doc.rect(L, doc.y, W, 16).fill("#f3f4f6");
      doc.fillColor("#111827").font("b").fontSize(8.5).text("Contents of this box", L + 6, doc.y + 4, { width: W * 0.7 });
      doc.text("Qty", L + W * 0.75, doc.y - 10, { width: W * 0.25 - 6, align: "right" });
      doc.y += 6;
      doc.font("r").fontSize(8.5);
      for (const [t, q] of rows) {
        const ry = doc.y;
        doc.text(t, L + 6, ry, { width: W * 0.7 });
        const end = doc.y;
        doc.text(q, L + W * 0.75, ry, { width: W * 0.25 - 6, align: "right" });
        doc.y = end + 4;
      }
      doc.moveTo(L, doc.y).lineTo(L + W, doc.y).strokeColor("#e5e7eb").stroke();
      doc.y += 8;
      // Cash to collect, highlighted for the delivery person
      const cod = Number(sh.codAmount) || 0;
      const by = doc.y;
      doc.rect(L, by, W, 30).fill(cod > 0 ? "#fde047" : "#dcfce7");
      doc.fillColor("#111827").font("b").fontSize(15).text(cod > 0 ? `COD TO COLLECT: ${P.money(cod)}` : "PREPAID — NOTHING TO COLLECT", L, by + 8, { width: W, align: "center" });
      doc.y = by + 40;
      doc.font("b").fontSize(10).text(`Value of this box: ${P.money(values[b.index - 1])}`, L, doc.y, { width: W });
      doc.font("r").fontSize(8.5).fillColor("#6b7280").text(`${inv ? `Invoice ${inv.invoiceNumber}` : `Order ${order.name}`} total ${P.money(total)} (GST included) — goods sent in ${b.of} boxes; this challan goes with box ${b.index}.`, L, doc.y + 2, { width: W });
      doc.fillColor("#111827");
      doc.y += 26;
      doc.font("r").fontSize(8.5).text(`For ${org.name}`, L, doc.y, { width: W, align: "right" });
      doc.y += 24;
      doc.text("Authorised signatory", L, doc.y, { width: W, align: "right" });
    }
  }
  if (first) throw new Error("None of these orders is shipped in several boxes");
  return P.toBuffer(doc);
}

module.exports = { boxSlipsPdf };
