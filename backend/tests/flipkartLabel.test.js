const test = require("node:test");
const assert = require("node:assert");
const { PDFDocument } = require("pdf-lib");
const { labelOnly } = require("../src/utils/flipkart/labelCrop");

test("Flipkart label: the A4 label + invoice page becomes a 4x6 label page", async () => {
  // an A4 page like Flipkart's (no real customer data in the repo)
  const a4 = await PDFDocument.create();
  a4.addPage([595, 842]).drawText("REG  E-Kart Logistics", { x: 192, y: 800, size: 9 });
  const out = await labelOnly(Buffer.from(await a4.save()));
  const d = await PDFDocument.load(out);
  assert.equal(d.getPageCount(), 1);
  const { width, height } = d.getPage(0).getSize();
  assert.deepEqual([Math.round(width), Math.round(height)], [288, 432]);
});
