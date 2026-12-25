// COD Pending groups by courier name, whichever account or software booked the parcel.
const test = require("node:test");
const assert = require("node:assert");
const { courierOf } = require("../src/utils/shopify/codPending");

test("COD Pending: one courier for all its accounts and bookings", () => {
  assert.equal(courierOf("Shadowfax", "Shadowfax 2 kg", "shadowfax"), "Shadowfax");
  assert.equal(courierOf("", "Shadowfax 5 KG", "shadowfax"), "Shadowfax");
  assert.equal(courierOf("Shadowfax", "", "shopify"), "Shadowfax"); // booked in Shopify
  assert.equal(courierOf("", "", "", "SF45985958606"), "Shadowfax"); // no name, Shadowfax AWB
  assert.equal(courierOf("BlueDart", "", "shopify"), "Blue Dart");
  assert.equal(courierOf("", "BlueDartRest-COD - Surface", "bluedart"), "Blue Dart");
  assert.equal(courierOf("", "Delhivery Air 1Kg", "delhivery"), "Delhivery");
  assert.equal(courierOf("Delhivery", "Delhivery Bulk", "delhivery"), "Delhivery");
  assert.equal(courierOf("DTDC", "", ""), "DTDC");
  assert.equal(courierOf("", "amazon_easyship", ""), "Amazon Shipping");
  // Aggregators keep their own name, whatever courier carried it
  assert.equal(courierOf("Delhivery", "Velocity Shipping", "velocity"), "Velocity");
  assert.equal(courierOf("DTDC", "Shiprocket main", "shiprocket"), "Shiprocket");
  assert.equal(courierOf("Shadowfax", "Shiprocket Cargo", "shiprocket_cargo"), "Shiprocket Cargo");
  assert.equal(courierOf("Shadowfax", "My Bigship", "custom"), "Bigship");
  assert.equal(courierOf("Delhivery", "GatiVia", "gativia"), "GatiVia");
  assert.equal(courierOf("DTDC", "", "shopify", "", "https://shiprocket.co/tracking/123"), "Shiprocket"); // booked in Shopify by Shiprocket
  assert.equal(courierOf("Delhivery", "", "shopify", "", "https://app.shipway.com/t/1"), "Shipway");
  assert.equal(courierOf("Safe Express", "", ""), "Safexpress");
  assert.equal(courierOf("Gati KWE", "", ""), "Gati");
  assert.equal(courierOf("Maruti Air", "Manual AWB (any courier)", "custom"), "Maruti Air");
  assert.equal(courierOf("", "Manual AWB (any courier)", "custom"), "Courier not known");
  assert.equal(courierOf("", "", "shopify"), "Courier not known");
});
