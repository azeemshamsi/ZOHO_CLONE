// Chats are highlighted when the order is out for delivery or a delivery fails, and cleared when it ends.
const test = require("node:test");
const assert = require("node:assert");
const Conversation = require("../src/models/Conversation");
const ShopifyStore = require("../src/models/ShopifyStore");
const INTEG = require("../src/utils/marketing/integration");
const INBOX = require("../src/utils/marketing/inbox");
const OU = require("../src/utils/marketing/orderUpdates");

ShopifyStore.findOne = () => ({ lean: async () => ({ sharedWith: [] }) });
INTEG.integrationOf = async () => ({ whatsapp: { phoneNumberId: "1", token: "t" } });
INTEG.canWhatsApp = () => true;
INBOX.conversationForPhone = async () => ({ _id: "c1", lastMessagePreview: "" });
const sets = [];
const unsets = [];
Conversation.updateOne = async (q, u) => sets.push(u.$set);
Conversation.updateMany = async (q, u) => unsets.push({ q, u });

const order = (x = {}) => ({ _id: "o1", organization: "org1", name: "#202075", customer: { phone: "9876543210", name: "Jayasree" }, shipment: { awb: "1" }, ...x });

test("out for delivery → chat flagged, opened and moved to the top", async () => {
  sets.length = 0;
  await OU.flagDelivery(order({ status: "shipped" }), { prevStatus: "shipped", status: "shipped", prevTrack: "in_transit", track: "out_for_delivery" });
  assert.equal(sets[0].deliveryAlert.kind, "out_for_delivery");
  assert.equal(sets[0].deliveryAlert.orderName, "#202075");
  assert.equal(sets[0].status, "open");
  assert.ok(sets[0].lastMessageAt instanceof Date);
  assert.match(sets[0].lastMessagePreview, /Out for delivery · #202075/);
});

test("failed delivery attempt → flagged with the courier's reason", async () => {
  sets.length = 0;
  await OU.flagDelivery(order({ status: "shipped", shipment: { awb: "1", scans: [] } }), { prevStatus: "shipped", status: "shipped", prevTrack: "out_for_delivery", track: "out_for_delivery", ndr: 1, prevNdr: 0 });
  assert.equal(sets[0].deliveryAlert.kind, "delivery_failed");
});

test("delivered / RTO / cancelled → flag removed for that order; other saves do nothing", async () => {
  unsets.length = sets.length = 0;
  await OU.flagDelivery(order({ status: "delivered" }), { prevStatus: "shipped", status: "delivered", prevTrack: "out_for_delivery", track: "delivered" });
  assert.equal(unsets.length, 1);
  assert.equal(unsets[0].q["deliveryAlert.orderId"], "o1");
  assert.deepEqual(unsets[0].u, { $unset: { deliveryAlert: 1 } });
  await OU.flagDelivery(order({ status: "shipped" }), { prevStatus: "shipped", status: "shipped", prevTrack: "in_transit", track: "in_transit" });
  assert.equal(sets.length, 0);
  assert.equal(unsets.length, 1);
});
