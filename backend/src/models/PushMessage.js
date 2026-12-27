const mongoose = require("mongoose");

/**
 * One push notification to one device (utils/marketing/push.js). Expo answers with a ticket; about 15 minutes
 * later its receipt says whether Apple / Google took it. A "DeviceNotRegistered" answer switches the device off.
 *   status: queued · sent (ticket ok) · delivered (receipt ok) · failed · sandbox (test copy: not sent)
 */
const pushMessageSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    device: { type: mongoose.Schema.Types.ObjectId, ref: "PushDevice" },
    web: { type: mongoose.Schema.Types.ObjectId, ref: "WebPushSub" }, // M7: a website (browser) push instead of the app
    phone: { type: String, default: "" },
    title: { type: String, default: "" },
    body: { type: String, default: "" },
    data: { type: mongoose.Schema.Types.Mixed, default: {} },
    source: { type: String, default: "" }, // test, journey, broadcast
    ticketId: { type: String, default: "" },
    status: { type: String, default: "queued" },
    openedAt: Date, // the app's push_opened event
    error: { type: String, default: "" },
    sentAt: Date,
    receiptAt: Date,
    clickedAt: Date, // M7: website push tapped
  },
  { timestamps: true }
);
pushMessageSchema.index({ organization: 1, createdAt: -1 });
pushMessageSchema.index({ status: 1, sentAt: 1 });

module.exports = mongoose.model("PushMessage", pushMessageSchema);
