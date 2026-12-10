const mongoose = require("mongoose");

/**
 * A customer message and the reply a staff member sent to it, kept so the AI can follow how the team answers.
 * Written when staff reply in the Inbox (and by "Learn from past chats"). Removed with the Inbox retention period.
 */
const schema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation" },
    message: { type: mongoose.Schema.Types.ObjectId, ref: "Message", required: true }, // the staff reply
    channel: { type: String, default: "" },
    question: { type: String, default: "" },
    answer: { type: String, default: "" },
    byName: { type: String, default: "" },
    at: { type: Date, default: Date.now },
  },
  { timestamps: false }
);
schema.index({ organization: 1, message: 1 }, { unique: true });
schema.index({ organization: 1, at: -1 });

module.exports = mongoose.model("AiExample", schema);
