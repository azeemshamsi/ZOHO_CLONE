const mongoose = require("mongoose");

/**
 * The AI's knowledge base: a customer question and the answer to give, used when the AI drafts or sends a reply.
 * source: manual (typed on AI training) · saved (a staff reply saved with "Save as answer") ·
 *         correction (staff edited an AI draft before sending) · learned (found in the day's chats by the AI).
 * status: active (used) · suggested (waiting for approval) · archived (not used; never deleted).
 */
const schema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    question: { type: String, required: true, trim: true, maxlength: 500 },
    answer: { type: String, required: true, trim: true, maxlength: 2000 },
    keywords: { type: [String], default: [] },
    source: { type: String, enum: ["manual", "saved", "correction", "learned"], default: "manual" },
    status: { type: String, enum: ["active", "suggested", "archived"], default: "active" },
    uses: { type: Number, default: 0 },
    lastUsedAt: Date,
    conversation: { type: mongoose.Schema.Types.ObjectId, ref: "Conversation" },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    createdByName: { type: String, default: "" },
  },
  { timestamps: true }
);
schema.index({ organization: 1, status: 1 });

module.exports = mongoose.model("AiKnowledge", schema);
