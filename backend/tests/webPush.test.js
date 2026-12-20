// M7 — website push: app proxy signature, subscription checks, the served scripts parse.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const WP = require("../src/utils/marketing/webPush");

const raw = (q, secret) => {
  const msg = Object.entries(q).map(([k, v]) => `${k}=${v}`).sort().join("");
  const sig = crypto.createHmac("sha256", secret).update(msg).digest("hex");
  return Object.entries({ ...q, signature: sig }).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
};
test("app proxy signature: Shopify's steps", () => {
  const now = Date.now();
  const q = { shop: "woodentwist.myshopify.com", path_prefix: "/apps/ordexago", timestamp: String(Math.floor(now / 1000)), logged_in_customer_id: "123" };
  const ok = raw(q, "secret1");
  assert.deepEqual(WP.proxyVerify(ok, "secret1", now), { shop: "woodentwist.myshopify.com", logged_in_customer_id: "123", path_prefix: "/apps/ordexago", timestamp: q.timestamp });
  assert.equal(WP.proxyVerify(ok, "other", now), null);
  assert.equal(WP.proxyVerify(ok, "", now), null);
  assert.equal(WP.proxyVerify(ok.replace("logged_in_customer_id=123", "logged_in_customer_id=124"), "secret1", now), null); // tampered
  assert.equal(WP.proxyVerify(ok, "secret1", now + 91000), null); // older than 90 s
  assert.equal(WP.proxyVerify(`${ok}&shop=x.myshopify.com`, "secret1", now), null); // repeated Shopify param
  assert.equal(WP.proxyVerify(`${ok}&extra=1`, "secret1", now), null); // a parameter we never send
  assert.equal(WP.proxyVerify(raw({ ...q, logged_in_customer_id: "12a" }, "secret1"), "secret1", now), null);
  assert.equal(WP.proxyVerify(raw({ ...q, shop: "evil.com" }, "secret1"), "secret1", now), null);
  assert.equal(WP.proxyVerify(ok.replace(/&signature=[^&]+/, ""), "secret1", now), null);
  assert.equal(WP.proxyVerify(raw({ ...q, logged_in_customer_id: "" }, "s"), "s", now).logged_in_customer_id, "");
});

test("only the browsers' own push services are accepted", () => {
  const keys = { p256dh: "B" + "a".repeat(86), auth: "c".repeat(22) };
  assert.ok(WP.validSub({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys }));
  assert.ok(WP.validSub({ endpoint: "https://updates.push.services.mozilla.com/wpush/v2/x", keys }));
  assert.ok(WP.validSub({ endpoint: "https://web.push.apple.com/QAB", keys }));
  assert.equal(WP.validSub({ endpoint: "https://evil.example.com/x", keys }), null);
  assert.equal(WP.validSub({ endpoint: "http://fcm.googleapis.com/x", keys }), null);
  assert.equal(WP.validSub({ endpoint: "https://fcm.googleapis.com.evil.com/x", keys }), null);
  assert.equal(WP.validSub({ endpoint: "https://fcm.googleapis.com/x", keys: { p256dh: "<script>", auth: "x" } }), null);
});

test("served scripts are valid JavaScript", () => {
  assert.doesNotThrow(() => new Function(WP.SW_JS));
  assert.doesNotThrow(() => new Function(WP.PUSH_JS));
  assert.match(WP.PUSH_JS, /textContent/); // prompt text is never put in as HTML
  assert.doesNotMatch(WP.PUSH_JS, /innerHTML/);
});
