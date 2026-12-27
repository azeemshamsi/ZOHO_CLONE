const mongoose = require("mongoose");

/**
 * One message a builder journey tried to send. Written BEFORE the send with a unique (run, step) key, so a step is
 * attempted at most once — after a crash or restart, a row left "sending" is never sent again. Also the source for
 * the frequency cap (marketing messages per phone per day / week).
 */
const journeySendSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    flow: { type: mongoose.Schema.Types.ObjectId, ref: "Journey", required: true },
    run: { type: mongoose.Schema.Types.ObjectId, ref: "JourneyRun", required: true },
    step: { type: Number, required: true },
    key: { type: String, required: true }, // `${run}:${step}`
    channel: { type: String, default: "" }, // whatsapp | push | email
    phone: { type: String, default: "" },
    transactional: { type: Boolean, default: false },
    status: { type: String, default: "sending" }, // sending · sent · delivered (push receipt ok) · failed · skipped · sandbox
    error: { type: String, default: "" },
    externalId: { type: String, default: "" },
    pushIds: { type: [mongoose.Schema.Types.ObjectId], default: undefined }, // the app pushes (PushMessage) this step sent
    // M6 email tracking
    openedAt: Date,
    opens: { type: Number, default: 0 },
    clickedAt: Date,
    clicks: { type: Number, default: 0 },
    links: { type: [String], default: undefined },
    at: { type: Date, default: Date.now },
  },
  { timestamps: true },
);
journeySendSchema.index({ organization: 1, key: 1 }, { unique: true });
journeySendSchema.index({ organization: 1, phone: 1, at: -1 });
journeySendSchema.index({ flow: 1, step: 1, status: 1 });

module.exports = mongoose.model("JourneySend", journeySendSchema);
