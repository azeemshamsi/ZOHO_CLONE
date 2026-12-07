/**
 * Public (no login) — Amazon sends the seller's browser here during "Connect with Amazon" (utils/amazon/oauth.js).
 * Nothing secret is ever shown or logged: the state is checked against its stored hash, the code is swapped for
 * the refresh token on the server, and the browser goes back to Store → Amazon with only "connected" or the reason.
 */
const router = require("express").Router();
const AmazonAccount = require("../models/AmazonAccount");
const O = require("../utils/amazon/oauth");
const env = require("../config/env");

const cookieState = (req) => (String(req.headers.cookie || "").match(/(?:^|;\s*)ox_amz_state=([a-f0-9]{20,})/) || [])[1] || "";
const back = (res, q) => res.redirect(302, `${String(env.APP_URL || "").replace(/\/$/, "")}/amazon-settings?${new URLSearchParams(q)}`);

router.get("/login", (req, res) => {
  try {
    res.redirect(302, O.loginRedirect(req.query, cookieState(req)));
  } catch (e) {
    back(res, { amazon: "error", why: e.message });
  }
});

router.get("/callback", async (req, res) => {
  const { state, spapi_oauth_code: code, selling_partner_id: sellerId, error_description, error } = req.query;
  res.setHeader("Set-Cookie", "ox_amz_state=; Path=/api/public/amazon; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  if (error || !code) return back(res, { amazon: "error", why: String(error_description || error || "Amazon didn't send a code").slice(0, 200) });
  const acc = await O.accountForState(AmazonAccount, String(state || cookieState(req)));
  if (!acc) return back(res, { amazon: "error", why: "This sign-in link has expired or was already used — click Connect with Amazon again" });
  try {
    const t = await O.swap(acc, code);
    acc.refreshToken = t.refresh_token;
    acc.accessToken = "";
    acc.tokenExpires = undefined;
    acc.oauth = { connectedAt: new Date(), by: acc.oauth?.by || "", sellingPartnerId: String(sellerId || "").slice(0, 40) };
    if (!acc.sellerId && sellerId) acc.sellerId = String(sellerId).slice(0, 40);
    // check it: a token, then a one-order search
    const { tokenFor, call } = require("../utils/amazon/client");
    const AO = require("../utils/amazon/orders");
    let checked = "";
    try {
      await tokenFor(acc);
      await call(acc, "GET", AO.SEARCH, { query: { marketplaceIds: acc.marketplaceId, createdAfter: new Date(Date.now() - 86400000).toISOString(), maxResultsPerPage: 1 } });
      const first = !acc.connected;
      acc.connected = true;
      if (!acc.syncFrom) acc.syncFrom = new Date(Date.now() - 7 * 86400000);
      if (!acc.invoiceFrom) acc.invoiceFrom = new Date();
      await acc.save();
      if (first) AO.syncAccount(acc).catch((e) => console.error("Amazon sync failed:", e.message));
    } catch (e) {
      checked = e.message;
      acc.connected = false;
      await acc.save();
    }
    require("../utils/audit")
      .log({ user: null, ip: req.ip, headers: req.headers, method: "GET", originalUrl: "/api/public/amazon/callback" }, "amazon_oauth_connected", { organization: acc.organization, target: acc.name, meta: { sellingPartnerId: acc.oauth.sellingPartnerId, ok: !checked } })
      .catch?.(() => {});
    return back(res, checked ? { amazon: "error", why: `Authorised, but ${checked.slice(0, 180)}` } : { amazon: "connected" });
  } catch (e) {
    return back(res, { amazon: "error", why: e.message.slice(0, 200) });
  }
});

module.exports = router;
