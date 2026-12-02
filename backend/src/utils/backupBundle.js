/**
 * One-file backup ("OrdexaGo-backup-<date>.oxbk"): the nightly backup's encrypted collection files packed together,
 * so a laptop / Google Drive copy is a single file. Layout: "OXPK1" | header length (4 bytes, big-endian) |
 * header JSON (manifest + each collection's offset and length) | the encrypted blobs one after another.
 * The blobs stay encrypted with BACKUP_KEY: the file is useless without the server's key.
 */
const MAGIC = Buffer.from("OXPK1");

function pack(manifest, blobs) {
  let offset = 0;
  const parts = [];
  const cols = manifest.collections.map((c) => {
    const b = blobs.get(c.name);
    const out = { ...c, offset, length: b.length };
    offset += b.length;
    parts.push(b);
    return out;
  });
  const header = Buffer.from(JSON.stringify({ ...manifest, collections: cols }), "utf8");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(header.length);
  return Buffer.concat([MAGIC, len, header, ...parts]);
}

function unpack(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 9 || !buf.subarray(0, 5).equals(MAGIC)) throw new Error("This isn't an OrdexaGo backup file (.oxbk)");
  const n = buf.readUInt32BE(5);
  const manifest = JSON.parse(buf.subarray(9, 9 + n).toString("utf8"));
  const base = 9 + n;
  const get = (name) => {
    const c = manifest.collections.find((x) => x.name === name);
    if (!c) return null;
    return buf.subarray(base + c.offset, base + c.offset + c.length);
  };
  return { manifest, get };
}

module.exports = { pack, unpack };
