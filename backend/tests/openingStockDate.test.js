// Opening stock as per books: the difference entry lands on 1 April (start of day), inside the year's P&L.
const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { install } = require("./helpers/fakeModel");
const Item = require("../src/models/Item");
const Journal = require("../src/models/Journal");
const Organization = require("../src/models/Organization");
const Account = require("../src/models/Account");
const items = install(Item);
const journals = install(Journal);
const orgs = install(Organization);
install(Account);
const Counter = require("../src/models/Counter");
Counter.nextNumber = async () => "MJ-1";
const OS = require("../src/utils/openingStock");
const org = new mongoose.Types.ObjectId();
orgs.push({ _id: org, name: "Shiraz" });

for (const [label, d] of [["31 Mar 00:00 UTC", "2026-03-31T00:00:00Z"], ["1 Apr 00:00 IST", "2026-03-31T18:30:00Z"], ["1 Apr 00:00 UTC", "2026-04-01T00:00:00Z"]])
  test(`item opening dated ${label} → difference on 1 Apr 00:00 UTC`, async () => {
    items.length = 0;
    journals.length = 0;
    items.push({ _id: new mongoose.Types.ObjectId(), organization: org, trackInventory: true, openingStock: 10, openingStockRate: 100, openingStockDate: new Date(d) });
    const r = await OS.setOpeningStock(org, 1500);
    assert.equal(r.diff, 500);
    assert.equal(journals.length, 1);
    assert.equal(new Date(journals[0].date).toISOString(), "2026-04-01T00:00:00.000Z");
  });
