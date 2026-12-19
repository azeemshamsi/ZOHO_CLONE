// A tiny in-memory stand-in for a Mongoose model (for unit tests without a database): enough of find / findOne /
// create / updateOne / updateMany / exists / countDocuments / deleteOne / findById, with $in $ne $gt $lt $exists.
const mongoose = require("mongoose");

const get = (o, path) => String(path).split(".").reduce((x, k) => (x == null ? x : x[k]), o);
const eq = (a, b) => String(a) === String(b);
function match(doc, q = {}) {
  return Object.entries(q).every(([k, cond]) => {
    if (k === "$or") return cond.some((x) => match(doc, x));
    const v = get(doc, k);
    if (cond && typeof cond === "object" && !(cond instanceof Date) && !mongoose.isValidObjectId(cond) && Object.keys(cond).some((x) => x.startsWith("$"))) {
      return Object.entries(cond).every(([op, c]) => {
        if (op === "$in") return c.some((x) => eq(x, v));
        if (op === "$ne") return !eq(v, c);
        if (op === "$gt") return v != null && v > c;
        if (op === "$lt") return v != null && v < c;
        if (op === "$lte") return v != null && v <= c;
        if (op === "$gte") return v != null && v >= c;
        if (op === "$nin") return !c.some((x) => eq(x, v));
        if (op === "$exists") return (v !== undefined) === !!c;
        throw new Error(`fake: ${op}`);
      });
    }
    if (cond === null) return v == null;
    return Array.isArray(v) ? v.some((x) => eq(x, cond)) : eq(v, cond);
  });
}
function setPath(o, path, val) {
  const ks = path.split(".");
  let x = o;
  for (const k of ks.slice(0, -1)) x = x[k] = x[k] && typeof x[k] === "object" ? x[k] : {};
  x[ks[ks.length - 1]] = val;
}

function install(Model, { unique } = {}) {
  const rows = [];
  const wrap = (r) => (r ? { ...r, toObject: () => ({ ...r }), save: async function () { Object.assign(r, strip(this)); return this; } } : null);
  const strip = (d) => Object.fromEntries(Object.entries(d).filter(([k, v]) => typeof v !== "function"));
  const chain = (list, single) => {
    const c = {
      sort(s) {
        const keys = Object.entries(s);
        const cmp = (x, y) => (x > y ? 1 : x < y ? -1 : 0);
        list.sort((a, b) => {
          for (const [k, dir] of keys) {
            const r = k === "_id" ? cmp(String(get(a, k)), String(get(b, k))) : cmp(get(a, k), get(b, k));
            if (r) return r * dir;
          }
          return 0;
        });
        return c;
      },
      limit(n) {
        list = list.slice(0, n);
        return c;
      },
      lean: async () => (single ? (list[0] ? { ...list[0] } : null) : list.map((r) => ({ ...r }))),
      then: (ok, bad) => Promise.resolve(single ? wrap(list[0]) : list.map(wrap)).then(ok, bad),
    };
    return c;
  };
  Model.find = (q) => chain(rows.filter((r) => match(r, q)), false);
  Model.findOne = (q) => chain(rows.filter((r) => match(r, q)), true);
  Model.findById = (id) => chain(rows.filter((r) => eq(r._id, id)), true);
  Model.exists = async (q) => (rows.some((r) => match(r, q)) ? { _id: 1 } : null);
  Model.countDocuments = async (q) => rows.filter((r) => match(r, q)).length;
  Model.create = async (d) => {
    if (unique && rows.some((x) => unique.every((k) => eq(get(x, k), get(d, k))))) throw Object.assign(new Error("E11000 duplicate key"), { code: 11000 });
    const r = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...d };
    rows.push(r);
    return wrap(r);
  };
  const upd = (r, u) => {
    for (const [k, v] of Object.entries(u.$set || {})) setPath(r, k, v);
    for (const [k, v] of Object.entries(u.$inc || {})) setPath(r, k, (get(r, k) || 0) + v);
    for (const [k, v] of Object.entries(u.$push || {})) setPath(r, k, [...(get(r, k) || []), v]);
    for (const [k, v] of Object.entries(u.$addToSet || {})) if (!(get(r, k) || []).some((x) => eq(x, v))) setPath(r, k, [...(get(r, k) || []), v]);
  };
  Model.updateOne = async (q, u, opt = {}) => {
    const r = rows.find((x) => match(x, q));
    if (r) upd(r, u);
    else if (opt.upsert) rows.push(Object.assign({ _id: new mongoose.Types.ObjectId() }, q, u.$set || {}));
    return { matchedCount: r ? 1 : 0, modifiedCount: r ? 1 : 0 };
  };
  Model.updateMany = async (q, u) => {
    const list = rows.filter((x) => match(x, q));
    list.forEach((r) => upd(r, u));
    return { matchedCount: list.length };
  };
  Model.deleteOne = async (q) => {
    const i = rows.findIndex((x) => match(x, q));
    if (i >= 0) rows.splice(i, 1);
  };
  Model.deleteMany = async (q) => {
    let n = 0;
    for (let i = rows.length - 1; i >= 0; i--) if (match(rows[i], q)) (rows.splice(i, 1), n++);
    return { deletedCount: n };
  };
  Model.findOneAndUpdate = async (q, u) => {
    const r = rows.find((x) => match(x, q));
    if (r) upd(r, u);
    return wrap(r);
  };
  return rows;
}

module.exports = { install, match };
