/**
 * "Connect with Amazon": Amazon's website authorisation (OAuth) for an app registered in the Solution Provider
 * Portal. The seller's own Seller Central account authorises the app; Amazon sends back a one-time code, which is
 * swapped for the refresh token here — nobody copies keys.
 *
 *   start(acc)     admin clicks the button: a one-time state (only its hash is stored, 15 minutes), and the consent
 *                  page address on Seller Central (version=beta while the app is a draft).
 *   loginUri       Amazon first sends the browser to the app's "OAuth Login URI" with amazon_callback_uri and
 *                  amazon_state; we send it straight back with our redirect URI and state.
 *   callback       Amazon sends the browser to the "OAuth Redirect URI" with state, selling_partner_id and
 *                  spapi_oauth_code: the state is checked, the code swapped for the refresh token (stored encrypted).
 */
const crypto = require("crypto");
const env = require("../../config/env");

const SELLER_CENTRAL = () => process.env.AMAZON_SELLER_CENTRAL || "https://sellercentral.amazon.in";
const LWA_URL = () => process.env.AMAZON_LWA_URL || "https://api.amazon.com/auth/o2/token";
const base = () => String(env.APP_URL || "").replace(/\/$/, "");
const loginUri = () => `${base()}/api/public/amazon/login`;
const redirectUri = () => `${base()}/api/public/amazon/callback`;
const hash = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");
const STATE_MS = 15 * 60000;

function start(acc, { by = "", draft = true } = {}) {
  if (!acc.appId) throw Object.assign(new Error("Enter the app's ID first (amzn1.sp.solution… — on the Solution Provider Portal's app list)"), { status: 400 });
  if (!acc.clientId || !acc.clientSecret) throw Object.assign(new Error("Enter the LWA client ID and client secret first"), { status: 400 });
  const state = crypto.randomBytes(24).toString("hex");
  acc.oauth = { stateHash: hash(state), at: new Date(), by };
  const q = new URLSearchParams({ application_id: acc.appId.trim(), state, ...(draft ? { version: "beta" } : {}) });
  return { state, url: `${SELLER_CENTRAL()}/apps/authorize/consent?${q}` };
}

// The login step: back to Amazon with our redirect URI and the state (from the query, or the cookie set by start).
function loginRedirect(query, cookieState) {
  const cb = String(query.amazon_callback_uri || "");
  // only ever back to an Amazon page
  if (!/^https:\/\/([a-z0-9-]+\.)*amazon\.(in|com|co\.uk|de|ae|sa|sg|com\.au|co\.jp)\//i.test(cb)) throw Object.assign(new Error("Not an Amazon address"), { status: 400 });
  const q = new URLSearchParams({ redirect_uri: redirectUri(), amazon_state: String(query.amazon_state || ""), state: String(query.state || cookieState || ""), version: "beta" });
  return `${cb}${cb.includes("?") ? "&" : "?"}${q}`;
}

// The account whose pending state this is (still within 15 minutes).
async function accountForState(AmazonAccount, state) {
  if (!state || state.length < 20) return null;
  const acc = await AmazonAccount.findOne({ "oauth.stateHash": hash(state) });
  if (!acc || !acc.oauth?.at || Date.now() - new Date(acc.oauth.at).getTime() > STATE_MS) return null;
  return acc;
}

// One-time code → refresh token (LWA).
async function swap(acc, code) {
  const r = await fetch(LWA_URL(), {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: String(code), client_id: acc.clientId.trim(), client_secret: acc.clientSecret.trim(), redirect_uri: redirectUri() }).toString(),
  });
  let body = {};
  try {
    body = await r.json();
  } catch {}
  if (r.status !== 200 || !body.refresh_token) throw new Error(`Amazon didn't give a refresh token (${body.error_description || body.error || `HTTP ${r.status}`})`);
  return body;
}

module.exports = { start, loginRedirect, accountForState, swap, loginUri, redirectUri, hash, STATE_MS };
