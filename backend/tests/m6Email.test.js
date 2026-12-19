// M6: designed email rendering, merge tags, data blocks, tracking links, signed tokens.
const test = require("node:test");
const assert = require("node:assert");
const D = require("../src/utils/marketing/emailDesign");
const T = require("../src/utils/marketing/emailTrack");

test("render: merge tags, escaping, order block, unsubscribe stays direct", () => {
  const t = { subject: "Hi {{first_name}}", blocks: [{ type: "heading", text: "Hello {{first_name}} <b>" }, { type: "order" }, { type: "button", label: "Shop", url: "https://shop.example/x" }, { type: "button", label: "Bad", url: "javascript:alert(1)" }] };
  const html = D.render(t, { vars: { first_name: "Asha" }, data: { order: { name: "#7", total: 999, lines: [{ title: "Stool", quantity: 2, unitPrice: 499.5 }] } }, org: { name: "WT" }, unsubscribe: "https://u.example/1" });
  assert.match(html, /Hello Asha &lt;b&gt;/);
  assert.match(html, /Order #7/);
  assert.match(html, /Stool × 2/);
  assert.match(html, /href="https:\/\/shop\.example\/x"/);
  assert.ok(!/javascript:/.test(html), "unsafe links dropped");
  const tr = D.render(t, { vars: { first_name: "Asha" }, org: {}, unsubscribe: "https://u.example/1", track: { kind: "c", id: "a".repeat(24) } });
  assert.match(tr, /\/api\/public\/m\/c\/[^"?]+\?u=https%3A%2F%2Fshop\.example%2Fx/);
  assert.match(tr, /href="https:\/\/u\.example\/1"/, "unsubscribe not tracked");
  assert.match(tr, /\/api\/public\/m\/o\/.+\.gif/);
});

test("tokens: signed, tamper refused; link hashes only for addresses in the email", () => {
  const tk = D.token("j", "b".repeat(24));
  assert.deepEqual(D.readToken(tk), { k: "j", i: "b".repeat(24) });
  assert.equal(D.readToken(tk.replace(/.$/, (c) => (c === "A" ? "B" : "A"))), null);
  const built = T.build({ subject: "S {{store_name}}", blocks: [{ type: "button", label: "Go", url: "https://a.example/" }] }, { org: { name: "WT" }, vars: {}, data: {}, unsubscribe: "https://u.example/2" });
  assert.equal(built.subject, "S WT");
  assert.deepEqual(built.links, [T.hash("https://a.example/")]);
});

test("every starter renders", () => {
  for (const [k, s] of Object.entries(D.STARTERS)) assert.ok(D.render(s, { vars: {}, org: {} }).length > 500, k);
});
