// M9 — inbox team: intent words, working hours, turn order, statistics, weekly report, Meta signed_request.
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("crypto");
const T = require("../src/utils/marketing/inboxTeam");
const MP = require("../src/utils/marketing/metaPrivacy");

test("intent from words (English + Hinglish)", () => {
  assert.equal(T.intentOf("product toota hua aaya"), "complaint");
  assert.equal(T.intentOf("I want a refund"), "return");
  assert.equal(T.intentOf("mera order kab aayega?"), "order_status");
  assert.equal(T.intentOf("what is the price of this tray"), "buying");
  assert.equal(T.intentOf("can I pay by UPI"), "payment");
  assert.equal(T.intentOf("hello"), "");
  assert.equal(T.intentOf("damaged, I want a return"), "complaint"); // complaint wins
});

// 2026-12-21 is a Monday. 05:00Z = 10:30 IST.
const MON_1030 = new Date("2026-12-21T05:00:00Z");
const MON_2300 = new Date("2026-12-21T17:30:00Z");
const TUE_0200 = new Date("2026-12-21T20:30:00Z");
test("working hours in India time; overnight shifts; none set = always", () => {
  assert.equal(T.onDuty(undefined, MON_1030), true);
  assert.equal(T.onDuty({ days: [1, 2, 3, 4, 5], from: "10:00", to: "19:00" }, MON_1030), true);
  assert.equal(T.onDuty({ days: [1, 2, 3, 4, 5], from: "10:00", to: "19:00" }, MON_2300), false);
  assert.equal(T.onDuty({ days: [0, 6], from: "10:00", to: "19:00" }, MON_1030), false);
  assert.equal(T.onDuty({ days: [1], from: "22:00", to: "06:00" }, MON_2300), true);
  assert.equal(T.onDuty({ days: [1], from: "22:00", to: "06:00" }, TUE_0200), true);
});

test("turn order skips people off duty", () => {
  const team = { members: ["a", "b", "c"], lastAssigned: "a", hours: { b: { days: [0], from: "10:00", to: "19:00" } } };
  assert.equal(T.nextInTurn(team, MON_1030), "c");
  assert.equal(T.nextInTurn({ ...team, lastAssigned: "c" }, MON_1030), "a");
  assert.equal(T.nextInTurn({ members: [] }, MON_1030), null);
  assert.equal(T.nextInTurn({ members: ["b"], hours: team.hours }, MON_1030), null);
});

test("statistics: first reply from a waiting customer message; auto-replies and notes don't count", () => {
  const t = (m) => new Date(Date.UTC(2026, 11, 21, 5, m));
  const msgs = [
    { conversation: "c1", direction: "in", at: t(0) },
    { conversation: "c1", direction: "out", auto: "rule", at: t(1) },
    { conversation: "c1", direction: "in", at: t(2) },
    { conversation: "c1", direction: "out", kind: "note", by: "u1", at: t(5) },
    { conversation: "c1", direction: "out", by: "u1", byName: "Asha", at: t(10) },
    { conversation: "c2", direction: "in", at: t(0) },
    { conversation: "c2", direction: "out", by: "u2", byName: "Ravi", at: t(30) },
    { conversation: "c2", direction: "in", at: t(40) },
    { conversation: "c3", direction: "out", by: "u2", at: t(0) }, // no customer message: not a chat
  ];
  const s = T.statsFrom(msgs, [{ intent: "buying" }, { intent: "buying" }, { intent: "complaint" }]);
  assert.equal(s.chats, 2);
  assert.equal(s.unanswered, 1);
  assert.equal(s.medianFirstReplyMin, 20); // 10 and 30
  assert.equal(s.within15, 50);
  assert.deepEqual(s.people.map((p) => [p.name, p.chats, p.medianFirstReplyMin]).sort(), [["Asha", 1, 10], ["Ravi", 1, 30]]);
  assert.deepEqual(s.intents, { buying: 2, complaint: 1 });
  assert.match(T.reportText("Shiraz", s), /Typical first reply: 20 min \(50% within 15 min\)/);
});

test("ISO week in India time", () => {
  assert.equal(T.isoWeek(MON_1030), "2026-W52");
  assert.equal(T.isoWeek(new Date("2027-01-04T05:00:00Z")), "2027-W01");
});

test("Meta signed_request: right secret only, HMAC-SHA256 only", () => {
  const sign = (obj, secret) => {
    const p = Buffer.from(JSON.stringify(obj)).toString("base64url");
    return `${crypto.createHmac("sha256", secret).update(p).digest("base64url")}.${p}`;
  };
  const ok = sign({ algorithm: "HMAC-SHA256", user_id: "123", issued_at: 1 }, "s3cret");
  assert.equal(MP.parseSigned(ok, ["other", "s3cret"]).user_id, "123");
  assert.equal(MP.parseSigned(ok, ["other"]), null);
  assert.equal(MP.parseSigned(sign({ algorithm: "none", user_id: "1" }, "s3cret"), ["s3cret"]), null);
  assert.equal(MP.parseSigned("garbage", ["s3cret"]), null);
});
