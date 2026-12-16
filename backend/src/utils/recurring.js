/**
 * Recurring profiles: work out each occurrence date and create the documents that are due.
 * Runs when the server starts, every hour, and whenever someone opens a recurring list.
 */
const RecurringProfile = require("../models/RecurringProfile");
const { istToday } = require("./time");
const { round2 } = require("./http");

const iso = (d) => new Date(d).toISOString().slice(0, 10);

// The n-th occurrence (0 = start date). Months/years keep the start day, clamped to month end.
function occurrence(p, n) {
  const s = new Date(p.startDate);
  const step = n * (p.every || 1);
  if (p.unit === "day" || p.unit === "week") return new Date(s.getTime() + step * (p.unit === "week" ? 7 : 1) * 86400000);
  const months = p.unit === "year" ? step * 12 : step;
  const y = s.getUTCFullYear();
  const m = s.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(s.getUTCDate(), last)));
}

function refreshNext(p) {
  p.nextDate = occurrence(p, p.occurrences);
  if (p.endDate && p.nextDate > new Date(p.endDate) && p.status === "active") p.status = "expired";
  if (p.status === "expired" && (!p.endDate || p.nextDate <= new Date(p.endDate))) p.status = "active";
}

// Create one document for date `d`.
async function createOne(p, d) {
  const req = { org: p.organization };
  const t = { ...p.template };
  const date = iso(d);
  const due = iso(new Date(d.getTime() + (p.paymentTerms || 0) * 86400000));
  if (p.kind === "invoice") {
    const doc = await require("../routes/invoices").createInvoice(req, { ...t, date, dueDate: due, status: p.createAs === "draft" ? "draft" : "sent" });
    return { id: doc._id, number: doc.invoiceNumber, total: doc.total };
  }
  if (p.kind === "bill") {
    const billNumber = `${t.billNumber || "RB"}-${date.replace(/-/g, "")}`;
    const doc = await require("../routes/bills").createBill(req, { ...t, billNumber, date, dueDate: due, status: p.createAs === "draft" ? "draft" : "open" });
    return { id: doc._id, number: doc.billNumber, total: doc.total };
  }
  const doc = await require("../routes/expenses").createExpense(req, { ...t, date });
  return { id: doc._id, number: doc.reference || doc.category, total: doc.total };
}

// Create everything due up to today for one profile.
async function runProfile(p) {
  if (p.status !== "active") return 0;
  const today = istToday();
  let made = 0;
  for (let guard = 0; guard < 400; guard++) {
    const d = occurrence(p, p.occurrences);
    if (d > today) break;
    if (p.endDate && d > new Date(p.endDate)) break;
    try {
      const r = await createOne(p, d);
      p.history.push({ ...r, date: d });
      p.occurrences += 1;
      p.lastError = "";
      made++;
    } catch (e) {
      p.lastError = `${iso(d)}: ${e.message}`;
      break;
    }
  }
  refreshNext(p);
  await p.save();
  return made;
}

async function runDue(organization) {
  const q = { status: "active" };
  if (organization) q.organization = organization;
  const due = await RecurringProfile.find({ ...q, nextDate: { $lte: istToday() } });
  let made = 0;
  for (const p of due) made += await runProfile(p);
  return made;
}

function startScheduler() {
  const tick = () => {
    runDue().catch((e) => console.error("Recurring run failed:", e.message));
    require("./reminders").runReminders().catch((e) => console.error("Reminders failed:", e.message));
    require("./fx").autoRefresh().catch((e) => console.error("Exchange rates failed:", e.message));
    require("./amazon/orders").erasePii().catch((e) => console.error("Amazon buyer data erase failed:", e.message));
    require("./sellers").monthlyTick().catch((e) => console.error("Seller purchase orders failed:", e.message));
    require("./audit").purgeOld().catch((e) => console.error("Security log purge failed:", e.message));
  };
  setTimeout(tick, 5000);
  setInterval(tick, 60 * 60 * 1000).unref();
  // Store invoices: marked paid from their receipt ledger once delivered.
  require("./receiptLedgers").start();
  // Shopify: new orders every 15 minutes, courier tracking every 2 hours.
  const shopify = () => require("./shopify/sync").autoSyncAll().catch((e) => console.error("Shopify sync failed:", e.message));
  setTimeout(shopify, 20000);
  setInterval(shopify, 15 * 60 * 1000).unref();
  const amazon = () => require("./amazon/orders").autoSyncAll().catch((e) => console.error("Amazon sync failed:", e.message));
  setTimeout(amazon, 40000).unref();
  setInterval(amazon, 15 * 60 * 1000).unref();
  // Stock to Amazon (only accounts where it's turned on) every 15 minutes.
  const amazonStock = () => require("./amazon/inventory").syncAllStock().catch((e) => console.error("Amazon stock sync failed:", e.message));
  setTimeout(amazonStock, 150000).unref();
  setInterval(amazonStock, 15 * 60 * 1000).unref();
  // Seller Flex orders and stock (accounts where it's on) every 15 minutes.
  const amazonFlex = () => require("./amazon/flex").syncAll().catch((e) => console.error("Seller Flex sync failed:", e.message));
  setTimeout(amazonFlex, 200000).unref();
  setInterval(amazonFlex, 15 * 60 * 1000).unref();
  // Flipkart: orders every 15 minutes, stock (from Shopify) every 30 minutes.
  const flipkart = () => require("./flipkart/orders").autoSyncAll().catch((e) => console.error("Flipkart sync failed:", e.message));
  setTimeout(flipkart, 60000).unref();
  setInterval(flipkart, 15 * 60 * 1000).unref();
  const flipkartStock = () => require("./flipkart/inventory").syncAllStock().catch((e) => console.error("Flipkart stock sync failed:", e.message));
  setTimeout(flipkartStock, 120000).unref();
  setInterval(flipkartStock, 30 * 60 * 1000).unref();
  setInterval(() => require("./amazon/ship").trackAllEasyShip().catch((e) => console.error("Easy Ship tracking failed:", e.message)), 2 * 60 * 60 * 1000).unref();
  setTimeout(() => require("./shopify/productStatus").refreshAll().catch(() => {}), 3 * 60 * 1000).unref();
  setInterval(() => require("./shopify/productStatus").refreshAll().catch((e) => console.error("Shopify product status failed:", e.message)), 6 * 60 * 60 * 1000).unref();
  setInterval(() => require("./shopify/inventory").pushAll().catch((e) => console.error("Inventory sync failed:", e.message)), 30 * 60 * 1000).unref();
  // Every courier shipment (all couriers), hourly; status changes go on to Shopify.
  setTimeout(() => require("./shopify/ship").trackAll().catch(() => {}), 5 * 60 * 1000).unref();
  setInterval(() => require("./shopify/ship").trackAll().catch((e) => console.error("Courier tracking failed:", e.message)), 60 * 60 * 1000).unref();
  setInterval(() => require("./shopify/sync").refreshAllDeliveries().catch((e) => console.error("Shopify delivery check failed:", e.message)), 2 * 60 * 60 * 1000).unref();
  // Bank statements emailed by the bank: every 15 minutes.
  const bankFeed = () => require("./bankFeed").runAll().catch((e) => console.error("Bank email import failed:", e.message));
  setTimeout(bankFeed, 90000).unref();
  setInterval(bankFeed, 15 * 60 * 1000).unref();
  // Inbox & marketing: WhatsApp order updates, Gmail polling, campaigns, consent sync, retention.
  require("./marketing/scheduler").start();
  // Encrypted off-site backup, nightly at 02:00 IST (only when the OCI_BACKUP_* / BACKUP_KEY settings exist).
  require("./backup").startSchedule();
  // Once shortly after start: orders delivered in Shopify but still "shipped" here catch up.
  setTimeout(() => require("./shopify/sync").refreshAllDeliveries().catch(() => {}), 60 * 1000).unref();
}

module.exports = { occurrence, refreshNext, runProfile, runDue, startScheduler, round2 };
