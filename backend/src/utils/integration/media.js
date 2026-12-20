/**
 * Photos and videos from the app (returns, reviews).
 *  - The bytes are written straight to disk as they arrive (never held in memory), under MEDIA_DIR
 *    (default: next to the app folder, e.g. /opt/ordexago-test-media). The database keeps only a small record (AppMedia).
 *  - Checked by their actual first bytes (not the declared type) and by size: photos / videos have their own limits
 *    (admin setting), never above HARD_MAX.
 *  - Two ways in: one request (POST /uploads), or resumable chunks of 8 MB (POST /uploads/sessions, then PUT the
 *    chunks with Content-Range) so a big video on a weak phone connection can carry on where it stopped.
 *  - Uploads are refused while the disk has less than MEDIA_MIN_FREE_GB free (default 5 GB), so they can never fill
 *    the server.
 */
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { Transform } = require("stream");
const { pipeline } = require("stream/promises");
const mongoose = require("mongoose");
const { AppMedia } = require("../../models/Integration_App");

const ROOT = path.resolve(__dirname, "../../../..");
const DIR = process.env.MEDIA_DIR || `${ROOT}-media`;
const MB = 1024 * 1024;
const HARD_MAX = 300 * MB;
const CHUNK = 8 * MB;
const MIN_FREE = Number(process.env.MEDIA_MIN_FREE_GB || 5) * 1024 * MB;
const SESSION_HOURS = 24;

const err = (status, code, message, extra) => Object.assign(new Error(message), { status, code, ...extra });

function sniff(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return { kind: "image", type: "image/jpeg", ext: "jpg" };
  if (buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return { kind: "image", type: "image/png", ext: "png" };
  if (buf.slice(0, 4).toString() === "RIFF" && buf.slice(8, 12).toString() === "WEBP") return { kind: "image", type: "image/webp", ext: "webp" };
  if (buf.slice(4, 8).toString() === "ftyp") {
    const brand = buf.slice(8, 12).toString();
    if (/^(heic|heix|mif1|msf1|hevc)$/.test(brand)) return { kind: "image", type: "image/heic", ext: "heic" };
    if (brand === "qt  ") return { kind: "video", type: "video/quicktime", ext: "mov" };
    return { kind: "video", type: "video/mp4", ext: "mp4" };
  }
  return null;
}
const UNSUPPORTED = () => err(415, "unsupported_type", "Only JPEG, PNG, WEBP, HEIC photos and MP4 / MOV videos");

function limits(policy) {
  const img = Math.min(HARD_MAX, (policy.uploads.imageMaxMb || 10) * MB);
  const vid = policy.returns?.videoAllowed === false ? 0 : Math.min(HARD_MAX, (policy.uploads.videoMaxMb || 300) * MB);
  return { image: img, video: vid, any: Math.max(img, vid), videoOff: vid === 0 };
}
const VIDEO_OFF = () => err(415, "video_not_allowed", "Videos aren't accepted — send photos (JPEG, PNG, WEBP or HEIC)");
const tooLarge = (kind, max) => err(413, "too_large", `${kind === "video" ? "Videos" : kind === "image" ? "Photos" : "Files"} can be up to ${Math.round(max / MB)} MB`);

async function freeBytes() {
  await fsp.mkdir(DIR, { recursive: true });
  const s = await fsp.statfs(DIR);
  return s.bavail * s.bsize;
}
async function roomFor(bytes) {
  if ((await freeBytes()) - bytes < MIN_FREE) throw err(507, "storage_full", "Uploads are paused: the server is short of space. Try again later.");
}
const tmpPath = (id) => path.join(DIR, "tmp", `${id}.part`);
function finalPath(id, ext) {
  const d = new Date();
  return path.join(String(d.getUTCFullYear()), String(d.getUTCMonth() + 1).padStart(2, "0"), `${id}.${ext}`);
}

// Counts bytes as they pass, stops past `max`, keeps the first 16 bytes for the type check.
function meter(max, onOver) {
  let n = 0;
  let head = Buffer.alloc(0);
  const t = new Transform({
    transform(chunk, _e, cb) {
      n += chunk.length;
      if (n > max) return cb(onOver());
      if (head.length < 16) head = Buffer.concat([head, chunk.slice(0, 16 - head.length)]);
      cb(null, chunk);
    },
  });
  t.count = () => n;
  t.head = () => head;
  return t;
}

async function readHead(file) {
  const h = await fsp.open(file, "r");
  try {
    const b = Buffer.alloc(16);
    const { bytesRead } = await h.read(b, 0, 16, 0);
    return b.slice(0, bytesRead);
  } finally {
    await h.close();
  }
}

async function finish(rec, tmp, head, size, lim) {
  const s = sniff(head);
  if (!s) throw UNSUPPORTED();
  if (s.kind === "video" && lim.videoOff) throw VIDEO_OFF();
  if (size > lim[s.kind]) throw tooLarge(s.kind, lim[s.kind]);
  const rel = finalPath(rec._id, s.ext);
  await fsp.mkdir(path.join(DIR, path.dirname(rel)), { recursive: true });
  await fsp.rename(tmp, path.join(DIR, rel));
  Object.assign(rec, { state: "ready", kind: s.kind, type: s.type, ext: s.ext, size, received: size, file: rel, expiresAt: undefined });
  await rec.save();
  return { id: String(rec._id), kind: s.kind, type: s.type, size };
}

/* ---------- one request: the body streams to disk ---------- */
async function saveStream(org, keyId, req, policy) {
  return saveFrom(org, keyId, req, policy, { declared: Number(req.headers["content-length"] || 0), contentType: req.headers["content-type"] });
}
// Any readable stream (a request body, or one file of a website form — R6) → a stored upload.
async function saveFrom(org, keyId, src, policy, { declared = 0, contentType = "" } = {}) {
  const lim = limits(policy);
  if (lim.videoOff && /^video\//.test(String(contentType || ""))) throw VIDEO_OFF();
  if (declared > lim.any) throw tooLarge(null, lim.any);
  await roomFor(declared || lim.any);
  const rec = new AppMedia({ organization: org, key: keyId || undefined, state: "uploading", expiresAt: new Date(Date.now() + 3600000) });
  const tmp = tmpPath(rec._id);
  await fsp.mkdir(path.dirname(tmp), { recursive: true });
  const m = meter(lim.any, () => tooLarge(null, lim.any));
  try {
    await pipeline(src, m, fs.createWriteStream(tmp, { flags: "wx", mode: 0o600 }));
    if (!m.count()) throw err(400, "empty_upload", "Send the file's bytes as the request body (Content-Type: image/jpeg, video/mp4 …)");
    return await finish(rec, tmp, m.head(), m.count(), lim);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    if (e.code === "ERR_STREAM_PREMATURE_CLOSE" || e.code === "ECONNRESET") throw err(400, "upload_interrupted", "The upload was cut off — send it again, or use a resumable upload");
    throw e;
  }
}

/* ---------- resumable: a session, then chunks ---------- */
async function startSession(org, keyId, { size, content_type }, policy) {
  const lim = limits(policy);
  const kind = /^video\//.test(content_type || "") ? "video" : /^image\//.test(content_type || "") ? "image" : null;
  if (!kind) throw UNSUPPORTED();
  if (kind === "video" && lim.videoOff) throw VIDEO_OFF();
  if (size > lim[kind]) throw tooLarge(kind, lim[kind]);
  await roomFor(size);
  const rec = await AppMedia.create({ organization: org, key: keyId || undefined, state: "uploading", kind, size, received: 0, expiresAt: new Date(Date.now() + SESSION_HOURS * 3600000) });
  await fsp.mkdir(path.join(DIR, "tmp"), { recursive: true });
  await fsp.writeFile(tmpPath(rec._id), Buffer.alloc(0), { flag: "wx", mode: 0o600 });
  return sessionOut(rec);
}
function sessionOut(r) {
  return { id: String(r._id), state: r.state === "ready" ? "complete" : r.state, size: r.size, received: r.received, chunk_size: CHUNK, expires_at: r.expiresAt ? r.expiresAt.toISOString() : null };
}
async function session(org, id) {
  if (!mongoose.isValidObjectId(id)) return null;
  const r = await AppMedia.findOne({ _id: id, organization: org });
  if (r && r.state === "uploading" && r.expiresAt && r.expiresAt < new Date()) {
    r.state = "expired";
    await r.save();
    await fsp.rm(tmpPath(r._id), { force: true }).catch(() => {});
  }
  return r;
}

const busy = new Set(); // one chunk at a time per upload (single process)
// Content-Range: bytes <start>-<end>/<total>. The chunk must start exactly where the upload stands.
async function putChunk(org, id, req, policy) {
  const r = await session(org, id);
  if (!r) throw err(404, "upload_not_found", "Upload not found");
  if (r.state === "ready") return { done: true, out: sessionOut(r), media: { id: String(r._id), kind: r.kind, type: r.type, size: r.size } };
  if (r.state === "expired") throw err(410, "upload_expired", "This upload expired — start a new one");
  const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(String(req.headers["content-range"] || ""));
  if (!m) throw err(400, "content_range_required", "Send Content-Range: bytes <start>-<end>/<total>");
  const [start, end, total] = m.slice(1).map(Number);
  if (total !== r.size) throw err(400, "wrong_total", `This upload is ${r.size} bytes`);
  if (start !== r.received) throw err(409, "wrong_offset", `Send the bytes from ${r.received}`, { details: [{ field: "received", message: String(r.received) }] });
  const len = end - start + 1;
  if (end < start || end >= total || len > CHUNK) throw err(400, "bad_range", `Chunks are 1 byte to ${CHUNK / MB} MB, inside the file`);
  if (busy.has(String(r._id))) throw err(409, "chunk_in_progress", "Another chunk of this upload is still arriving");
  busy.add(String(r._id));
  const tmp = tmpPath(r._id);
  try {
    const before = (await fsp.stat(tmp)).size;
    if (before !== r.received) await fsp.truncate(tmp, r.received); // a cut-off chunk left extra bytes: drop them
    const mt = meter(len, () => err(400, "bad_range", "More bytes than the Content-Range says"));
    try {
      await pipeline(req, mt, fs.createWriteStream(tmp, { flags: "a" }));
    } catch (e) {
      await fsp.truncate(tmp, r.received).catch(() => {});
      if (e.status) throw e;
      throw err(400, "upload_interrupted", `The chunk was cut off — send the bytes from ${r.received} again`);
    }
    if (mt.count() !== len) {
      await fsp.truncate(tmp, r.received).catch(() => {});
      throw err(400, "bad_range", `Got ${mt.count()} bytes, Content-Range says ${len}`);
    }
    if (start === 0 && sniff(mt.head())?.kind === "video" && limits(policy).videoOff) {
      await fsp.truncate(tmp, 0).catch(() => {});
      throw VIDEO_OFF();
    }
    if (start === 0 && !sniff(mt.head())) {
      await fsp.truncate(tmp, 0).catch(() => {});
      throw UNSUPPORTED();
    }
    r.received = end + 1;
    await r.save();
    if (r.received < r.size) return { done: false, out: sessionOut(r) };
    try {
      const media = await finish(r, tmp, await readHead(tmp), r.size, limits(policy));
      return { done: true, out: sessionOut(r), media };
    } catch (e) {
      r.state = "expired";
      await r.save();
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  } finally {
    busy.delete(String(r._id));
  }
}

/* ---------- reading ---------- */
const gridfs = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "app_media" }); // uploads made before files moved to disk (test copy only)

async function info(org, id) {
  if (!mongoose.isValidObjectId(id)) return null;
  const r = await AppMedia.findOne({ _id: id, organization: org, state: "ready" }).lean();
  if (r) return { id: String(r._id), kind: r.kind, type: r.type, size: r.size, attached: !!r.attached, name: path.basename(r.file) };
  const f = (await gridfs().find({ _id: new mongoose.Types.ObjectId(id) }).toArray())[0];
  if (!f || String(f.metadata?.organization) !== String(org)) return null;
  return { id: String(f._id), kind: f.metadata.kind, type: f.metadata.type, size: f.metadata.size || f.length, attached: !!f.metadata.attached, name: f.filename };
}
async function markAttached(ids) {
  const oids = ids.map((i) => new mongoose.Types.ObjectId(i));
  await AppMedia.updateMany({ _id: { $in: oids } }, { $set: { attached: true } });
  await mongoose.connection.db.collection("app_media.files").updateMany({ _id: { $in: oids } }, { $set: { "metadata.attached": true } });
}

// Sends a file; supports Range so a long video can be played and skipped through in the browser.
async function stream(id, res, { req, download = false } = {}) {
  const notFound = () => res.status(404).json({ error: { code: "not_found", message: "File not found" } });
  if (!mongoose.isValidObjectId(id)) return notFound();
  const r = await AppMedia.findOne({ _id: id, state: "ready" }).lean();
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (!r) {
    const f = (await gridfs().find({ _id: new mongoose.Types.ObjectId(id) }).toArray())[0];
    if (!f) return notFound();
    res.setHeader("Content-Type", f.metadata?.type || "application/octet-stream");
    res.setHeader("Content-Length", String(f.length));
    res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${f.filename}"`);
    return gridfs().openDownloadStream(f._id).pipe(res);
  }
  const file = path.join(DIR, r.file);
  let st;
  try {
    st = await fsp.stat(file);
  } catch {
    return notFound();
  }
  res.setHeader("Content-Type", r.type);
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${path.basename(r.file)}"`);
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req?.headers?.range || ""));
  let start = 0;
  let end = st.size - 1;
  if (m && (m[1] || m[2])) {
    if (m[1]) {
      start = Number(m[1]);
      if (m[2]) end = Math.min(Number(m[2]), st.size - 1);
    } else start = Math.max(0, st.size - Number(m[2]));
    if (start > end || start >= st.size) {
      res.setHeader("Content-Range", `bytes */${st.size}`);
      return res.status(416).end();
    }
    res.status(206).setHeader("Content-Range", `bytes ${start}-${end}/${st.size}`);
  }
  res.setHeader("Content-Length", String(end - start + 1));
  fs.createReadStream(file, { start, end }).on("error", () => res.destroy()).pipe(res);
}

// Hourly: unfinished resumable uploads past their 24 h are marked expired and their partial bytes removed.
async function expireSessions() {
  const old = await AppMedia.find({ state: "uploading", expiresAt: { $lt: new Date() } }).limit(500);
  for (const r of old) {
    r.state = "expired";
    await r.save();
    await fsp.rm(tmpPath(r._id), { force: true }).catch(() => {});
  }
}

module.exports = { sniff, saveStream, saveFrom, limits, startSession, putChunk, session, sessionOut, info, markAttached, stream, expireSessions, freeBytes, DIR, CHUNK, HARD_MAX };
