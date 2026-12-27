const mongoose = require("mongoose");

/**
 * M2 — a journey made in the builder (Marketing → Journeys): what starts it (an event from the event store, with
 * filters), what ends it early (exit events), and its steps (wait, WhatsApp, app push, email, order tag, branch).
 * Runs are JourneyRun rows with `flow` set; utils/marketing/flows.js moves them along.
 *   status: draft (being made) · active (starts runs) · paused (no new runs; running ones wait) · archived (stopped)
 * Nothing is deleted: a journey no longer wanted is archived.
 */
const stepSchema = new mongoose.Schema(
  {
    type: { type: String, enum: ["wait", "whatsapp", "push", "email", "tag", "branch"], required: true },
    label: { type: String, default: "" },
    minutes: Number, // wait
    // whatsapp
    template: String,
    language: String,
    params: [String],
    headerParam: String,
    headerMediaUrl: String,
    urlButtonParam: String,
    // push
    title: String,
    body: String,
    screen: String, // order | orders | bag | product | collection | return | home (the app's names)
    handle: String, // product / collection handle the push opens
    titleHi: String, // Hindi title and text for phones whose app is in Hindi (empty → the English one)
    bodyHi: String,
    onlyIfNotReached: Boolean, // D: skip this send when an earlier message of the same run reached the person
    webUrl: String, // M7: the link a website (browser) push opens
    url: String,
    // email
    subject: String,
    html: String,
    emailTemplate: String, // M6: a designed email (EmailTemplate id) instead of subject + html
    // tag (the order's Shopify / OrdexaGo tag)
    tag: String,
    // branch: test → go to `yes` / `no` (step numbers, 1-based; 0 = end)
    test: String, // cod | prepaid | ordered_again | delivered | returned | has_app
    yes: Number,
    no: Number,
  },
  { _id: false },
);

const journeySchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: "Organization", required: true },
    name: { type: String, required: true, trim: true },
    starter: { type: String, default: "" },
    status: { type: String, enum: ["draft", "active", "paused", "archived"], default: "draft" },
    trigger: {
      kind: { type: String, required: true }, // an event kind (eventStore.ALL_KINDS)
      payment: { type: String, enum: ["any", "cod", "prepaid"], default: "any" },
      firstOrder: { type: Boolean, default: false },
      minValue: { type: Number, default: 0 },
      entry: { type: String, enum: ["once_per_order", "once_per_contact", "every_time"], default: "once_per_order" },
      reentryDays: { type: Number, default: 0 }, // every_time: not again within N days
    },
    exits: { type: [String], default: [] }, // event kinds that end a run (same order when the run has one)
    steps: { type: [stepSchema], default: [] },
    quietHours: { type: Boolean, default: true }, // sends only 09:00–21:00 India time
    transactional: { type: Boolean, default: false }, // order updates: not counted in or held by the frequency cap
    replaces: { type: String, default: "" }, // an Automations order update this journey sends instead (orderUpdates EVENTS key)
    activatedAt: Date,
    activatedBy: { type: String, default: "" },
    version: { type: Number, default: 1 },
  },
  { timestamps: true },
);
journeySchema.index({ organization: 1, status: 1 });

module.exports = mongoose.model("Journey", journeySchema);
