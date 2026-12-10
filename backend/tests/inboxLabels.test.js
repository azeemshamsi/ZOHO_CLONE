// Inbox chat statuses, important flag and default labels.
const test = require("node:test");
const assert = require("node:assert");
const Conversation = require("../src/models/Conversation");
const MarketingConfig = require("../src/models/MarketingConfig");

test("conversation statuses include resolved, and important defaults to off", () => {
  assert.deepEqual(Conversation.schema.path("status").enumValues, ["open", "pending", "resolved", "closed"]);
  const c = new Conversation({ organization: "64b000000000000000000001", channel: "whatsapp", externalId: "91" });
  assert.equal(c.important, false);
  assert.equal(c.validateSync(), undefined);
  c.status = "resolved";
  assert.equal(c.validateSync(), undefined);
});

test("default chat labels: lead, status enquiry, return request…", () => {
  const cfg = new MarketingConfig({ organization: "64b000000000000000000001" });
  const names = cfg.inboxLabels.map((l) => l.name);
  for (const n of ["Lead", "Status enquiry", "Return request", "Cancellation request", "Damage / complaint"]) assert.ok(names.includes(n), n);
});

test("a new customer message reopens pending, resolved and closed chats", () => {
  const src = require("fs").readFileSync(require.resolve("../src/utils/marketing/inbox.js"), "utf8");
  assert.match(src, /\["closed", "resolved", "pending"\]\.includes\(conv\.status\)\) set\.status = "open"/);
});
