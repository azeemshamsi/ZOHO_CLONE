const mongoose = require("mongoose");

/**
 * M9 — Meta's "data deletion" and "deauthorize" callbacks (needed for App Review). A request is recorded with a
 * confirmation code; the person's chats are closed and tagged "data-deletion-request" so staff stop using them, and
 * the owner completes the request in Inbox → Team (nothing is deleted automatically — the owner's rule).
 */
const metaDataRequestSchema = new mongoose.Schema(
  {
    kind: { type: String, enum: ["deletion", "deauthorize"], required: true },
    code: { type: String, required: true, unique: true },
    userId: { type: String, required: true }, // Meta's app-scoped user id
    organizations: { type: [mongoose.Schema.Types.ObjectId], default: [] },
    conversations: { type: Number, default: 0 },
    status: { type: String, enum: ["received", "done"], default: "received" },
    doneAt: Date,
    doneBy: String,
    at: { type: Date, default: Date.now },
  },
  { timestamps: true }
);
metaDataRequestSchema.index({ organizations: 1, at: -1 });

module.exports = mongoose.model("MetaDataRequest", metaDataRequestSchema);
