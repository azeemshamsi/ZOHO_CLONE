/**
 * The buyer's public order-tracking page: https://ordexago.com/t/<code>.
 *
 * WhatsApp order-update templates link here (button URL https://ordexago.com/t/{{1}}, variable "Tracking page
 * code"). The code is random (12 characters) and made the first time an update needs it, so the link can't be
 * guessed from an order number. The page shows only what a parcel tracker needs — first name, order number, items,
 * status, courier, AWB and the courier's scans — never the address, phone, email or prices beyond a COD amount due.
 */
const crypto = require("crypto");
const ShopifyOrder = require("../../models/ShopifyOrder");

const newCode = () => crypto.randomBytes(9).toString("base64url"); // 12 characters
const CODE_RE = /^[A-Za-z0-9_-]{12}$/;

// The order's code, made (and saved) if it has none yet.
async function codeOf(o) {
  if (o.trackCode) return o.trackCode;
  const code = newCode();
  await ShopifyOrder.updateOne({ _id: o._id }, { $set: { trackCode: code } });
  o.trackCode = code;
  return code;
}

const base = () => (process.env.PUBLIC_URL || process.env.APP_URL || "https://ordexago.com").replace(/\/+$/, "");
const linkOf = (code) => `${base()}/t/${code}`;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const when = (d, time = true) =>
  d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", ...(time ? { hour: "numeric", minute: "2-digit" } : {}) }) : "";
const inr = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const safeUrl = (u) => (/^https?:\/\//i.test(String(u || "")) ? String(u) : "");

const STEPS = ["Order placed", "Packed", "Shipped", "Out for delivery", "Delivered"];

// Where the order is: { step (0–4) | null, note, tone }.
function stageOf(o) {
  const st = o.status;
  const track = String(o.shipment?.trackStatus || "").toLowerCase();
  if (st === "cancelled") return { step: null, title: "Order cancelled", note: "This order was cancelled.", tone: "red" };
  if (st === "rto") return { step: null, title: "Returning to us", note: "The courier couldn't deliver this order and is bringing it back to us. Message us if you'd still like it.", tone: "amber" };
  if (st === "return_created") return { step: null, title: "Return in progress", note: "Your return has been opened. We'll keep you posted.", tone: "amber" };
  if (st === "returned") return { step: null, title: "Returned", note: "This order has come back to us.", tone: "grey" };
  if (st === "delivered") return { step: 4, title: "Delivered", note: o.deliveredAt ? `Delivered on ${when(o.deliveredAt, false)}.` : "Your order has been delivered.", tone: "green" };
  if (st === "shipped") {
    if (track === "out_for_delivery") return { step: 3, title: "Out for delivery", note: "Your order will reach you today.", tone: "blue" };
    return { step: 2, title: "On the way", note: "Your order has left us and is with the courier.", tone: "blue" };
  }
  if (st === "packed" || st === "ready_to_ship") return { step: 1, title: "Packed", note: "Your order is packed and will be handed to the courier soon.", tone: "blue" };
  return { step: 0, title: "Order placed", note: "We've received your order and are getting it ready.", tone: "blue" };
}

// Shipments to show: the main one and any extra boxes.
function shipmentsOf(o) {
  const list = [];
  const sh = o.shipment || {};
  if (sh.awb) list.push(sh);
  for (const x of o.extraShipments || []) if (x?.awb) list.push(x);
  return list.map((s, i) => ({
    box: list.length > 1 ? `Box ${s.box || i + 1} of ${s.of || list.length}` : "",
    courier: s.courierName || s.carrier || "Courier",
    awb: s.awb,
    url: safeUrl(s.trackingUrl),
    events: [...(s.events || [])].filter((e) => e?.at || e?.status).sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0)).slice(0, 25),
  }));
}

async function brandOf(o) {
  const ShopifyStore = require("../../models/ShopifyStore");
  const Organization = require("../../models/Organization");
  const store = await ShopifyStore.findOne({ organization: o.organization }, { shopName: 1, sharedWith: 1 }).lean();
  const org = await Organization.findById(o.organization, { name: 1 }).lean();
  let phone = "";
  try {
    const { integrationOf, canWhatsApp } = require("./integration");
    for (const id of [o.organization, ...(store?.sharedWith || [])]) {
      const i = await integrationOf(id);
      if (canWhatsApp(i) && i.meta?.displayPhone) {
        phone = String(i.meta.displayPhone).replace(/\D/g, "");
        break;
      }
    }
  } catch {
    /* no WhatsApp link then */
  }
  return { name: store?.shopName || org?.name || "", phone };
}

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${esc(title)}</title><style>
*{box-sizing:border-box}body{font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;background:#f4f5f7;margin:0;padding:20px 12px 40px;color:#1f2328;line-height:1.45}
.w{max-width:560px;margin:auto}.brand{font-weight:700;font-size:18px;margin:0 0 14px;text-align:center}.c{background:#fff;border-radius:14px;padding:18px;margin-bottom:12px;box-shadow:0 1px 3px #0000000f}
h1{font-size:22px;margin:0 0 4px}.muted{color:#656d76;font-size:14px}.tag{display:inline-block;border-radius:99px;padding:3px 10px;font-size:13px;font-weight:600}
.blue{background:#ddf4ff;color:#0969da}.green{background:#dafbe1;color:#1a7f37}.red{background:#ffebe9;color:#cf222e}.amber{background:#fff8c5;color:#9a6700}.grey{background:#eaeef2;color:#57606a}
.steps{display:flex;margin:18px 0 6px}.s{flex:1;text-align:center;font-size:11.5px;color:#8c959f;position:relative}.s:before{content:"";display:block;width:14px;height:14px;border-radius:50%;background:#d0d7de;margin:0 auto 6px;position:relative;z-index:1}
.s:after{content:"";position:absolute;top:6px;left:-50%;width:100%;height:2px;background:#d0d7de}.s:first-child:after{display:none}.s.on{color:#1f2328;font-weight:600}.s.on:before,.s.on:after{background:#1a7f37}
h2{font-size:15px;margin:0 0 10px}.it{display:flex;gap:12px;align-items:center;padding:8px 0;border-top:1px solid #eaeef2}.it:first-of-type{border-top:0}.it img{width:52px;height:52px;object-fit:cover;border-radius:8px;background:#eaeef2;flex:none}
.row{display:flex;justify-content:space-between;gap:10px;font-size:14px;padding:3px 0}.btn{display:block;text-align:center;background:#1f6feb;color:#fff;text-decoration:none;border-radius:10px;padding:11px;font-weight:600;margin-top:12px}
.btn.wa{background:#1a7f37}.ev{border-left:2px solid #d0d7de;margin-left:6px;padding:0 0 12px 14px;position:relative;font-size:14px}.ev:before{content:"";position:absolute;left:-6px;top:4px;width:10px;height:10px;border-radius:50%;background:#d0d7de}.ev:first-child:before{background:#1a7f37}
.foot{text-align:center;font-size:12px;color:#8c959f;margin-top:16px}</style></head><body><div class="w">${body}</div></body></html>`;

async function render(code) {
  if (!CODE_RE.test(String(code || ""))) return { status: 404, html: page("Order not found", `<div class="c"><h1>Link not valid</h1><p class="muted">This tracking link is broken or incomplete. Please use the link from your latest message.</p></div>`) };
  const o = await ShopifyOrder.findOne({ trackCode: code }, { name: 1, orderNumber: 1, orderDate: 1, organization: 1, status: 1, customer: 1, shippingAddress: 1, lines: 1, paymentMode: 1, codAmount: 1, shipment: 1, extraShipments: 1, deliveredAt: 1 }).lean();
  if (!o) return { status: 404, html: page("Order not found", `<div class="c"><h1>Order not found</h1><p class="muted">We couldn't find this order. Please use the link from your latest message.</p></div>`) };
  const brand = await brandOf(o);
  const stage = stageOf(o);
  const first = String(o.customer?.name || o.shippingAddress?.name || "").trim().split(/\s+/)[0] || "";
  const ships = shipmentsOf(o);
  const steps =
    stage.step == null ? "" : `<div class="steps">${STEPS.map((t, i) => `<div class="s${i <= stage.step ? " on" : ""}">${esc(t)}</div>`).join("")}</div>`;
  const codDue = o.paymentMode === "cod" && !["delivered", "cancelled", "returned", "rto"].includes(o.status) && Number(o.codAmount) > 0;
  const lines = (o.lines || []).filter((l) => Number(l.quantity) > 0);
  let html = `<p class="brand">${esc(brand.name)}</p>
<div class="c"><span class="tag ${stage.tone}">${esc(stage.title)}</span><h1 style="margin-top:10px">${first ? `Hi ${esc(first)}, ` : ""}order ${esc(o.name || o.orderNumber)}</h1>
<p class="muted" style="margin:0">${esc(stage.note)}</p>${steps}
<div class="row muted"><span>Placed on</span><span>${esc(when(o.orderDate, false))}</span></div>
${codDue ? `<div class="row"><span>Pay on delivery</span><b>${esc(inr(o.codAmount))}</b></div>` : ""}</div>`;
  if (lines.length)
    html += `<div class="c"><h2>Items</h2>${lines
      .map((l) => `<div class="it">${safeUrl(l.image) ? `<img src="${esc(l.image)}" alt="" loading="lazy">` : `<img alt="">`}<div><div>${esc(l.title)}</div><div class="muted">${l.variantTitle && l.variantTitle !== "Default Title" ? `${esc(l.variantTitle)} · ` : ""}Qty ${esc(l.quantity)}</div></div></div>`)
      .join("")}</div>`;
  for (const s of ships) {
    html += `<div class="c"><h2>Shipment${s.box ? ` — ${esc(s.box)}` : ""}</h2><div class="row"><span class="muted">Courier</span><span>${esc(s.courier)}</span></div><div class="row"><span class="muted">AWB</span><span>${esc(s.awb)}</span></div>`;
    if (s.events.length) html += `<div style="margin-top:14px">${s.events.map((e) => `<div class="ev"><div>${esc(e.status || "Update")}</div><div class="muted">${esc([when(e.at), e.location].filter(Boolean).join(" · "))}</div></div>`).join("")}</div>`;
    if (s.url) html += `<a class="btn" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">Track on ${esc(s.courier)}'s website</a>`;
    html += `</div>`;
  }
  if (!ships.length && stage.step != null && stage.step < 2) html += `<div class="c muted">Courier and tracking details will appear here once your order ships.</div>`;
  if (brand.phone) html += `<a class="btn wa" href="https://wa.me/${esc(brand.phone)}?text=${encodeURIComponent(`Hi, about my order ${o.name || o.orderNumber}`)}" target="_blank" rel="noopener noreferrer">Message us on WhatsApp</a>`;
  html += `<p class="foot">Updated ${esc(when(new Date()))}</p>`;
  return { status: 200, html: page(`Order ${o.name || ""} — ${brand.name || "Tracking"}`, html) };
}

module.exports = { codeOf, linkOf, render, stageOf, shipmentsOf, CODE_RE };
