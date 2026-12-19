/**
 * M6 — opens and clicks of designed marketing emails (public, no login):
 *   GET /api/public/m/o/<token>.gif  → 1×1 image; the message's first open time and open count
 *   GET /api/public/m/c/<token>?u=…  → the click is counted, then a redirect — only to an address that was in
 *                                      that email (its hash was stored when it was sent), so the link can't be
 *                                      used to send people elsewhere.
 */
const crypto = require("crypto");
const D = require("./emailDesign");
const hash = (u) => crypto.createHash("sha1").update(String(u)).digest("base64url").slice(0, 16);
const GIF = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

function modelOf(kind) {
  return kind === "c" ? require("../../models/CampaignRecipient") : require("../../models/JourneySend");
}

async function open(req, res) {
  res.set({ "Content-Type": "image/gif", "Cache-Control": "no-store, max-age=0" });
  res.send(GIF);
  const p = D.readToken(req.params.token);
  if (!p || !/^[a-f0-9]{24}$/i.test(p.i)) return;
  const M = modelOf(p.k);
  const doc = await M.findById(p.i, { openedAt: 1, campaign: 1 }).lean().catch(() => null);
  if (!doc) return;
  await M.updateOne({ _id: p.i }, { $inc: { opens: 1 }, ...(doc.openedAt ? {} : { $set: { openedAt: new Date() } }) }).catch(() => {});
  if (p.k === "c" && !doc.openedAt) await require("./campaigns").bumpTotals(doc.campaign).catch(() => {});
}

async function click(req, res) {
  const p = D.readToken(req.params.token);
  const u = String(req.query.u || "");
  if (!p || !/^[a-f0-9]{24}$/i.test(p.i) || !D.safeUrl(u)) return res.status(404).send("This link isn't valid");
  const M = modelOf(p.k);
  const doc = await M.findById(p.i, { links: 1, clickedAt: 1, openedAt: 1, campaign: 1 }).lean().catch(() => null);
  if (!doc || !(doc.links || []).includes(hash(u))) return res.status(404).send("This link isn't valid");
  await M.updateOne({ _id: p.i }, { $inc: { clicks: 1 }, $set: { ...(doc.clickedAt ? {} : { clickedAt: new Date() }), ...(doc.openedAt ? {} : { openedAt: new Date() }) } }).catch(() => {});
  if (p.k === "c" && !doc.clickedAt) await require("./campaigns").bumpTotals(doc.campaign).catch(() => {});
  res.redirect(302, u);
}

/**
 * Render a designed email for one message: html + text + the link hashes to store with the message.
 * ctx: { org (doc), vars, data, unsubscribe, track: { kind: "c" | "j", id } }
 */
function build(t, ctx) {
  const html = D.render(t, ctx);
  const text = D.text(t, ctx);
  const hrefs = [...D.links(t, ctx.vars, ctx.data)].filter((u) => u !== ctx.unsubscribe);
  return { html, text, subject: D.fill(t.subject, { store_name: ctx.org?.name || "", ...ctx.vars }), links: hrefs.map(hash) };
}

module.exports = { open, click, build, hash, GIF };
