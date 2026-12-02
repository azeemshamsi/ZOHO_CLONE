/**
 * Superadmin → Backups: check a backup and restore ONE company from it (like restoring a company in Tally).
 *
 * Restore puts the company's data back as it was in the backup: everything entered after the backup's date is
 * replaced. Before it starts, a fresh backup of the current data is taken (and copied to Google Drive), so a wrong
 * restore can itself be undone. Logins, users and roles, and saved connections (Shopify, Amazon, couriers, email,
 * GST software…) are not touched, so nobody is locked out and no credentials go back to old values.
 * The app restarts itself when the restore finishes.
 */
const B = require("./backup");
const { unpack } = require("./backupBundle");

// Not restored: logins / access, credentials, the app's own records.
const KEEP = new Set(["users", "memberships", "roles", "auditlogs", "tokens", "devices", "subscribers", "plans", "backup_status", "migrations", "migration_reports", "integrations", "gspaccounts", "shopifystores", "amazonaccounts", "flipkartaccounts", "courieraccounts", "marketingconfigs", "bankfeeds", "pincodelookups"]);
const idStr = (v) => (v && typeof v === "object" && v.$oid ? v.$oid : v && typeof v.toHexString === "function" ? v.toHexString() : String(v ?? ""));

// Decrypt and check every collection of a one-file backup → Map name → docs.
function open(buf) {
  const c = B.config();
  if (!c.key) throw new Error("The server's BACKUP_KEY is missing");
  const key = B.backupKey(c.key);
  const { manifest, get } = unpack(buf);
  const data = new Map();
  for (const col of manifest.collections) {
    const enc = get(col.name);
    if (!enc || B.sha256(enc) !== col.sha256) throw new Error(`The file is damaged (${col.name} doesn't match its checksum)`);
    let gz;
    try {
      gz = B.decryptBlob(enc, key);
    } catch {
      throw new Error("This backup was made with a different key (BACKUP_KEY) — it can't be opened on this server");
    }
    const docs = B.loadDocs(gz);
    if (docs.length !== col.count) throw new Error(`The file is damaged (${col.name}: ${docs.length} records, expected ${col.count})`);
    data.set(col.name, docs);
  }
  return { manifest, data };
}

const orgOf = (d) => idStr(d.organization ?? d.metadata?.organization);

// What's in the backup, company by company.
function summary(buf) {
  const { manifest, data } = open(buf);
  const orgs = data.get("organizations") || [];
  const count = (name, org) => (data.get(name) || []).filter((d) => orgOf(d) === org).length;
  const companies = orgs.map((o) => {
    const id = idStr(o._id);
    const inv = (data.get("invoices") || []).filter((d) => orgOf(d) === id).sort((a, b) => new Date(b.date) - new Date(a.date));
    const bills = (data.get("bills") || []).filter((d) => orgOf(d) === id).sort((a, b) => new Date(b.date) - new Date(a.date));
    return {
      _id: id,
      name: o.name,
      gstin: o.gstin || "",
      invoices: inv.length,
      lastInvoice: inv[0] ? { number: inv[0].invoiceNumber, date: inv[0].date } : null,
      bills: bills.length,
      lastBill: bills[0] ? { number: bills[0].billNumber, date: bills[0].date } : null,
      items: count("items", id),
      customers: count("customers", id),
      vendors: count("vendors", id),
      payments: count("payments", id) + count("vendorpayments", id),
      orders: count("shopifyorders", id),
    };
  });
  return { createdAt: manifest.createdAt, folder: manifest.folder, records: manifest.totalRecords, companies };
}

async function restoreCompany(buf, orgId, { onStep = () => {} } = {}) {
  const mongoose = require("mongoose");
  const db = mongoose.connection.db;
  const org = String(orgId);
  onStep("Checking the backup file");
  const { manifest, data } = open(buf);
  if (!(data.get("organizations") || []).some((o) => idStr(o._id) === org)) throw new Error("This company isn't in the backup");
  // 1. A fresh backup of the data as it is now (so this restore can be undone).
  if (B.config().configured) {
    onStep("Taking a safety backup of the current data first");
    const r = await B.runBackup();
    if (!r?.ok) throw new Error(`Couldn't take the safety backup first (${r?.reason || r?.error || "unknown"}) — nothing was restored`);
  }
  // 2. Replace the company's records, collection by collection.
  const oid = new mongoose.Types.ObjectId(org);
  const orgMatch = { $in: [oid, org] };
  const done = [];
  const names = [...data.keys()].filter((n) => !KEEP.has(n) && !n.endsWith(".chunks"));
  let i = 0;
  for (const name of names) {
    onStep(`Restoring ${name} (${++i} of ${names.length})`);
    const coll = db.collection(name);
    if (name === "organizations") {
      const doc = data.get(name).find((o) => idStr(o._id) === org);
      await coll.replaceOne({ _id: oid }, doc, { upsert: true });
      done.push({ name, count: 1 });
      continue;
    }
    if (name.endsWith(".files")) {
      // Uploaded files (GridFS): the file records and their chunks.
      const base = name.slice(0, -6);
      const now = await coll.find({ "metadata.organization": orgMatch }, { projection: { _id: 1 } }).toArray();
      await db.collection(`${base}.chunks`).deleteMany({ files_id: { $in: now.map((f) => f._id) } });
      await coll.deleteMany({ _id: { $in: now.map((f) => f._id) } });
      const files = data.get(name).filter((f) => orgOf(f) === org);
      const ids = new Set(files.map((f) => idStr(f._id)));
      const chunks = (data.get(`${base}.chunks`) || []).filter((c) => ids.has(idStr(c.files_id)));
      for (let k = 0; k < files.length; k += 500) await coll.insertMany(files.slice(k, k + 500), { ordered: false });
      for (let k = 0; k < chunks.length; k += 200) await db.collection(`${base}.chunks`).insertMany(chunks.slice(k, k + 200), { ordered: false });
      done.push({ name: base, count: files.length });
      continue;
    }
    const docs = data.get(name).filter((d) => d.organization !== undefined && orgOf(d) === org);
    const hasOrgField = data.get(name).some((d) => d.organization !== undefined) || (await coll.findOne({ organization: { $exists: true } }, { projection: { _id: 1 } }));
    if (!hasOrgField) continue; // shared tables (not one company's)
    await coll.deleteMany({ organization: orgMatch });
    for (let k = 0; k < docs.length; k += 500) await coll.insertMany(docs.slice(k, k + 500), { ordered: false });
    if (docs.length) done.push({ name, count: docs.length });
  }
  return { backup: manifest.folder, createdAt: manifest.createdAt, collections: done.length, records: done.reduce((s, x) => s + x.count, 0) };
}

module.exports = { open, summary, restoreCompany, KEEP };
