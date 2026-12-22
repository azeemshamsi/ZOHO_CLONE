/**
 * Flipkart's label PDF is an A4 page: the shipping label at the top centre and the tax invoice below it. For printing on
 * 4x6 label printers, only the label is cut out and scaled onto a 4x6 inch page (one page per shipment page).
 * A page that is already label-sized is passed through as it is.
 */
const { PDFDocument } = require("pdf-lib");

// The label's area on Flipkart's A4 page, in points from the top-left (measured on Flipkart's Dec 2026 layout).
const BOX = { left: 185, right: 410, top: 26, bottom: 384 };
const W = 288; // 4 in
const H = 432; // 6 in

async function labelOnly(buf) {
  const src = await PDFDocument.load(buf);
  const out = await PDFDocument.create();
  for (const p of src.getPages()) {
    const { width, height } = p.getSize();
    if (width < 500 || height < 700) {
      // already a label page: scale it to 4x6 as it is
      const e = await out.embedPage(p);
      const s = Math.min(W / width, H / height);
      out.addPage([W, H]).drawPage(e, { x: (W - width * s) / 2, y: (H - height * s) / 2, width: width * s, height: height * s });
      continue;
    }
    const box = { left: BOX.left, right: BOX.right, top: height - BOX.top, bottom: height - BOX.bottom };
    const e = await out.embedPage(p, box);
    const bw = box.right - box.left;
    const bh = box.top - box.bottom;
    const s = Math.min((W - 8) / bw, (H - 8) / bh);
    out.addPage([W, H]).drawPage(e, { x: (W - bw * s) / 2, y: (H - bh * s) / 2, width: bw * s, height: bh * s });
  }
  return Buffer.from(await out.save());
}

module.exports = { labelOnly };
