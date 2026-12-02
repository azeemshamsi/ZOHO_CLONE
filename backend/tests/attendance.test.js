const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

// Stub the models so the machine receiver can be tested without a database.
const saved = { punches: [], seen: [] };
const modelPath = path.join(__dirname, "../src/models/Attendance.js");
require.cache[modelPath] = {
  id: modelPath,
  filename: modelPath,
  loaded: true,
  exports: {
    BioPunch: { insertMany: async (docs) => (saved.punches.push(...docs), docs), find: () => ({ lean: async () => [] }), create: async (d) => saved.punches.push(d) },
    BioSeen: { updateOne: async (...a) => (saved.seen.push(a), {}), findById: () => ({ lean: async () => null }) },
  },
};
const fk = require("../src/utils/attendance/fkweb");
const C = require("../src/utils/attendance/calc");

function record(userId, y, mo, d, h, mi, s) {
  const b = Buffer.alloc(32);
  b.write(userId, 0, "latin1");
  b[19] = s;
  const v = (1 | ((y - 1900) << 2) | (mo << 12) | (d << 16) | (h << 21) | (mi << 26)) >>> 0;
  b.writeUInt32LE(v, 20);
  b.writeUInt32LE(16777216, 24);
  return b;
}
const body = (obj, tail = Buffer.alloc(0)) => {
  const j = Buffer.from(JSON.stringify(obj));
  const len = Buffer.alloc(4);
  len.writeUInt32LE(j.length + 1, 0);
  return Buffer.concat([len, j, Buffer.from([0]), tail]);
};
function fakeRes() {
  const r = { headers: null, body: null, headersSent: false };
  r.writeHead = (s, h) => ((r.status = s), (r.headers = h), (r.headersSent = true));
  r.end = (b) => (r.body = b);
  return r;
}
const req = (headers) => ({ headers, method: "POST", url: "/", socket: { remoteAddress: "1.2.3.4" } });

test("machine record decodes to the right Indian time", () => {
  const r = fk.decodeRecord(record("00000012", 2026, 12, 2, 18, 56, 7), 0);
  assert.equal(r.userId, "12");
  assert.equal(C.istDate(r.time), "2026-12-02");
  assert.equal(C.istHM(r.time), "18:56");
});

test("JSON is found before a binary tail containing braces", () => {
  const { json, end } = fk.extractJson(body({ a: "x}" }, Buffer.from("}}{{")));
  assert.deepEqual(json, { a: "x}" });
  assert.ok(end > 0);
});

test("a live punch is saved and acknowledged with response_code OK and an empty body", async () => {
  saved.punches.length = 0;
  const res = fakeRes();
  await fk.handle(req({ request_code: "realtime_glog", dev_id: "C260646313273530", trans_id: "55" }), res, body({ user_id: "00000003", io_time: "20261202093005", io_mode: 16777216, verify_mode: 1 }));
  assert.equal(res.headers.response_code, "OK");
  assert.equal(res.headers.trans_id, "55");
  assert.equal(res.body.length, 0);
  assert.equal(saved.punches.length, 1);
  assert.equal(saved.punches[0].userId, "3");
  assert.equal(C.istHM(saved.punches[0].time), "09:30");
});

test("a queued command goes out on the next check-in, and old punches come back", async () => {
  saved.punches.length = 0;
  fk.queue("DEV1", "GET_LOG_DATA", { begin_time: "20261201000000", end_time: "20261202235959" });
  const res = fakeRes();
  await fk.handle(req({ request_code: "receive_cmd", dev_id: "DEV1", trans_id: "1" }), res, body({ fk_info: { firmware: "x" } }));
  assert.equal(res.headers.cmd_code, "GET_LOG_DATA");
  const t = res.headers.trans_id;
  const len = res.body.readUInt32LE(0) - 2;
  assert.deepEqual(JSON.parse(res.body.slice(4, 4 + len).toString()), { begin_time: "20261201000000", end_time: "20261202235959" });
  assert.throws(() => fk.queue("DEV1", "CLEAR_LOG_DATA"));
  const recs = Buffer.concat([record("1", 2026, 12, 1, 9, 0, 0), record("1", 2026, 12, 1, 19, 0, 0), record("2", 2026, 12, 2, 8, 59, 30)]);
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(recs.length, 0);
  const res2 = fakeRes();
  await fk.handle(req({ request_code: "send_cmd_result", dev_id: "DEV1", trans_id: t, cmd_return_code: "OK" }), res2, body({ log_array: "BIN_1", log_count: 3, one_log_size: 32 }, Buffer.concat([lenBuf, recs])));
  assert.equal(saved.punches.length, 3);
  assert.deepEqual(saved.punches.map((p) => p.userId), ["1", "1", "2"]);
});

const ist = (s) => new Date(`${s}+05:30`);
test("monthly staff with the exact hours every working day get exactly their salary", () => {
  const emp = { payType: "monthly", rate: 31000, dailyHours: 9, weeklyOffPaid: true, weeklyOff: 0 };
  const p = [];
  for (const d of C.dayList("2026-12")) if (C.weekday(d) !== 0) p.push({ time: ist(`${d}T09:00:00`) }, { time: ist(`${d}T18:00:00`) });
  const m = C.monthOf(emp, "2026-12", p, [], new Map(), [], "2027-01-05");
  assert.equal(m.totals.gross, 31000);
  assert.equal(m.totals.paidOffDays, 4);
});

test("hourly carpenter: hours × rate, Sunday work paid, no paid Sunday, paid leave and advance", () => {
  const emp = { payType: "hourly", rate: 100, dailyHours: 8, weeklyOffPaid: false, weeklyOff: 0, paidLeaves: 1 };
  const p = [ist("2026-12-01T09:00:00"), ist("2026-12-01T19:00:00"), ist("2026-12-06T10:00:00"), ist("2026-12-06T15:00:00")].map((time) => ({ time }));
  const m = C.monthOf(emp, "2026-12", p, [], new Map(), [{ type: "advance", amount: 500 }], "2026-12-07");
  // 10 h on the 1st + 5 h on Sunday 6th + one paid leave (8 h) = 23 h; 2nd–5th absent, one of them paid (the 7th is today).
  assert.equal(m.totals.worked, 15);
  assert.equal(m.totals.overtime, 7);
  assert.equal(m.totals.gross, 2300);
  assert.equal(m.totals.absent, 3);
  assert.equal(m.totals.net, 1800);
});

test("a hand correction replaces the day; today's single punch isn't counted as missing", () => {
  const emp = { payType: "hourly", rate: 50, dailyHours: 10, weeklyOffPaid: true, weeklyOff: 0 };
  const p = [ist("2026-12-02T09:00:00")].map((time) => ({ time }));
  const m = C.monthOf(emp, "2026-12", p, [{ date: "2026-12-01", in: "09:00", out: "20:00" }], new Map(), [], "2026-12-02");
  assert.equal(m.days[0].hours, 11);
  assert.equal(m.days[1].status, "in");
  assert.equal(m.totals.missing, 0);
  assert.equal(m.totals.gross, 550);
});

test("a big answer sent in numbered blocks is put back together before reading", async () => {
  saved.punches.length = 0;
  const recs = Buffer.concat([1, 2, 3, 4, 5].map((i) => record(String(100 + i), 2026, 11, i, 9, 0, 0)));
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32LE(recs.length, 0);
  const whole = body({ log_array: "BIN_1", log_count: 5, one_log_size: 32 }, Buffer.concat([lenBuf, recs]));
  const size = 50;
  const parts = [];
  for (let i = 0; i < whole.length; i += size) parts.push(whole.slice(i, i + size));
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    await fk.handle(req({ request_code: "send_cmd_result", dev_id: "DEV2", blk_no: String(last ? 0 : i + 1), cmd_return_code: last ? "OK" : "" }), fakeRes(), parts[i]);
  }
  assert.deepEqual(saved.punches.map((p) => p.userId), ["101", "102", "103", "104", "105"]);
});

test("hourly staff: time out between punches is taken off; monthly staff: first to last", () => {
  const p = ["10:00", "12:00", "14:00", "20:00"].map((t) => ({ time: ist(`2026-12-02T${t}:00`) }));
  const h = C.monthOf({ payType: "hourly", rate: 100, dailyHours: 8, weeklyOffPaid: false, weeklyOff: 0 }, "2026-12", p, [], new Map(), [], "2026-12-03");
  const d = h.days[1];
  assert.equal(d.hours, 8);
  assert.equal(d.away, 2);
  assert.deepEqual(d.outs, ["12:00–14:00"]);
  assert.equal(d.out, "20:00");
  const m = C.monthOf({ payType: "monthly", rate: 30000, dailyHours: 9, weeklyOffPaid: true, weeklyOff: 0 }, "2026-12", p, [], new Map(), [], "2026-12-03");
  assert.equal(m.days[1].hours, 10);
  // Forgot the evening punch: the morning stretch counts, the day is flagged.
  const q = ["10:00", "12:00", "14:00"].map((t) => ({ time: ist(`2026-12-02T${t}:00`) }));
  const x = C.monthOf({ payType: "hourly", rate: 100, dailyHours: 8, weeklyOff: 0 }, "2026-12", q, [], new Map(), [], "2026-12-03");
  assert.equal(x.days[1].hours, 2);
  assert.equal(x.days[1].incomplete, "14:00");
  assert.equal(x.totals.missing, 1);
});
