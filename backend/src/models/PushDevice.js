const mongoose = require("mongoose");

/**
 * A phone that can receive app push notifications (Expo), registered by the customer app with
 * POST /api/integration/v1/push-devices. The token is stored encrypted; `tokenHash` finds it again. A token Expo
 * reports as no longer registered is switched off (active: false, `offReason`), never deleted.
 */
const pushDeviceSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    phone: { type: String, default: "" }, // last 10 digits of the app user's phone ("" until the app user gives one: device_id only)
    token: { type: String, required: true }, // ExponentPushToken[…], encrypted
    tokenHash: { type: String, required: true },
    platform: { type: String, default: "" }, // ios | android
    deviceId: { type: String, default: "" },
    appVersion: { type: String, default: "" },
    language: { type: String, default: "" }, // en | hi — journeys pick the Hindi or English message
    active: { type: Boolean, default: true },
    offReason: { type: String, default: "" }, // app_disabled, DeviceNotRegistered, replaced
    offAt: Date,
    lastSeenAt: Date,
    lastSentAt: Date,
    createdByKey: { type: mongoose.Schema.Types.ObjectId },
  },
  { timestamps: true }
);
pushDeviceSchema.index({ organization: 1, tokenHash: 1 }, { unique: true });
pushDeviceSchema.index({ organization: 1, phone: 1, active: 1 });
pushDeviceSchema.index({ organization: 1, deviceId: 1 });
const { encryptFields, FIELDS } = require("../utils/secrets");
encryptFields(pushDeviceSchema, FIELDS.PushDevice);

module.exports = mongoose.model("PushDevice", pushDeviceSchema);
