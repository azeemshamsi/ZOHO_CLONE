const test = require("node:test");
const assert = require("node:assert");

test("Ship To state given as its GST code (store orders keep the code)", async () => {
  const { _stateCode } = require("../src/utils/einvoice");
  assert.equal(await _stateCode({ state: "27" }), "27");
  assert.equal(await _stateCode({ state: "7" }), "07");
  assert.equal(await _stateCode({ state: "27-Maharashtra" }), "27");
  assert.equal(await _stateCode({ state: "Maharashtra" }), "27");
});
