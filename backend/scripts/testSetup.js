/**
 * Test copy only: the admin login (from the TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD GitHub secrets, passed in by the
 * deploy) and made-up data — products, customers and orders covering every case the customer app needs.
 * Refuses to run unless SANDBOX=1 and the database is on this machine (never the live Oracle database).
 *   node scripts/testSetup.js            admin + data (data only once)
 */
require("../src/config/env");
const sandbox = require("../src/config/sandbox");
const uri = process.env.MONGODB_URI || "";
const host = (() => {
  try {
    return new URL(uri).hostname;
  } catch {
    return "";
  }
})();
if (!sandbox.on || !["127.0.0.1", "localhost"].includes(host)) {
  console.error("testSetup: refused — only for the test copy (SANDBOX=1, local database)");
  process.exit(1);
}
const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

async function main() {
  await mongoose.connect(uri);
  const Organization = require("../src/models/Organization");
  const User = require("../src/models/User");
  const Membership = require("../src/models/Membership");
  const ShopifyStore = require("../src/models/ShopifyStore");
  const Item = require("../src/models/Item");
  const ShopifyOrder = require("../src/models/ShopifyOrder");
  const CourierAccount = require("../src/models/CourierAccount");
  const PincodeLookup = require("../src/models/PincodeLookup");
  const { normalise, upsert } = require("../src/utils/shopify/sync");
  const { fakeOrder } = require("../src/utils/integration/fakeShopify");
  const { advance } = require("../src/utils/integration/sandboxOps");
  const R = require("../src/utils/integration/rules");

  let org = await Organization.findOne({ name: "Wooden Twist India — TEST" });
  if (!org) org = await Organization.create({ name: "Wooden Twist India — TEST", state: "09", email: "test@example.com", address: { state: "09", city: "Saharanpur" } });

  const email = String(process.env.TEST_ADMIN_EMAIL || "").trim().toLowerCase();
  const pw = String(process.env.TEST_ADMIN_PASSWORD || "");
  if (email && pw) await admin(email, pw).catch((e) => console.log(`testSetup: test admin NOT set — ${e.message}. Change the TEST_ADMIN_PASSWORD secret in GitHub and deploy again.`));
  else console.log("testSetup: TEST_ADMIN_EMAIL / TEST_ADMIN_PASSWORD not set — no admin login yet");
  async function admin(email, pw) {
    let u = await User.findOne({ email });
    const P = require("../src/utils/password");
    if (!u) {
      u = new User({ name: "Test admin", email, organization: org._id, verified: true, superadmin: true });
      await P.setPassword(u, pw);
      await u.save();
      console.log("testSetup: test admin created");
    } else if (!u.password || !(await bcrypt.compare(pw, u.password))) {
      await P.setPassword(u, pw);
      u.superadmin = true;
      await u.save();
      console.log("testSetup: test admin password updated");
    }
    if (!(await Membership.exists({ user: u._id, organization: org._id }))) await Membership.create({ user: u._id, organization: org._id, role: "admin", status: "active" });
  }

  if (!(await ShopifyStore.exists({ organization: org._id }))) await ShopifyStore.create({ organization: org._id, shop: "sandbox-woodentwist.myshopify.com", shopName: "Wooden Twist (TEST)", connected: false, autoSync: false });
  await R.policyOf(org._id);
  // Video limit raised from 50 to 300 MB (Dec 2026): move the test policy along if it still has the old default.
  await require("../src/models/Integration_App").AppPolicy.updateOne({ organization: org._id, "uploads.videoMaxMb": 50 }, { $set: { "uploads.videoMaxMb": 300 } });
  // Photos only (India, 4 Dec 2026): videos off, at least one photo — moved once on the test policy.
  await require("../src/models/Integration_App").AppPolicy.updateOne({ organization: org._id, "returns.videoAllowed": { $exists: false } }, { $set: { "returns.videoAllowed": false, "returns.videoRequired": false, "returns.photoRequired": true, "returns.minPhotos": 1 } });
  if (!(await CourierAccount.exists({ organization: org._id }))) await CourierAccount.create({ organization: org._id, carrier: "custom", name: "Test Courier", active: true, rateCard: { enabled: true, default_zone: "A", zones: [{ zone: "A", slabs: [{ up_to_kg: 10, price: 100 }], additional_per_kg: 10 }] } });
  for (const [pincode, state, district] of [["247001", "Uttar Pradesh", "Saharanpur"], ["110001", "Delhi", "New Delhi"], ["560001", "Karnataka", "Bangalore"], ["400001", "Maharashtra", "Mumbai"], ["700001", "West Bengal", "Kolkata"]])
    await PincodeLookup.updateOne({ pincode }, { $set: { pincode, state, district, at: new Date() } }, { upsert: true });

  if (await ShopifyOrder.exists({ organization: org._id })) {
    console.log("testSetup: test data already there");
    return mongoose.disconnect();
  }
  const products = [
    { sku: "TEST-CHAIR-01", name: "Sheesham Accent Chair (TEST)", price: 8999, virtual: 12 },
    { sku: "TEST-TABLE-02", name: "Marble Top Coffee Table (TEST)", price: 12999, virtual: 5 },
    { sku: "TEST-SHELF-03", name: "Wall Shelf Set of 3 (TEST)", price: 1999, virtual: 40 },
    { sku: "TEST-LAMP-04", name: "Brass Table Lamp (TEST)", price: 2499, virtual: 0 },
    { sku: "TEST-SALE-05", name: "Side Table — SALE (TEST)", price: 3999, virtual: 8, tags: ["sale"] },
    { sku: "TEST-CUSTOM-06", name: "Custom-made Bookcase (TEST)", price: 24999, virtual: 2, tags: ["custom-made"] },
  ];
  for (const p of products) if (!(await Item.exists({ organization: org._id, sku: p.sku }))) await Item.create({ organization: org._id, name: p.name, sku: p.sku, rate: Math.round(p.price / 1.18), virtualStock: p.virtual, trackInventory: false, active: true, source: "ordexago" });
  const P = Object.fromEntries(products.map((p) => [p.sku, p]));
  const line = (sku, extra = {}) => ({ sku, title: P[sku].name, price: P[sku].price, quantity: 1, tags: P[sku].tags || [], ...extra });

  // name, phone, payment, lines, minutes ago, then where it goes
  const cases = [
    ["Asha Verma", "9000000001", "cod_tagged", [line("TEST-CHAIR-01")], 20, []], // new COD, still cancellable
    ["Asha Verma", "9000000001", "prepaid_cashfree", [line("TEST-SHELF-03", { quantity: 2 })], 5 * 24 * 60, ["shipped", "out_for_delivery"]],
    ["Rahul Mehta", "+91 90000 00002", "cod_tagged", [line("TEST-TABLE-02")], 9 * 24 * 60, ["shipped", "delivered", "cod_paid"], { deliveredDaysAgo: 2 }], // COD tag, paid on delivery → still COD
    ["Rahul Mehta", "09000000002", "store_credit_cod", [line("TEST-LAMP-04")], 8 * 24 * 60, ["shipped", "delivered"], { deliveredDaysAgo: 3 }], // partial: store credit + COD
    ["Neha Singh", "9000000003", "store_credit_online", [line("TEST-CHAIR-01")], 12 * 24 * 60, ["shipped", "delivered"], { deliveredDaysAgo: 10 }], // paid; outside 7-day window
    ["Neha Singh", "9000000003", "cod", [line("TEST-SALE-05", { discount: 800 })], 6 * 24 * 60, ["shipped", "delivered"], { deliveredDaysAgo: 1 }], // sale item: replacement only
    ["Imran Khan", "9000000004", "prepaid_cashfree", [line("TEST-CUSTOM-06")], 7 * 24 * 60, ["shipped", "delivered"], { deliveredDaysAgo: 2 }], // custom-made
    ["Imran Khan", "9000000004", "cod_tagged", [line("TEST-SHELF-03")], 4 * 24 * 60, ["shipped", "rto"]],
    ["Pooja Nair", "9000000005", "prepaid_cashfree", [line("TEST-TABLE-02"), line("TEST-SHELF-03")], 2 * 60, ["packed"]], // past 1 hour
    ["Pooja Nair", "9000000005", "prepaid_cashfree", [line("TEST-LAMP-04")], 10, []], // prepaid, cancellable → refund flagged
    ["Vikram Rao", "9000000006", "cod_tagged", [line("TEST-SALE-05", { discount: 800 })], 15, []], // sale: can't cancel
    ["Vikram Rao", "9000000006", "cod", [line("TEST-CHAIR-01")], 3 * 24 * 60, ["ready_to_ship"]], // courier booked
  ];
  let n = 900100;
  for (const [name, phone, pay, lines, minsAgo, steps, opt = {}] of cases) {
    const raw = fakeOrder({ number: ++n, phone, name, email: `${name.split(" ")[0].toLowerCase()}@example.com`, lines, pay, createdAt: new Date(Date.now() - minsAgo * 60000) });
    await upsert(org._id, normalise(raw));
    const o = await ShopifyOrder.findOne({ organization: org._id, shopifyId: raw.id });
    const total = steps.length;
    for (let i = 0; i < total; i++) {
      const s = steps[i];
      const daysAgo = s === "delivered" ? opt.deliveredDaysAgo || 0 : Math.max(0, (opt.deliveredDaysAgo || 0) + (total - i));
      await advance(o, s, { daysAgo });
    }
  }
  console.log(`testSetup: made-up data created (${products.length} products, ${cases.length} orders)`);
  await mongoose.disconnect();
}

main().catch((e) => {
  console.error(`testSetup failed: ${e.message}`);
  process.exit(1);
});
