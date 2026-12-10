// DMs remember what the customer was looking at: a story, an ad, a shared post.
const test = require("node:test");
const assert = require("node:assert");
const { dmEvent } = require("../src/utils/marketing/webhook");

const base = { org: "o1" };
const ev = (message, extra = {}) => dmEvent({ sender: { id: "u1" }, recipient: { id: "p1" }, timestamp: 1765350000000, message: { mid: "m1", ...message }, ...extra }, base, "instagram", "p1");

test("story reply keeps the story picture", () => {
  const e = ev({ text: "price?", reply_to: { story: { url: "https://cdn/story.jpg", id: "s1" } } });
  assert.deepEqual(e.context, { kind: "story_reply", url: "https://cdn/story.jpg", id: "s1" });
  assert.equal(e.text, "price?");
});

test("story mention reads as a sentence, with the picture", () => {
  const e = ev({ attachments: [{ type: "story_mention", payload: { url: "https://cdn/m.jpg" } }] });
  assert.equal(e.text, "Mentioned you in their story");
  assert.equal(e.context.kind, "story_mention");
  assert.equal(e.context.url, "https://cdn/m.jpg");
});

test("click-to-message ad: title and picture", () => {
  const e = ev({ text: "Is this available?", referral: { source: "ADS", ad_id: "a1", ads_context_data: { ad_title: "Teak Chaise Lounge", photo_url: "https://cdn/ad.jpg" } } });
  assert.equal(e.context.kind, "ad");
  assert.equal(e.context.title, "Teak Chaise Lounge");
  assert.equal(e.context.url, "https://cdn/ad.jpg");
});

test("plain message has no context", () => {
  assert.equal(ev({ text: "hi" }).context, undefined);
});
