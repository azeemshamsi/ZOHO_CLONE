/**
 * One-time data changes, run at start-up. Each runs once per database (recorded in `migrations`).
 */
const mongoose = require("mongoose");

const MIGRATIONS = [
  {
    // Shopify stock sync per item used to start on; it now starts off until the user turns it on.
    id: "2026-11-item-shopify-sync-off",
    run: async () => {
      const Item = require("../models/Item");
      await Item.updateMany(
        { shopifySync: { $ne: false }, shopifySyncByUser: { $ne: true } },
        { $set: { shopifySync: false } },
      );
    },
  },
  {
    // Shopify orders paid "manual" / pending or tagged COD (e.g. "CASHFREE - COD") were taken as prepaid.
    id: "2026-11-shopify-cod-from-tags-and-pending",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const rx = /\bcod\b|cash on delivery|cash_on_delivery|cash-on-delivery/i;
      const list = await ShopifyOrder.find(
        {
          paymentMode: "prepaid",
          $or: [{ tags: { $regex: rx } }, { financialStatus: "PENDING" }],
        },
        { total: 1, outstanding: 1, prepaidAmount: 1 },
      ).lean();
      for (const o of list) {
        if ((o.prepaidAmount || 0) >= 0.5) continue;
        await ShopifyOrder.updateOne(
          { _id: o._id },
          {
            paymentMode: "cod",
            codAmount: o.outstanding || o.total || 0,
            prepaidAmount: 0,
          },
        );
      }
      console.log(`COD fix: ${list.length} order(s) checked`);
    },
  },
  {
    // Items matched to a Shopify listing (e.g. Tally items) never got the listing's SKU.
    id: "2026-11-item-sku-from-shopify",
    run: async () => {
      const Item = require("../models/Item");
      const ShopifyOrder = require("../models/ShopifyOrder");
      const skus = await ShopifyOrder.aggregate([
        { $unwind: "$lines" },
        {
          $match: {
            "lines.variantId": { $nin: ["", null] },
            "lines.sku": { $nin: ["", null] },
          },
        },
        { $group: { _id: "$lines.variantId", sku: { $first: "$lines.sku" } } },
      ]);
      const by = new Map(skus.map((s) => [s._id, s.sku]));
      const items = await Item.find(
        {
          shopifyVariantId: { $nin: ["", null] },
          $or: [{ sku: "" }, { sku: null }, { sku: { $exists: false } }],
        },
        { shopifyVariantId: 1 },
      ).lean();
      let n = 0;
      for (const it of items) {
        const sku = by.get(it.shopifyVariantId);
        if (sku) {
          await Item.updateOne({ _id: it._id }, { sku });
          n++;
        }
      }
      console.log(`SKU backfill: ${n} item(s)`);
    },
  },
  {
    // Products with the same name but different SKUs had been merged into one item: separate them.
    id: "2026-11-split-items-by-sku",
    run: async () => {
      const { splitMergedItems } = require("./shopify/splitSkus");
      const r = await splitMergedItems();
      const db = mongoose.connection.db;
      await db
        .collection("migration_reports")
        .updateOne(
          { _id: "split-items-by-sku" },
          { $set: { at: new Date(), ...r } },
          { upsert: true },
        );
    },
  },
  {
    // Orders still "shipped" although their Shopify fulfilment was cancelled.
    id: "2026-11-cancelled-shopify-fulfilments",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const { undoCancelledFulfilment } = require("./shopify/sync");
      const list = await ShopifyOrder.find({
        status: { $in: ["shipped", "ready_to_ship"] },
        fulfillmentStatus: {
          $in: [
            "UNFULFILLED",
            "OPEN",
            "PENDING_FULFILLMENT",
            "ON_HOLD",
            "SCHEDULED",
          ],
        },
      });
      let n = 0;
      // Fulfilments were stored without their status, so a stored one on an unfulfilled order was cancelled.
      for (const o of list)
        if (
          undoCancelledFulfilment(o, (o.shopifyFulfillments || []).length > 0)
        )
          (await o.save(), n++);
      console.log(`Cancelled Shopify fulfilments: ${n} order(s) put back`);
    },
  },
  {
    // Tally sales / purchase ledgers imported before they were marked as such: mark them from their use.
    id: "2026-11-ledger-kinds-from-use",
    run: async () => {
      const r = await require("./import/ledgerKinds").markLedgerKinds();
      console.log(
        `Ledger kinds: ${r.sales} sales and ${r.purchase} purchase ledger(s) marked`,
      );
    },
  },
  {
    // Again, without the "blank or missing" query the Oracle MongoDB API didn't match.
    id: "2026-11-ledger-kinds-from-use-2",
    run: async () => {
      const r = await require("./import/ledgerKinds").markLedgerKinds();
      console.log(
        `Ledger kinds: ${r.sales} sales and ${r.purchase} purchase ledger(s) marked (${r.accounts} accounts, ${r.usedBySales} used by invoices)`,
      );
      await mongoose.connection.db
        .collection("migration_reports")
        .updateOne(
          { _id: "ledger-kinds" },
          { $set: { at: new Date(), ...r } },
          { upsert: true },
        );
    },
  },
  {
    // Azeem's master sales ledger "Invoice Sale": the Tally sales ledgers named "Invoice Sale …".
    id: "2026-11-master-ledger-invoice-sale",
    run: async () => {
      const Account = require("../models/Account");
      const LedgerGroup = require("../models/LedgerGroup");
      const accounts = await Account.find(
        { ledgerKind: "sales" },
        { name: 1, organization: 1 },
      ).lean();
      const byOrg = new Map();
      for (const a of accounts)
        if (/^invoice\s+sale/i.test(a.name || ""))
          byOrg.set(String(a.organization), [
            ...(byOrg.get(String(a.organization)) || []),
            String(a._id),
          ]);
      for (const [org, members] of byOrg) {
        if (
          members.length < 2 ||
          (await LedgerGroup.exists({
            organization: org,
            kind: "sales",
            name: "Invoice Sale",
          }))
        )
          continue;
        await LedgerGroup.create({
          organization: org,
          kind: "sales",
          name: "Invoice Sale",
          members,
        });
        console.log(
          `Master ledger "Invoice Sale": ${members.length} ledgers (org ${org})`,
        );
      }
    },
  },
  {
    // Subscriptions: everything that exists today is the owner's own account ("OrdexaGo (owner)": no expiry,
    // no limits). The superadmin is the email(s) in SUPERADMIN_EMAILS, else the first user ever created.
    id: "2026-11-subscribers-owner",
    run: async () => {
      const Subscriber = require("../models/Subscriber");
      const Organization = require("../models/Organization");
      const User = require("../models/User");
      let owner = await Subscriber.findOne({ owner: true });
      if (!owner)
        owner = await Subscriber.create({
          name: "OrdexaGo (owner)",
          owner: true,
          status: "active",
        });
      const orgs = await Organization.find({}, { subscriber: 1 }).lean();
      let n = 0;
      for (const o of orgs.filter((x) => !x.subscriber)) {
        await Organization.updateOne(
          { _id: o._id },
          { $set: { subscriber: owner._id } },
        );
        n++;
      }
      const emails = String(
        process.env.SUPERADMIN_EMAILS || "azeem@zikrziba.com",
      )
        .toLowerCase()
        .split(/[,\s]+/)
        .filter(Boolean);
      const users = await User.find(
        {},
        { email: 1, createdAt: 1, superadmin: 1 },
      ).lean();
      let supers = users.filter((u) => emails.includes(u.email));
      if (!supers.length)
        supers = users
          .sort((a, b) => new Date(a.createdAt) - new Date(b.createdAt))
          .slice(0, 1);
      for (const u of supers)
        await User.updateOne({ _id: u._id }, { $set: { superadmin: true } });
      const r = { companies: n, superadmins: supers.map((u) => u.email) };
      await mongoose.connection.db
        .collection("migration_reports")
        .updateOne(
          { _id: "subscribers-owner" },
          { $set: { at: new Date(), ...r } },
          { upsert: true },
        );
      console.log(
        `Subscribers: ${n} companies on the owner account; superadmin ${r.superadmins.join(", ")}`,
      );
    },
  },
  {
    // Seller deductions have no ledger of their own (they lower the purchase on the bill): remove the
    // "Penalties from Sellers" account if it was created and never used; otherwise rename it.
    id: "2026-11-seller-deductions-no-ledger",
    run: async () => {
      const Account = require("../models/Account");
      const db = mongoose.connection.db;
      for (const a of await Account.find({ role: "seller_penalties" })) {
        const code = String(a._id);
        const used =
          (await db
            .collection("bills")
            .countDocuments({ adjustmentAccount: code })) +
          (await db
            .collection("purchaseorders")
            .countDocuments({ adjustmentAccount: code }));
        if (!used) await a.deleteOne();
        else {
          await db
            .collection("purchaseorders")
            .updateMany(
              { adjustmentAccount: code, status: { $ne: "billed" } },
              { $set: { adjustmentAccount: "ledger" } },
            );
          await Account.updateOne(
            { _id: a._id },
            { $set: { name: "Seller Deductions", role: "" } },
          );
        }
      }
    },
  },
  {
    // Sellers made before "Purchase orders from" existed: start from 1 Oct 2026 (not every delivery ever).
    id: "2026-11-seller-po-from",
    run: async () => {
      const Seller = require("../models/Seller");
      for (const s of await Seller.find({}, { poFrom: 1 }).lean())
        if (!s.poFrom)
          await Seller.updateOne(
            { _id: s._id },
            { $set: { poFrom: new Date("2026-09-30T18:30:00Z") } },
          );
    },
  },
  {
    // Password expiry (365 days) counts from today for existing users — nobody is forced to change at once.
    id: "2026-11-password-changed-at",
    run: async () => {
      const User = require("../models/User");
      const now = new Date();
      let n = 0;
      for (const u of await User.find({}, { passwordChangedAt: 1 }).lean()) {
        if (u.passwordChangedAt) continue;
        await User.collection.updateOne(
          { _id: u._id },
          { $set: { passwordChangedAt: now } },
        );
        n++;
      }
      console.log(`Password policy: ${n} user(s) start their 365 days today`);
    },
  },
  {
    // #200962 was booked in 14 Blue Dart boxes on 21 Nov 2026 and fulfilled in Shopify, but the 15-minute sync saved
    // the order at the same moment, so OrdexaGo couldn't save the AWBs. Put them back (from Shopify's fulfilments).
    // Box 12 (AFR10077 part 2 of 2) made no Shopify fulfilment; its AWB is the one Blue Dart issued between box 11
    // and box 13 — check it in Blue Dart.
    // v2: the sync had meanwhile taken the last box's AWB from Shopify as the order's only shipment, so v1 skipped it.
    id: "2026-11-restore-200962-boxes-v2",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const CourierAccount = require("../models/CourierAccount");
      const { codOf } = require("./couriers");
      const o = await ShopifyOrder.findOne({ name: "#200962" }).lean();
      if (
        !o ||
        (o.extraShipments || []).length ||
        (o.shipment?.awb && !/^68510700[78]/.test(o.shipment.awb))
      )
        return console.log("#200962: nothing to restore");
      const acc = await CourierAccount.findOne({
        organization: o.organization,
        carrier: "bluedart",
        active: true,
      }).lean();
      const plan = [
        ["AFR8141", "68510700694"],
        ["AFR8141", "68510700705"],
        ["AFR8141", "68510700716"],
        ["AFR8141", "68510700720"],
        ["AFR8141", "68510700731"],
        ["AFR8140", "68510700742"],
        ["AFR8140", "68510700753"],
        ["AFR8140", "68510700764"],
        ["AFR8140", "68510700775"],
        ["AFR8140", "68510700786"],
        ["AFR10077", "68510700790", 1, 2],
        ["AFR10077", "68510700801", 2, 2],
        ["AFR7065", "68510700812", 0, 0, 5],
        ["AFR4408", "68510700823"],
      ];
      const line = (sku) =>
        (o.lines || []).find((l) => String(l.sku || "").toUpperCase() === sku);
      if (plan.some(([sku]) => !line(sku)))
        return console.log("#200962: products don't match — not restored");
      const unit = (l) => (l.quantity ? l.total / l.quantity : 0);
      const boxes = plan.map(([sku, awb, part, of, qty]) => {
        const l = line(sku);
        const q = qty || 1;
        return { awb, l, q, part, of, value: (unit(l) * q) / (of || 1) };
      });
      // COD: the order's COD for our products (the seller shipped wave-10 themselves), shared by value.
      const full = (o.lines || [])
        .filter((l) => l.quantity > 0)
        .reduce((t, l) => t + (l.total || 0), 0);
      const ours = boxes.reduce((t, b) => t + b.value, 0);
      const codTotal =
        full > 0 ? Math.round(((codOf(o) * ours) / full) * 100) / 100 : 0;
      let left = codTotal;
      const n = boxes.length;
      const now = new Date("2026-11-21T09:48:20Z");
      const ships = boxes.map((b, i) => {
        const c =
          i === n - 1
            ? Math.round(left * 100) / 100
            : Math.round(((codTotal * b.value) / ours) * 100) / 100;
        left -= c;
        const title =
          (b.l.variantTitle
            ? `${b.l.title} - ${b.l.variantTitle}`
            : b.l.title) + (b.of ? ` (part ${b.part} of ${b.of})` : "");
        return {
          ...(acc ? { account: acc._id } : {}),
          carrier: "bluedart",
          courierName: "Blue Dart",
          awb: b.awb,
          labelUrl: "",
          trackingUrl: acc?.trackingUrl
            ? acc.trackingUrl.replace("{awb}", b.awb)
            : "",
          refs: {},
          codAmount: c,
          bookedAt: now,
          trackStatus: "pending",
          events: [],
          box: i + 1,
          of: n,
          shopifyFulfilled: !(b.part > 1),
          lines: [
            {
              lineId: String(b.l.lineId),
              title,
              sku: b.l.sku || "",
              quantity: b.q,
              ...(b.of ? { part: b.part, of: b.of } : {}),
            },
          ],
        };
      });
      await ShopifyOrder.updateOne(
        { _id: o._id },
        {
          $set: {
            shipment: ships[0],
            extraShipments: ships.slice(1),
            boxes: ships.map((x) => ({
              box: x.box,
              lines: x.lines,
              booked: true,
            })),
            status: "ready_to_ship",
            statusChangedAt: now,
            remarks: `${o.remarks ? `${o.remarks}\n` : ""}14 Blue Dart boxes restored from Shopify after a save clash on 21 Nov 2026 — box 12 AWB 68510700801 (AFR10077 part 2) to be checked in Blue Dart`,
          },
        },
      );
      console.log(`#200962: ${n} boxes restored, COD ₹${codTotal}`);
    },
  },
  {
    // #200962's restored boxes had no weight / size (lost with the failed save): the ones entered at booking.
    id: "2026-11-200962-box-sizes",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const o = await ShopifyOrder.findOne({ name: "#200962" }).lean();
      if (!o || (o.extraShipments || []).length !== 13)
        return console.log("#200962: sizes not set");
      const pouf = [7, 50, 43, 42];
      const size = {
        11: [10.8, 112, 46, 24],
        12: [12, 66, 37, 37],
        13: [16.1, 47, 47, 44],
        14: [4, 37, 37, 36],
      };
      const fill = (x) => {
        const [weight, length, breadth, height] = size[x.box] || pouf;
        return x.weight ? x : { ...x, weight, length, breadth, height };
      };
      await ShopifyOrder.updateOne(
        { _id: o._id },
        {
          $set: {
            shipment: fill(o.shipment),
            extraShipments: o.extraShipments.map(fill),
          },
          $inc: { __v: 1 },
        },
      );
      console.log("#200962: box sizes set");
    },
  },
  {
    // Tally manufacturing journals carry labour as an additional cost that Tally adds to what's produced; the first
    // import left it out, so made items were valued too low. Their rates (from the Day Book of 21 Nov 2026).
    id: "2026-11-tally-mfg-additional-costs",
    run: async () => {
      const InventoryAdjustment = require("../models/InventoryAdjustment");
      const fix = require("./data/tallyMfgRates.json");
      let n = 0;
      for (const f of fix) {
        const key = `tally:stockAdjustment:${f.n.toLowerCase()}|${f.d}`;
        for (const a of await InventoryAdjustment.find({ importRef: key })) {
          const made = a.lines.filter((l) => l.quantityAdjusted > 0);
          if (made.length !== f.r.length) continue;
          made.forEach((l, i) => (l.costPrice = f.r[i]));
          a.markModified("lines");
          await a.save();
          n++;
        }
      }
      console.log(
        `Tally manufacturing: ${n} journals now include their additional costs`,
      );
    },
  },
  {
    // The manufacturing view (like Tally): components' rates, each made item's % of cost and the labour /
    // additional costs, for the manufacturing journals already imported from Tally.
    id: "2026-11-tally-mfg-details",
    run: async () => {
      const InventoryAdjustment = require("../models/InventoryAdjustment");
      const { chartOfAccounts } = require("./ledger");
      const data = require("./data/tallyMfg.json").filter((f) =>
        /^manufacturing/i.test(f.n),
      );
      const charts = new Map();
      let n = 0;
      for (const f of data) {
        const key = `tally:stockAdjustment:${f.n.toLowerCase()}|${f.d}`;
        for (const a of await InventoryAdjustment.find({ importRef: key })) {
          if (a.lines.length !== f.l.length) continue;
          const org = String(a.organization);
          if (!charts.has(org))
            charts.set(org, await chartOfAccounts(a.organization));
          const chart = charts.get(org);
          a.lines.forEach((l, i) => {
            if (f.l[i][0]) l.rate = f.l[i][0];
            if (f.l[i][1] != null) l.costPercent = f.l[i][1];
          });
          a.additionalCosts = f.c.map(([name, percent, amount]) => ({
            account:
              chart.find(
                (c) =>
                  c.name.trim().toLowerCase() === name.trim().toLowerCase(),
              )?.code || "",
            name,
            percent,
            amount,
          }));
          a.reason = "Manufacturing";
          a.markModified("lines");
          await a.save();
          n++;
        }
      }
      console.log(
        `Tally manufacturing: ${n} journals have their components, % of cost and additional costs`,
      );
    },
  },
  {
    // Shiraz Handicrafts: opening stock as per Tally's books is ₹38,57,264 (its items add up to ₹30,52,239.94).
    id: "2026-11-shiraz-opening-stock",
    run: async () => {
      const Organization = require("../models/Organization");
      const Journal = require("../models/Journal");
      for (const o of await Organization.find(
        { name: /shiraz handicrafts/i },
        { _id: 1, name: 1, tallyOpeningStock: 1 },
      ).lean()) {
        if (o.tallyOpeningStock) continue;
        const fromTally = (
          await Journal.find({ organization: o._id }, { importRef: 1 })
            .limit(20000)
            .lean()
        ).some((j) => /^tally:/.test(j.importRef || ""));
        if (!fromTally) continue;
        const r = await require("./openingStock").setOpeningStock(
          o._id,
          3857264,
        );
        console.log(
          `${o.name}: opening stock as per books ₹${r.target} (items ₹${r.itemsTotal}, difference ₹${r.diff})`,
        );
      }
    },
  },
  {
    // Shiraz Handicrafts asked: its two "B2B @ 5%" sales ledgers (Tally's, and the one the marketplace import made —
    // renamed) become one ledger "B2B Sale @ 5%", in the Online Sale group; Tally's name stays as an alias.
    id: "2026-11-shiraz-merge-b2b-5",
    run: async () => {
      const Organization = require("../models/Organization");
      const Account = require("../models/Account");
      const LedgerGroup = require("../models/LedgerGroup");
      const { moveEntries } = require("./mergeLedger");
      const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9%@.]/g, "");
      for (const o of (await Organization.find({}, { _id: 1, name: 1 }).lean()).filter((x) => /shiraz handicrafts/i.test(x.name || ""))) {
        const twins = (await Account.find({ organization: o._id }).lean()).filter(
          (a) => a.active !== false && ["b2b@5%", "outstateb2b@5%"].includes(norm(a.name)),
        );
        if (twins.length !== 2) {
          console.log(`${o.name}: B2B @ 5% merge skipped (${twins.length} ledgers found)`);
          continue;
        }
        const grouped = new Set((await LedgerGroup.find({ organization: o._id }).lean()).flatMap((g) => g.members || []));
        // Keep Tally's own ledger (not in a group, or the older one); the other's entries move to it.
        const [keep, gone] = [...twins].sort(
          (a, b) => grouped.has(String(a._id)) - grouped.has(String(b._id)) || new Date(a.createdAt) - new Date(b.createdAt),
        );
        const moved = await moveEntries(o._id, String(gone._id), String(keep._id), "B2B Sale @ 5%");
        await Account.updateOne(
          { _id: gone._id },
          { $set: { active: false, description: `${gone.description ? `${gone.description} · ` : ""}Merged into B2B Sale @ 5%` } },
        );
        await Account.updateOne(
          { _id: keep._id },
          { $set: { name: "B2B Sale @ 5%", ledgerKind: "sales", aliases: [...new Set([...(keep.aliases || []), "B2B @ 5%", "Outstate B2B @ 5%"])] } },
        );
        console.log(`${o.name}: B2B @ 5% ledgers merged into "B2B Sale @ 5%" — moved ${JSON.stringify(moved)}`);
      }
    },
  },
  {
    // Approved 25 Nov 2026: store invoices (Shopify / Amazon) show the price actually charged, with no discount.
    // Each discounted line's rate becomes its amount ÷ quantity and Disc% 0 — line amounts, GST and totals stay
    // exactly as they were (an invoice where that can't be done to the paisa, an e-invoiced or void one, is left
    // alone). The old lines are kept in invoice_discount_backup.
    id: "2026-11-store-invoices-no-discount",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const Invoice = require("../models/Invoice");
      const backup = mongoose.connection.db.collection("invoice_discount_backup");
      const taxRound = (n) => Math.round(Number((Number(n) * 100).toFixed(6))) / 100;
      const r4 = (n) => Math.round((Number(n) + Number.EPSILON) * 10000) / 10000;
      const ids = [...new Set((await ShopifyOrder.find({}, { invoice: 1 }).lean()).map((o) => (o.invoice ? String(o.invoice) : "")).filter(Boolean))];
      let done = 0;
      const skipped = [];
      for (const id of ids) {
        const inv = await Invoice.findById(id);
        if (!inv || inv.status === "void" || !inv.lineItems.some((l) => Number(l.discount) > 0)) continue;
        if (inv.einvoice?.status === "generated") {
          skipped.push(`${inv.invoiceNumber} (e-invoiced)`);
          continue;
        }
        const old = inv.lineItems.map((l) => l.toObject());
        let ok = true;
        for (const l of inv.lineItems) {
          if (!(Number(l.discount) > 0)) continue;
          if (l.taxInclusive || !(l.quantity > 0)) {
            ok = false;
            break;
          }
          // A rate (4 decimals) that gives the same amount to the paisa.
          const base = r4(l.amount / l.quantity);
          const rate = [0, 0.0001, -0.0001, 0.0002, -0.0002, 0.0003, -0.0003].map((d) => r4(base + d)).find((r) => taxRound(l.quantity * r) === taxRound(l.amount));
          if (rate === undefined) {
            ok = false;
            break;
          }
          l.rate = rate;
          l.discount = 0;
        }
        if (!ok) {
          skipped.push(`${inv.invoiceNumber} (rate can't match the amount exactly)`);
          continue;
        }
        await backup.updateOne({ _id: inv._id }, { $set: { invoiceNumber: inv.invoiceNumber, organization: inv.organization, lineItems: old, at: new Date() } }, { upsert: true });
        inv.markModified("lineItems");
        await inv.save();
        done++;
        console.log(`No-discount: ${inv.invoiceNumber} total ${inv.total}`);
      }
      console.log(`No-discount: ${done} invoice(s) rewritten; skipped ${skipped.length}${skipped.length ? `: ${skipped.join(", ")}` : ""}`);
    },
  },
  {
    // Items learn where they came from: Shopify (made from an order), or the import (Tally / Zoho / sheet) whose
    // vouchers first used them. The rest are taken as made in OrdexaGo.
    id: "2026-11-item-source",
    run: async () => {
      const Item = require("../models/Item");
      const items = (await Item.find({}, { organization: 1, source: 1, shopifyVariantId: 1, createdAt: 1 }).lean()).filter((i) => !i.source);
      if (!items.length) return;
      // When each company's imports ran (creation times of imported vouchers), by source.
      const runs = new Map(); // org → [{ at, src }]
      for (const m of ["Invoice", "Bill", "CreditNote", "VendorCredit", "InventoryAdjustment", "Journal", "Payment"]) {
        const M = require(`../models/${m}`);
        for (const d of await M.find({}, { organization: 1, importRef: 1, createdAt: 1 }).lean()) {
          const src = typeof d.importRef === "string" ? d.importRef.split(":")[0] : "";
          if (!["tally", "zoho", "sheet"].includes(src) || !d.createdAt) continue;
          const k = String(d.organization);
          if (!runs.has(k)) runs.set(k, []);
          runs.get(k).push({ at: new Date(d.createdAt).getTime(), src });
        }
      }
      const HOUR = 3600000;
      let n = 0;
      for (const i of items) {
        const at = new Date(i.createdAt || 0).getTime();
        // Made by an import: created while that company's import was running (within an hour of its vouchers).
        const near = (runs.get(String(i.organization)) || []).find((r) => Math.abs(r.at - at) < HOUR);
        const src = i.shopifyVariantId ? "shopify" : near ? near.src : "ordexago";
        await Item.updateOne({ _id: i._id }, { $set: { source: src } });
        n++;
      }
      console.log(`Item source: ${n} item(s) set`);
    },
  },
  {
    // Round Off / Roundoff ledgers (from Tally) are the same as the built-in Rounding & Adjustments: merge them.
    id: "2026-11-merge-round-off-ledgers",
    run: async () => {
      const Account = require("../models/Account");
      const { moveEntries } = require("./mergeLedger");
      const { isRoundOffName } = require("./roundOff");
      const list = (await Account.find({}, { organization: 1, name: 1, active: 1, aliases: 1, description: 1 }).lean()).filter(
        (a) => a.active !== false && isRoundOffName(a.name),
      );
      for (const a of list) {
        const moved = await moveEntries(a.organization, String(a._id), "adjustments", "Rounding & Adjustments");
        await Account.updateOne(
          { _id: a._id },
          { $set: { active: false, description: `${a.description ? `${a.description} · ` : ""}Merged into Rounding & Adjustments` } },
        );
        console.log(`Round off: "${a.name}" merged into Rounding & Adjustments — moved ${JSON.stringify(moved)}`);
      }
    },
  },
  {
    // Shiraz Handicrafts asked: its Online Sale ledgers (as in Tally) all under the Online Sale head.
    id: "2026-11-shiraz-online-sale-members",
    run: async () => {
      const Organization = require("../models/Organization");
      const Account = require("../models/Account");
      const LedgerGroup = require("../models/LedgerGroup");
      const norm = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9%@]/g, "");
      const WANT = ["Local B2B @ 5%", "Local Sales @ 18%", "Local Sales 5%", "Outstate B2B @ 18%", "OutState Sales 18%", "OutState Sales 5%", "B2B Sale @ 5%"].map(norm);
      for (const o of (await Organization.find({}, { _id: 1, name: 1 }).lean()).filter((x) => /shiraz handicrafts/i.test(x.name || ""))) {
        const groups = await LedgerGroup.find({ organization: o._id, kind: "sales" });
        const online = groups.find((g) => norm(g.name) === "onlinesale");
        if (!online) {
          console.log(`${o.name}: no Online Sale head — skipped`);
          continue;
        }
        const ids = (await Account.find({ organization: o._id }).lean())
          .filter((a) => a.active !== false && WANT.includes(norm(a.name)))
          .map((a) => String(a._id));
        // A ledger sits in one head: out of any other sales head, into Online Sale.
        for (const g of groups)
          if (String(g._id) !== String(online._id) && (g.members || []).some((m) => ids.includes(m))) {
            g.members = g.members.filter((m) => !ids.includes(m));
            await g.save();
          }
        online.members = [...new Set([...(online.members || []), ...ids])];
        await online.save();
        console.log(`${o.name}: ${ids.length} ledgers under Online Sale`);
      }
    },
  },
  {
    // Accountants don't use the Store: companies' edited copies of the Accountant role lose all Store access too.
    id: "2026-11-accountant-no-store",
    run: async () => {
      const Role = require("../models/Role");
      const { ALL_KEYS, forgetOverrides } = require("./roles");
      const STORE = ALL_KEYS.filter((k) => /^store_|^tickets/.test(k));
      const roles = (await Role.find({}).lean()).filter((r) => r.builtin === "accountant" || (!r.builtin && /^accountants?$/i.test(String(r.name || "").trim())));
      for (const r of roles) {
        const perms = { ...(r.perms || {}) };
        for (const k of STORE) perms[k] = "none";
        await Role.updateOne({ _id: r._id }, { $set: { perms } });
        forgetOverrides(r.organization);
        console.log(`Role "${r.name}" (${r.builtin || "custom"}): Store access removed`);
      }
    },
  },
  {
    // Bank lines categorised to a customer (money in) / vendor (money out) were posted as journals: each becomes a
    // Customer / Vendor Payment (same date, amount, bank), applied to the oldest unpaid invoices / bills, and the
    // journal is deleted. Ledger balances stay the same.
    id: "2026-11-bank-party-journals-to-payments",
    run: async () => {
      const BankStatementLine = require("../models/BankStatementLine");
      const Journal = require("../models/Journal");
      const Organization = require("../models/Organization");
      const { partyPayment } = require("./bankActions");
      const lines = (await BankStatementLine.find({ status: "categorized" })).filter((l) => l.match?.type === "Journal" && l.match?.id && l.match?.party);
      const orgs = {};
      let done = 0;
      let skipped = 0;
      for (const l of lines) {
        try {
          const j = await Journal.findOne({ _id: l.match.id, organization: l.organization }).lean();
          if (!j) {
            skipped++;
            continue;
          }
          const pl = (j.lines || []).find((x) => (x.account === "ar" && x.customer) || (x.account === "ap" && x.vendor));
          if (!pl) {
            skipped++;
            continue;
          }
          const kind = pl.customer ? "customer" : "vendor";
          if ((kind === "customer" && !l.deposit) || (kind === "vendor" && !l.withdrawal)) {
            skipped++; // a refund the other way: stays a journal
            continue;
          }
          const M = require(`../models/${kind === "customer" ? "Customer" : "Vendor"}`);
          const p = await M.findOne({ _id: pl[kind], organization: l.organization }, { displayName: 1 }).lean();
          if (!p) {
            skipped++;
            continue;
          }
          const key = String(l.organization);
          orgs[key] = orgs[key] || { orgDoc: await Organization.findById(l.organization).lean() };
          const oldId = l.match.id;
          const notes = String(j.notes || "").replace(/^Bank:\s*/, "") || l.description;
          await partyPayment(l.organization, l, { kind, id: p._id, name: p.displayName }, { notes, rule: l.match.rule || "", account: `party:${kind}:${p._id}` }, orgs[key]);
          await Journal.deleteOne({ _id: oldId, organization: l.organization });
          done++;
        } catch (e) {
          skipped++;
          console.error(`Migration bank line ${l._id} failed: ${e.message}`);
        }
      }
      console.log(`Migration bank journals → payments: ${done} converted, ${skipped} left as journals`);
    },
  },
  {
    // Orders marked RTO by hand (last 45 days) never reached Shopify: add the "delivery failed" event and RTO tag.
    id: "2026-11-push-manual-rto-to-shopify",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const { pushManualStatus } = require("./shopify/ship");
      const since = new Date(Date.now() - 45 * 86400000);
      const list = (await ShopifyOrder.find({ status: "rto", statusChangedAt: { $gte: since } })).filter((o) => o.shipment?.awb && o.shipment.shopifyEvent !== "FAILURE");
      let ok = 0;
      for (const o of list) {
        try {
          if (await pushManualStatus(o, "rto")) ok++;
        } catch (e) {
          console.error(`Migration RTO push ${o.name} failed: ${e.message}`);
        }
      }
      console.log(`Migration RTO → Shopify: ${ok} of ${list.length} order(s) updated`);
    },
  },
  {
    // Sellers see the brand, not the company: Wooden Twist / woodentwist.com on the seller login pages and emails.
    id: "2026-12-seller-brand-wooden-twist",
    run: async () => {
      const Organization = require("../models/Organization");
      const Seller = require("../models/Seller");
      const withSellers = (await Seller.find({}, { organization: 1 }).lean()).map((s) => String(s.organization));
      const orgs = (await Organization.find({}, { name: 1, sellerBrand: 1 }).lean()).filter((o) => /shiraz\s*handicraft/i.test(o.name || "") || withSellers.includes(String(o._id)));
      for (const o of orgs) if (!o.sellerBrand?.name) await Organization.updateOne({ _id: o._id }, { sellerBrand: { name: "Wooden Twist", website: "woodentwist.com", logo: "/brands/woodentwist.png" } });
      console.log(`Migration seller brand: set on ${orgs.length} compan(ies)`);
    },
  },
  {
    // Imported virtual stock never reached Shopify: the items' stock sync was off. Turn it on for store items with
    // virtual stock and push.
    id: "2026-12-virtual-stock-to-shopify",
    run: async () => {
      const Item = require("../models/Item");
      const ShopifyStore = require("../models/ShopifyStore");
      const list = (await Item.find({ virtualStock: { $gt: 0 } }, { organization: 1, shopifySync: 1, shopifyVariantId: 1, "shopifyLinks.variantId": 1, seller: 1 }).lean()).filter((i) => i.shopifySync !== true && !i.seller && (i.shopifyVariantId || (i.shopifyLinks || []).some((l) => l.variantId)));
      for (let k = 0; k < list.length; k += 500) await Item.bulkWrite(list.slice(k, k + 500).map((i) => ({ updateOne: { filter: { _id: i._id }, update: { $set: { shopifySync: true } } } })), { ordered: false });
      const orgs = [...new Set(list.map((i) => String(i.organization)))];
      console.log(`Migration virtual stock → Shopify: sync turned on for ${list.length} item(s)`);
      for (const org of orgs) {
        const st = await ShopifyStore.findOne({ organization: org }, { inventorySync: 1, locationId: 1, connected: 1 }).lean();
        console.log(`Migration virtual stock → Shopify: store sync ${st?.inventorySync ? "on" : "OFF"}, location ${st?.locationId ? "set" : "MISSING"}`);
        const r = await require("./shopify/inventory").pushOrg(org).catch((e) => ({ error: e.message }));
        console.log(`Migration virtual stock → Shopify: push ${JSON.stringify(r).slice(0, 400)}`);
      }
    },
  },
  {
    // The push after turning sync on was cut short by a restart: push again (only what differs from Shopify).
    id: "2026-12-virtual-stock-to-shopify-push",
    run: async () => {
      const ShopifyStore = require("../models/ShopifyStore");
      for (const st of await ShopifyStore.find({ inventorySync: true, connected: true }, { organization: 1 }).lean()) {
        const r = await require("./shopify/inventory").pushOrg(String(st.organization)).catch((e) => ({ error: e.message }));
        console.log(`Migration virtual stock push: ${JSON.stringify(r).slice(0, 500)}`);
      }
    },
  },
  {
    // IRNs recorded by hand / from the portal's response file: the Ack time was read as UTC (5h30m late). Fix them.
    id: "2026-12-irn-ack-time-ist",
    run: async () => {
      let n = 0;
      for (const name of ["Invoice", "CreditNote"]) {
        const M = require(`../models/${name}`);
        const docs = (await M.find({ "einvoice.status": "generated" }, { einvoice: 1 }).lean()).filter((d) => d.einvoice?.ackDate && !d.einvoice.via);
        for (const d of docs) {
          await M.collection.updateOne({ _id: d._id }, { $set: { "einvoice.ackDate": new Date(new Date(d.einvoice.ackDate).getTime() - 330 * 60000) } });
          n++;
        }
      }
      console.log(`Migration IRN ack time: ${n} document(s) corrected to Indian time`);
    },
  },
  {
    // DTDC (Krishna Services) bills put the 5% fuel surcharge on freight + COD charge; DTDC bill KRS/26-27/179
    // ("SHIRAJ 179") was read without its weights. Fill in the weights it charged and redo the estimated charges.
    id: "2026-12-03-dtdc-bill-weights",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const CourierAccount = require("../models/CourierAccount");
      const W = JSON.parse('{"7D138941310":54.33,"7D138941313":73.85,"7D138941314":39.46,"7D138941315":31.52,"7D138941318":26.21,"7D138941319":24.97,"7D138941320":24.96,"7D138941321":47.05,"7D138941322":46.25,"7D138941323":37.58,"7D138941324":24.67,"7D138941325":47.52,"7D138941327":25.5,"7D138941328":39.65,"7D138941328R":39.65,"7D138941267":33.84,"7D138941316":21.53,"7D138941316R":21.53,"7D138941317":22.18,"7D138941326":36.9,"7D138941329":55.93,"7D138941329R":55.93,"7D138941330":23.95,"7D138941331":54.33,"7D138941332":25.33,"7D138941333":23.7,"7D138941333R":23.7,"7D138941334":73.85,"7D138941335":50.04,"7D138941336":27.86,"7D138941337":46.25,"7D138941337R":46.25,"7D138941338":26.58,"7D138941339":27.93,"7D138941340":40.36,"7D138941340R":40.36,"7D138941341":22.38,"7D138941342":39.93,"7D138941343":26.31,"7D138941344":25.19,"7D138941345":24.98,"7D138941347":23.71,"7D138941349":26.58,"7D138941350":22.3,"7D138941352":27.31,"7D138941352R":27.31,"7D138941353":23.97,"7D138941355":36.76,"7D138941356":28.39,"7D138941359":38.67,"7D138941359R":38.67,"7D138941361":23.71,"7D138941361R":23.71,"7D138941362":54.33,"7D138941348":22.55,"7D138941364":25.79,"7D138941368":23.74,"7D138941371":27.38,"7D138941371R":27.38,"7D138941373":22.06,"7D138941354":54.33,"7D138941357":42.35,"7D138941360":21.64,"7D138941363":34.15,"7D138941365":21.52,"7D138941365R":21.52,"7D138941369":23.55,"7D138941370":53.24,"7D138941372":54.33,"7D138941372R":54.33,"7D138941374":32.42,"7D138941374R":32.42,"7D138941375":31.8,"7D138941376":23.77,"7D138941377":31.98,"7D138941379":25.22,"7D138941379R":25.22,"7D138941380":27.83,"7D138941380R":27.83,"7D138941381":23.27,"7D138941382":23.27,"7D138941383":21.6,"7D138941384":27.11,"7D138941385":32.71,"7D138941387":26.85,"7D138941388":35.74,"7D138941366":23.49,"7D138941366R":23.49,"7D138941389":27.65,"7D138941389R":27.65,"7D138941390":22.07,"7D138941390R":22.07,"7D138941392":24.75,"7D138941393":63.25,"7D138941394":22.53,"7D138941395":27.3,"7D138941395R":27.3,"7D138941396":32.15,"7D138941398":30.63,"7D138941400":25.27,"7D138941401":45.19,"7D138941404":37.3,"7D138941399":30.64,"7D138941399R":30.64,"7D138941403":36.16,"7D138941407":46.34,"7D138941410":23.5,"7D138941346":26.03,"7D138941386":24.72,"7D138941391":25.21,"7D138941397":26.27,"7D138941402":26.28,"7D138941405":24.43,"7D138941408":32.15,"7D138941409":33.84,"7D143203443":30.15,"7D143203444":27.62,"7D143203445":27.64,"7D143203446":26.05,"7D138941358":31.58,"7D143203441":24.62,"7D143203442":25.46,"7D143203447":27.11,"7D143203448":39.46,"7D143203449":24.96,"7D143203450":25.66,"7D143203451":35.15,"7D143203452":25.23,"7D143203453":25.73,"7D143203455":28.28,"7D143203456":27.55,"7D143203457":26.58,"7D143203458":23.74,"7D143203459":23.0,"7D143203460":44.33,"7D143203461":41.53,"7D143203462":26.32,"7D143203463":31.74,"7D143203465":21.32,"7D143203466":23.16,"7D143203466R":23.16,"7D143203467":32.09,"7D143203471":25.68,"7D143203472":25.68,"7D143203474":24.19,"7D143203475":25.96,"D3009992035":102.0,"7D143203469":41.94,"7D143203476":24.67,"7D143203477":33.84,"7D143203478":27.72,"7D143203479":30.16,"7D143203480":23.26,"7D143203482":24.67,"7D143203483":26.05,"7D143203486":41.53,"7D143203486R":41.53,"7D143203487":20.53,"7D143203489":35.83,"7D143203489R":35.83,"7D143203490":23.25,"7D143203493":23.25,"7D143203494":25.25,"7D143203492":54.33,"7D143203495":23.74,"7D143203496":23.96,"7D143203497":32.31,"7D143203498":37.8,"7D143203499":23.16,"7D143203499R":23.16,"7D143203501":27.31,"7D143203502":34.07,"7D143203503":22.98,"7D143203504":72.3,"7D143203505":25.26,"7D143203506":10.04,"7D143203507":27.38,"7D143203509":44.49,"7D143203510":23.25,"7D143203512":30.31,"7D143203513":34.44,"7D143203514":38.65,"7D143203515":25.68,"7D143203516":27.72,"7D143203517":23.16,"7D143203518":41.52,"7D143203521":21.34,"7D143203524":22.18,"7D143203526":33.84,"7D143203526R":33.84,"7D143203527":23.0,"7D143203528":28.17,"7D143203454":22.04,"7D143203488":39.41,"7D143203529":44.63,"7D143203529R":44.63,"7D143203530":27.33,"7D143203531":24.73,"7D143203485":54.33,"7D143203525":32.31,"7D143203532":29.81,"7D143203533":26.84,"7D143203533R":26.84,"7D143203534":23.5,"7D143203535":25.79,"7D143203536":22.49,"7D143203538":26.57,"7D143203539":23.48,"7D143203540":21.73,"7D143203541":22.51,"7D143203541R":22.51,"7D143203542":21.12,"7D143203543":24.51,"7D143203545":27.63,"7D143203546":25.46,"7D143203548":38.45,"7D143203549":38.45,"7D143203550":33.12,"7D143203481":54.33,"7D143203519":22.78,"7D143203520":30.64,"7D143203537":23.61,"7D143203544":24.26,"7D143203547":39.46,"7D143203551":30.51,"7D143203552":30.24,"7D143203553":29.98,"7D143203554":21.16,"7D143203556":21.47,"7D143203555":34.44,"7D143203557":21.36,"7D143203558":33.0,"7D143203559":33.7,"7D138941109R":31.32,"7D138941303R":25.21,"7D143203562":44.14,"7D143203563":25.27,"7D143203564":38.52,"7D143203565":34.72,"7D143203566":31.12,"7D143203567":30.84,"7D143203569":25.78,"7D143203570":26.05,"7D143203571":26.05,"7D143203572":19.69,"7D143203572R":19.69,"7D143203573":22.3,"7D143203574":26.31,"7D143203575":25.78,"7D143203560":25.26,"7D143203568":35.22,"7D143203577":37.29,"7D143203578":23.39,"7D143203581":22.49,"7D143203582":21.77,"7D143203583":43.03,"7D143203584":41.85}');
      const accs = await CourierAccount.find({ carrier: /dtdc/i });
      for (const a of accs)
        if (a.rateCard?.extras && !a.rateCard.extras.fuel_on_cod) {
          a.rateCard.extras.fuel_on_cod = true;
          a.markModified("rateCard");
          await a.save();
        }
      const byOrg = new Map();
      let filled = 0;
      for (const [awb, kg] of Object.entries(W)) {
        const fwd = awb.endsWith("R") ? awb.slice(0, -1) : awb;
        const o = await ShopifyOrder.findOne({ $or: [{ "shipment.awb": fwd }, { "extraShipments.awb": fwd }] });
        if (!o) continue;
        const path = o.shipment?.awb === fwd ? "shipment" : `extraShipments.${o.extraShipments.findIndex((x) => x.awb === fwd)}`;
        const sh = path === "shipment" ? o.shipment : o.extraShipments[Number(path.split(".")[1])];
        let changed = false;
        for (const l of sh.bill?.lines || []) if (l.billNo === "SHIRAJ 179" && l.weight == null && (l.kind === "rto") === awb.endsWith("R")) (l.weight = kg), (changed = true);
        if (!changed) continue;
        o.markModified(path === "shipment" ? "shipment" : "extraShipments");
        await o.save();
        filled++;
        const k = String(o.organization);
        (byOrg.get(k) || byOrg.set(k, []).get(k)).push(`${o._id}|${path}`);
      }
      const CC = require("./shopify/courierCharges");
      for (const [org, ids] of byOrg) {
        const r = await CC.estimateCharges(org, [...new Set(ids)], { recalc: true });
        console.log(`[cc-diag] DTDC bill weights filled on ${filled} AWB(s); estimates redone: ${r.set}`);
      }
    },
  },
  {
    // COD orders (tagged "CASHFREE - COD" etc., paid only by the "manual" method) that were marked paid once the
    // courier's cash came in were saved as prepaid by an older sync (and the earlier fix skipped them: it needed
    // $regex, and they already showed as paid). Payment mode only — invoices and payments already recorded stay.
    id: "2026-12-03-cod-orders-marked-paid",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const rx = /\bcod\b|cash on delivery|cash_on_delivery|cash-on-delivery/i;
      const list = await ShopifyOrder.find({ paymentMode: "prepaid" }, { organization: 1, name: 1, tags: 1, gateways: 1, total: 1, invoice: 1, shipment: 1, extraShipments: 1 }).lean();
      const hit = list.filter((o) => {
        const g = o.gateways || [];
        const codTag = (o.tags || []).some((t) => rx.test(t)) || g.some((x) => rx.test(x));
        return codTag && g.length && g.every((x) => /^manual$/i.test(x) || rx.test(x));
      });
      const byOrg = new Map();
      for (const o of hit) {
        await ShopifyOrder.updateOne({ _id: o._id }, { $set: { paymentMode: "cod", codAmount: o.total || 0, prepaidAmount: 0 } });
        const k = String(o.organization);
        const ids = byOrg.get(k) || byOrg.set(k, []).get(k);
        if (o.shipment?.awb) ids.push(`${o._id}|shipment`);
        (o.extraShipments || []).forEach((x, i) => x.awb && ids.push(`${o._id}|extraShipments.${i}`));
      }
      console.log(`[cc-diag] COD orders saved as prepaid, now COD: ${hit.length} (of ${list.length} prepaid); with an invoice: ${hit.filter((o) => o.invoice).length}; e.g. ${hit.slice(0, 8).map((o) => o.name).join(" ")}`);
      const CC = require("./shopify/courierCharges");
      for (const [org, ids] of byOrg) {
        const r = await CC.estimateCharges(org, ids, { recalc: true });
        console.log(`[cc-diag] courier estimates redone for those: ${r.set}`);
      }
    },
  },
  {
    // The courier estimates for the orders above (cut short by a restart): COD orders with a rate-card estimate.
    id: "2026-12-03-cod-orders-estimates",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const list = await ShopifyOrder.find({ paymentMode: "cod", orderDate: { $gte: new Date("2026-04-01T00:00:00+05:30") } }, { organization: 1, shipment: 1, extraShipments: 1 }).lean();
      const byOrg = new Map();
      const est = (x) => /^rate card \(estimated\)/.test(x?.chargeSource || "") && !(x?.chargeBasis?.cod > 0);
      for (const o of list) {
        const k = String(o.organization);
        const ids = byOrg.get(k) || byOrg.set(k, []).get(k);
        if (o.shipment?.awb && est(o.shipment)) ids.push(`${o._id}|shipment`);
        (o.extraShipments || []).forEach((x, i) => x.awb && est(x) && ids.push(`${o._id}|extraShipments.${i}`));
      }
      const CC = require("./shopify/courierCharges");
      for (const [org, ids] of byOrg) {
        if (!ids.length) continue;
        const r = await CC.estimateCharges(org, ids, { recalc: true });
        console.log(`[cc-diag] COD courier estimates redone: ${r.set} of ${ids.length}`);
      }
    },
  },
  {
    // Read only: facts for the customer-app integration report (no secrets printed).
    id: "2026-12-03-integration-discovery",
    run: async () => {
      const L = (m) => console.log(`[cc-diag] disc ${m}`);
      const ShopifyStore = require("../models/ShopifyStore");
      const ShopifyOrder = require("../models/ShopifyOrder");
      const Organization = require("../models/Organization");
      for (const st of await ShopifyStore.find({}).lean()) {
        const org = await Organization.findById(st.organization, { name: 1 }).lean();
        L(`store ${st.shop} org=${org?.name} connected=${st.connected} autoSync=${st.autoSync} auth=${st.authType} lastSync=${st.lastSyncAt?.toISOString()} webhooks=${JSON.stringify(st.webhooks || st.webhook || null)} notifyCustomer=${st.notifyCustomer} sharedWith=${(st.sharedWith || []).length} invoice=${JSON.stringify({ status: st.invoice?.status, recordPayment: st.invoice?.recordPayment })}`);
        const by = {};
        for (const o of await ShopifyOrder.find({ organization: st.organization }, { status: 1, channel: 1, paymentMode: 1, orderDate: 1, invoice: 1, sourceName: 1 }).lean()) {
          const k = `${o.channel || "shopify"}:${o.status}`;
          by[k] = (by[k] || 0) + 1;
        }
        L(`orders by status ${JSON.stringify(by)}`);
      }
      const Integration = require("../models/Integration");
      for (const i of await Integration.find({}).lean()) {
        const org = await Organization.findById(i.organization, { name: 1 }).lean();
        const wa = i.whatsapp || i.meta || {};
        L(`whatsapp org=${org?.name} on=${!!(i.channels?.whatsapp ?? wa.whatsapp)} displayPhone=${wa.displayPhone || ""} phoneId=${wa.phoneNumberId ? "set" : "no"} keys=${Object.keys(i).join(",")}`);
      }
      const MarketingConfig = require("../models/MarketingConfig");
      for (const c of await MarketingConfig.find({}).lean()) {
        const org = await Organization.findById(c.organization, { name: 1 }).lean();
        L(`orderUpdates org=${org?.name} shippedOn=${c.shippedOn} ${JSON.stringify(Object.fromEntries(Object.entries(c.orderUpdates || {}).map(([k, v]) => [k, v?.enabled ? v.template : "off"])))}`);
      }
      const WaTemplate = require("../models/WaTemplate");
      L(`wa templates ${JSON.stringify((await WaTemplate.find({}, { name: 1, status: 1, language: 1, category: 1 }).lean()).map((t) => `${t.name}/${t.language}/${t.status}/${t.category}`))}`.slice(0, 1500));
      const mongoose = require("mongoose");
      const cols = (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name).sort();
      L(`collections ${cols.join(",")}`.slice(0, 2500));
    },
  },
  {
    // Returns R1: every return record gets its detailed stage from its status (records made before stages existed).
    // Only adds the field; nothing else on the record changes.
    id: "2026-12-04-return-stages",
    run: async () => {
      const { AppReturn } = require("../models/Integration_App");
      const { STAGE_OF_STATUS } = require("./returns/engine");
      const col = AppReturn.collection;
      for (const [status, stage] of Object.entries(STAGE_OF_STATUS)) await col.updateMany({ status, stage: { $exists: false } }, { $set: { stage, source: "app" } });
    },
  },
  {
    // COD orders cancelled before delivery (Shopify: "Voided", total 0) were shown as Prepaid ₹0. Only the payment
    // label changes; the old values are kept in shopify_payment_backup first.
    id: "2026-12-shopify-voided-cod",
    run: async () => {
      const ShopifyOrder = require("../models/ShopifyOrder");
      const backup = mongoose.connection.db.collection("shopify_payment_backup");
      const list = (await ShopifyOrder.find({ financialStatus: "VOIDED" }, { name: 1, organization: 1, paymentMode: 1, prepaidAmount: 1, codAmount: 1, total: 1 }).lean()).filter(
        (o) => o.paymentMode === "prepaid" && !((o.prepaidAmount || 0) >= 0.5),
      );
      for (const o of list) {
        await backup.updateOne({ _id: o._id }, { $set: { name: o.name, organization: o.organization, paymentMode: o.paymentMode, prepaidAmount: o.prepaidAmount, codAmount: o.codAmount, at: new Date() } }, { upsert: true });
        await ShopifyOrder.updateOne({ _id: o._id }, { $set: { paymentMode: "cod", prepaidAmount: 0, codAmount: o.total || 0 } });
      }
      console.log(`Voided COD fix: ${list.length} order(s) set to COD (${list.map((o) => o.name).join(", ")})`);
    },
  },
  {
    // A company may now have more than one Flipkart connection (its own + inventory-only "Flipkart 2"): the unique
    // index on flipkartaccounts.organization becomes a plain one. Only the index changes; no data.
    id: "2026-12-flipkart-accounts-per-company",
    run: async () => {
      const col = mongoose.connection.db.collection("flipkartaccounts");
      const idx = await col.indexes().catch(() => []);
      for (const i of idx) if (i.unique && i.key && Object.keys(i.key).join() === "organization") await col.dropIndex(i.name);
      await col.createIndex({ organization: 1 }).catch((e) => console.error(`flipkartaccounts index: ${e.message}`));
    },
  },
  {
    // Owner (26 Dec 2026): Amazon and Flipkart order invoices made in OrdexaGo post to the Online Sale ledgers (by
    // place, B2B / B2C and rate) like the imports. The ones already made move there: only each line's sales ledger
    // (and the invoice's ledger) change — amounts, GST, numbers and stock stay. The old ledgers are kept in
    // invoice_ledger_moves, so the move can be undone.
    id: "2026-12-marketplace-order-invoices-online-sale",
    run: async () => {
      const Organization = require("../models/Organization");
      const ShopifyOrder = require("../models/ShopifyOrder");
      const Invoice = require("../models/Invoice");
      const Customer = require("../models/Customer");
      const AI = require("./import/amazonImport");
      const keep = mongoose.connection.db.collection("invoice_ledger_moves");
      const orders = await ShopifyOrder.find({ channel: { $in: ["flipkart", "amazon"] }, invoice: { $ne: null } }, { channel: 1, invoice: 1, invoiceOrg: 1 }).lean();
      let moved = 0;
      for (const o of orders) {
        const inv = await Invoice.findById(o.invoice).lean();
        if (!inv || inv.status === "void" || inv.opening) continue;
        if (await keep.findOne({ _id: inv._id })) continue;
        const org = await Organization.findById(inv.organization, { state: 1 }).lean();
        const cust = inv.customer ? await Customer.findById(inv.customer, { gstin: 1 }).lean() : null;
        const lines = (inv.lineItems || []).map((l) => ({ ...l }));
        const S = o.channel === "flipkart" ? AI.SRC.flipkart : AI.SRC.amazon;
        const first = await AI.onlineLedgers(inv.organization, lines, { local: !inv.placeOfSupply || !org?.state || inv.placeOfSupply === org.state, b2b: o.channel === "amazon" && !!String(cust?.gstin || "").trim(), S });
        if (first == null) continue; // no Online Sale master in this company
        await keep.insertOne({ _id: inv._id, number: inv.invoiceNumber, ledger: inv.ledger || "", accounts: (inv.lineItems || []).map((l) => l.account || ""), at: new Date() });
        const set = { ledger: first };
        lines.forEach((l, i) => (set[`lineItems.${i}.account`] = l.account));
        await Invoice.updateOne({ _id: inv._id }, { $set: set });
        moved++;
      }
      console.log(`Marketplace order invoices → Online Sale ledgers: ${moved} moved`);
    },
  },
  {
    // Owner (29 Dec 2026): returns that went through QC without the approve step (Shopify return requests scanned
    // straight in) closed as "Completed" with the customer's refund never decided. They move to "Refund to issue"
    // with the refund they asked for. Nothing is paid by this: staff issue it and mark it, as for any refund.
    id: "2026-12-returns-missed-refunds",
    run: async () => {
      const { AppReturn } = require("../models/Integration_App");
      const { missedRefund } = require("./returns/qc");
      const list = await AppReturn.find({ stage: "completed", "qc.state": "done", type: { $in: ["return", "refund_only"] }, "money.refund": { $gt: 0 } });
      let n = 0;
      for (const r of list) {
        if (!missedRefund(r)) continue;
        r.decision = { ...(r.decision?.toObject?.() || r.decision || {}), by: "OrdexaGo", at: new Date(), note: "refund as requested (QC finished without the approve step)", refundMethod: r.money.method, refundAmount: r.money.refund, deductionPct: 0, refundIssued: false };
        r.stage = "refund_pending";
        r.status = "closed";
        r.history.push({ status: "closed", stage: "refund_pending", at: new Date(), by: "OrdexaGo", note: `refund to issue: ₹${r.money.refund} (${r.money.method === "store_credit" ? "store credit" : "bank"}) — it closed without one` });
        r.markModified("decision");
        await r.save();
        n++;
        console.log(`Return ${r.number}: refund ₹${r.money.refund} now under Refund to issue`);
      }
      console.log(`Returns with a missed refund: ${n} moved to Refund to issue`);
    },
  },
];

async function runMigrations() {
  const done = mongoose.connection.db.collection("migrations");
  for (const m of MIGRATIONS) {
    try {
      if (await done.findOne({ _id: m.id })) continue;
      await m.run();
      await done.insertOne({ _id: m.id, at: new Date() });
      console.log(`Migration ${m.id} done`);
    } catch (e) {
      console.error(`Migration ${m.id} failed: ${e.message}`);
    }
  }
}

module.exports = { runMigrations };
