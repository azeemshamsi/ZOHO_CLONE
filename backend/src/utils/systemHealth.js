/**
 * System health for the superadmin (Settings → System health): the server (CPU, memory, disk), the app process
 * (memory, event-loop delay, request speed) and the database (size per collection, uploaded files), against the
 * Oracle limits. An hourly check emails the superadmin when something nears its limit.
 */
const os = require("os");
const fs = require("fs");
const mongoose = require("mongoose");
const { monitorEventLoopDelay } = require("perf_hooks");

const GB = 1024 ** 3;
const DB_LIMIT_GB = Number(process.env.DB_STORAGE_LIMIT_GB) || 20; // Autonomous Database Always Free: 20 GB

// Event-loop delay (how long requests wait for the app to be free).
const loop = monitorEventLoopDelay({ resolution: 20 });
loop.enable();

// Request speed over the last 15 minutes (one-minute buckets).
const minutes = new Map(); // minute → { n, ms, slow, errors }
function timing(req, res, next) {
  const t0 = process.hrtime.bigint();
  res.on("finish", () => {
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const m = Math.floor(Date.now() / 60000);
    const b = minutes.get(m) || { n: 0, ms: 0, slow: 0, errors: 0 };
    b.n++;
    b.ms += ms;
    if (ms > 3000) b.slow++;
    if (res.statusCode >= 500) b.errors++;
    minutes.set(m, b);
    if (minutes.size > 20) for (const k of minutes.keys()) if (k < m - 15) minutes.delete(k);
  });
  next();
}
function requestStats() {
  const now = Math.floor(Date.now() / 60000);
  let n = 0, ms = 0, slow = 0, errors = 0;
  for (const [k, b] of minutes) if (k >= now - 15) ((n += b.n), (ms += b.ms), (slow += b.slow), (errors += b.errors));
  return { requests15m: n, avgMs: n ? Math.round(ms / n) : 0, slow15m: slow, errors15m: errors };
}

let cpuPrev = os.cpus().map((c) => c.times);
function cpuPercent() {
  const now = os.cpus().map((c) => c.times);
  let idle = 0, total = 0;
  now.forEach((t, i) => {
    const p = cpuPrev[i] || t;
    const d = (k) => t[k] - p[k];
    const tot = d("user") + d("nice") + d("sys") + d("idle") + d("irq");
    idle += d("idle");
    total += tot;
  });
  cpuPrev = now;
  return total ? Math.round(((total - idle) / total) * 100) : null;
}

function disk(path) {
  try {
    const s = fs.statfsSync(path);
    const total = s.blocks * s.bsize;
    const free = s.bavail * s.bsize;
    return { path, totalGB: +(total / GB).toFixed(1), usedGB: +((total - free) / GB).toFixed(1), percent: Math.round(((total - free) / total) * 100) };
  } catch {
    return null;
  }
}

function server() {
  const total = os.totalmem();
  const free = os.freemem();
  const pm = process.memoryUsage();
  return {
    host: os.hostname(),
    cpus: os.cpus().length,
    cpuPercent: cpuPercent(),
    load: os.loadavg().map((x) => +x.toFixed(2)),
    memory: { totalGB: +(total / GB).toFixed(1), usedGB: +((total - free) / GB).toFixed(1), percent: Math.round(((total - free) / total) * 100) },
    disk: disk(process.cwd()) || disk("/"),
    uptimeHours: Math.round(os.uptime() / 3600),
    app: {
      memoryMB: Math.round(pm.rss / 1048576),
      heapMB: Math.round(pm.heapUsed / 1048576),
      heapLimitMB: Math.round(require("v8").getHeapStatistics().heap_size_limit / 1048576),
      uptimeHours: +(process.uptime() / 3600).toFixed(1),
      eventLoopDelayMs: Math.round(loop.percentile(99) / 1e6),
      node: process.version,
      ...requestStats(),
    },
  };
}

// Database size: dbStats / collStats where the database supports them, else document counts.
async function database() {
  const db = mongoose.connection.db;
  if (!db) return { error: "Database not connected" };
  const out = { limitGB: DB_LIMIT_GB, collections: [] };
  try {
    const s = await db.command({ dbStats: 1, scale: 1 });
    out.sizeGB = +(((s.storageSize || s.dataSize || 0) + (s.indexSize || 0)) / GB).toFixed(2);
    out.dataGB = +((s.dataSize || 0) / GB).toFixed(2);
  } catch {
    out.sizeGB = null; // not supported by this database's Mongo API
  }
  const names = (await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name);
  const rows = await Promise.all(
    names.map(async (name) => {
      const c = db.collection(name);
      let count = null, bytes = null;
      try {
        count = await c.estimatedDocumentCount();
      } catch {}
      try {
        const st = await db.command({ collStats: name });
        bytes = (st.storageSize || st.size || 0) + (st.totalIndexSize || 0);
      } catch {}
      return { name, count, mb: bytes === null ? null : +(bytes / 1048576).toFixed(1) };
    }),
  );
  out.collections = rows.sort((a, b) => (b.mb ?? -1) - (a.mb ?? -1) || (b.count || 0) - (a.count || 0));
  // Uploaded files (attachments) — their own total, from the file list.
  try {
    const files = await db.collection("attachments.files").find({}, { projection: { length: 1 } }).toArray();
    out.files = { count: files.length, mb: +(files.reduce((s, f) => s + (f.length || 0), 0) / 1048576).toFixed(1) };
  } catch {}
  if (out.sizeGB === null) {
    const known = rows.reduce((s, r) => s + (r.mb || 0), 0);
    out.sizeGB = known ? +(known / 1024).toFixed(2) : null;
  }
  out.percent = out.sizeGB !== null ? Math.round((out.sizeGB / DB_LIMIT_GB) * 100) : null;
  return out;
}

let dbCache = { at: 0, data: null };
async function report({ fresh = false } = {}) {
  if (fresh || !dbCache.data || Date.now() - dbCache.at > 5 * 60000) dbCache = { at: Date.now(), data: await database().catch((e) => ({ error: e.message })) };
  const s = server();
  const warnings = [];
  if (s.disk && s.disk.percent >= 85) warnings.push(`Server disk ${s.disk.percent}% full`);
  if (s.memory.percent >= 90) warnings.push(`Server memory ${s.memory.percent}% used`);
  if (s.app.heapMB > s.app.heapLimitMB * 0.8) warnings.push(`App memory near its limit (${s.app.heapMB} of ${s.app.heapLimitMB} MB)`);
  if (s.cpuPercent !== null && s.cpuPercent >= 90) warnings.push(`CPU ${s.cpuPercent}% busy`);
  if (s.app.eventLoopDelayMs > 500) warnings.push(`The app is slow to respond (${s.app.eventLoopDelayMs} ms delay)`);
  if (dbCache.data?.percent >= 80) warnings.push(`Database ${dbCache.data.percent}% of ${DB_LIMIT_GB} GB`);
  return { at: new Date(), server: s, database: dbCache.data, databaseCheckedAt: new Date(dbCache.at), warnings };
}

// Hourly: email the superadmin(s) when something nears its limit (throttled by the alert helper).
function startWatch() {
  const check = async () => {
    try {
      const r = await report({ fresh: true });
      const db = r.database || {};
      console.log(`[health] db ${db.sizeGB ?? "?"} GB of ${db.limitGB} (${db.error || `${(db.collections || []).length} collections, sizes ${(db.collections || []).some((c) => c.mb !== null) ? "reported" : "not reported"}`}), files ${db.files?.mb ?? "?"} MB · memory ${r.server.memory.percent}% · disk ${r.server.disk?.percent}% · app ${r.server.app.memoryMB} MB`);
      if (r.warnings.length) {
        console.warn(`[health] ${r.warnings.join("; ")}`);
        await require("./audit").alert(null, "Server needs attention", `OrdexaGo's server is close to a limit:\n\n- ${r.warnings.join("\n- ")}\n\nOpen Settings → System health for details.`, "health");
      }
    } catch (e) {
      console.error(`[health] check failed: ${e.message}`);
    }
  };
  setTimeout(check, 60000).unref();
  setInterval(check, 60 * 60000).unref();
}

module.exports = { report, timing, startWatch };
