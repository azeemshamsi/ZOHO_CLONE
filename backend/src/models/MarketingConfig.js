const mongoose = require("mongoose");

/**
 * Inbox + marketing settings for a company: WhatsApp order updates, business hours, away message,
 * built-in order-status reply, AI drafts and data retention.
 *
 * orderUpdates[event] = { enabled, template, language, params: [var], headerParam, urlButtonParam }
 *   events: order_placed, cod_confirmation, shipped, out_for_delivery, delivered, rto
 *   vars:   customer_name, order_no, amount, courier, awb, tracking_url, payment_mode, cod_amount, store_name
 */
const EVENTS = ["order_placed", "cod_confirmation", "shipped", "out_for_delivery", "delivery_attempted", "delivered", "rto"];
const eventSchema = new mongoose.Schema(
  {
    enabled: { type: Boolean, default: false },
    template: { type: String, default: "" },
    language: { type: String, default: "en" },
    params: { type: [String], default: [] }, // body {{1}}, {{2}}… in order
    headerParam: { type: String, default: "" }, // a text header's {{1}}
    urlButtonParam: { type: String, default: "" }, // a URL button's dynamic suffix (button index 0)
    headerMediaUrl: { type: String, default: "" }, // a photo / video / document header's https link
  },
  { _id: false }
);

const configSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true, unique: true },
    orderUpdates: { type: Object.fromEntries(EVENTS.map((e) => [e, { type: eventSchema, default: () => ({}) }])), default: () => ({}) },
    shippedOn: { type: String, enum: ["booked", "picked"], default: "picked" }, // "shipped" message: when booked, or when the courier picks it up
    businessHours: {
      enabled: { type: Boolean, default: false },
      // 0 = Sunday … 6 = Saturday; times "HH:MM" in India time
      days: { type: [{ _id: false, day: Number, open: String, close: String }], default: () => [1, 2, 3, 4, 5, 6].map((day) => ({ day, open: "10:00", close: "19:00" })) },
    },
    away: { enabled: { type: Boolean, default: false }, text: { type: String, default: "Thanks for your message! We're closed right now and will reply when we're back." }, channels: { type: [String], default: ["whatsapp", "messenger", "instagram"] } },
    // Automatic replies to Instagram / Facebook comments: send the answer as a private DM and post a short public
    // reply ({name} = first name, {username} = @handle). If the DM can't be sent, the full answer is posted publicly.
    commentDm: { ig: { type: Boolean, default: true }, fb: { type: Boolean, default: false }, text: { type: String, default: "Hey {name}, please check your DM 📩" } },
    orderStatusReply: { enabled: { type: Boolean, default: false }, channels: { type: [String], default: ["whatsapp", "messenger", "instagram"] } },
    // AI replies: drafts / auto-send per channel, company instructions; handover (refunds, damage, unknown answers go to
    //   staff, tagged "needs-human", assigned to handoverTo); learn: off | suggest (daily learned answers wait for
    //   approval) | auto (used straight away); useProducts: look up matching Shopify products.
    // Labels staff put on chats (stored in Conversation.tags); color is one of the chip colors.
    inboxLabels: {
      type: [{ _id: false, name: { type: String, trim: true, maxlength: 40 }, color: { type: String, default: "grey" } }],
      default: () => [
        { name: "Lead", color: "green" },
        { name: "Status enquiry", color: "blue" },
        { name: "Return request", color: "amber" },
        { name: "Cancellation request", color: "red" },
        { name: "Damage / complaint", color: "red" },
        { name: "Payment issue", color: "amber" },
        { name: "Bulk / B2B enquiry", color: "purple" },
        { name: "Feedback", color: "grey" },
      ],
    },
    ai: {
      enabled: { type: Boolean, default: true },
      autoDraft: { type: Boolean, default: false },
      autoSend: { type: [String], default: [] },
      instructions: { type: String, default: "" },
      handover: { type: Boolean, default: true },
      handoverWords: { type: [String], default: [] },
      handoverTo: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
      learn: { type: String, enum: ["off", "suggest", "auto"], default: "suggest" },
      useProducts: { type: Boolean, default: true },
      lastMinedAt: Date,
      backfillAt: Date,
    },
    stopKeywords: { type: [String], default: ["STOP", "UNSUBSCRIBE"] },
    retention: { messagesDays: { type: Number, default: 730 }, mediaDays: { type: Number, default: 180 } },
    campaignRatePerMinute: { type: Number, default: 60 },
    // Abandoned-cart reminders (utils/marketing/abandoned.js): { enabled, quiet (09:00–21:00 IST only),
    //   steps: [{ enabled, afterMin, template, language, params: [var], headerParam, urlButtonParam }] }
    abandoned: { type: mongoose.Schema.Types.Mixed, default: () => ({ enabled: false, quiet: true, steps: [] }) },
    // WhatsApp journeys (utils/marketing/journeys.js): { welcome: { enabled, quiet, steps: [{ afterMin (after the
    //   previous step), template, language, params, headerParam, urlButtonParam }] }, winback: { … } }
    journeys: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    // M2: marketing messages from builder journeys per phone (order updates marked "transactional" don't count).
    frequencyCap: { perDay: { type: Number, default: 1 }, perWeek: { type: Number, default: 3 } },
    // M8: the buyer's tracking page (ordexago.com/t/…): look, offer banner, products to show, a video, the Google
    // review link (the same for everyone, shown to every buyer after delivery — never only to happy ones), rating.
    trackPage: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    // M9: inbox team settings (auto-assign, members, working hours, weekly report) — see utils/marketing/inboxTeam
    inboxTeam: { type: mongoose.Schema.Types.Mixed, default: () => ({}) },
    contactsBuiltAt: Date, // MarketingContact list built from all store orders
  },
  { timestamps: true, minimize: false }
);

module.exports = mongoose.model("MarketingConfig", configSchema);
module.exports.EVENTS = EVENTS;
