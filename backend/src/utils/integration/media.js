/**
 * Photos and videos from the app (returns, reviews): checked by size and by their actual bytes (not just the
 * declared type), kept in their own GridFS bucket.
 */
const mongoose = require("mongoose");
const bucket = () => new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: "app_media" });

function sniff(buf) {
  if (buf.length < 12) return null;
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

async function save(org, keyId, buf, policy) {
  const s = sniff(buf);
  if (!s) throw Object.assign(new Error("Only JPEG, PNG, WEBP, HEIC photos and MP4 / MOV videos"), { status: 415, code: "unsupported_type" });
  const max = (s.kind === "video" ? policy.uploads.videoMaxMb : policy.uploads.imageMaxMb) * 1024 * 1024;
  if (buf.length > max) throw Object.assign(new Error(`${s.kind === "video" ? "Videos" : "Photos"} can be up to ${max / 1048576} MB`), { status: 413, code: "too_large" });
  const id = new mongoose.Types.ObjectId();
  await new Promise((resolve, reject) => {
    const up = bucket().openUploadStreamWithId(id, `app-${id}.${s.ext}`, { metadata: { organization: String(org), key: String(keyId || ""), kind: s.kind, type: s.type, size: buf.length, attached: false } });
    up.on("finish", resolve).on("error", reject);
    up.end(buf);
  });
  return { id: String(id), kind: s.kind, type: s.type, size: buf.length };
}

async function info(org, id) {
  if (!mongoose.isValidObjectId(id)) return null;
  const f = (await bucket().find({ _id: new mongoose.Types.ObjectId(id) }).toArray())[0];
  if (!f || String(f.metadata?.organization) !== String(org)) return null;
  return { id: String(f._id), kind: f.metadata.kind, type: f.metadata.type, size: f.metadata.size || f.length, attached: !!f.metadata.attached, name: f.filename };
}
async function markAttached(ids) {
  const db = mongoose.connection.db.collection("app_media.files");
  for (const id of ids) await db.updateOne({ _id: new mongoose.Types.ObjectId(id) }, { $set: { "metadata.attached": true } });
}
async function stream(id, res, { download = false } = {}) {
  const f = (await bucket().find({ _id: new mongoose.Types.ObjectId(id) }).toArray())[0];
  if (!f) return res.status(404).json({ error: { code: "not_found", message: "File not found" } });
  res.setHeader("Content-Type", f.metadata?.type || "application/octet-stream");
  res.setHeader("Content-Length", String(f.length));
  res.setHeader("Content-Disposition", `${download ? "attachment" : "inline"}; filename="${f.filename}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  bucket().openDownloadStream(f._id).pipe(res);
}

module.exports = { sniff, save, info, markAttached, stream };
