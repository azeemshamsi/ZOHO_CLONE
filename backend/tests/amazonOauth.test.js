const test = require("node:test");
const assert = require("node:assert");
const O = require("../src/utils/amazon/oauth");

test("Connect with Amazon: consent link with a one-time state (only its hash kept), login step back to Amazon only", async () => {
  const acc = { appId: "amzn1.sp.solution.abc-123", clientId: "cid", clientSecret: "sec" };
  const { state, url } = O.start(acc, { by: "Azeem" });
  const u = new URL(url);
  assert.strictEqual(u.origin, "https://sellercentral.amazon.in");
  assert.strictEqual(u.pathname, "/apps/authorize/consent");
  assert.strictEqual(u.searchParams.get("application_id"), "amzn1.sp.solution.abc-123");
  assert.strictEqual(u.searchParams.get("state"), state);
  assert.strictEqual(u.searchParams.get("version"), "beta");
  assert.strictEqual(acc.oauth.stateHash, O.hash(state));
  assert.ok(!JSON.stringify(acc.oauth).includes(state));
  assert.throws(() => O.start({ clientId: "c", clientSecret: "s" }), /app's ID/);
  // login URI step
  const back = new URL(O.loginRedirect({ amazon_callback_uri: "https://sellercentral.amazon.in/apps/authorize/confirm/amzn1.sp.solution.abc-123", amazon_state: "AS1" }, state));
  assert.strictEqual(back.searchParams.get("amazon_state"), "AS1");
  assert.strictEqual(back.searchParams.get("state"), state);
  assert.strictEqual(back.searchParams.get("redirect_uri"), O.redirectUri());
  assert.throws(() => O.loginRedirect({ amazon_callback_uri: "https://evil.example.com/x" }, state), /Not an Amazon address/);
  // state lookup: by hash, within 15 minutes
  const Model = { findOne: async (q) => (q["oauth.stateHash"] === acc.oauth.stateHash ? acc : null) };
  assert.strictEqual(await O.accountForState(Model, state), acc);
  assert.strictEqual(await O.accountForState(Model, "x".repeat(48)), null);
  acc.oauth.at = new Date(Date.now() - 16 * 60000);
  assert.strictEqual(await O.accountForState(Model, state), null);
});

test("Connect with Amazon: the code is swapped for the refresh token (authorization_code grant)", async () => {
  const real = global.fetch;
  let sent;
  global.fetch = async (url, opt) => {
    sent = { url, body: new URLSearchParams(opt.body) };
    return { status: 200, json: async () => ({ refresh_token: "Atzr|new", access_token: "Atza|x" }) };
  };
  try {
    const t = await O.swap({ clientId: "cid", clientSecret: "sec" }, "CODE1");
    assert.strictEqual(t.refresh_token, "Atzr|new");
    assert.strictEqual(sent.body.get("grant_type"), "authorization_code");
    assert.strictEqual(sent.body.get("code"), "CODE1");
    assert.strictEqual(sent.body.get("client_id"), "cid");
    global.fetch = async () => ({ status: 400, json: async () => ({ error: "invalid_grant", error_description: "code expired" }) });
    await assert.rejects(O.swap({ clientId: "cid", clientSecret: "sec" }, "OLD"), /code expired/);
  } finally {
    global.fetch = real;
  }
});
