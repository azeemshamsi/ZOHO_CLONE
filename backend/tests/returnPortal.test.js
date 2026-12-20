// R6 — website return portal: pages are script-free and escape what they show; slugs are random.
const test = require("node:test");
const assert = require("node:assert");
const RP = require("../src/utils/returns/portal");

const p = { slug: "abc123def456", name: 'Wood <b>"Twist"</b>', open: true, portal: {} };
test("start page: form, escaped name, no scripts", () => {
  const h = RP.startPage(p, { order: '"><script>x</script>', error: "<i>bad</i>" });
  assert.match(h, /action="\/r\/abc123def456\/start"/);
  assert.doesNotMatch(h, /<script/);
  assert.match(h, /Wood &lt;b&gt;&quot;Twist&quot;&lt;\/b&gt;/);
  assert.match(h, /&lt;i&gt;bad&lt;\/i&gt;/);
});
test("closed portal (new returns switch off): no form", () => {
  const h = RP.startPage({ ...p, open: false });
  assert.doesNotMatch(h, /<form/);
  assert.match(h, /aren't open yet/);
});
test("code page: hidden session id, 6-digit field, same text for everyone", () => {
  const h = RP.codePage(p, "0123456789abcdef01234567");
  assert.match(h, /name="sid" value="0123456789abcdef01234567"/);
  assert.match(h, /If the order number and your phone or email match/);
});
test("slugs are random and match the link pattern", () => {
  const a = RP.newSlug();
  assert.match(a, RP.SLUG_RE);
  assert.notEqual(a, RP.newSlug());
  assert.equal(RP.SLUG_RE.test("../etc"), false);
});
