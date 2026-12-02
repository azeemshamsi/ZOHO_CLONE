const test = require("node:test");
const assert = require("node:assert");
const mongoose = require("mongoose");
const { _withCity } = require("../src/utils/einvoice");

test("withCity keeps a company address stored as a Mongoose sub-document", async () => {
  const S = new mongoose.Schema({ address: new mongoose.Schema({ street: String, city: String, pincode: String }, { _id: false }) });
  const M = mongoose.models.EinvCityT || mongoose.model("EinvCityT", S);
  const d = new M({ address: { street: "Hauz Kheri Road", city: "Saharanpur", pincode: "247001" } });
  const a = await _withCity(d.address);
  assert.strictEqual(a.street, "Hauz Kheri Road");
  assert.strictEqual(a.city, "Saharanpur");
});

test("withCity takes the city from the address line when it's missing", async () => {
  const a = await _withCity({ street: "8th Floor, Plot 58-59V, Gomti Nagar, Lucknow, Uttar Pradesh, 226010", city: "", pincode: "" });
  assert.strictEqual(a.city, "Lucknow");
});
