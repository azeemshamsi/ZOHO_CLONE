/**
 * Sales ledger for Store (Shopify) invoices, as in Tally: one sales ledger per GST rate × registered / unregistered
 * buyer × within the company's state / outside it, e.g. "Invoice Sale @ 18% Ex UP (Un Reg.)".
 *
 * Each invoice line posts to the ledger for its own GST rate (an order with a 5 % and an 18 % item is split over two
 * ledgers); the shipping line follows the rate it is taxed at. Registered = the invoice's customer has a GSTIN.
 * Within the state = place of supply is the company's own state.
 *
 * Which ledger: the company's saved choice (Store settings → Sales ledgers), else found by its name — the rate
 * ("18%"), "Ex UP" / "Ex U.P." / "Outside" for outside the state, "Un Reg" / "UnReg" / "Unregistered" for
 * unregistered. A combination with no ledger (or two ledgers that both fit) posts to Sales as before and is shown.
 */
const Account = require("../models/Account");
const Organization = require("../models/Organization");

const key = (rate, registered, inter) => `${Number(rate) || 0}|${registered ? "reg" : "unreg"}|${inter ? "inter" : "intra"}`;

// What a ledger name says: { rate, registered, inter } or null when it doesn't name a GST rate.
function parseName(name) {
  const s = String(name || "");
  const m = s.match(/(\d+(?:\.\d+)?)\s*%/);
  if (!m) return null;
  const compact = s.toLowerCase().replace(/[\s.()\-_]/g, "");
  const inter = /exup|exstate|outside|interstate|outofstate|igst/.test(compact);
  const registered = !/unreg|unregistered|b2c|consumer/.test(compact);
  return { rate: Number(m[1]), registered, inter };
}

// The company's income ledgers that name a GST rate, and the ledger chosen for each combination.
async function ledgerMap(org) {
  const accounts = await Account.find({ organization: org, group: { $in: ["Income", "Other Income"] }, active: { $ne: false } }, { name: 1, ledgerKind: 1 }).lean();
  const byKey = new Map();
  for (const a of accounts) {
    const p = a.ledgerKind === "sales" || /sale/i.test(a.name) ? parseName(a.name) : null;
    if (!p) continue;
    const k = key(p.rate, p.registered, p.inter);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(a);
  }
  const o = await Organization.findById(org, { storeSalesLedgers: 1 }).lean();
  const saved = o?.storeSalesLedgers || {};
  const names = new Map(accounts.map((a) => [String(a._id), a.name]));
  const out = new Map();
  for (const [k, list] of byKey) if (list.length === 1) out.set(k, { account: String(list[0]._id), name: list[0].name, how: "name" });
  for (const [k, id] of Object.entries(saved)) {
    if (!id) out.delete(k);
    else if (names.has(String(id))) out.set(k, { account: String(id), name: names.get(String(id)), how: "saved" });
  }
  // two ledgers fit the same combination and none is saved: don't guess
  const ambiguous = [...byKey].filter(([k, l]) => l.length > 1 && !saved[k]).map(([k, l]) => ({ key: k, ledgers: l.map((a) => a.name) }));
  return { map: out, ambiguous, accounts };
}

/**
 * Put each line's sales ledger on Store invoice lines. lines: invoice lineItems (taxRate set). Returns the lines
 * that found no ledger (they post to Sales), as text.
 */
function applyLedgers(map, lineItems, { registered, inter }) {
  const missing = new Set();
  for (const l of lineItems) {
    const hit = map.get(key(l.taxRate, registered, inter));
    if (hit) l.account = hit.account;
    else missing.add(`${l.taxRate}% ${registered ? "registered" : "unregistered"} ${inter ? "outside the state" : "within the state"}`);
  }
  return [...missing];
}

module.exports = { key, parseName, ledgerMap, applyLedgers };
