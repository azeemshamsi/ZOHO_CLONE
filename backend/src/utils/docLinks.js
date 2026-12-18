/**
 * Signed, expiring public links to one sales document's PDF (e.g. the invoice copy Shiprocket Cargo must
 * download when booking). Only the holder of the link can fetch it; it names one document of one company and
 * stops working after `days`. GET /api/public/doc/<token>.pdf
 */
const crypto = require("crypto");
const env = require("../config/env");

const KINDS = new Set(["invoice"]);
const key = () => crypto.createHmac("sha256", env.JWT_SECRET).update("ox-doc-links").digest();
const base = () => (process.env.PUBLIC_URL || process.env.APP_URL || "https://ordexago.com").replace(/\/$/, "");

function sign(org, kind, id, days = 30) {
  if (!KINDS.has(kind)) throw new Error("No public link for this document type");
  const body = Buffer.from(JSON.stringify({ o: String(org), k: kind, i: String(id), e: Math.floor(Date.now() / 1000) + days * 86400 })).toString("base64url");
  const sig = crypto.createHmac("sha256", key()).update(body).digest("base64url").slice(0, 32);
  return `${body}.${sig}`;
}
function verify(token) {
  const [body, sig] = String(token || "").replace(/\.pdf$/, "").split(".");
  if (!body || !sig) return null;
  const want = crypto.createHmac("sha256", key()).update(body).digest("base64url").slice(0, 32);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  let p;
  try {
    p = JSON.parse(Buffer.from(body, "base64url").toString());
  } catch {
    return null;
  }
  if (!KINDS.has(p.k) || !(p.e > Date.now() / 1000)) return null;
  return p;
}
const urlFor = (org, kind, id, days) => `${base()}/api/public/doc/${sign(org, kind, id, days)}.pdf`;

async function serve(req, res) {
  const p = verify(req.params.token);
  if (!p) return res.status(404).send("This link has expired or isn't valid");
  try {
    const org = await require("../models/Organization").findById(p.o);
    if (!org) return res.status(404).send("Not found");
    const D = require("./documents");
    const { cfg, d } = await D.load(org, p.k, p.i);
    if (d.status === "draft" || d.status === "void" || d.status === "cancelled") return res.status(404).send("Not found");
    const pdf = await D.pdfFor(org, p.k, d);
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `inline; filename="${D.fileName(cfg, d)}"`, "Cache-Control": "private, max-age=300", "X-Robots-Tag": "noindex" });
    res.send(pdf);
  } catch (e) {
    res.status(e.status || 404).send(e.status ? e.message : "Not found");
  }
}

module.exports = { sign, verify, urlFor, serve };
