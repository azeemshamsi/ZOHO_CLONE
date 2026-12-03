/**
 * Receiver for biometric attendance machines that push over the internet (BioMax and other "FkWeb" machines:
 * Settings → Network → ServerIP / ServerPort on the machine). Runs on its own port (127.0.0.1:8081), reached only
 * through nginx's plain-HTTP port 80 for requests addressed to the server's IP (ordexago.com itself is untouched).
 *
 * The machine POSTs with headers request_code (realtime_glog = a punch, realtime_enroll_data = a user added,
 * receive_cmd = "any work for me?" every few seconds, send_cmd_result = the answer to our command), dev_id (its
 * Cloud ID) and trans_id. The body is a 4-byte little-endian length, JSON, then binary data. We answer with an empty
 * body and the header response_code: OK (anything else makes it resend forever). To ask for something (old punches,
 * the staff list) we answer a receive_cmd with a cmd_code header and a body in the same format.
 * We never send the machine's CLEAR_* commands.
 */
const http = require("http");
const tag = "[biometric]";

/* ---------- body ---------- */
// The JSON part: from the first "{" to its matching "}" (brace depth, so binary data after it can't confuse it).
function extractJson(buf) {
  const s = buf.toString("latin1");
  const start = s.indexOf("{");
  if (start === -1) return { json: null, end: 0 };
  let depth = 0,
    str = false,
    esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (str) {
      if (c === "\\") esc = true;
      else if (c === '"') str = false;
      continue;
    }
    if (c === '"') str = true;
    else if (c === "{") depth++;
    else if (c === "}" && --depth === 0) {
      try {
        return { json: JSON.parse(Buffer.from(s.slice(start, i + 1), "latin1").toString("utf8")), end: i + 1 };
      } catch {
        return { json: null, end: i + 1 };
      }
    }
  }
  return { json: null, end: 0 };
}
// Same shape the machine itself sends: length (JSON + "\n" + NUL), the JSON, "\n", NUL.
const cmdBody = (obj) => {
  if (obj == null) return Buffer.alloc(0);
  const j = Buffer.concat([Buffer.from(JSON.stringify(obj), "utf8"), Buffer.from([10, 0])]);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(j.length, 0);
  return Buffer.concat([len, j]);
};

/* ---------- times and IDs ---------- */
// The machine keeps Indian time. "20261202185612" → that moment.
function istTime(s) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(s || "").trim());
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - 19800000);
  return isNaN(d) ? null : d;
}
const istStamp = (d = new Date()) => new Date(d.getTime() + 19800000).toISOString().replace(/\D/g, "").slice(0, 14);
// "00000012" → "12" (the number staff are enrolled under on the machine).
const normUser = (u) => {
  const s = String(u ?? "").replace(/\0/g, "").trim();
  return /^\d+$/.test(s) ? String(Number(s)) : s;
};

// Old punches come as 32-byte records: user ID (16 bytes), then at byte 19 the seconds and at 20 a packed date
// (2 bits valid, 10 bits year since 1900, 4 month, 5 day, 5 hour, 6 minute), then io_mode and verify_mode.
function decodeRecord(b, o) {
  const userId = normUser(b.slice(o, o + 16).toString("latin1"));
  const sec = b[o + 19];
  const v = b.readUInt32LE(o + 20);
  const year = 1900 + ((v >> 2) & 0x3ff),
    month = (v >> 12) & 0xf,
    day = (v >> 16) & 0x1f,
    hour = (v >> 21) & 0x1f,
    min = (v >>> 26) & 0x3f;
  if (!userId || year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) return null;
  return { userId, time: new Date(Date.UTC(year, month - 1, day, hour, min, sec) - 19800000), ioMode: b.readUInt32LE(o + 24), verifyMode: b.readUInt32LE(o + 28) };
}
// Find where the records start after the JSON (the machine may put a length or padding first): the offset whose
// records decode best wins.
function decodeLogs(buf, jsonEnd, count, size = 32) {
  let best = { ok: 0, rows: [] };
  for (let off = jsonEnd; off <= Math.min(jsonEnd + 12, buf.length); off++) {
    const n = Math.min(count || Infinity, Math.floor((buf.length - off) / size));
    if (n <= 0) continue;
    const rows = [];
    let ok = 0;
    for (let i = 0; i < n; i++) {
      const r = decodeRecord(buf, off + i * size);
      if (r) {
        ok++;
        rows.push(r);
      }
    }
    if (ok > best.ok) best = { ok, rows, off, n };
  }
  if (best.off !== undefined) {
    best.bad = [];
    for (let i = 0; i < best.n && best.bad.length < 4; i++) if (!decodeRecord(buf, best.off + i * size)) best.bad.push(buf.slice(best.off + i * size, best.off + (i + 1) * size).toString("hex"));
  }
  return best;
}
// The staff list comes as fixed-size entries (one_user_id_size bytes, the ID as text first) after the JSON.
function decodeUserIds(buf, jsonEnd, count, size = 20) {
  let best = { ok: 0, ids: [] };
  for (let off = jsonEnd; off <= Math.min(jsonEnd + 12, buf.length); off++) {
    const n = Math.min(count || Infinity, Math.floor((buf.length - off) / size));
    const ids = [];
    for (let i = 0; i < n; i++) {
      const raw = buf.slice(off + i * size, off + i * size + Math.min(size, 16)).toString("latin1").split("\0")[0];
      if (/^[A-Za-z0-9_-]{1,16}$/.test(raw)) ids.push(normUser(raw));
    }
    if (ids.length > best.ok) best = { ok: ids.length, ids, off };
  }
  return best;
}
// Every {user_id, user_name} anywhere in a JSON answer.
function usersIn(j, out = []) {
  if (!j || typeof j !== "object") return out;
  if (Array.isArray(j)) j.forEach((x) => usersIn(x, out));
  else {
    if (j.user_id !== undefined && typeof j.user_id !== "object") out.push({ userId: normUser(j.user_id), name: String(j.user_name || j.name || "").trim() });
    for (const v of Object.values(j)) if (v && typeof v === "object") usersIn(v, out);
  }
  return out;
}

/* ---------- commands ---------- */
const queues = new Map(); // devId → [{ cmd, body, kind }]
const sent = new Map(); // trans_id → { devId, cmd, kind, at }
const blocks = new Map(); // devId → parts of a big answer
const lastSent = new Map(); // devId → the last command sent (if the machine's answer doesn't carry our trans_id)
let seq = Math.floor(Date.now() / 1000) % 100000;
const SAFE = new Set(["GET_LOG_DATA", "GET_USER_ID_LIST", "GET_USER_INFO", "GET_DEVICE_STATUS", "SET_TIME"]);
function queue(devId, cmd, body = null, kind = "") {
  if (!SAFE.has(cmd)) throw new Error(`Not allowed: ${cmd}`);
  const q = queues.get(devId) || [];
  if (q.length > 500) throw new Error("Too many commands waiting for this machine");
  const same = JSON.stringify([cmd, body]);
  if (q.some((x) => JSON.stringify([x.cmd, x.body]) === same)) return q.length; // already asked
  q.push({ cmd, body, kind });
  queues.set(devId, q);
  return q.length;
}
const pending = (devId) => (queues.get(devId) || []).length;

/* ---------- saving ---------- */
async function savePunches(devId, rows, source) {
  const { BioPunch, BioSeen } = require("../../models/Attendance");
  if (!rows.length) return 0;
  // Skip punches already saved (the database rejects a whole batch if one of them is a repeat).
  const sorted = [...rows].sort((a, b) => a.time - b.time);
  const have = new Set();
  const lo = sorted[0].time,
    hi = sorted[sorted.length - 1].time;
  for (const p of await BioPunch.find({ devId, time: { $gte: lo, $lte: hi } }, { userId: 1, time: 1 }).lean()) have.add(`${p.userId}|${p.time.getTime()}`);
  const fresh = [];
  for (const r of sorted) {
    const k = `${r.userId}|${r.time.getTime()}`;
    if (have.has(k)) continue;
    have.add(k);
    fresh.push({ devId, userId: r.userId, time: r.time, ioMode: r.ioMode || 0, verifyMode: r.verifyMode || 0, source });
  }
  let added = 0;
  for (let i = 0; i < fresh.length; i += 500) {
    const docs = fresh.slice(i, i + 500);
    try {
      await BioPunch.insertMany(docs, { ordered: false });
      added += docs.length;
    } catch {
      for (const d of docs)
        try {
          await BioPunch.create(d);
          added++;
        } catch {
          /* a repeat */
        }
    }
  }
  const last = rows.reduce((m, r) => (r.time > m ? r.time : m), new Date(0));
  await BioSeen.updateOne({ _id: devId }, { $max: { lastPunch: last } }, { upsert: true }).catch(() => {});
  return added;
}
async function saveUsers(devId, users) {
  const { BioSeen } = require("../../models/Attendance");
  const seen = await BioSeen.findById(devId).lean();
  const map = new Map((seen?.users || []).map((u) => [u.userId, u]));
  for (const u of users) if (u.userId) map.set(u.userId, { userId: u.userId, name: u.name || map.get(u.userId)?.name || "" });
  const list = [...map.values()].sort((a, b) => (Number(a.userId) || 0) - (Number(b.userId) || 0) || a.userId.localeCompare(b.userId));
  await BioSeen.updateOne({ _id: devId }, { $set: { users: list } }, { upsert: true });
  return list;
}

async function catchUp(devId) {
  const { BioDevice, BioSeen } = require("../../models/Attendance");
  if (!(await BioDevice.exists({ devId }))) return;
  let seen = await BioSeen.findById(devId).lean();
  if (seen && seen.logFormat !== 4) {
    // Fetch the old punches again: earlier fetches lost a batch that repeated a live punch.
    await BioSeen.updateOne({ _id: devId }, { $set: { logFormat: 4 }, $unset: { lastPull: "" } });
    console.log(`${tag} ${devId}: fetching old punches again`);
    seen = await BioSeen.findById(devId).lean();
  }
  if (!seen?.users?.length) queue(devId, "GET_USER_ID_LIST", null, "users");
  else if (seen.users.some((u) => !u.name)) for (const u of seen.users.filter((x) => !x.name)) queue(devId, "GET_USER_INFO", { user_id: u.userId }, "users");
  if (!seen?.lastPull?.at) queue(devId, "GET_LOG_DATA", { begin_time: `${new Date().getUTCFullYear() - 1}0401000000`, end_time: istStamp() }, "logs");
}

/* ---------- HTTP ---------- */
const lastBeat = new Map();
function reply(res, transId, { cmd = null, body = null } = {}) {
  const payload = body || Buffer.alloc(0);
  const h = { "Content-Type": "application/octet-stream", response_code: "OK", "Content-Length": String(payload.length), Connection: "close" };
  if (transId) h.trans_id = transId;
  if (cmd) h.cmd_code = cmd;
  res.writeHead(200, h);
  res.end(payload);
}

async function handle(req, res, buf) {
  const code = String(req.headers.request_code || "");
  const devId = String(req.headers.dev_id || "").trim().slice(0, 40);
  const transId = req.headers.trans_id ? String(req.headers.trans_id).slice(0, 60) : null;
  const ip = String(req.headers["x-real-ip"] || req.socket.remoteAddress || "");
  if (!code || !devId) {
    // Not a machine we understand: note it (so a different make can be added) and answer politely.
    const k = `u${ip}`;
    if (!lastBeat.get(k) || Date.now() - lastBeat.get(k) > 3600000) console.log(`${tag} unknown request ${req.method} ${String(req.url).slice(0, 120)} from ${ip} headers=${JSON.stringify(req.headers).slice(0, 400)} body=${buf.slice(0, 160).toString("hex")}`);
    lastBeat.set(k, Date.now());
    res.writeHead(200, { "Content-Type": "text/plain", Connection: "close" });
    return res.end("OK");
  }
  const { BioSeen } = require("../../models/Attendance");
  const { json, end } = extractJson(buf);
  const now = Date.now();
  if (code !== "receive_cmd" || !lastBeat.get(devId) || now - lastBeat.get(devId) > 600000) {
    const set = { lastSeen: new Date(), ip };
    const fw = json?.fk_info?.firmware || json?.firmware;
    if (fw) set.firmware = String(fw).slice(0, 80);
    if (json?.fk_name) set.model = String(json.fk_name).slice(0, 40);
    BioSeen.updateOne({ _id: devId }, { $set: set }, { upsert: true }).catch(() => {});
    if (code === "receive_cmd") {
      if (!lastBeat.get(devId)) {
        console.log(`${tag} machine ${devId} connected from ${ip}${fw ? ` (${fw})` : ""}`);
        // Added to a company but its staff list / old punches never came: ask again (the queue is lost on restart).
        catchUp(devId).catch(() => {});
      }
      lastBeat.set(devId, now);
    }
  }

  if (code === "realtime_glog") {
    const time = istTime(json?.io_time);
    const userId = normUser(json?.user_id);
    if (time && userId) {
      await savePunches(devId, [{ userId, time, ioMode: Number(json.io_mode) || 0, verifyMode: Number(json.verify_mode) || 0 }], "live");
      console.log(`${tag} punch ${devId} user ${userId} ${json.io_time}`);
    } else console.log(`${tag} punch not understood ${devId}: ${JSON.stringify(json).slice(0, 300)} body=${buf.slice(0, 120).toString("hex")}`);
    return reply(res, transId);
  }
  if (code === "realtime_enroll_data") {
    const u = usersIn(json).filter((x) => x.userId);
    if (u.length) await saveUsers(devId, u.slice(0, 1));
    console.log(`${tag} user added on ${devId}: ${u[0]?.userId} ${u[0]?.name || ""}`);
    return reply(res, transId);
  }
  if (code === "receive_cmd") {
    const q = queues.get(devId);
    const next = q && q.shift();
    if (next) {
      const t = String(++seq);
      sent.set(t, { devId, cmd: next.cmd, kind: next.kind, at: now });
      lastSent.set(devId, { devId, cmd: next.cmd, kind: next.kind, at: now });
      for (const [k, v] of sent) if (now - v.at > 3600000) sent.delete(k);
      console.log(`${tag} → ${devId} ${next.cmd} ${next.body ? JSON.stringify(next.body) : ""}`);
      return reply(res, t, { cmd: next.cmd, body: cmdBody(next.body) });
    }
    return reply(res, transId);
  }
  if (code === "send_cmd_result") {
    const s = sent.get(transId) || lastSent.get(devId) || {};
    const ret = String(req.headers.cmd_return_code || "");
    const blk = Number(req.headers.blk_no) || 0;
    // A big answer comes in 51200-byte blocks numbered 1, 2, 3…; the last one has blk_no 0. Put them back together.
    if (blk > 0) {
      const parts = blocks.get(devId) || [];
      if (blk === 1) parts.length = 0;
      parts[blk - 1] = buf;
      blocks.set(devId, parts);
      return reply(res, transId);
    }
    let whole = buf;
    const parts = blocks.get(devId);
    if (parts?.length) {
      whole = Buffer.concat([...parts.filter(Boolean), buf]);
      blocks.delete(devId);
    }
    const parsed = parts?.length ? extractJson(whole) : { json, end };
    console.log(`${tag} ${devId} answer to ${s.cmd || "?"}: return=${ret} ${parts?.length ? `${parts.length + 1} blocks, ` : ""}${whole.length} bytes json=${JSON.stringify(parsed.json).slice(0, 200)}`);
    await onResult(devId, s, ret, parsed.json, whole, parsed.end, null).catch((e) => console.log(`${tag} result failed ${devId} ${s.cmd}: ${e.message}`));
    return reply(res, transId);
  }
  console.log(`${tag} ${devId} ${code} (${buf.length} bytes): ${JSON.stringify(json).slice(0, 300)}`);
  return reply(res, transId);
}

async function onResult(devId, s, ret, json, buf, end, blk) {
  const { BioSeen } = require("../../models/Attendance");
  const cmd = s.cmd || "?";
  if (ret && ret !== "OK") {
    console.log(`${tag} ${devId} ${cmd} answered ${ret}`);
    if (cmd === "GET_LOG_DATA") await BioSeen.updateOne({ _id: devId }, { $set: { "lastPull.at": new Date(), "lastPull.error": ret === "ERROR_NO_DATA" ? "" : ret, "lastPull.logs": 0 } });
    return;
  }
  if (json?.log_array !== undefined || (cmd === "GET_LOG_DATA" && json?.user_id_array === undefined)) {
    const count = Number(json?.log_count) || 0;
    const size = Number(json?.one_log_size) || 32;
    const d = decodeLogs(buf, end, count, size);
    const added = await savePunches(devId, d.rows, "pull");
    const times = d.rows.map((x) => x.time.getTime());
    const first = d.rows.slice(0, 3).map((x) => `${x.userId}@${istStamp(x.time)}`).join(" ");
    console.log(`${tag} ${devId} old punches: ${count} sent, ${d.ok} read (offset ${d.off}), ${added} new, ${times.length ? `${istStamp(new Date(Math.min(...times))).slice(0, 8)}–${istStamp(new Date(Math.max(...times))).slice(0, 8)}` : ""} first: ${first}${d.bad?.length ? ` unread e.g. ${d.bad.join(" ")}` : ""}`);
    await BioSeen.updateOne({ _id: devId }, { $set: { "lastPull.at": new Date(), "lastPull.error": d.ok || !count ? "" : "Couldn't read the punches" }, $inc: { "lastPull.logs": added } });
    return;
  }
  let users = usersIn(json);
  if (json?.user_id_array !== undefined && typeof json.user_id_array === "string") {
    const d = decodeUserIds(buf, end, Number(json.user_id_count) || 0, Number(json.one_user_id_size) || 20);
    users = d.ids.map((userId) => ({ userId, name: "" }));
    console.log(`${tag} ${devId} staff IDs read ${d.ok}/${json.user_id_count} (offset ${d.off}) first: ${d.ids.slice(0, 8).join(",")} head=${buf.slice(end, end + 48).toString("hex")}`);
  }
  if (cmd === "GET_USER_ID_LIST" || json?.user_id_array !== undefined) {
    const list = await saveUsers(devId, users);
    console.log(`${tag} ${devId} staff list: ${users.length} (json ${JSON.stringify(json).slice(0, 200)})`);
    const have = new Map((await BioSeen.findById(devId).lean())?.users?.map((u) => [u.userId, u.name]) || []);
    for (const u of users) if (!have.get(u.userId) && !(queues.get(devId) || []).some((q) => q.body?.user_id === u.userId)) queue(devId, "GET_USER_INFO", { user_id: u.userId }, "users");
    await BioSeen.updateOne({ _id: devId }, { $set: { "lastPull.users": list.length } });
    return;
  }
  if (cmd === "GET_USER_INFO" || (json?.user_id !== undefined && json?.user_name !== undefined)) {
    if (users.length) await saveUsers(devId, users.slice(0, 1));
    return;
  }
  console.log(`${tag} ${devId} ${cmd} result: ${JSON.stringify(json).slice(0, 300)}`);
}

let server = null;
function start(port = Number(process.env.BIOMETRIC_PORT) || 8081) {
  if (server || process.env.NODE_ENV === "test" || process.env.BIOMETRIC_PORT === "off") return;
  server = http.createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > 20 * 1024 * 1024) req.destroy();
      else chunks.push(c);
    });
    req.on("end", () => handle(req, res, Buffer.concat(chunks)).catch((e) => {
      console.log(`${tag} error: ${e.message}`);
      if (!res.headersSent) reply(res, req.headers.trans_id || null);
    }));
  });
  server.on("error", (e) => console.log(`${tag} receiver not started: ${e.message}`));
  server.listen(port, "127.0.0.1", () => console.log(`${tag} receiver on 127.0.0.1:${port}`));
}

module.exports = { start, queue, pending, extractJson, decodeLogs, decodeRecord, decodeUserIds, istTime, istStamp, normUser, usersIn, cmdBody, handle };
