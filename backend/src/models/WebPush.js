const mongoose = require("mongoose");
const { encryptFields, FIELDS } = require("../utils/secrets");
const ObjectId = mongoose.Schema.Types.ObjectId;

/**
 * M7 — web push from the store's website (woodentwist.com), through the Shopify app proxy (/apps/ordexago/…).
 *   WebPushSetting: the company's VAPID keys (private key encrypted) and the sign-up prompt.
 *   WebPushSub:     one browser that said yes. The subscription is encrypted; `endpointHash` finds it again. A browser
 *                   that stops accepting (404 / 410) or says no is switched off (active: false), never deleted.
 */
const settingSchema = new mongoose.Schema(
  {
    organization: { type: ObjectId, ref: "Organization", required: true, unique: true },
    enabled: { type: Boolean, default: false }, // the website prompt shows only when on
    publicKey: { type: String, default: "" },
    privateKey: { type: String, default: "" },
    subject: { type: String, default: "" }, // mailto: contact for the push services
    prompt: {
      title: { type: String, default: "Get order updates and offers" },
      text: { type: String, default: "We'll let you know when your order ships and when there's a sale. No spam." },
      allow: { type: String, default: "Allow" },
      later: { type: String, default: "Not now" },
      delaySec: { type: Number, default: 12 },
      color: { type: String, default: "#1f6feb" },
    },
    icon: { type: String, default: "" }, // https link to a square logo
  },
  { timestamps: true }
);
encryptFields(settingSchema, FIELDS.WebPushSetting);

const subSchema = new mongoose.Schema(
  {
    organization: { type: ObjectId, ref: "Organization", required: true },
    endpointHash: { type: String, required: true },
    sub: { type: String, required: true }, // JSON of the PushSubscription, encrypted
    host: { type: String, default: "" }, // push service host (fcm.googleapis.com, updates.push.services.mozilla.com…)
    customerId: { type: String, default: "" }, // Shopify customer id when signed in on the website
    phone: { type: String, default: "" }, // last 10 digits, from the Shopify customer
    email: { type: String, default: "" },
    cartToken: { type: String, default: "" },
    ua: { type: String, default: "" },
    active: { type: Boolean, default: true },
    offReason: { type: String, default: "" }, // unsubscribed, gone (404/410), denied
    offAt: Date,
    lastSeenAt: Date,
    lastSentAt: Date,
  },
  { timestamps: true }
);
subSchema.index({ organization: 1, endpointHash: 1 }, { unique: true });
subSchema.index({ organization: 1, active: 1, phone: 1 });
encryptFields(subSchema, FIELDS.WebPushSub);

module.exports = { WebPushSetting: mongoose.model("WebPushSetting", settingSchema), WebPushSub: mongoose.model("WebPushSub", subSchema) };
