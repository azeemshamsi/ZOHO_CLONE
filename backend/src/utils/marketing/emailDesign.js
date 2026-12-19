/**
 * M6 — marketing email: blocks → email-safe HTML (tables, inline styles, 600 px), merge tags, the data blocks
 * (order, cart, store credit, tracking, product), starters, and open / click tracking with signed links.
 *   merge tags: {{first_name}} {{name}} {{order_no}} {{amount}} {{store_name}} {{track_url}} {{credit}} … (vars)
 *   tracking: every link goes through /api/public/m/c/<token> (the click is recorded, then a redirect to the real
 *   address — only to addresses that were in the email), a 1×1 image /api/public/m/o/<token>.gif records opens.
 *   The token names the message (broadcast recipient or journey send), signed; nothing about the person is in it.
 */
const crypto = require("crypto");
const env = require("../../config/env");

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fill = (s, v) => String(s ?? "").replace(/\{\{\s*(\w+)\s*\}\}/g, (_, k) => (v[k] ?? "") + "");
const money = (n) => `₹${Number(n || 0).toLocaleString("en-IN", { maximumFractionDigits: 2 })}`;
const safeUrl = (u) => (/^(https?:\/\/|mailto:|tel:)/i.test(String(u || "").trim()) ? String(u).trim() : "");
const base = () => (process.env.PUBLIC_URL || process.env.APP_URL || "https://ordexago.com").replace(/\/$/, "");

/* ---------- signed tracking tokens ---------- */
const key = () => crypto.createHmac("sha256", env.JWT_SECRET).update("ox-mail-track").digest();
function token(kind, id) {
  const body = Buffer.from(JSON.stringify({ k: kind, i: String(id) })).toString("base64url");
  return `${body}.${crypto.createHmac("sha256", key()).update(body).digest("base64url").slice(0, 22)}`;
}
function readToken(t) {
  const [body, sig] = String(t || "").replace(/\.gif$/, "").split(".");
  if (!body || !sig) return null;
  const want = crypto.createHmac("sha256", key()).update(body).digest("base64url").slice(0, 22);
  if (sig.length !== want.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    return ["c", "j"].includes(p.k) ? p : null;
  } catch {
    return null;
  }
}

/* ---------- blocks ---------- */
const BLOCKS = {
  heading: "Heading",
  text: "Text",
  image: "Image",
  button: "Button",
  divider: "Line",
  spacer: "Space",
  product: "Product",
  order: "Order summary",
  cart: "Cart items",
  credit: "Store credit",
  tracking: "Tracking",
  columns: "Two columns",
};

function td(inner, style = "") {
  return `<tr><td style="padding:8px 24px;${style}">${inner}</td></tr>`;
}
function button(label, url, accent) {
  const u = safeUrl(url);
  if (!u || !label) return "";
  return `<table role="presentation" cellspacing="0" cellpadding="0" style="margin:8px 0"><tr><td style="background:${esc(accent)};border-radius:6px"><a href="${esc(u)}" style="display:inline-block;padding:12px 22px;color:#ffffff;font-weight:bold;text-decoration:none;font-family:Arial,sans-serif;font-size:15px">${esc(label)}</a></td></tr></table>`;
}
const textHtml = (t, v) => esc(fill(t, v)).replace(/\n/g, "<br>").replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

function block(b, v, data, accent) {
  const align = ["left", "center", "right"].includes(b.align) ? b.align : "left";
  switch (b.type) {
    case "heading":
      return td(`<h${b.level === 2 ? 2 : 1} style="margin:0;font-family:Arial,sans-serif;font-size:${b.level === 2 ? 20 : 26}px;line-height:1.3;color:#111;text-align:${align}">${esc(fill(b.text, v))}</h${b.level === 2 ? 2 : 1}>`);
    case "text":
      return td(`<p style="margin:0;font-family:Arial,sans-serif;font-size:15px;line-height:1.6;color:#333;text-align:${align}">${textHtml(b.text, v)}</p>`);
    case "image": {
      const src = safeUrl(fill(b.url, v));
      if (!src) return "";
      const img = `<img src="${esc(src)}" alt="${esc(b.alt || "")}" width="${Math.min(552, Number(b.width) || 552)}" style="display:block;max-width:100%;height:auto;border:0;margin:${align === "center" ? "0 auto" : "0"}">`;
      const link = safeUrl(fill(b.link, v));
      return td(link ? `<a href="${esc(link)}">${img}</a>` : img);
    }
    case "button":
      return td(`<div style="text-align:${align}">${button(fill(b.label, v), fill(b.url, v), b.color || accent)}</div>`);
    case "divider":
      return td(`<hr style="border:0;border-top:1px solid #e3e3e3;margin:4px 0">`);
    case "spacer":
      return `<tr><td style="height:${Math.min(80, Number(b.height) || 16)}px;line-height:0;font-size:0">&nbsp;</td></tr>`;
    case "product": {
      const p = (data.products || {})[String(b.sku || "").toUpperCase()] || {};
      const title = b.title || p.title || b.sku || "";
      const url = safeUrl(b.url || p.url);
      return td(`<table role="presentation" width="100%"><tr>${p.image || b.image ? `<td width="120" valign="top"><img src="${esc(safeUrl(b.image || p.image))}" width="110" style="display:block;border-radius:6px"></td>` : ""}<td valign="top" style="font-family:Arial,sans-serif;padding-left:8px"><div style="font-size:16px;font-weight:bold;color:#111">${esc(title)}</div>${p.price || b.price ? `<div style="font-size:15px;color:#333;margin:4px 0">${money(b.price || p.price)}</div>` : ""}${url ? button(b.label || "Shop now", url, accent) : ""}</td></tr></table>`);
    }
    case "order": {
      const o = data.order;
      if (!o) return td(`<p style="font-family:Arial,sans-serif;color:#999;font-size:13px">[Order summary — shown with the buyer's order]</p>`);
      const rows = (o.lines || []).map((l) => `<tr><td style="padding:4px 0;font-family:Arial,sans-serif;font-size:14px;color:#333">${esc(l.title)}${l.quantity > 1 ? ` × ${l.quantity}` : ""}</td><td align="right" style="font-family:Arial,sans-serif;font-size:14px;color:#333">${money(l.total ?? l.unitPrice * l.quantity)}</td></tr>`).join("");
      return td(`<table role="presentation" width="100%" style="border:1px solid #eee;border-radius:6px;padding:8px"><tr><td colspan="2" style="font-family:Arial,sans-serif;font-weight:bold;font-size:15px;padding-bottom:6px">Order ${esc(o.name)}</td></tr>${rows}<tr><td style="border-top:1px solid #eee;padding-top:6px;font-family:Arial,sans-serif;font-weight:bold">Total</td><td align="right" style="border-top:1px solid #eee;padding-top:6px;font-family:Arial,sans-serif;font-weight:bold">${money(o.total)}</td></tr></table>`);
    }
    case "cart": {
      const items = data.cart?.items || [];
      if (!items.length) return td(`<p style="font-family:Arial,sans-serif;color:#999;font-size:13px">[Cart items — shown with the shopper's cart]</p>`);
      const rows = items.map((i) => `<tr><td style="padding:4px 0;font-family:Arial,sans-serif;font-size:14px">${esc(i.name)}${i.quantity > 1 ? ` × ${i.quantity}` : ""}</td><td align="right" style="font-family:Arial,sans-serif;font-size:14px">${money(i.price)}</td></tr>`).join("");
      return td(`<table role="presentation" width="100%">${rows}</table>${data.cart?.url ? button(b.label || "Back to your cart", data.cart.url, accent) : ""}`);
    }
    case "credit": {
      const amt = data.credit?.amount;
      return td(`<div style="background:#f0f7ff;border-radius:8px;padding:14px;font-family:Arial,sans-serif;text-align:center"><div style="font-size:13px;color:#555">${esc(b.label || "Your store credit")}</div><div style="font-size:26px;font-weight:bold;color:${esc(accent)}">${amt != null ? money(amt) : "[amount]"}</div>${data.credit?.expiresAt ? `<div style="font-size:12px;color:#777">use it by ${esc(new Date(data.credit.expiresAt).toLocaleDateString("en-IN"))}</div>` : ""}</div>`);
    }
    case "tracking":
      return td(`<div style="font-family:Arial,sans-serif;font-size:15px;color:#333">${esc(fill(b.text || "Track your order {{order_no}}", v))}</div>${button(b.label || "Track order", v.track_url || v.track_page || v.tracking_url || "", accent)}`);
    case "columns": {
      const col = (c) => `<td width="50%" valign="top" style="padding:0 6px">${c?.image ? `<img src="${esc(safeUrl(c.image))}" width="260" style="display:block;max-width:100%;border-radius:6px">` : ""}<p style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5;color:#333">${textHtml(c?.text, v)}</p>${button(fill(c?.label, v), fill(c?.url, v), accent)}</td>`;
      return td(`<table role="presentation" width="100%"><tr>${col(b.left)}${col(b.right)}</tr></table>`);
    }
    default:
      return "";
  }
}

/**
 * The whole email. opts: { vars, data: { order, cart, credit, products }, org, unsubscribe, track: { kind, id } }.
 * With `track`, every link becomes a tracked link and an open pixel is added.
 */
function render(t, { vars = {}, data = {}, org = {}, unsubscribe = "", track = null } = {}) {
  const accent = t.style?.accent || "#1f6feb";
  const bg = t.style?.background || "#f4f5f7";
  const v = { store_name: org.name || "", ...vars };
  const addr = org.address || {};
  const address = [org.name, addr.street, addr.city, addr.pincode, addr.country].filter(Boolean).join(", ");
  const body = (t.blocks || []).map((b) => block(b, v, data, accent)).join("");
  const logo = safeUrl(t.style?.logoUrl);
  let html = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(fill(t.subject, v))}</title></head><body style="margin:0;padding:0;background:${esc(bg)}"><div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(fill(t.preheader, v))}</div><table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:${esc(bg)}"><tr><td align="center" style="padding:20px 8px"><table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:10px">${logo ? `<tr><td align="center" style="padding:20px 24px 4px"><img src="${esc(logo)}" alt="${esc(org.name || "")}" height="40" style="display:block;height:40px;border:0"></td></tr>` : ""}<tr><td style="height:12px"></td></tr>${body}<tr><td style="height:12px"></td></tr></table><table role="presentation" width="600" style="max-width:600px;width:100%"><tr><td style="padding:14px 24px;font-family:Arial,sans-serif;font-size:12px;color:#888;text-align:center">${esc(address)}${unsubscribe ? `<br><a href="${esc(unsubscribe)}" style="color:#888">Unsubscribe</a>` : ""}</td></tr></table></td></tr></table></body></html>`;
  if (track) {
    const tk = token(track.kind, track.id);
    html = html.replace(/href="([^"]+)"/g, (m, u) => {
      const real = u.replace(/&amp;/g, "&");
      if (unsubscribe && real === unsubscribe) return m; // the unsubscribe link stays direct
      return `href="${base()}/api/public/m/c/${tk}?u=${encodeURIComponent(real)}"`;
    });
    html = html.replace("</body>", `<img src="${base()}/api/public/m/o/${tk}.gif" width="1" height="1" alt="" style="display:block;border:0"></body>`);
  }
  return html;
}

// Plain-text part (for clients that don't show HTML).
function text(t, { vars = {}, data = {}, unsubscribe = "" } = {}) {
  const v = vars;
  const out = [];
  for (const b of t.blocks || []) {
    if (["heading", "text"].includes(b.type)) out.push(fill(b.text, v));
    if (b.type === "button" && safeUrl(fill(b.url, v))) out.push(`${fill(b.label, v)}: ${fill(b.url, v)}`);
    if (b.type === "tracking" && (v.track_url || v.track_page || v.tracking_url)) out.push(`Track your order: ${v.track_url || v.track_page || v.tracking_url}`);
    if (b.type === "order" && data.order) out.push(`Order ${data.order.name}: ${money(data.order.total)}`);
  }
  if (unsubscribe) out.push(`Unsubscribe: ${unsubscribe}`);
  return out.filter(Boolean).join("\n\n");
}

// Every link a rendered email may send people to (click redirects go only to these).
function links(t, vars = {}, data = {}) {
  const html = render(t, { vars, data });
  return new Set([...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&")));
}

const STARTERS = {
  welcome: { name: "Welcome", subject: "Welcome to {{store_name}}, {{first_name}}!", preheader: "Thanks for your first order", blocks: [{ type: "heading", text: "Welcome, {{first_name}}!" }, { type: "text", text: "Thank you for shopping with {{store_name}}. We hand-finish every piece, and we can't wait for you to see yours." }, { type: "order" }, { type: "button", label: "Browse the collection", url: "https://", align: "center" }] },
  order_confirmation: { name: "Order confirmation", subject: "Your order {{order_no}} is confirmed", preheader: "We're getting it ready", blocks: [{ type: "heading", text: "Thanks for your order!" }, { type: "text", text: "Hi {{first_name}}, we've received order {{order_no}} and we're getting it ready." }, { type: "order" }] },
  shipped: { name: "Shipped", subject: "{{order_no}} is on its way", preheader: "Track your parcel", blocks: [{ type: "heading", text: "It's on its way!" }, { type: "text", text: "Hi {{first_name}}, your order {{order_no}} has left our warehouse." }, { type: "tracking", label: "Track my parcel" }, { type: "order" }] },
  review: { name: "Review request", subject: "How do you like it, {{first_name}}?", preheader: "Tell us in one minute", blocks: [{ type: "heading", text: "How was your order?" }, { type: "text", text: "Hi {{first_name}}, we'd love to hear what you think of order {{order_no}}." }, { type: "button", label: "Write a review", url: "https://", align: "center" }] },
  cart: { name: "Cart reminder", subject: "You left something behind", preheader: "Your cart is saved", blocks: [{ type: "heading", text: "Still thinking it over?" }, { type: "text", text: "Hi {{first_name}}, your cart is saved for you." }, { type: "cart", label: "Back to my cart" }] },
  credit: { name: "Store credit", subject: "You have store credit to spend", preheader: "Use it on your next order", blocks: [{ type: "heading", text: "A little thank-you" }, { type: "credit" }, { type: "text", text: "It's applied at checkout when you sign in with this email." }, { type: "button", label: "Shop now", url: "https://", align: "center" }] },
  winback: { name: "We miss you", subject: "It's been a while, {{first_name}}", preheader: "Something new for you", blocks: [{ type: "heading", text: "We miss you!" }, { type: "text", text: "There's a lot new at {{store_name}} since your last order." }, { type: "columns", left: { text: "New arrivals", label: "See them", url: "https://" }, right: { text: "Best sellers", label: "Shop", url: "https://" } }] },
  newsletter: { name: "Newsletter", subject: "News from {{store_name}}", preheader: "", blocks: [{ type: "image", url: "https://", alt: "" }, { type: "heading", text: "This month at {{store_name}}" }, { type: "text", text: "Write your news here." }, { type: "divider" }, { type: "product", sku: "", label: "Shop now" }] },
};

module.exports = { BLOCKS, STARTERS, render, text, links, token, readToken, esc, fill, safeUrl };
