import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Modal, Field, Confirm, toast, useDebounced } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";
import { STATES } from "../lib/constants";

const CH_LABEL = { whatsapp: "WhatsApp", messenger: "Messenger", instagram: "Instagram DMs", fb_comment: "Facebook comments", ig_comment: "Instagram comments", email: "Email" };
const DM = ["whatsapp", "messenger", "instagram"];
const copy = (t) => navigator.clipboard?.writeText(t).then(() => toast("Copied"), () => toast("Couldn't copy", "error"));
const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" }) : "—");

function Toggle({ checked, onChange, label, disabled }) {
  return (
    <label className="switch-row">
      <span className="toggle">
        <input type="checkbox" checked={!!checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span />
      </span>
      {label}
    </label>
  );
}

function Chips({ options, value = [], onChange }) {
  return (
    <div className="chip-checks">
      {options.map(([k, l]) => (
        <label key={k} className={`chip-check ${value.includes(k) ? "on" : ""}`}>
          <input type="checkbox" checked={value.includes(k)} onChange={(e) => onChange(e.target.checked ? [...value, k] : value.filter((x) => x !== k))} />
          {l}
        </label>
      ))}
    </div>
  );
}

function Results({ results }) {
  if (!results?.length) return null;
  return (
    <ul className="test-results">
      {results.map((r, i) => (
        <li key={i} className={r.ok ? "text-good" : "text-danger"}>
          {r.ok ? "✓" : "✗"} <strong>{r.name}</strong>: <span className="muted-ink">{r.detail}</span>
        </li>
      ))}
    </ul>
  );
}

function Guide({ title, children, open: initial = false }) {
  const [open, setOpen] = useState(initial);
  return (
    <div className="guide">
      <button className="guide-head" onClick={() => setOpen(!open)}>
        <span>{open ? "▾" : "▸"}</span> {title}
      </button>
      {open && <div className="guide-body">{children}</div>}
    </div>
  );
}

/* ====================================================================================================
 * Integrations
 * ================================================================================================== */
export function Integrations() {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const [d, setD] = useState(null);
  const [m, setM] = useState({});
  const [g, setG] = useState({});
  const [mb, setMb] = useState({});
  const [expo, setExpo] = useState("");
  const [pg, setPg] = useState({ appId: "", secret: "", env: "production" });
  const [busy, setBusy] = useState("");
  const [results, setResults] = useState(null);
  const [subResults, setSubResults] = useState(null);
  const [confirm, setConfirm] = useState("");
  const writable = can(user, "marketing", "full");

  const apply = (x) => {
    setD(x);
    setM({ appId: x.meta.appId, wabaId: x.meta.wabaId, phoneNumberId: x.meta.phoneNumberId, pageId: x.meta.pageId, igId: x.meta.igId, whatsapp: x.meta.whatsapp, messenger: x.meta.messenger, instagram: x.meta.instagram, fbComments: x.meta.fbComments, igComments: x.meta.igComments, appSecret: "", token: "" });
    setG({ clientId: x.google.clientId || "", clientSecret: "", enabled: x.google.enabled !== false });
    const ml = x.mail || {};
    const titan = x.mail?.presets?.titan || {};
    setMb({ email: ml.email || "", name: ml.name || "", user: ml.user || "", pass: "", imapHost: ml.imapHost || titan.imapHost || "", imapPort: ml.imapPort || titan.imapPort || 993, smtpHost: ml.smtpHost || titan.smtpHost || "", smtpPort: ml.smtpPort || titan.smtpPort || 465, enabled: ml.enabled !== false });
  };
  const load = () => api.get("/integrations").then((r) => apply(r.data));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
  }, []);
  useEffect(() => {
    const st = params.get("google");
    if (st === "connected") toast("Gmail connected — new emails arrive in the Inbox within 2 minutes");
    if (st === "error") toast(`Gmail wasn't connected: ${params.get("reason") || "try again"}`, "error");
    if (st) setParams({});
  }, []);
  const run = async (key, fn, ok) => {
    setBusy(key);
    try {
      const r = await fn();
      if (ok) toast(ok);
      return r;
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy("");
    }
  };
  if (!d) return <Spinner />;
  const mm = d.meta;
  const set = (k) => (e) => setM({ ...m, [k]: e.target.value });

  return (
    <>
      <PageHeader title="Integrations" subtitle="Connect WhatsApp, Facebook, Instagram and email for the Inbox, WhatsApp order updates and campaigns. Nothing runs until it's connected." />
      <div className="card">
        <div className="card-head">
          <h3>Meta — WhatsApp, Messenger, Instagram, comments</h3>
          {mm.hasToken ? <span className="pill pill-green">Token saved</span> : <span className="pill">Not connected</span>}
        </div>
        <div className="alert alert-info">
          <div>
            <strong>Webhook callback URL:</strong> <code>{d.callbackUrl}</code> <button className="link-btn" onClick={() => copy(d.callbackUrl)}>Copy</button>
          </div>
          <div>
            <strong>Verify token:</strong> <code>{mm.verifyToken}</code> <button className="link-btn" onClick={() => copy(mm.verifyToken)}>Copy</button>
            {writable && (
              <>
                {" · "}
                <button className="link-btn" onClick={() => setConfirm("verify")}>Make a new one</button>
              </>
            )}
          </div>
          <div className="small">Paste both in your Meta app: WhatsApp → Configuration → Webhook, and App Dashboard → Webhooks for the Page and Instagram objects. Graph API {d.graphVersion}.</div>
        </div>
        <div className="form-grid int-grid" style={{ marginTop: 14 }}>
          <Field label="Meta App ID">
            <input value={m.appId || ""} onChange={set("appId")} placeholder="e.g. 1234567890123456" />
          </Field>
          <Field label="App Secret" hint={mm.hasAppSecret ? "Saved — leave empty to keep it" : "App Dashboard → App settings → Basic"}>
            <input type="password" autoComplete="new-password" value={m.appSecret} onChange={set("appSecret")} placeholder={mm.hasAppSecret ? "••••••••" : ""} />
          </Field>
          <Field label="System User access token" hint={mm.hasToken ? "Saved — leave empty to keep it" : "Business Settings → System users → Generate token (never expires)"} className="span-2">
            <input type="password" autoComplete="new-password" value={m.token} onChange={set("token")} placeholder={mm.hasToken ? "••••••••" : "EAAG…"} />
          </Field>
          <Field label="WhatsApp Business Account ID (WABA)">
            <input value={m.wabaId || ""} onChange={set("wabaId")} />
          </Field>
          <Field label="WhatsApp phone number ID" hint={mm.displayPhone ? `${mm.displayPhone} · ${mm.verifiedName} · quality ${mm.qualityRating || "?"}${mm.messagingLimit ? ` · ${mm.messagingLimit}` : ""}` : "WhatsApp Manager → Phone numbers (the ID, not the number)"}>
            <input value={m.phoneNumberId || ""} onChange={set("phoneNumberId")} />
          </Field>
          <Field label="Facebook Page ID" hint={mm.pageName || ""}>
            <input value={m.pageId || ""} onChange={set("pageId")} />
          </Field>
          <Field label="Instagram business account ID" hint={mm.igUsername ? `@${mm.igUsername}` : "Linked to the Page"}>
            <input value={m.igId || ""} onChange={set("igId")} />
          </Field>
        </div>
        <div className="label-sm" style={{ marginTop: 6 }}>Channels in the Inbox</div>
        <div className="toggle-grid">
          <Toggle checked={m.whatsapp} onChange={(v) => setM({ ...m, whatsapp: v })} label="WhatsApp" />
          <Toggle checked={m.messenger} onChange={(v) => setM({ ...m, messenger: v })} label="Messenger" />
          <Toggle checked={m.instagram} onChange={(v) => setM({ ...m, instagram: v })} label="Instagram DMs" />
          <Toggle checked={m.fbComments} onChange={(v) => setM({ ...m, fbComments: v })} label="Facebook post comments" />
          <Toggle checked={m.igComments} onChange={(v) => setM({ ...m, igComments: v })} label="Instagram comments" />
        </div>
        {writable && (
          <div className="row-actions">
            <button className="btn btn-primary" disabled={!!busy} onClick={() => run("save", () => api.put("/integrations/meta", m).then((r) => apply(r.data)), "Saved")}>
              {busy === "save" ? "Saving…" : "Save"}
            </button>
            <button className="btn" disabled={!!busy || !mm.hasToken} onClick={() => run("test", () => api.post("/integrations/meta/test").then((r) => (setResults(r.data.results), apply(r.data.integration))))}>
              {busy === "test" ? "Testing…" : "Test connection"}
            </button>
            <button className="btn" disabled={!!busy || !mm.hasToken} onClick={() => run("sub", () => api.post("/integrations/meta/subscribe").then((r) => setSubResults(r.data.results)))}>
              {busy === "sub" ? "Subscribing…" : "Subscribe webhooks"}
            </button>
            {mm.hasToken && <button className="btn btn-danger" onClick={() => setConfirm("meta")}>Disconnect</button>}
          </div>
        )}
        <Results results={results || mm.lastTest?.results} />
        {!results && mm.lastTest?.at && <p className="muted small">Last tested {when(mm.lastTest.at)}</p>}
        <Results results={subResults} />
        {mm.lastWebhookAt && <p className="muted small">Last webhook received {when(mm.lastWebhookAt)}</p>}
        <MetaGuide callbackUrl={d.callbackUrl} />
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>Gmail (Google Workspace)</h3>
          {d.google.connected ? <span className="pill pill-green">{d.google.email || "Connected"}</span> : <span className="pill">Not connected</span>}
        </div>
        {!d.google.envClient && (
          <div className="form-grid int-grid">
            <Field label="Google OAuth client ID">
              <input value={g.clientId} onChange={(e) => setG({ ...g, clientId: e.target.value })} placeholder="…apps.googleusercontent.com" />
            </Field>
            <Field label="Client secret" hint={d.google.hasClientSecret ? "Saved — leave empty to keep it" : ""}>
              <input type="password" autoComplete="new-password" value={g.clientSecret} onChange={(e) => setG({ ...g, clientSecret: e.target.value })} placeholder={d.google.hasClientSecret ? "••••••••" : "GOCSPX-…"} />
            </Field>
          </div>
        )}
        {d.google.envClient && <p className="muted small">The OAuth client is set on the server (GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).</p>}
        <p className="small">
          Authorised redirect URI: <code>{d.google.redirectUri}</code> <button className="link-btn" onClick={() => copy(d.google.redirectUri)}>Copy</button>
        </p>
        {d.google.connected && (
          <p className="small muted">
            Connected {when(d.google.connectedAt)} · last checked {when(d.google.lastPollAt)}
            {d.google.error && <span className="text-danger"> · {d.google.error}</span>}
          </p>
        )}
        {d.google.connected && <Toggle checked={g.enabled} onChange={(v) => run("gsave", () => api.put("/integrations/google", { enabled: v }).then((r) => apply(r.data)), v ? "Gmail resumed" : "Gmail paused")} label="Fetch new emails every 2 minutes" />}
        {writable && (
          <div className="row-actions">
            {!d.google.envClient && (
              <button className="btn" disabled={!!busy} onClick={() => run("gsave", () => api.put("/integrations/google", { clientId: g.clientId, clientSecret: g.clientSecret }).then((r) => apply(r.data)), "Saved")}>
                Save
              </button>
            )}
            <button className="btn btn-primary" disabled={!!busy || (!d.google.envClient && !(g.clientId && (d.google.hasClientSecret || g.clientSecret)))} onClick={() => run("gauth", async () => {
              if (!d.google.envClient && g.clientSecret) await api.put("/integrations/google", { clientId: g.clientId, clientSecret: g.clientSecret });
              const r = await api.get("/integrations/google/auth-url");
              window.location.href = r.data.url;
            })}>
              {d.google.connected ? "Reconnect Gmail" : "Connect Gmail"}
            </button>
            {d.google.connected && <button className="btn" disabled={!!busy} onClick={() => run("poll", () => api.post("/integrations/google/poll"), "Checked for new emails")}>Check now</button>}
            {d.google.connected && <button className="btn btn-danger" onClick={() => setConfirm("google")}>Disconnect</button>}
          </div>
        )}
        <GoogleGuide redirect={d.google.redirectUri} />
      </div>
      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>Email mailbox (Titan, Zoho Mail, other IMAP)</h3>
          {d.mail?.connected ? <span className="pill pill-green">{d.mail.email}</span> : <span className="pill">Not connected</span>}
        </div>
        <p className="muted small">For business email bought with your domain (Titan from GoDaddy or BigRock, Zoho Mail, cPanel mail). New emails arrive in the Inbox within 2 minutes; replies go from this address and a copy is saved in its Sent folder. For Titan, first turn on third-party access in Titan webmail → Settings → Configure 3rd party apps.</p>
        <div className="row-actions" style={{ marginBottom: 8 }}>
          <span className="small muted">Fill servers for:</span>
          {Object.entries(d.mail?.presets || {}).map(([k, p]) => (
            <button key={k} type="button" className="btn btn-sm" onClick={() => setMb({ ...mb, ...p })}>{{ titan: "Titan (GoDaddy / BigRock)", zoho: "Zoho Mail (India)", outlook: "Microsoft 365" }[k] || k}</button>
          ))}
        </div>
        <div className="form-grid int-grid">
          <Field label="Email address"><input type="email" value={mb.email} onChange={(e) => setMb({ ...mb, email: e.target.value })} placeholder="help@yourdomain.com" /></Field>
          <Field label="Password" hint={d.mail?.connected ? "Saved — leave empty to keep it" : "The mailbox password (or app password)"}><input type="password" autoComplete="new-password" value={mb.pass} onChange={(e) => setMb({ ...mb, pass: e.target.value })} placeholder={d.mail?.connected ? "••••••••" : ""} /></Field>
          <Field label="Sender name on replies" hint="e.g. Wooden Twist Support"><input value={mb.name} onChange={(e) => setMb({ ...mb, name: e.target.value })} /></Field>
          <Field label="Login (if not the email address)"><input value={mb.user} onChange={(e) => setMb({ ...mb, user: e.target.value })} placeholder="usually leave empty" /></Field>
          <Field label="Incoming server (IMAP)"><input value={mb.imapHost} onChange={(e) => setMb({ ...mb, imapHost: e.target.value.trim() })} /></Field>
          <Field label="IMAP port"><input type="number" value={mb.imapPort} onChange={(e) => setMb({ ...mb, imapPort: Number(e.target.value) })} /></Field>
          <Field label="Outgoing server (SMTP)"><input value={mb.smtpHost} onChange={(e) => setMb({ ...mb, smtpHost: e.target.value.trim() })} /></Field>
          <Field label="SMTP port" hint="465 (SSL) or 587 (STARTTLS)"><input type="number" value={mb.smtpPort} onChange={(e) => setMb({ ...mb, smtpPort: Number(e.target.value) })} /></Field>
        </div>
        {d.mail?.connected && (
          <p className="small muted">
            Connected {when(d.mail.connectedAt)} · last checked {when(d.mail.lastPollAt)}
            {d.mail.error && <span className="text-danger"> · {d.mail.error}</span>}
          </p>
        )}
        {d.mail?.connected && <Toggle checked={mb.enabled} onChange={(v) => run("msave", () => api.put("/integrations/mail", { enabled: v }).then((r) => apply(r.data)), v ? "Mailbox resumed" : "Mailbox paused")} label="Fetch new emails every 2 minutes" />}
        {writable && (
          <div className="row-actions">
            <button className="btn btn-primary" disabled={!!busy || !mb.email || (!mb.pass && !d.mail?.connected)} onClick={() => run("msave", () => api.put("/integrations/mail", { email: mb.email, name: mb.name, user: mb.user, pass: mb.pass, imapHost: mb.imapHost, imapPort: mb.imapPort, smtpHost: mb.smtpHost, smtpPort: mb.smtpPort }).then((r) => apply(r.data)), "Mailbox connected — new emails arrive in the Inbox within 2 minutes")}>
              {busy === "msave" ? "Checking…" : d.mail?.connected ? "Save" : "Connect mailbox"}
            </button>
            {d.mail?.connected && <button className="btn" disabled={!!busy} onClick={() => run("mpoll", () => api.post("/integrations/mail/poll"), "Checked for new emails")}>Check now</button>}
            {d.mail?.connected && <button className="btn btn-danger" onClick={() => setConfirm("mail")}>Disconnect</button>}
          </div>
        )}
      </div>
      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>Cashfree payment links</h3>
          {d.cashfree?.pg ? <span className="pill pill-green">Connected{d.cashfree.pgEnv === "sandbox" ? " (test mode)" : ""}</span> : <span className="pill">Not connected</span>}
        </div>
        <p className="muted small">Lets staff send a Cashfree payment link from any Inbox chat (the “₹ Payment link” button). When the customer pays, a note appears in the chat and they get a thank-you. Use the <b>Payment Gateway API keys</b> from Cashfree: Merchant Dashboard → Developers → API Keys → Production (App ID and Secret key). These are different from the abandoned-checkout webhook secret.</p>
        {writable && (
          <div className="form-grid int-grid">
            <Field label="App ID (client ID)"><input value={pg.appId} onChange={(e) => setPg({ ...pg, appId: e.target.value.trim() })} placeholder={d.cashfree?.pg ? `${d.cashfree.pgAppId} (saved)` : ""} autoComplete="off" /></Field>
            <Field label="Secret key" hint={d.cashfree?.pg ? "Saved — leave empty to keep it" : ""}><input type="password" autoComplete="new-password" value={pg.secret} onChange={(e) => setPg({ ...pg, secret: e.target.value.trim() })} placeholder={d.cashfree?.pg ? "••••••••" : ""} /></Field>
            <Field label="Mode">
              <select value={pg.env} onChange={(e) => setPg({ ...pg, env: e.target.value })}>
                <option value="production">Live (real payments)</option>
                <option value="sandbox">Test (Cashfree sandbox keys)</option>
              </select>
            </Field>
          </div>
        )}
        {d.cashfree?.pg && <p className="small muted">Connected {when(d.cashfree.pgConnectedAt)}. No webhook to set up in Cashfree — each link tells Cashfree where to report the payment.</p>}
        {writable && (
          <div className="row-actions">
            <button className="btn btn-primary" disabled={!!busy || (!d.cashfree?.pg && (!pg.appId || !pg.secret))} onClick={() => run("pgsave", () => api.put("/integrations/cashfree-pg", pg).then((r) => { apply(r.data); setPg({ appId: "", secret: "", env: pg.env }); }), "Cashfree payment links connected")}>
              {busy === "pgsave" ? "Checking…" : d.cashfree?.pg ? "Save" : "Connect"}
            </button>
            {d.cashfree?.pg && <button className="btn btn-danger" disabled={!!busy} onClick={() => run("pgdel", () => api.delete("/integrations/cashfree-pg").then((r) => apply(r.data)), "Cashfree payment links disconnected")}>Disconnect</button>}
          </div>
        )}
      </div>
      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>Customer app — push notifications</h3>
          {d.expo?.connectedAt ? <span className="pill pill-green">Set up</span> : <span className="pill">Works without setup</span>}
        </div>
        <p className="muted small">The app registers each phone's Expo push token with OrdexaGo (customer-app API, <code>POST /push-devices</code>). OrdexaGo sends through Expo's push service; phones that removed the app or turned notifications off are switched off automatically. An <b>Expo access token</b> is only needed if “enhanced push security” is on in the Expo project (expo.dev → project → Access tokens). Send a test from Marketing → Contacts.</p>
        {writable && (
          <div className="form-grid int-grid">
            <Field label="Expo access token (optional)" hint={d.expo?.hasToken ? "Saved — leave empty to keep it" : ""}><input type="password" autoComplete="new-password" value={expo} onChange={(e) => setExpo(e.target.value.trim())} placeholder={d.expo?.hasToken ? "••••••••" : ""} /></Field>
          </div>
        )}
        {writable && (
          <div className="row-actions">
            <button className="btn btn-primary" disabled={!!busy || (!expo && d.expo?.hasToken)} onClick={() => run("expo", () => api.put("/integrations/expo", { accessToken: expo }).then((r) => { apply(r.data); setExpo(""); }), "Saved")}>{busy === "expo" ? "Saving…" : "Save"}</button>
            {d.expo?.hasToken && <button className="btn btn-danger" disabled={!!busy} onClick={() => run("expodel", () => api.delete("/integrations/expo").then((r) => apply(r.data)), "Expo access token removed")}>Remove token</button>}
          </div>
        )}
      </div>
      <div className="card" style={{ marginTop: 18 }}>
        <div className="card-head">
          <h3>Brevo — bounces, complaints, unsubscribes</h3>
          {d.brevo?.lastAt ? <span className="pill pill-green">Receiving</span> : d.brevo?.webhookUrl ? <span className="pill pill-amber">Waiting for Brevo</span> : <span className="pill">Not set up</span>}
        </div>
        <p className="muted small">So marketing email never goes to addresses that bounced, complained or unsubscribed: Brevo → <b>Transactional → Settings → Webhook</b> (and Marketing → Settings → Webhooks for campaigns) → add this URL with the events <i>Hard bounce, Invalid email, Blocked, Spam / complaint, Unsubscribed</i>. Each one is added to the opt-out list and the contact's consent history.</p>
        {d.brevo?.webhookUrl ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}><code className="small" style={{ wordBreak: "break-all" }}>{d.brevo.webhookUrl}</code> <button className="link-btn" onClick={() => copy(d.brevo.webhookUrl)}>Copy</button></div>
        ) : (
          writable && <button className="btn" disabled={!!busy} onClick={() => run("brevo", () => api.post("/integrations/brevo-webhook").then((r) => apply(r.data)), "Webhook address made")}>Make the webhook address</button>
        )}
        {d.brevo?.lastAt && <p className="small muted">Last event {when(d.brevo.lastAt)}.</p>}
      </div>
      <Confirm
        open={!!confirm}
        title={confirm === "verify" ? "Make a new verify token?" : `Disconnect ${confirm === "meta" ? "Meta" : confirm === "mail" ? "the mailbox" : "Gmail"}?`}
        text={confirm === "verify" ? "Paste the new token in the Meta app's webhook settings, or Meta can't verify the callback again." : "The stored tokens are deleted. Conversations stay in the Inbox."}
        confirmLabel={confirm === "verify" ? "Make new token" : "Disconnect"}
        onCancel={() => setConfirm("")}
        onConfirm={() => {
          const c = confirm;
          setConfirm("");
          run(c, () => (c === "verify" ? api.post("/integrations/meta/verify-token") : api.delete(`/integrations/${c}`)).then((r) => apply(r.data)), c === "verify" ? "New verify token made" : "Disconnected");
        }}
      />
    </>
  );
}

function MetaGuide({ callbackUrl }) {
  return (
    <Guide title="Step-by-step: set up the Meta app (WhatsApp, Messenger, Instagram)">
      <ol className="guide-steps">
        <li>
          <strong>Create the app.</strong> At developers.facebook.com → My Apps → Create app → use case “Other” → type <b>Business</b>, and pick your Business portfolio (the one that owns your WABA, Page and Instagram). Copy the <b>App ID</b> and <b>App Secret</b> (App settings → Basic) into the fields above.
        </li>
        <li>
          <strong>Add the products:</strong> WhatsApp, Messenger, and Instagram (“Instagram API with Facebook Login” / Messenger API for Instagram). For WhatsApp, link your existing WhatsApp Business Account. Copy the <b>WABA ID</b> and the <b>Phone number ID</b> from WhatsApp → API setup (or WhatsApp Manager).
        </li>
        <li>
          <strong>System user.</strong> Business Settings → Users → System users → Add (Admin). <b>Assign assets</b>: the app (full control), the WhatsApp account (full control), the Facebook Page (full control, incl. messages) and the Instagram account. Then <b>Generate new token</b> for the app, expiry <b>Never</b>, with these permissions: whatsapp_business_messaging, whatsapp_business_management, pages_messaging, pages_manage_metadata, pages_read_engagement, pages_manage_engagement, pages_show_list, instagram_basic, instagram_manage_messages, instagram_manage_comments, business_management. Paste it above.
        </li>
        <li>
          <strong>Page and Instagram IDs.</strong> Page ID: your Page → About → Page transparency (or Business Settings → Pages). Instagram business account ID: Business Settings → Instagram accounts (the account must be a Business/Creator account linked to the Page).
        </li>
        <li>
          <strong>Webhooks.</strong> WhatsApp → Configuration → Webhook: Callback URL <code>{callbackUrl}</code> and the verify token above; subscribe the field <b>messages</b>. App Dashboard → Webhooks → <b>Page</b>: same URL + token; tick <b>messages, messaging_postbacks, message_deliveries, message_reads, message_echoes, feed</b>. Webhooks → <b>Instagram</b>: tick <b>messages, messaging_postbacks, comments</b> (and live_comments if you go live). Then Save here, press <b>Test connection</b> and <b>Subscribe webhooks</b>.
        </li>
        <li>
          <strong>Instagram setting.</strong> In the Instagram app: Settings → Messages and story replies → Message controls → Connected tools → allow access to messages.
        </li>
        <li>
          <strong>Go live.</strong> Switch the app to <b>Live</b> mode. WhatsApp works right away for your own WABA. To reply to the <i>public</i> on Messenger and Instagram (people who aren't app testers), Meta requires <b>App Review</b> with <b>Advanced Access</b> for pages_messaging, instagram_manage_messages, instagram_manage_comments, pages_manage_engagement and pages_read_engagement, plus <b>Business verification</b> of your business portfolio. Until then only people with a role on the app get replies.
        </li>
        <li>
          <strong>Templates.</strong> Create message templates in WhatsApp Manager (Utility for order updates, Marketing for broadcasts), wait for approval, then press “Sync templates” on Marketing → Automations.
        </li>
      </ol>
    </Guide>
  );
}

function GoogleGuide({ redirect }) {
  return (
    <Guide title="Step-by-step: set up Gmail (Google Cloud OAuth client)">
      <ol className="guide-steps">
        <li>At console.cloud.google.com create a project (e.g. “OrdexaGo Inbox”) while signed in with your Google Workspace admin.</li>
        <li>APIs & Services → Library → enable the <b>Gmail API</b>.</li>
        <li>
          APIs & Services → OAuth consent screen (Google Auth Platform → Branding / Audience): user type <b>Internal</b> (only your Workspace users — no Google verification needed). App name OrdexaGo, support email help@ordexago.com. Data access / scopes: <code>gmail.modify</code> and <code>gmail.send</code>.
        </li>
        <li>
          Credentials (Clients) → Create OAuth client ID → <b>Web application</b>. Authorised redirect URI: <code>{redirect}</code>. Copy the <b>client ID</b> and <b>client secret</b> into the fields above (or into the server's .env as GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET).
        </li>
        <li>Press <b>Connect Gmail</b> and sign in with the mailbox the Inbox should use (e.g. help@ordexago.com). OrdexaGo checks it every 2 minutes and replies from it, in the same thread.</li>
      </ol>
    </Guide>
  );
}

/* ====================================================================================================
 * Automations: WhatsApp order updates + templates
 * ================================================================================================== */
const EVENT_HELP = {
  order_placed: "When a new store order comes in (orders from the last 2 days only).",
  cod_confirmation: "New COD orders. Use a template with two quick-reply buttons (e.g. “Confirm” and “Cancel”). Answers show in the Inbox and on the order; Cancel only flags the order for your team.",
  shipped: "When the order ships — at booking or at the courier's pickup scan (below).",
  out_for_delivery: "When the courier marks it out for delivery.",
  delivered: "When it's delivered.",
  delivery_attempted: "When the courier reports a failed delivery attempt (customer not available, refused, address problem…) — once per attempt, at most 3. “Delivery attempt reason” gives the courier's words.",
  rto: "When the courier starts returning it to you (RTO).",
};

export function Automations() {
  const { user } = useAuth();
  const [cfg, setCfg] = useState(null);
  const [tpls, setTpls] = useState([]);
  const [busy, setBusy] = useState("");
  const [test, setTest] = useState(null);
  const writable = can(user, "marketing", "full");
  const load = () => Promise.all([api.get("/marketing/config"), api.get("/marketing/templates")]).then(([a, b]) => (setCfg(a.data), setTpls(b.data)));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
  }, []);
  if (!cfg) return <Spinner />;
  const approved = tpls.filter((t) => t.status === "APPROVED");
  const setEv = (e, patch) => setCfg({ ...cfg, orderUpdates: { ...cfg.orderUpdates, [e]: { ...cfg.orderUpdates[e], ...patch } } });
  const save = async () => {
    setBusy("save");
    try {
      const r = await api.put("/marketing/config", { orderUpdates: Object.fromEntries(Object.keys(cfg.events).map((e) => [e, { enabled: !!cfg.orderUpdates[e]?.enabled, template: cfg.orderUpdates[e]?.template || "", language: cfg.orderUpdates[e]?.language || "en", params: cfg.orderUpdates[e]?.params || [], headerParam: cfg.orderUpdates[e]?.headerParam || "", urlButtonParam: cfg.orderUpdates[e]?.urlButtonParam || "", headerMediaUrl: cfg.orderUpdates[e]?.headerMediaUrl || "" }])), shippedOn: cfg.shippedOn });
      setCfg(r.data);
      toast("Saved");
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const sync = async () => {
    setBusy("sync");
    try {
      const r = await api.post("/marketing/templates/sync");
      setTpls(r.data);
      const failed = r.headers?.["x-sync-failed"];
      if (failed) toast(`Some templates couldn't be saved: ${decodeURIComponent(failed)}`, "error");
      else toast(`${r.data.length} templates synced from WhatsApp`);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const varOpts = Object.entries(cfg.vars);
  return (
    <>
      <PageHeader title="Automations" subtitle="WhatsApp order updates: each event sends your approved template automatically — once per order, never to numbers that sent STOP.">
        {writable && <button className="btn" disabled={!!busy} onClick={sync}>{busy === "sync" ? "Syncing…" : "Sync templates"}</button>}
        {writable && <button className="btn btn-primary" disabled={!!busy} onClick={save}>{busy === "save" ? "Saving…" : "Save"}</button>}
      </PageHeader>
      <div className="card">
        <Field label="Send “Shipped” when">
          <div className="radio-row">
            <label className="radio"><input type="radio" checked={cfg.shippedOn === "booked"} onChange={() => setCfg({ ...cfg, shippedOn: "booked" })} /> the courier is booked (AWB created)</label>
            <label className="radio"><input type="radio" checked={cfg.shippedOn === "picked"} onChange={() => setCfg({ ...cfg, shippedOn: "picked" })} /> the courier picks it up</label>
          </div>
        </Field>
      </div>
      {Object.entries(cfg.events).map(([e, label]) => {
        const ev = cfg.orderUpdates[e] || {};
        const t = approved.find((x) => x.name === ev.template && x.language === (ev.language || "en")) || approved.find((x) => x.name === ev.template);
        const n = t?.bodyParams ?? (ev.params || []).length;
        const hasUrl = (t?.buttons || []).some((b) => b.type === "URL" && /\{\{1\}\}/.test(b.url || ""));
        const quick = (t?.buttons || []).filter((b) => b.type === "QUICK_REPLY").length;
        return (
          <div key={e} className="card" style={{ marginTop: 14 }}>
            <div className="card-head">
              <Toggle checked={ev.enabled} onChange={(v) => setEv(e, { enabled: v })} label={<strong>{label}</strong>} />
              {writable && ev.template && <button className="btn btn-sm" onClick={() => setTest({ event: e, order: "", to: "" })}>Test</button>}
            </div>
            <p className="muted small">{EVENT_HELP[e]}</p>
            <div className="form-grid">
              <Field label="Template">
                <select
                  value={ev.template ? `${ev.template}|${ev.language || "en"}` : ""}
                  onChange={(x) => {
                    const [name, language] = x.target.value.split("|");
                    const tt = approved.find((y) => y.name === name && y.language === language);
                    setEv(e, { template: name || "", language: language || "en", params: Array.from({ length: tt?.bodyParams || 0 }, (_, i) => (ev.params || [])[i] || ""), headerParam: tt?.headerParams ? ev.headerParam || "" : "", urlButtonParam: "" });
                  }}
                >
                  <option value="">Choose an approved template</option>
                  {approved.map((x) => (
                    <option key={x._id} value={`${x.name}|${x.language}`}>
                      {x.name} ({x.language}, {x.category?.toLowerCase()})
                    </option>
                  ))}
                </select>
              </Field>
              {t && <div className="tpl-preview small">{t.components?.find((c) => c.type === "BODY")?.text}</div>}
            </div>
            {["IMAGE", "VIDEO", "DOCUMENT"].includes(t?.headerFormat) && (
              <Field label={`Header ${t.headerFormat.toLowerCase()} link (https)`} hint="WhatsApp needs a public link to the file with every message — e.g. upload it in Shopify → Content → Files and copy its link">
                <input value={ev.headerMediaUrl || ""} onChange={(x) => ((p) => setEv(e, p))({ headerMediaUrl: x.target.value.trim() })} placeholder="https://cdn.shopify.com/…" />
              </Field>
            )}
            {e === "cod_confirmation" && t && quick < 2 && <div className="alert alert-warn">This template has {quick} quick-reply button{quick === 1 ? "" : "s"} — add two (Confirm, Cancel) so buyers can answer.</div>}
            {n > 0 && (
              <div className="param-grid">
                {Array.from({ length: n }, (_, i) => (
                  <Field key={i} label={`{{${i + 1}}}`}>
                    <select value={(ev.params || [])[i] || ""} onChange={(x) => setEv(e, { params: Array.from({ length: n }, (_, j) => (j === i ? x.target.value : (ev.params || [])[j] || "")) })}>
                      <option value="">Choose…</option>
                      {varOpts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </Field>
                ))}
                {t?.headerParams > 0 && (
                  <Field label="Header {{1}}">
                    <select value={ev.headerParam || ""} onChange={(x) => setEv(e, { headerParam: x.target.value })}>
                      <option value="">Choose…</option>
                      {varOpts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </Field>
                )}
                {hasUrl && (
                  <Field label="Button link {{1}}">
                    <select value={ev.urlButtonParam || ""} onChange={(x) => setEv(e, { urlButtonParam: x.target.value })}>
                      <option value="">Choose…</option>
                      {varOpts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                    </select>
                  </Field>
                )}
              </div>
            )}
          </div>
        );
      })}
      <div className="card flush" style={{ marginTop: 18 }}>
        <div className="card-title"><h3 className="card-title pad">WhatsApp templates</h3></div>
        <table className="table">
          <thead><tr><th>Name</th><th>Language</th><th>Category</th><th>Status</th><th>Variables</th><th>Buttons</th></tr></thead>
          <tbody>
            {!tpls.length && <tr><td colSpan={6} className="muted">No templates yet. Create them in WhatsApp Manager (Message templates), then press “Sync templates”.</td></tr>}
            {tpls.map((t) => (
              <tr key={t._id}>
                <td><strong>{t.name}</strong></td>
                <td>{t.language}</td>
                <td>{t.category}</td>
                <td><span className={`pill ${t.status === "APPROVED" ? "pill-green" : t.status === "REJECTED" ? "pill-red" : "pill-amber"}`}>{t.status}</span></td>
                <td>{t.bodyParams + (t.headerParams || 0)}</td>
                <td className="small">{(t.buttons || []).map((b) => b.text).join(", ")}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal
        open={!!test}
        title={`Test: ${cfg.events[test?.event] || ""}`}
        onClose={() => setTest(null)}
        footer={
          <>
            <button className="btn" onClick={() => setTest(null)}>Close</button>
            <button className="btn btn-primary" disabled={busy === "test"} onClick={async () => {
              setBusy("test");
              try {
                await save();
                const r = await api.post("/marketing/automations/test", test);
                toast(`Sent: ${r.data.preview.join(" · ")}`);
              } catch (e) {
                toast(errMsg(e), "error");
              }
              setBusy("");
            }}>
              {busy === "test" ? "Sending…" : "Send test"}
            </button>
          </>
        }
      >
        <p className="muted small">Sends this event's template with a real order's details to the number you enter (not to the buyer). Settings are saved first.</p>
        <Field label="Order number"><input value={test?.order || ""} onChange={(e) => setTest({ ...test, order: e.target.value })} placeholder="#201114" /></Field>
        <Field label="Send to WhatsApp number"><input value={test?.to || ""} onChange={(e) => setTest({ ...test, to: e.target.value })} placeholder="98765 43210" /></Field>
      </Modal>
    </>
  );
}

/* ====================================================================================================
 * Campaigns
 * ================================================================================================== */
const EMPTY_AUD = { source: "orders", lastDays: "", notSinceDays: "", states: [], cities: "", skus: "", products: "", payment: "", minOrders: "", maxOrders: "", minSpend: "", maxSpend: "", tags: "", consent: "any" };
const toList = (s) => (Array.isArray(s) ? s : String(s || "").split(",").map((x) => x.trim()).filter(Boolean));
const num = (v) => (v === "" || v == null ? null : Number(v));
const audBody = (a) => ({ source: a.source, lastDays: num(a.lastDays), notSinceDays: num(a.notSinceDays), states: a.states || [], cities: toList(a.cities), skus: toList(a.skus), products: toList(a.products), payment: a.payment || "", minOrders: num(a.minOrders), maxOrders: num(a.maxOrders), minSpend: num(a.minSpend), maxSpend: num(a.maxSpend), tags: toList(a.tags), consent: a.consent || "any", rfm: a.rfm || [], segment: a.segment || "", app: a.app || "", language: a.language || "", cartSource: a.cartSource || "" });
const audForm = (a = {}) => ({ ...EMPTY_AUD, rfm: [], segment: "", ...a, cities: toList(a.cities).join(", "), skus: toList(a.skus).join(", "), products: toList(a.products).join(", "), tags: toList(a.tags).join(", "), lastDays: a.lastDays ?? "", notSinceDays: a.notSinceDays ?? "", minOrders: a.minOrders ?? "", maxOrders: a.maxOrders ?? "", minSpend: a.minSpend ?? "", maxSpend: a.maxSpend ?? "" });
const C_STATUS = { draft: "", scheduled: "pill-amber", running: "pill-amber", paused: "", done: "pill-green", cancelled: "pill-red", failed: "pill-red" };

function AudienceEditor({ channel, a, setA }) {
  const [p, setP] = useState(null);
  const body = useDebounced(JSON.stringify({ channel, audience: audBody(a) }), 500);
  useEffect(() => {
    setP(null);
    api.post("/marketing/audience/preview", JSON.parse(body)).then((r) => setP(r.data)).catch((e) => setP({ error: errMsg(e) }));
  }, [body]);
  const set = (k) => (e) => setA({ ...a, [k]: e.target.value });
  const [segs, setSegs] = useState({ list: [], rfmGroups: {} });
  useEffect(() => {
    api.get("/marketing/segments").then((r) => setSegs(r.data)).catch(() => {});
  }, []);
  const seg = segs.list.find((x) => x._id === a.segment);
  return (
    <div className="aud">
      <div className="form-grid">
        <Field label="Saved segment" hint={seg ? (seg.kind === "list" ? `A list of ${seg.memberCount} people — the filters below narrow it further` : "Its rules, plus any filters below") : "Marketing → Segments"}>
          <select value={a.segment || ""} onChange={set("segment")}>
            <option value="">— none (use the filters) —</option>
            {segs.list.map((x) => <option key={x._id} value={x._id}>{x.name} ({x.kind === "list" ? `list, ${x.memberCount}` : "rules"})</option>)}
          </select>
        </Field>
        <Field label="Customer groups (RFM)" hint="By how recently, how often and how much they bought">
          <Chips options={Object.entries(segs.rfmGroups || {}).map(([k, l]) => [k, l.split(" (")[0]])} value={a.rfm || []} onChange={(v) => setA({ ...a, rfm: v })} />
        </Field>
        <Field label="People from">
          <select value={a.source} onChange={set("source")}>
            <option value="orders">Store orders (Shopify)</option>
            <option value="customers">Customers in OrdexaGo</option>
            <option value="both">Both</option>
            {channel === "push" && <option value="app">Everyone with the app (also those with no phone yet)</option>}
          </select>
        </Field>
        <Field label="Consent" hint={channel === "whatsapp" ? "WhatsApp's rules: only message people who agreed to hear from you" : "Shopify's email-marketing consent"}>
          <select value={a.consent} onChange={set("consent")}>
            <option value="any">Everyone with a number, except those who replied STOP / unsubscribed (Amazon buyers never)</option>
            <option value="subscribed">Only people subscribed in Shopify</option>
          </select>
        </Field>
        <Field label="Ordered in the last … days"><input type="number" min="0" value={a.lastDays} onChange={set("lastDays")} /></Field>
        <Field label="Not ordered in the last … days" hint="Win back lapsed buyers"><input type="number" min="0" value={a.notSinceDays} onChange={set("notSinceDays")} /></Field>
        <Field label="Payment"><select value={a.payment} onChange={set("payment")}><option value="">Any</option><option value="cod">Has a COD order</option><option value="prepaid">Has a prepaid order</option></select></Field>
        <Field label="Mobile app"><select value={a.app || ""} onChange={set("app")}><option value="">Any</option><option value="installed">Has the app</option><option value="push_on">App notifications on</option><option value="none">No app</option></select></Field>
        <Field label="App language"><select value={a.language || ""} onChange={set("language")}><option value="">Any</option><option value="en">English</option><option value="hi">Hindi</option></select></Field>
        <Field label="Last cart left in"><select value={a.cartSource || ""} onChange={set("cartSource")}><option value="">Any</option><option value="app">The app</option><option value="website">The website</option></select></Field>
        <Field label="Cities" hint="Comma separated"><input value={a.cities} onChange={set("cities")} placeholder="Mumbai, Pune" /></Field>
        <Field label="Bought SKU" hint="Comma separated"><input value={a.skus} onChange={set("skus")} /></Field>
        <Field label="Bought a product named"><input value={a.products} onChange={set("products")} placeholder="table, stool" /></Field>
        <Field label="Orders (min – max)"><div className="inline-add"><input type="number" min="0" value={a.minOrders} onChange={set("minOrders")} /><input type="number" min="0" value={a.maxOrders} onChange={set("maxOrders")} /></div></Field>
        <Field label="Total spend ₹ (min – max)"><div className="inline-add"><input type="number" min="0" value={a.minSpend} onChange={set("minSpend")} /><input type="number" min="0" value={a.maxSpend} onChange={set("maxSpend")} /></div></Field>
        <Field label="Order tags" hint="Comma separated"><input value={a.tags} onChange={set("tags")} /></Field>
        <Field label="States">
          <select value="" onChange={(e) => e.target.value && setA({ ...a, states: [...new Set([...(a.states || []), e.target.value])] })}>
            <option value="">{a.states?.length ? "Add another state…" : "Any state — choose to limit"}</option>
            {STATES.filter(([code]) => !(a.states || []).includes(code)).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
          </select>
          {(a.states || []).length > 0 && (
            <div style={{ marginTop: 4 }}>
              {a.states.map((code) => (
                <span key={code} className="chip">
                  {STATES.find(([c]) => c === code)?.[1] || code} <button type="button" className="link-btn" onClick={() => setA({ ...a, states: a.states.filter((x) => x !== code) })}>×</button>
                </span>
              ))}
            </div>
          )}
        </Field>
      </div>
      <div className="aud-count">
        {!p ? (
          <span className="muted">Counting…</span>
        ) : p.error ? (
          <span className="text-danger">{p.error}</span>
        ) : (
          <>
            <strong className="big">{p.count.toLocaleString("en-IN")}</strong> people will get this{p.whatsapp != null ? ` (${p.whatsapp} on WhatsApp, ${p.email} by email)` : ""}
            <span className="muted small"> · {p.matchedBeforeConsent} match the filters; {p.excluded.consent} without consent, {p.excluded.optedOut} opted out{!p.consentRecords ? " · no Shopify consent synced yet (Auto-replies → Opt-outs → Sync consent)" : ""}</span>
            {p.sample?.length > 0 && <div className="small muted">e.g. {p.sample.map((s) => `${s.name || s.to} (${s.orders} orders)`).join(", ")}</div>}
          </>
        )}
      </div>
    </div>
  );
}

function CampaignEditor({ initial, onClose, onSaved }) {
  const [c, setC] = useState(() => ({ name: "", channel: "whatsapp", whatsapp: { template: "", language: "en", params: [], headerParam: "", headerMediaUrl: "" }, email: { subject: "", body: "Hi {{name}},\n\n" }, push: { title: "", body: "", titleHi: "", bodyHi: "", screen: "home", handle: "", url: "", image: "" }, ...initial, audience: audForm(initial?.audience) }));
  const [tpls, setTpls] = useState([]);
  const [designs, setDesigns] = useState([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/marketing/email/templates").then((r) => setDesigns(r.data)).catch(() => {});
  }, []);
  useEffect(() => {
    api.get("/marketing/templates").then((r) => setTpls(r.data.filter((t) => t.status === "APPROVED" && t.category === "MARKETING"))).catch(() => {});
  }, []);
  const t = tpls.find((x) => x.name === c.whatsapp?.template && x.language === c.whatsapp?.language);
  const save = async () => {
    setBusy(true);
    try {
      const body = { name: c.name, channel: c.channel, window: c.window !== false, audience: audBody(c.audience), whatsapp: c.whatsapp, email: c.email, ...(c.channel === "push" ? { push: { title: "", body: "", titleHi: "", bodyHi: "", screen: "home", handle: "", url: "", image: "", ...(c.push || {}) } } : {}) };
      const r = c._id ? await api.put(`/marketing/campaigns/${c._id}`, body) : await api.post("/marketing/campaigns", body);
      toast("Saved");
      onSaved(r.data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <Modal open wide title={c._id ? "Edit campaign" : "New campaign"} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy || !c.name} onClick={save}>{busy ? "Saving…" : "Save draft"}</button></>}>
      <div className="form-grid">
        <Field label="Name" required><input value={c.name} onChange={(e) => setC({ ...c, name: e.target.value })} placeholder="Diwali sale" /></Field>
        <Field label="Channel">
          <select value={c.channel} disabled={!!c._id} onChange={(e) => setC({ ...c, channel: e.target.value })}>
            <option value="whatsapp">WhatsApp (marketing template)</option>
            <option value="email">Email</option>
            <option value="whatsapp_email">WhatsApp, else email</option>
            <option value="push">App push (customer app users)</option>
          </select>
        </Field>
        <Field label="Sending hours">
          <label className="small"><input type="checkbox" checked={c.window !== false} onChange={(e) => setC({ ...c, window: e.target.checked })} /> Only 9 am – 9 pm (India time)</label>
        </Field>
      </div>
      <h4 className="sec-h">Who gets it</h4>
      <AudienceEditor channel={c.channel} a={c.audience} setA={(a) => setC({ ...c, audience: a })} />
      <h4 className="sec-h">Message</h4>
      {c.channel === "push" && (() => {
        const p = { title: "", body: "", titleHi: "", bodyHi: "", screen: "home", handle: "", url: "", image: "", ...(c.push || {}) };
        const setP = (k) => (e) => setC({ ...c, push: { ...p, [k]: e.target.value } });
        return (
          <div className="form-grid">
            <Field label="Title" required hint="{{name}} and {{store_name}} work"><input value={p.title} maxLength={120} onChange={setP("title")} /></Field>
            <Field label="Text" required><input value={p.body} maxLength={300} onChange={setP("body")} /></Field>
            <Field label="Hindi title (optional)" hint="For phones whose app is in Hindi"><input value={p.titleHi} maxLength={120} onChange={setP("titleHi")} /></Field>
            <Field label="Hindi text (optional)"><input value={p.bodyHi} maxLength={300} onChange={setP("bodyHi")} /></Field>
            <Field label="Tap opens">
              <select value={p.screen} onChange={setP("screen")}>
                <option value="home">Home</option><option value="product">A product</option><option value="collection">A collection / offer</option><option value="bag">Bag</option><option value="orders">My orders</option>
              </select>
            </Field>
            {["product", "collection"].includes(p.screen) && <Field label="Handle" hint="The product's or collection's handle in Shopify"><input value={p.handle} onChange={setP("handle")} /></Field>}
            <Field label="Link (optional, https)" hint="Opened when the app can't open the screen"><input value={p.url} onChange={setP("url")} /></Field>
            <Field label="Image link (optional, https)"><input value={p.image} onChange={setP("image")} /></Field>
          </div>
        );
      })()}
      {!["email", "push"].includes(c.channel) && (
        <>
          <Field label="Template" hint="Only approved MARKETING templates can be broadcast">
            <select value={c.whatsapp.template ? `${c.whatsapp.template}|${c.whatsapp.language}` : ""} onChange={(e) => {
              const [name, language] = e.target.value.split("|");
              const tt = tpls.find((x) => x.name === name && x.language === language);
              setC({ ...c, whatsapp: { ...c.whatsapp, template: name || "", language: language || "en", params: Array.from({ length: tt?.bodyParams || 0 }, (_, i) => c.whatsapp.params?.[i] || (i === 0 ? "{{name}}" : "")) } });
            }}>
              <option value="">Choose…</option>
              {tpls.map((x) => <option key={x._id} value={`${x.name}|${x.language}`}>{x.name} ({x.language})</option>)}
            </select>
          </Field>
          {t && <div className="tpl-preview">{t.components?.find((x) => x.type === "BODY")?.text}</div>}
          {(c.whatsapp.params || []).map((v, i) => (
            <Field key={i} label={`{{${i + 1}}}`} hint="Text, or {{name}}, {{full_name}}, {{orders}}, {{spend}}, {{last_order}}, {{city}}, {{store_name}}">
              <input value={v} onChange={(e) => setC({ ...c, whatsapp: { ...c.whatsapp, params: c.whatsapp.params.map((x, j) => (j === i ? e.target.value : x)) } })} />
            </Field>
          ))}
          {["IMAGE", "VIDEO", "DOCUMENT"].includes(t?.headerFormat) && <Field label={`Header ${t.headerFormat.toLowerCase()} link (https)`}><input value={c.whatsapp.headerMediaUrl || ""} onChange={(e) => setC({ ...c, whatsapp: { ...c.whatsapp, headerMediaUrl: e.target.value.trim(), headerFormat: t.headerFormat } })} /></Field>}
          {t?.headerParams > 0 && <Field label="Header {{1}}"><input value={c.whatsapp.headerParam || ""} onChange={(e) => setC({ ...c, whatsapp: { ...c.whatsapp, headerParam: e.target.value } })} /></Field>}
          {!tpls.length && <p className="muted small">No approved MARKETING templates synced. Create one in WhatsApp Manager, then Sync templates on Automations.</p>}
        </>
      )}
      {c.channel === "whatsapp_email" && <h4 className="sec-h">Email (for people not on WhatsApp)</h4>}
      {!["whatsapp", "push"].includes(c.channel) && (
        <>
          <Field label="Email design" hint="Marketing → Email; opens and clicks are counted. Or leave it and write plain text below.">
            <select value={c.email.template || ""} onChange={(e) => setC({ ...c, email: { ...c.email, template: e.target.value } })}>
              <option value="">Plain text (below)</option>
              {designs.map((x) => <option key={x._id} value={x._id}>{x.name}</option>)}
            </select>
          </Field>
          {!c.email.template && <>
          <Field label="Subject"><input value={c.email.subject} onChange={(e) => setC({ ...c, email: { ...c.email, subject: e.target.value } })} /></Field>
          <Field label="Message" hint="Plain text; {{name}} etc. work. Your company address and an unsubscribe link are added at the bottom.">
            <textarea rows={8} value={c.email.body} onChange={(e) => setC({ ...c, email: { ...c.email, body: e.target.value } })} />
          </Field>
          </>}
        </>
      )}
    </Modal>
  );
}

function CampaignView({ id, onClose, onChanged }) {
  const { user } = useAuth();
  const [d, setD] = useState(null);
  const [filter, setFilter] = useState("");
  const [to, setTo] = useState("");
  const [at, setAt] = useState("");
  const [busy, setBusy] = useState("");
  const [edit, setEdit] = useState(false);
  const writable = can(user, "marketing", "full");
  const load = () => api.get(`/marketing/campaigns/${id}`, { params: { status: filter } }).then((r) => setD(r.data));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
    const t = setInterval(() => {
      load().catch(() => {});
    }, 10000);
    return () => clearInterval(t);
  }, [id, filter]);
  const act = async (key, fn, ok) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast(ok);
      await load();
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  if (!d) return <Modal open title="Campaign" onClose={onClose}><Spinner /></Modal>;
  const c = d.campaign;
  const t = c.totals || {};
  const draft = ["draft", "scheduled"].includes(c.status);
  return (
    <Modal open wide title={c.name} onClose={onClose}>
      <p>
        <span className={`pill ${C_STATUS[c.status]}`}>{c.status}</span> <span className="muted small">{c.channel === "push" ? `App push · ${c.push?.title}` : c.channel === "whatsapp" ? `WhatsApp · ${c.whatsapp?.template}` : c.channel === "email" ? `Email · ${c.email?.subject}` : `WhatsApp ${c.whatsapp?.template}, else email · ${c.email?.subject}`} · by {c.createdByName} · {when(c.createdAt)}{c.scheduledAt ? ` · send ${when(c.scheduledAt)}` : ""}</span>
      </p>
      {c.error && <div className="alert alert-warn">{c.error}</div>}
      <div className="stats-row">
        {[["recipients", "People"], ["sent", "Sent"], ["delivered", "Delivered"], ["read", "Read"], ["replied", "Replied"], ...(c.channel === "push" ? [["opened", "Opened"]] : c.channel !== "whatsapp" ? [["opened", "Opened"], ["clicked", "Clicked"]] : []), ["failed", "Failed"], ["skipped", "Skipped"]].map(([k, l]) => (
          <div key={k}><div className="muted small">{l}</div><div className="stat-value">{(t[k] || 0).toLocaleString("en-IN")}</div></div>
        ))}
      </div>
      {writable && (
        <div className="row-actions">
          {draft && <button className="btn" onClick={() => setEdit(true)}>Edit</button>}
          {draft && (
            <span className="inline-add">
              <input value={to} onChange={(e) => setTo(e.target.value)} placeholder={c.channel === "push" ? "Test to an app user's phone" : c.channel === "whatsapp" ? "Test to WhatsApp number" : "Test to email"} />
              <button className="btn" disabled={!!busy || !to} onClick={() => act("test", () => api.post(`/marketing/campaigns/${id}/test`, { to }), "Test sent")}>{busy === "test" ? "Sending…" : "Send test"}</button>
            </span>
          )}
          {draft && (
            <span className="inline-add">
              <input type="datetime-local" value={at} onChange={(e) => setAt(e.target.value)} title="Schedule (leave empty to send now)" />
              <button className="btn btn-primary" disabled={!!busy || !c.testSentAt} title={c.testSentAt ? "" : "Send a test first"} onClick={() => act("launch", () => api.post(`/marketing/campaigns/${id}/launch`, { at: at ? new Date(at).toISOString() : null }), at ? "Scheduled" : "Sending started")}>
                {at ? "Schedule" : "Send now"}
              </button>
            </span>
          )}
          {["running", "scheduled"].includes(c.status) && <button className="btn" onClick={() => act("pause", () => api.post(`/marketing/campaigns/${id}/pause`), "Paused")}>Pause</button>}
          {c.status === "paused" && <button className="btn" onClick={() => act("resume", () => api.post(`/marketing/campaigns/${id}/resume`), "Resumed")}>Resume</button>}
          {["running", "scheduled", "paused"].includes(c.status) && <button className="btn btn-danger" onClick={() => act("cancel", () => api.post(`/marketing/campaigns/${id}/cancel`), "Cancelled")}>Cancel</button>}
          <button className="btn" onClick={() => act("dup", () => api.post(`/marketing/campaigns/${id}/duplicate`), "Copied as a new draft")}>Duplicate</button>
          {!draft && <button className="btn" onClick={() => act("csv", () => api.get(`/marketing/campaigns/${id}/recipients.csv`, { responseType: "blob" }).then((r) => { const u = URL.createObjectURL(r.data); const x = document.createElement("a"); x.href = u; x.download = `${c.name}.csv`; x.click(); URL.revokeObjectURL(u); }))}>Export CSV</button>}
          {!draft && (t.failed || 0) > 0 && <button className="btn" onClick={() => act("retry", () => api.post(`/marketing/campaigns/${id}/retry-failed`), "Failed ones queued again")}>Retry failed ({t.failed})</button>}
          {c.status !== "running" && <button className="btn btn-ghost" onClick={() => act("del", () => api.delete(`/marketing/campaigns/${id}`).then(onClose), "Deleted")}>Delete</button>}
        </div>
      )}
      {draft && !c.testSentAt && <p className="muted small">Send a test to yourself first — then you can send or schedule it.</p>}
      {!draft && (
        <>
          <div className="seg" style={{ margin: "12px 0" }}>
            {["", "sent", "delivered", "read", "replied", "failed", "skipped", "queued"].map((s) => <button key={s} className={filter === s ? "on" : ""} onClick={() => setFilter(s)}>{s || "All"}</button>)}
          </div>
          <table className="table">
            <thead><tr><th>Name</th><th>To</th><th>Status</th><th>Sent</th><th>Error</th></tr></thead>
            <tbody>
              {d.recipients.map((r) => (
                <tr key={r._id}><td>{r.name}</td><td className="mono small">{r.to}</td><td>{r.status}</td><td className="small">{when(r.sentAt)}</td><td className="small text-danger">{r.error}</td></tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {edit && <CampaignEditor initial={c} onClose={() => setEdit(false)} onSaved={() => { setEdit(false); load(); onChanged(); }} />}
    </Modal>
  );
}

export function Campaigns() {
  const { user } = useAuth();
  const [list, setList] = useState(null);
  const [editor, setEditor] = useState(null);
  const [view, setView] = useState(null);
  const load = () => api.get("/marketing/campaigns").then((r) => setList(r.data));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
  }, []);
  return (
    <>
      <PageHeader title="Campaigns" subtitle="Broadcast WhatsApp marketing templates or emails to your buyers — with consent, opt-outs and the WhatsApp sending limits respected.">
        {can(user, "marketing", "full") && <button className="btn btn-primary" onClick={() => setEditor({})}>New campaign</button>}
      </PageHeader>
      <div className="card flush">
        {!list ? (
          <Spinner />
        ) : (
          <table className="table table-click">
            <thead><tr><th>Name</th><th>Channel</th><th>Status</th><th className="num">People</th><th className="num">Sent</th><th className="num">Delivered</th><th className="num">Read</th><th className="num">Replied</th><th className="num">Failed</th><th>Created</th></tr></thead>
            <tbody>
              {!list.length && <tr><td colSpan={10} className="muted">No campaigns yet.</td></tr>}
              {list.map((c) => (
                <tr key={c._id} onClick={() => setView(c._id)}>
                  <td><strong>{c.name}</strong></td>
                  <td>{c.channel === "push" ? "App push" : c.channel === "whatsapp" ? "WhatsApp" : "Email"}</td>
                  <td><span className={`pill ${C_STATUS[c.status]}`}>{c.status}</span></td>
                  {["recipients", "sent", "delivered", "read", "replied", "failed"].map((k) => <td key={k} className="num">{(c.totals?.[k] || 0).toLocaleString("en-IN")}</td>)}
                  <td className="small">{when(c.createdAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {editor && <CampaignEditor initial={editor} onClose={() => setEditor(null)} onSaved={(c) => { setEditor(null); load(); setView(c._id); }} />}
      {view && <CampaignView id={view} onClose={() => setView(null)} onChanged={() => load().catch(() => {})} />}
    </>
  );
}

/* ====================================================================================================
 * Auto-replies, quick replies, inbox settings, opt-outs
 * ================================================================================================== */
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const RULE_CH = [["whatsapp", "WhatsApp"], ["messenger", "Messenger"], ["instagram", "Instagram"], ["fb_comment", "FB comments"], ["ig_comment", "IG comments"]];

function RuleModal({ rule, onClose, onSaved }) {
  const [busy, setBusy] = useState(false);
  const [r, setR] = useState({ name: "", active: true, channels: ["whatsapp", "messenger", "instagram"], match: "contains", keywords: "", hours: "any", reply: { kind: "text", text: "", template: "", language: "en" }, ...rule, keywords: (rule.keywords || []).join(", ") });
  const save = async () => {
    try {
      if (!toList(r.keywords).length) return toast("Enter at least one keyword", "error");
      if (r.reply.kind === "text" && !String(r.reply.text || "").trim()) return toast("Enter the reply text", "error");
      const body = { name: String(r.name || "").trim() || toList(r.keywords).slice(0, 3).join(", ").slice(0, 120), active: r.active, channels: r.channels, match: r.match, keywords: toList(r.keywords), hours: r.hours, reply: r.reply, position: r.position || 0 };
      if (busy) return;
      setBusy(true);
      const x = r._id ? await api.put(`/marketing/rules/${r._id}`, body) : await api.post("/marketing/rules", body);
      onSaved(x.data);
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open title={r._id ? "Edit rule" : "New auto-reply rule"} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button></>}>
      <Field label="Name"><input value={r.name} onChange={(e) => setR({ ...r, name: e.target.value })} placeholder="Price question" /></Field>
      <Field label="Channels"><Chips options={RULE_CH} value={r.channels} onChange={(v) => setR({ ...r, channels: v })} /></Field>
      <div className="form-grid">
        <Field label="When the message">
          <select value={r.match} onChange={(e) => setR({ ...r, match: e.target.value })}><option value="contains">contains a keyword</option><option value="exact">is exactly a keyword</option></select>
        </Field>
        <Field label="Business hours">
          <select value={r.hours} onChange={(e) => setR({ ...r, hours: e.target.value })}><option value="any">Any time</option><option value="open">Only when open</option><option value="closed">Only when closed</option></select>
        </Field>
      </div>
      <Field label="Keywords" hint="Comma separated, any language (e.g. price, kitna, rate)"><input value={r.keywords} onChange={(e) => setR({ ...r, keywords: e.target.value })} /></Field>
      <Field label="Reply with">
        <select value={r.reply.kind} onChange={(e) => setR({ ...r, reply: { ...r.reply, kind: e.target.value } })}><option value="text">Text</option><option value="template">WhatsApp template (no variables)</option></select>
      </Field>
      {r.reply.kind === "text" ? (
        <Field label="Reply text"><textarea rows={4} value={r.reply.text || ""} onChange={(e) => setR({ ...r, reply: { ...r.reply, text: e.target.value } })} /></Field>
      ) : (
        <div className="form-grid">
          <Field label="Template name"><input value={r.reply.template || ""} onChange={(e) => setR({ ...r, reply: { ...r.reply, template: e.target.value } })} /></Field>
          <Field label="Language"><input value={r.reply.language || "en"} onChange={(e) => setR({ ...r, reply: { ...r.reply, language: e.target.value } })} /></Field>
        </div>
      )}
      <Toggle checked={r.active} onChange={(v) => setR({ ...r, active: v })} label="Active" />
    </Modal>
  );
}

export function AutoReplies() {
  const { user } = useAuth();
  const [tab, setTab] = useState("rules");
  const writable = can(user, "marketing", "full");
  return (
    <>
      <PageHeader title="Auto-replies" subtitle="Automatic answers in the Inbox — at most one per conversation every 10 minutes, and none once someone from your team has replied." />
      <div className="tabs">
        {[["rules", "Keyword rules"], ["settings", "Away, order status & AI"], ["quick", "Quick replies"], ["optouts", "Opt-outs"]].map(([k, l]) => (
          <button key={k} className={`tab ${tab === k ? "active" : ""}`} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {tab === "rules" && <Rules writable={writable} />}
      {tab === "settings" && <InboxSettings writable={writable} />}
      {tab === "quick" && <QuickReplies writable={writable} />}
      {tab === "optouts" && <OptOuts writable={writable} />}
    </>
  );
}

function Rules({ writable }) {
  const [list, setList] = useState(null);
  const [edit, setEdit] = useState(null);
  const load = () => api.get("/marketing/rules").then((r) => setList(r.data));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
  }, []);
  if (!list) return <Spinner />;
  return (
    <div className="card flush">
      <div className="filter-bar">
        <span className="muted small">Rules are checked from the top; the first match replies.</span>
        <span className="spacer" />
        {writable && <button className="btn btn-primary btn-sm" onClick={() => setEdit({ position: list.length })}>New rule</button>}
      </div>
      <table className="table">
        <thead><tr><th>Rule</th><th>Keywords</th><th>Channels</th><th>Hours</th><th>Reply</th><th></th></tr></thead>
        <tbody>
          {!list.length && <tr><td colSpan={6} className="muted">No rules yet.</td></tr>}
          {list.map((r) => (
            <tr key={r._id} className={r.active ? "" : "row-muted"}>
              <td><strong>{r.name}</strong>{!r.active && <span className="muted small"> (off)</span>}</td>
              <td className="small">{r.match === "exact" ? "is " : ""}{r.keywords.join(", ")}</td>
              <td className="small">{(r.channels || []).map((c) => CH_LABEL[c] || c).join(", ") || "All"}</td>
              <td className="small">{r.hours}</td>
              <td className="small clamp">{r.reply.kind === "template" ? `Template ${r.reply.template}` : r.reply.text}</td>
              <td className="nowrap">
                {writable && (
                  <>
                    <button className="link-btn" onClick={() => setEdit(r)}>Edit</button>{" "}
                    <button className="link-btn text-danger" onClick={() => api.delete(`/marketing/rules/${r._id}`).then(load)}>Delete</button>
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {edit && <RuleModal rule={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); load(); toast("Saved"); }} />}
    </div>
  );
}

function InboxSettings({ writable }) {
  const [cfg, setCfg] = useState(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/marketing/config").then((r) => setCfg(r.data)).catch((e) => toast(errMsg(e), "error"));
  }, []);
  if (!cfg) return <Spinner />;
  const days = cfg.businessHours?.days || [];
  const dayOf = (d) => days.find((x) => x.day === d);
  const setDay = (d, patch) => {
    const has = dayOf(d);
    const next = patch === null ? days.filter((x) => x.day !== d) : has ? days.map((x) => (x.day === d ? { ...x, ...patch } : x)) : [...days, { day: d, open: "10:00", close: "19:00", ...patch }];
    setCfg({ ...cfg, businessHours: { ...cfg.businessHours, days: next.sort((a, b) => a.day - b.day) } });
  };
  const save = async () => {
    setBusy(true);
    try {
      const r = await api.put("/marketing/config", { businessHours: { enabled: !!cfg.businessHours.enabled, days: days.map(({ day, open, close }) => ({ day, open, close })) }, away: { enabled: !!cfg.away.enabled, text: cfg.away.text || "", channels: cfg.away.channels || DM }, orderStatusReply: { enabled: !!cfg.orderStatusReply.enabled, channels: cfg.orderStatusReply.channels || DM }, commentDm: { ig: cfg.commentDm?.ig !== false, fb: !!cfg.commentDm?.fb, text: (cfg.commentDm?.text || "").trim() || "Hey {name}, please check your DM 📩" }, ai: { enabled: cfg.ai.enabled !== false, autoDraft: !!cfg.ai.autoDraft, autoSend: cfg.ai.autoSend || [], instructions: cfg.ai.instructions || "" }, stopKeywords: cfg.stopKeywords, retention: { messagesDays: Number(cfg.retention.messagesDays) || 730, mediaDays: Number(cfg.retention.mediaDays) || 180 }, campaignRatePerMinute: Number(cfg.campaignRatePerMinute) || 60 });
      setCfg(r.data);
      toast("Saved");
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const DMOPTS = DM.map((k) => [k, CH_LABEL[k]]);
  return (
    <>
      <div className="card">
        <h3>Business hours (India time)</h3>
        <Toggle checked={cfg.businessHours.enabled} onChange={(v) => setCfg({ ...cfg, businessHours: { ...cfg.businessHours, enabled: v } })} label="Use business hours (for the away message and rules)" />
        {cfg.businessHours.enabled && (
          <div className="hours-grid">
            {DAYS.map((l, d) => (
              <div key={d} className="hours-row">
                <label className="switch-row"><input type="checkbox" checked={!!dayOf(d)} onChange={(e) => setDay(d, e.target.checked ? {} : null)} /> {l}</label>
                {dayOf(d) && (
                  <>
                    <input type="time" value={dayOf(d).open} onChange={(e) => setDay(d, { open: e.target.value })} /> – <input type="time" value={dayOf(d).close} onChange={(e) => setDay(d, { close: e.target.value })} />
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>Away message</h3>
        <Toggle checked={cfg.away.enabled} onChange={(v) => setCfg({ ...cfg, away: { ...cfg.away, enabled: v } })} label="Reply automatically outside business hours" />
        <Field label="Message"><textarea rows={3} value={cfg.away.text || ""} onChange={(e) => setCfg({ ...cfg, away: { ...cfg.away, text: e.target.value } })} /></Field>
        <Chips options={DMOPTS} value={cfg.away.channels || []} onChange={(v) => setCfg({ ...cfg, away: { ...cfg.away, channels: v } })} />
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>Order status answers</h3>
        <Toggle checked={cfg.orderStatusReply.enabled} onChange={(v) => setCfg({ ...cfg, orderStatusReply: { ...cfg.orderStatusReply, enabled: v } })} label="Answer “where is my order?” with the latest order's status and tracking link" />
        <p className="muted small">Finds the order by the sender's phone number (or an order number in the message, only if it's theirs).</p>
        <Chips options={DMOPTS} value={cfg.orderStatusReply.channels || []} onChange={(v) => setCfg({ ...cfg, orderStatusReply: { ...cfg.orderStatusReply, channels: v } })} />
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>Replies to comments</h3>
        <p className="muted small">When an automatic reply (keyword rule, order status or AI) answers a comment, send the answer privately as a DM and post a short public reply under the comment. Links in Instagram comments aren't clickable, but they are in DMs. If the DM can't be sent, the full answer is posted under the comment instead.</p>
        <Toggle checked={cfg.commentDm?.ig !== false} disabled={!writable} onChange={(v) => setCfg({ ...cfg, commentDm: { ...(cfg.commentDm || {}), ig: v } })} label="Instagram comments: answer by DM" />
        <Toggle checked={!!cfg.commentDm?.fb} disabled={!writable} onChange={(v) => setCfg({ ...cfg, commentDm: { ...(cfg.commentDm || {}), fb: v } })} label="Facebook comments: answer by Messenger" />
        <Field label="Public reply under the comment" hint="{name} = the customer's first name, {username} = their @handle">
          <input value={cfg.commentDm?.text ?? "Hey {name}, please check your DM 📩"} disabled={!writable} maxLength={300} onChange={(e) => setCfg({ ...cfg, commentDm: { ...(cfg.commentDm || {}), text: e.target.value } })} />
        </Field>
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>AI replies</h3>
        <p className="muted small">Uses the Gemini or Groq key in Settings → Integrations. Replies use the conversation, the customer's orders, matching store products, and what you taught it in Marketing → AI training. Drafts wait for your approval in the Inbox.</p>
        <Toggle checked={cfg.ai.enabled !== false} onChange={(v) => setCfg({ ...cfg, ai: { ...cfg.ai, enabled: v } })} label="Allow AI drafts" />
        <Toggle checked={cfg.ai.autoDraft} onChange={(v) => setCfg({ ...cfg, ai: { ...cfg.ai, autoDraft: v } })} label="Draft a reply automatically for every new message" />
        <div className="label-sm" style={{ marginTop: 8 }}>Send AI replies without approval on (off by default)</div>
        <Chips options={Object.entries(CH_LABEL)} value={cfg.ai.autoSend || []} onChange={(v) => setCfg({ ...cfg, ai: { ...cfg.ai, autoSend: v } })} />
        <Field label="Instructions for the AI" hint="e.g. We deliver in 5–7 days. Returns within 7 days of delivery. Never offer discounts."><textarea rows={3} value={cfg.ai.instructions || ""} onChange={(e) => setCfg({ ...cfg, ai: { ...cfg.ai, instructions: e.target.value } })} /></Field>
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>Opt-out words, sending speed, data kept</h3>
        <div className="form-grid">
          <Field label="WhatsApp opt-out words" hint="A message that is exactly one of these adds the number to the opt-out list"><input value={(cfg.stopKeywords || []).join(", ")} onChange={(e) => setCfg({ ...cfg, stopKeywords: toList(e.target.value) })} /></Field>
          <Field label="Campaign messages per minute"><input type="number" min="1" max="1000" value={cfg.campaignRatePerMinute} onChange={(e) => setCfg({ ...cfg, campaignRatePerMinute: e.target.value })} /></Field>
          <Field label="Keep messages for (days)"><input type="number" min="30" value={cfg.retention.messagesDays} onChange={(e) => setCfg({ ...cfg, retention: { ...cfg.retention, messagesDays: e.target.value } })} /></Field>
          <Field label="Keep photos and files for (days)"><input type="number" min="7" value={cfg.retention.mediaDays} onChange={(e) => setCfg({ ...cfg, retention: { ...cfg.retention, mediaDays: e.target.value } })} /></Field>
        </div>
      </div>
      {writable && <div className="row-actions"><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save"}</button></div>}
    </>
  );
}

function QuickReplies({ writable }) {
  const [list, setList] = useState(null);
  const [edit, setEdit] = useState(null);
  const load = () => api.get("/marketing/quick-replies").then((r) => setList(r.data));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
  }, []);
  if (!list) return <Spinner />;
  const save = async () => {
    try {
      const body = { title: edit.title, shortcut: edit.shortcut || "", text: edit.text };
      if (edit._id) await api.put(`/marketing/quick-replies/${edit._id}`, body);
      else await api.post("/marketing/quick-replies", body);
      setEdit(null);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  return (
    <div className="card flush">
      <div className="filter-bar">
        <span className="muted small">Type “/shortcut” in the reply box, or pick from Quick replies.</span>
        <span className="spacer" />
        {writable && <button className="btn btn-primary btn-sm" onClick={() => setEdit({ title: "", shortcut: "", text: "" })}>New quick reply</button>}
      </div>
      <table className="table">
        <thead><tr><th>Title</th><th>Shortcut</th><th>Text</th><th></th></tr></thead>
        <tbody>
          {!list.length && <tr><td colSpan={4} className="muted">None yet.</td></tr>}
          {list.map((q) => (
            <tr key={q._id}>
              <td><strong>{q.title}</strong></td>
              <td className="mono">{q.shortcut ? `/${q.shortcut}` : ""}</td>
              <td className="small clamp">{q.text}</td>
              <td className="nowrap">{writable && <><button className="link-btn" onClick={() => setEdit(q)}>Edit</button> <button className="link-btn text-danger" onClick={() => api.delete(`/marketing/quick-replies/${q._id}`).then(load)}>Delete</button></>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <Modal open={!!edit} title="Quick reply" onClose={() => setEdit(null)} footer={<><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn btn-primary" disabled={!edit?.title || !edit?.text} onClick={save}>Save</button></>}>
        <Field label="Title"><input value={edit?.title || ""} onChange={(e) => setEdit({ ...edit, title: e.target.value })} /></Field>
        <Field label="Shortcut" hint="Without the slash, e.g. thanks"><input value={edit?.shortcut || ""} onChange={(e) => setEdit({ ...edit, shortcut: e.target.value.replace(/[^\w-]/g, "") })} /></Field>
        <Field label="Text"><textarea rows={5} value={edit?.text || ""} onChange={(e) => setEdit({ ...edit, text: e.target.value })} /></Field>
      </Modal>
    </div>
  );
}

function OptOuts({ writable }) {
  const [d, setD] = useState(null);
  const [q, setQ] = useState("");
  const dq = useDebounced(q, 300);
  const [add, setAdd] = useState({ channel: "whatsapp", value: "" });
  const [busy, setBusy] = useState(false);
  const load = () => api.get("/marketing/optouts", { params: { q: dq } }).then((r) => setD(r.data));
  useEffect(() => {
    load().catch((e) => toast(errMsg(e), "error"));
  }, [dq]);
  const SRC = useMemo(() => ({ stop_keyword: "Sent STOP", unsubscribe_link: "Unsubscribe link", staff: "Added by staff" }), []);
  return (
    <>
      {writable && (
        <div className="card">
          <div className="inline-add">
            <select value={add.channel} onChange={(e) => setAdd({ ...add, channel: e.target.value })} style={{ width: 140 }}><option value="whatsapp">WhatsApp</option><option value="email">Email</option></select>
            <input value={add.value} onChange={(e) => setAdd({ ...add, value: e.target.value })} placeholder={add.channel === "whatsapp" ? "Phone number" : "Email address"} />
            <button className="btn btn-primary" onClick={() => api.post("/marketing/optouts", add).then(() => { setAdd({ ...add, value: "" }); load(); toast("Added to the opt-out list"); }).catch((e) => toast(errMsg(e), "error"))}>Add</button>
            <button className="btn" disabled={busy} title="Read email / SMS marketing consent of Shopify customers (also runs every hour)" onClick={async () => {
              setBusy(true);
              try {
                const r = await api.post("/marketing/consent/sync");
                toast(`Shopify consent synced (${r.data.synced} customers)`);
              } catch (e) {
                toast(errMsg(e), "error");
              }
              setBusy(false);
            }}>{busy ? "Syncing…" : "Sync Shopify consent"}</button>
          </div>
        </div>
      )}
      <div className="card flush" style={{ marginTop: 14 }}>
        <div className="filter-bar"><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a number or email" style={{ maxWidth: 320 }} /> <span className="muted small">{d?.total ?? ""} opted out</span></div>
        {!d ? <Spinner /> : (
          <table className="table">
            <thead><tr><th>Channel</th><th>Number / email</th><th>How</th><th>When</th><th></th></tr></thead>
            <tbody>
              {!d.items.length && <tr><td colSpan={5} className="muted">Nobody has opted out.</td></tr>}
              {d.items.map((x) => (
                <tr key={x._id}>
                  <td>{x.channel === "whatsapp" ? "WhatsApp" : "Email"}</td>
                  <td className="mono">{x.value}</td>
                  <td className="small">{SRC[x.source] || x.source}{x.note ? ` · ${x.note}` : ""}</td>
                  <td className="small">{when(x.at)}</td>
                  <td>{writable && <button className="link-btn text-danger" onClick={() => api.delete(`/marketing/optouts/${x._id}`).then(load)}>Remove</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}

/* ====================================================================================================
 * Abandoned carts (Cashfree One Click Checkout → WhatsApp reminders)
 * ================================================================================================== */
const AB_STATE = { waiting: ["Reminders due", "pill-amber"], recovered: ["Recovered", "pill-green"], stopped: ["Stopped", ""], done: ["All sent", ""] };
const afterText = (m) => (m % 1440 === 0 ? `${m / 1440} day${m === 1440 ? "" : "s"}` : m % 60 === 0 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} minutes`);

export function AbandonedCarts() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [d, setD] = useState(null);
  const [s, setS] = useState(null);
  const [tpls, setTpls] = useState([]);
  const [secret, setSecret] = useState("");
  const [carts, setCarts] = useState(null);
  const [state, setState] = useState("");
  const [busy, setBusy] = useState("");
  const [test, setTest] = useState(null);
  const loadCarts = (st = state) => api.get("/marketing/abandoned/carts", { params: st ? { state: st } : {} }).then((r) => setCarts(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    Promise.all([api.get("/marketing/abandoned"), api.get("/marketing/templates")])
      .then(([a, b]) => (setD(a.data), setS(a.data.settings), setTpls(b.data)))
      .catch((e) => toast(errMsg(e), "error"));
    loadCarts("");
  }, []);
  if (!d || !s) return <Spinner />;
  const approved = tpls.filter((t) => t.status === "APPROVED");
  const varOpts = Object.entries(d.vars);
  const setStep = (n, patch) => setS({ ...s, steps: s.steps.map((x, i) => (i === n ? { ...x, ...patch } : x)) });
  const save = async (extra = {}) => {
    setBusy("save");
    try {
      const r = await api.put("/marketing/abandoned", { enabled: s.enabled, quiet: s.quiet, steps: s.steps.map((x) => ({ enabled: !!x.enabled, afterMin: Number(x.afterMin) || 60, template: x.template || "", language: x.language || "en", params: (x.params || []).map((p) => (p === "text:" ? "" : p)), headerParam: x.headerParam || "", urlButtonParam: x.urlButtonParam || "", headerMediaUrl: x.headerMediaUrl || "" })), ...(secret ? { secret } : {}), ...extra });
      setD(r.data);
      setS(r.data.settings);
      setSecret("");
      toast("Saved");
      return true;
    } catch (e) {
      toast(errMsg(e), "error");
      return false;
    } finally {
      setBusy("");
    }
  };
  return (
    <>
      <PageHeader title="Abandoned carts" subtitle="WhatsApp reminders for checkouts left in Cashfree's One Click Checkout — stopped as soon as the buyer orders, never to numbers that sent STOP.">
        {writable && <button className="btn btn-primary" disabled={!!busy} onClick={() => save()}>{busy === "save" ? "Saving…" : "Save"}</button>}
      </PageHeader>

      <div className="card">
        <div className="card-head">
          <h3>1. Connect Cashfree</h3>
          {d.cashfree.hasSecret ? <span className="pill pill-green">Secret saved</span> : <span className="pill">Not connected</span>}
        </div>
        <ol className="guide-steps small">
          <li>Cashfree Merchant Dashboard → <b>Payment Gateway → Developers → Webhooks → Configuration → Payment Gateway</b> → <b>Add Webhook Endpoint</b>.</li>
          <li>Endpoint URL: the link below. Webhook version <b>2025-01-01</b>. Event: <b>abandoned checkout</b>. Keep the default retries.</li>
          <li>On the Summary step press <b>Update Secret Key</b> → Update, copy the key, paste it here and press Save. Then Save in Cashfree.</li>
        </ol>
        <div className="alert alert-info">
          <div><strong>Endpoint URL:</strong> <code>{d.webhookUrl}</code> <button className="link-btn" onClick={() => copy(d.webhookUrl)}>Copy</button></div>
          <div className="small">Keep this link private: it identifies your company.</div>
        </div>
        {writable && (
          <Field label="Cashfree secret key" hint={d.cashfree.hasSecret ? "Saved — leave empty to keep it" : "From the Summary step in Cashfree (Update Secret Key)"}>
            <input type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder={d.cashfree.hasSecret ? "••••••••" : ""} />
          </Field>
        )}
        <p className="muted small" style={{ marginBottom: 0 }}>
          Last webhook: {when(d.cashfree.lastAt)}
          {d.cashfree.lastError ? <span className="text-red"> — {d.cashfree.lastError}</span> : d.cashfree.lastAt ? " — OK" : ""}
        </p>
      </div>

      <div className="card" style={{ marginTop: 14 }}>
        <div className="card-head">
          <h3>2. Reminders</h3>
          <Toggle checked={s.enabled} disabled={!writable} onChange={(v) => setS({ ...s, enabled: v })} label={<strong>{s.enabled ? "On" : "Off"}</strong>} />
        </div>
        {!d.whatsapp && <div className="alert alert-warn">Connect WhatsApp in Marketing → Integrations first.</div>}
        <Toggle checked={s.quiet} disabled={!writable} onChange={(v) => setS({ ...s, quiet: v })} label="Only send between 9 am and 9 pm (India time) — later ones wait for the morning" />
        <p className="muted small">Cashfree sends a cart 30 minutes after the buyer leaves. Each reminder below is counted from then. Carts without a phone number (buyer didn't log in) or older than 3 days get no reminders. Use your approved templates (e.g. abandon_1, abandon_2, abandon_3); a button link must not point to another app.</p>
        {s.steps.map((st, n) => {
          const t = approved.find((x) => x.name === st.template && x.language === (st.language || "en")) || approved.find((x) => x.name === st.template);
          const count = t?.bodyParams ?? (st.params || []).length;
          const url = (t?.buttons || []).find((b) => b.type === "URL");
          const dyn = url && /\{\{1\}\}/.test(url.url || "");
          const foreign = url && /opswarex/i.test(url.url || "");
          return (
            <div key={n} className="card" style={{ marginTop: 12, background: "var(--bg-subtle, #fafbfc)" }}>
              <div className="card-head">
                <Toggle checked={!!st.enabled} disabled={!writable} onChange={(v) => setStep(n, { enabled: v })} label={<strong>Reminder {n + 1}</strong>} />
                {writable && st.template && <button className="btn btn-sm" onClick={() => setTest({ step: n, to: "" })}>Test</button>}
              </div>
              <div className="form-grid">
                <Field label="Send after">
                  <select value={st.afterMin} onChange={(e) => setStep(n, { afterMin: Number(e.target.value) })}>
                    {[30, 60, 120, 180, 360, 720, 1440, 2160, 2880, 4320].map((m) => <option key={m} value={m}>{afterText(m)}</option>)}
                  </select>
                </Field>
                <Field label="Template">
                  <select
                    value={st.template ? `${st.template}|${st.language || "en"}` : ""}
                    onChange={(x) => {
                      const [name, language] = x.target.value.split("|");
                      const tt = approved.find((y) => y.name === name && y.language === language);
                      setStep(n, { template: name || "", language: language || "en", params: Array.from({ length: tt?.bodyParams || 0 }, (_, i) => (st.params || [])[i] || ""), headerParam: "", urlButtonParam: "" });
                    }}
                  >
                    <option value="">Choose an approved template</option>
                    {approved.map((x) => <option key={x._id} value={`${x.name}|${x.language}`}>{x.name} ({x.language}, {x.category?.toLowerCase()})</option>)}
                  </select>
                </Field>
              </div>
              {t && <div className="tpl-preview small">{t.components?.find((c) => c.type === "BODY")?.text}</div>}
              {foreign && <div className="alert alert-warn">This template's button opens {url.url} — another app's link. Change the button in WhatsApp Manager or pick another template.</div>}
              {["IMAGE", "VIDEO", "DOCUMENT"].includes(t?.headerFormat) && (
              <Field label={`Header ${t.headerFormat.toLowerCase()} link (https)`} hint="WhatsApp needs a public link to the file with every message — e.g. upload it in Shopify → Content → Files and copy its link">
                <input value={st.headerMediaUrl || ""} onChange={(x) => ((p) => setStep(n, p))({ headerMediaUrl: x.target.value.trim() })} placeholder="https://cdn.shopify.com/…" />
              </Field>
            )}

              {(count > 0 || t?.headerParams > 0 || dyn) && (
                <div className="param-grid">
                  {Array.from({ length: count }, (_, i) => {
                    const cur = (st.params || [])[i] || "";
                    const fixed = cur.startsWith("text:");
                    const put = (val) => setStep(n, { params: Array.from({ length: count }, (_, j) => (j === i ? val : (st.params || [])[j] || "")) });
                    return (
                      <Field key={i} label={`{{${i + 1}}}`}>
                        <select value={fixed ? "text:" : cur} onChange={(x) => put(x.target.value === "text:" ? "text:" : x.target.value)}>
                          <option value="">Choose…</option>
                          {varOpts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                          <option value="text:">Fixed text…</option>
                        </select>
                        {fixed && <input style={{ marginTop: 6 }} maxLength={60} value={cur.slice(5)} onChange={(x) => put(`text:${x.target.value}`)} placeholder="e.g. 10% off  or  WT10" />}
                      </Field>
                    );
                  })}
                  {t?.headerParams > 0 && (
                    <Field label="Header {{1}}">
                      <select value={st.headerParam || ""} onChange={(x) => setStep(n, { headerParam: x.target.value })}>
                        <option value="">Choose…</option>
                        {varOpts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                      </select>
                    </Field>
                  )}
                  {dyn && (
                    <Field label={`Button link {{1}} (${url.url})`}>
                      <select value={st.urlButtonParam || ""} onChange={(x) => setStep(n, { urlButtonParam: x.target.value })}>
                        <option value="">Choose…</option>
                        {varOpts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
                      </select>
                    </Field>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="card flush" style={{ marginTop: 18 }}>
        <div className="card-head pad">
          <h3>Carts</h3>
          {carts?.stats && (
            <span className="muted small">
              Last 30 days: {carts.stats.carts} carts · {carts.stats.reminded} reminded · {carts.stats.recovered} recovered (₹{Math.round(carts.stats.recoveredValue).toLocaleString("en-IN")})
            </span>
          )}
          <select value={state} onChange={(e) => (setState(e.target.value), loadCarts(e.target.value))} style={{ maxWidth: 180 }}>
            <option value="">All</option>
            {Object.entries(AB_STATE).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
          </select>
        </div>
        <table className="table">
          <thead><tr><th>Left at</th><th>Buyer</th><th>Items</th><th className="num">Total</th><th>Reminders</th><th>Status</th></tr></thead>
          <tbody>
            {!carts && <tr><td colSpan={6}><Spinner /></td></tr>}
            {carts && !carts.rows.length && <tr><td colSpan={6} className="muted">No abandoned carts yet. They appear here once Cashfree's webhook is connected.</td></tr>}
            {carts?.rows.map((c) => (
              <tr key={c._id}>
                <td className="small">{when(c.at)}</td>
                <td>{c.name || <span className="muted">—</span>}<div className="muted small">{c.phone || "no phone"}{c.city ? ` · ${c.city}` : ""}</div></td>
                <td className="small">{(c.items || []).map((i) => `${i.quantity}× ${i.name}`).join(", ")}{c.url && <div><a href={c.url} target="_blank" rel="noopener noreferrer">checkout link</a></div>}</td>
                <td className="num">₹{Math.round(c.total || 0).toLocaleString("en-IN")}</td>
                <td className="small">{(c.sent || []).map((x) => <div key={x.step + String(x.at)} className={x.status === "failed" ? "text-red" : ""} title={x.error || ""}>{x.step + 1}: {x.status} {when(x.at)}</div>)}</td>
                <td>
                  <span className={`pill ${AB_STATE[c.state]?.[1] || ""}`}>{AB_STATE[c.state]?.[0] || c.state}</span>
                  {c.recoveredOrder && <div className="small">{c.recoveredOrder}</div>}
                  {c.reason && <div className="muted small">{c.reason}</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <Modal
        open={!!test}
        title={`Test reminder ${(test?.step ?? 0) + 1}`}
        onClose={() => setTest(null)}
        footer={
          <>
            <button className="btn" onClick={() => setTest(null)}>Close</button>
            <button className="btn btn-primary" disabled={busy === "test"} onClick={async () => {
              if (!(await save())) return;
              setBusy("test");
              try {
                const r = await api.post("/marketing/abandoned/test", test);
                toast(`Sent${r.data.sample ? " (sample cart)" : " (latest real cart)"}: ${r.data.preview.join(" · ")}`);
              } catch (e) {
                toast(errMsg(e), "error");
              }
              setBusy("");
            }}>{busy === "test" ? "Sending…" : "Send test"}</button>
          </>
        }
      >
        <p className="muted small">Sends this reminder with the latest real cart (or a sample cart if there's none yet) to the number you enter — not to the buyer. Settings are saved first.</p>
        <Field label="Send to WhatsApp number"><input value={test?.to || ""} onChange={(e) => setTest({ ...test, to: e.target.value })} placeholder="98765 43210" /></Field>
      </Modal>
    </>
  );
}

/* ====================================================================================================
 * Journeys (welcome after the first order, winback after the last order)
 * ================================================================================================== */
const J_DELAYS = [15, 30, 60, 120, 180, 360, 720, 1440, 2880, 4320, 7 * 1440, 10 * 1440, 14 * 1440, 21 * 1440, 30 * 1440, 45 * 1440, 60 * 1440, 90 * 1440];
const J_STATE = { active: ["In progress", "pill-amber"], done: ["Finished", "pill-green"], stopped: ["Stopped", ""] };

function VarSelect({ value, onChange, varOpts }) {
  const fixed = String(value || "").startsWith("text:");
  return (
    <>
      <select value={fixed ? "text:" : value || ""} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose…</option>
        {varOpts.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        <option value="text:">Fixed text…</option>
      </select>
      {fixed && <input style={{ marginTop: 6 }} maxLength={60} value={value.slice(5)} onChange={(e) => onChange(`text:${e.target.value}`)} placeholder="e.g. 10% off  or  COMEBACK10" />}
    </>
  );
}

function JourneyCard({ kind, approved, writable }) {
  const [d, setD] = useState(null);
  const [s, setS] = useState(null);
  const [busy, setBusy] = useState("");
  const [test, setTest] = useState(null);
  const [include, setInclude] = useState(kind === "winback" ? 45 : 0);
  const showSent = (r) => (r.credit ? <div className={r.credit.status === "failed" ? "text-red" : ""} title={r.credit.error || ""}>credit ₹{r.credit.amount}: {r.credit.status}</div> : null);
  const load = () => api.get(`/marketing/journeys/${kind}`).then((r) => (setD(r.data), setS(r.data.settings))).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, [kind]);
  if (!d || !s) return <div className="card" style={{ marginTop: 14 }}><Spinner /></div>;
  const varOpts = Object.entries(d.vars);
  const setStep = (n, patch) => setS({ ...s, steps: s.steps.map((x, i) => (i === n ? { ...x, ...patch } : x)) });
  const clean = (v) => (v === "text:" ? "" : v || "");
  const save = async (extra = {}) => {
    setBusy("save");
    try {
      const r = await api.put(`/marketing/journeys/${kind}`, { enabled: s.enabled, quiet: s.quiet, steps: s.steps.map((x) => ({ afterMin: Number(x.afterMin) || 60, template: x.template || "", language: x.language || "en", params: (x.params || []).map(clean), headerParam: clean(x.headerParam), urlButtonParam: clean(x.urlButtonParam), headerMediaUrl: x.headerMediaUrl || "" })), ...(kind === "delivered" ? { credit: { enabled: !!s.credit?.enabled, type: s.credit?.type || "fixed", value: Number(s.credit?.value) || 0, max: Number(s.credit?.max) || 0, expiryDays: Number(s.credit?.expiryDays) || 0 } } : {}), ...extra });
      setD(r.data);
      setS(r.data.settings);
      toast(r.data.including ? "Saved — recent buyers are being added in the background" : "Saved");
      return true;
    } catch (e) {
      toast(errMsg(e), "error");
      return false;
    } finally {
      setBusy("");
    }
  };
  const switchOn = async () => {
    const was = s.enabled;
    setS({ ...s, enabled: true });
    s.enabled = true;
    if (!(await save(!was && include && kind !== "delivered" ? { includeDays: Number(include) } : {}))) setS({ ...s, enabled: was });
  };
  return (
    <div className="card" style={{ marginTop: 14 }}>
      <div className="card-head">
        <h3>{d.label}</h3>
        {s.enabled ? <span className="pill pill-green">On</span> : <span className="pill">Off</span>}
      </div>
      <p className="muted small" style={{ marginTop: 0 }}>Starts with: {d.trigger}. Each step is sent the chosen time after the previous one.{kind === "winback" ? " Buyers who order again leave it (and start a fresh one)." : kind === "delivered" ? " Only Shopify orders delivered in the last 3 days; never for past orders." : " Once per buyer."}</p>
      {kind === "delivered" && s.credit && (
        <div className="card" style={{ marginTop: 10, background: "var(--bg-subtle, #fafbfc)" }}>
          <Toggle checked={!!s.credit.enabled} disabled={!writable} onChange={(v) => setS({ ...s, credit: { ...s.credit, enabled: v } })} label={<strong>Add Shopify store credit when the order is delivered</strong>} />
          <div className="form-grid" style={{ marginTop: 8 }}>
            <Field label="Credit">
              <select value={s.credit.type} onChange={(e) => setS({ ...s, credit: { ...s.credit, type: e.target.value } })}>
                <option value="fixed">Fixed amount (₹)</option>
                <option value="percent">% of the order total</option>
              </select>
            </Field>
            <Field label={s.credit.type === "percent" ? "Percent" : "Amount (₹)"}><input type="number" min="0" value={s.credit.value} onChange={(e) => setS({ ...s, credit: { ...s.credit, value: e.target.value } })} /></Field>
            {s.credit.type === "percent" && <Field label="At most (₹, 0 = no limit)"><input type="number" min="0" value={s.credit.max} onChange={(e) => setS({ ...s, credit: { ...s.credit, max: e.target.value } })} /></Field>}
            <Field label="Expires after (days, 0 = never)"><input type="number" min="0" value={s.credit.expiryDays} onChange={(e) => setS({ ...s, credit: { ...s.credit, expiryDays: e.target.value } })} /></Field>
          </div>
          <p className="muted small" style={{ marginBottom: 0 }}>Added once per order to the buyer's Shopify account (they use it at checkout). Needs the Shopify app's <b>write_store_credit_account_transactions</b> permission. If the credit fails, no cashback message is sent and the reason shows below. Use “Store credit added” and “expiry date” in the message.{d.credits ? ` Last 30 days: ${d.credits.n} credits, ₹${Math.round(d.credits.amount).toLocaleString("en-IN")}${d.credits.failed ? `, ${d.credits.failed} failed` : ""}.` : ""}</p>
        </div>
      )}
      <Toggle checked={s.quiet} disabled={!writable} onChange={(v) => setS({ ...s, quiet: v })} label="Only send between 9 am and 9 pm (India time)" />
      {s.steps.map((st, n) => {
        const t = approved.find((x) => x.name === st.template && x.language === (st.language || "en")) || approved.find((x) => x.name === st.template);
        const count = t?.bodyParams ?? (st.params || []).length;
        const url = (t?.buttons || []).find((b) => b.type === "URL");
        const dyn = url && /\{\{1\}\}/.test(url.url || "");
        const foreign = url && /opswarex/i.test(url.url || "");
        return (
          <div key={n} className="card" style={{ marginTop: 12, background: "var(--bg-subtle, #fafbfc)" }}>
            <div className="card-head">
              <strong>Step {n + 1}</strong>
              <span>
                {writable && st.template && <button className="btn btn-sm" onClick={() => setTest({ step: n, to: "", order: "" })}>Test</button>}{" "}
                {writable && <button className="btn btn-sm btn-ghost" onClick={() => setS({ ...s, steps: s.steps.filter((_, i) => i !== n) })}>Remove</button>}
              </span>
            </div>
            <div className="form-grid">
              <Field label={n === 0 ? "Send after the order" : "Send after the previous step"}>
                <select value={st.afterMin} onChange={(e) => setStep(n, { afterMin: Number(e.target.value) })}>
                  {[...new Set([...J_DELAYS, Number(st.afterMin) || 60])].sort((a, b) => a - b).map((m) => <option key={m} value={m}>{afterText(m)}</option>)}
                </select>
              </Field>
              <Field label="Template">
                <select
                  value={st.template ? `${st.template}|${st.language || "en"}` : ""}
                  onChange={(x) => {
                    const [name, language] = x.target.value.split("|");
                    const tt = approved.find((y) => y.name === name && y.language === language);
                    setStep(n, { template: name || "", language: language || "en", params: Array.from({ length: tt?.bodyParams || 0 }, (_, i) => (st.params || [])[i] || ""), headerParam: "", urlButtonParam: "" });
                  }}
                >
                  <option value="">Choose an approved template</option>
                  {approved.map((x) => <option key={x._id} value={`${x.name}|${x.language}`}>{x.name} ({x.language}, {x.category?.toLowerCase()})</option>)}
                </select>
              </Field>
            </div>
            {t && <div className="tpl-preview small">{t.components?.find((c) => c.type === "BODY")?.text}</div>}
            {foreign && <div className="alert alert-warn">This template's button opens {url.url} — another app's link. Change it in WhatsApp Manager or pick another template.</div>}
            {["IMAGE", "VIDEO", "DOCUMENT"].includes(t?.headerFormat) && (
              <Field label={`Header ${t.headerFormat.toLowerCase()} link (https)`} hint="WhatsApp needs a public link to the file with every message — e.g. upload it in Shopify → Content → Files and copy its link">
                <input value={st.headerMediaUrl || ""} onChange={(x) => ((p) => setStep(n, p))({ headerMediaUrl: x.target.value.trim() })} placeholder="https://cdn.shopify.com/…" />
              </Field>
            )}

            {(count > 0 || t?.headerParams > 0 || dyn) && (
              <div className="param-grid">
                {Array.from({ length: count }, (_, i) => (
                  <Field key={i} label={`{{${i + 1}}}`}>
                    <VarSelect varOpts={varOpts} value={(st.params || [])[i] || ""} onChange={(v) => setStep(n, { params: Array.from({ length: count }, (_, j) => (j === i ? v : (st.params || [])[j] || "")) })} />
                  </Field>
                ))}
                {t?.headerParams > 0 && <Field label="Header {{1}}"><VarSelect varOpts={varOpts} value={st.headerParam || ""} onChange={(v) => setStep(n, { headerParam: v })} /></Field>}
                {dyn && <Field label={`Button link {{1}} (${url.url})`}><VarSelect varOpts={varOpts} value={st.urlButtonParam || ""} onChange={(v) => setStep(n, { urlButtonParam: v })} /></Field>}
              </div>
            )}
          </div>
        );
      })}
      {writable && s.steps.length < 8 && (
        <button className="btn btn-sm" style={{ marginTop: 10 }} onClick={() => setS({ ...s, steps: [...s.steps, { afterMin: s.steps.length ? 2880 : kind === "winback" ? 30 * 1440 : kind === "delivered" ? 15 : 60, template: "", language: "en", params: [] }] })}>
          + Add step
        </button>
      )}
      {writable && (
        <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 14, alignItems: "flex-end" }}>
          <button className="btn btn-primary" disabled={!!busy} onClick={() => save()}>{busy === "save" ? "Saving…" : "Save"}</button>
          {s.enabled ? (
            <button className="btn" disabled={!!busy} onClick={() => (setS({ ...s, enabled: false }), (s.enabled = false), save())}>Turn off</button>
          ) : (
            <>
              {kind !== "delivered" && (
                <Field label={kind === "winback" ? "Also include buyers whose last order was in the last" : "Also include first-time buyers from the last"}>
                  <select value={include} onChange={(e) => setInclude(e.target.value)}>
                    {[0, 1, 2, 7, 14, 30, 45, 60, 90].map((n) => <option key={n} value={n}>{n ? `${n} day${n === 1 ? "" : "s"}` : "nobody (new orders only)"}</option>)}
                  </select>
                </Field>
              )}
              <button className="btn btn-primary" disabled={!!busy} onClick={switchOn}>Turn on</button>
            </>
          )}
        </div>
      )}
      {!s.enabled && kind !== "delivered" && <p className="muted small">Included buyers join at the next step not yet due — steps already due are skipped, as Opswarex may have sent them.</p>}
      <div style={{ marginTop: 16 }}>
        <div className="muted small" style={{ marginBottom: 6 }}>Last 30 days: {d.stats.started} started · {d.stats.active} in progress · {d.stats.messaged} messaged{kind === "winback" ? ` · ${d.stats.cameBack} ordered again after a message` : ""}</div>
        <div className="table-wrap" style={{ maxHeight: 320, overflow: "auto" }}>
          <table className="table small">
            <thead><tr><th>Started</th><th>Buyer</th><th>Order</th><th>Sent</th><th>Next</th><th>Status</th></tr></thead>
            <tbody>
              {!d.runs.length && <tr><td colSpan={6} className="muted">Nobody yet.</td></tr>}
              {d.runs.map((r) => (
                <tr key={r._id}>
                  <td>{when(r.createdAt)}</td>
                  <td>{r.name || "—"}<div className="muted">{r.phone}</div></td>
                  <td>{r.orderName || "—"}</td>
                  <td>{showSent(r)}{(r.sent || []).map((x) => <div key={x.step + String(x.at)} className={x.status === "failed" ? "text-red" : ""} title={x.error || ""}>{x.step + 1}: {x.status}</div>)}</td>
                  <td>{r.state === "active" && r.nextAt ? `Step ${r.next + 1} · ${when(r.nextAt)}` : "—"}</td>
                  <td><span className={`pill ${J_STATE[r.state]?.[1] || ""}`}>{J_STATE[r.state]?.[0] || r.state}</span>{r.reason && <div className="muted">{r.reason}</div>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <Modal
        open={!!test}
        title={`Test step ${(test?.step ?? 0) + 1}`}
        onClose={() => setTest(null)}
        footer={
          <>
            <button className="btn" onClick={() => setTest(null)}>Close</button>
            <button className="btn btn-primary" disabled={busy === "test"} onClick={async () => {
              if (!(await save())) return;
              setBusy("test");
              try {
                const r = await api.post(`/marketing/journeys/${kind}/test`, test);
                toast(`Sent${r.data.order ? ` (order ${r.data.order})` : ""}: ${r.data.preview.join(" · ")}`);
              } catch (e) {
                toast(errMsg(e), "error");
              }
              setBusy("");
            }}>{busy === "test" ? "Sending…" : "Send test"}</button>
          </>
        }
      >
        <p className="muted small">Sends this step with a real order's details (the latest, or the one you enter) to the number you enter — not to the buyer. Settings are saved first.</p>
        <Field label="Order number (optional)"><input value={test?.order || ""} onChange={(e) => setTest({ ...test, order: e.target.value })} placeholder="#201114" /></Field>
        <Field label="Send to WhatsApp number"><input value={test?.to || ""} onChange={(e) => setTest({ ...test, to: e.target.value })} placeholder="98765 43210" /></Field>
      </Modal>
    </div>
  );
}

export function Journeys() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [tpls, setTpls] = useState(null);
  useEffect(() => {
    api.get("/marketing/templates").then((r) => setTpls(r.data)).catch((e) => toast(errMsg(e), "error"));
  }, []);
  if (!tpls) return <Spinner />;
  const approved = tpls.filter((t) => t.status === "APPROVED");
  return (
    <>
      <PageHeader title="Journeys" subtitle="WhatsApp series sent automatically: a welcome after a buyer's first order, and a winback for buyers who haven't ordered again. Never to numbers that sent STOP." />
      <JourneyCard kind="welcome" approved={approved} writable={writable} />
      <JourneyCard kind="winback" approved={approved} writable={writable} />
      <JourneyCard kind="delivered" approved={approved} writable={writable} />
    </>
  );
}

/* ---------- AI training: approved answers, suggestions, learning, handover, try it ---------- */
const SOURCE = { manual: "Added here", saved: "Saved from a chat", correction: "Staff correction", learned: "Learned by AI" };

function AnswerModal({ item, onClose, onSaved }) {
  const [f, setF] = useState({ question: item?.question || "", answer: item?.answer || "", keywords: (item?.keywords || []).join(", ") });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (busy) return;
    if (!f.question.trim() || !f.answer.trim()) return toast("Fill in the question and the answer", "error");
    setBusy(true);
    try {
      const body = { question: f.question, answer: f.answer, keywords: f.keywords.split(",").map((x) => x.trim()).filter(Boolean) };
      if (item?._id) await api.put(`/marketing/ai/knowledge/${item._id}`, body);
      else await api.post("/marketing/ai/knowledge", body);
      toast("Answer saved");
      onSaved();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <Modal open title={item?._id ? "Edit answer" : "Add an answer"} onClose={onClose} footer={<><button className="btn" onClick={onClose}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={save}>{busy ? "Saving…" : "Save answer"}</button></>}>
      <Field label="Customer question" hint="How customers usually ask it, e.g. “Is it solid wood?”"><textarea rows={2} value={f.question} onChange={(e) => setF({ ...f, question: e.target.value })} /></Field>
      <Field label="Answer" hint="What the AI should tell them. It may reword it and reply in Hindi or Hinglish."><textarea rows={4} value={f.answer} onChange={(e) => setF({ ...f, answer: e.target.value })} /></Field>
      <Field label="Other words customers use (optional)" hint="Comma separated, e.g. sheesham, lakdi, material"><input value={f.keywords} onChange={(e) => setF({ ...f, keywords: e.target.value })} /></Field>
    </Modal>
  );
}

function AnswerList({ status, writable, onChanged }) {
  const [rows, setRows] = useState(null);
  const [edit, setEdit] = useState(null);
  const [q, setQ] = useState("");
  const load = () => api.get("/marketing/ai/knowledge", { params: { status } }).then((r) => setRows(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    setRows(null);
    load();
  }, [status]);
  const act = async (k, action) => {
    try {
      await api.post(`/marketing/ai/knowledge/${k._id}/${action}`);
      toast({ approve: "Approved — the AI will use it", archive: "Archived — the AI won't use it", restore: "Restored" }[action]);
      load();
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
  };
  if (!rows) return <Spinner />;
  const shown = q ? rows.filter((r) => `${r.question} ${r.answer}`.toLowerCase().includes(q.toLowerCase())) : rows;
  return (
    <div className="card">
      <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 10, flexWrap: "wrap" }}>
        <input placeholder="Search answers" value={q} onChange={(e) => setQ(e.target.value)} style={{ maxWidth: 280 }} />
        {status === "active" && writable && <button className="btn btn-primary btn-sm" onClick={() => setEdit({})}>Add an answer</button>}
        <span className="muted small">{rows.length} {status === "suggested" ? "waiting for approval" : status}</span>
      </div>
      {!shown.length ? (
        <p className="muted">{status === "suggested" ? "No suggestions right now. Edited AI drafts and answers the AI learns from your team's chats appear here for approval." : status === "archived" ? "Nothing archived." : "No answers yet. Add the questions customers ask most: material, delivery time, COD, returns, assembly, care."}</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Question</th><th>Answer</th><th>From</th><th>Used</th><th /></tr></thead>
            <tbody>
              {shown.map((k) => (
                <tr key={k._id}>
                  <td style={{ maxWidth: 260, whiteSpace: "pre-wrap" }}>{k.question}</td>
                  <td style={{ maxWidth: 380, whiteSpace: "pre-wrap" }}>{k.answer}</td>
                  <td className="small">{SOURCE[k.source] || k.source}{k.createdByName ? <div className="muted">{k.createdByName}</div> : null}</td>
                  <td className="small">{k.uses || 0}×</td>
                  <td style={{ whiteSpace: "nowrap" }}>
                    {writable && status !== "archived" && <button className="link-btn" onClick={() => setEdit(k)}>Edit</button>}
                    {writable && status === "suggested" && <> · <button className="link-btn" onClick={() => act(k, "approve")}>Approve</button></>}
                    {writable && status !== "archived" && <> · <button className="link-btn" onClick={() => act(k, "archive")}>{status === "suggested" ? "Reject" : "Archive"}</button></>}
                    {writable && status === "archived" && <button className="link-btn" onClick={() => act(k, "restore")}>Restore</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && <AnswerModal item={edit} onClose={() => setEdit(null)} onSaved={async () => { const wasSuggested = status === "suggested" && edit._id; setEdit(null); if (wasSuggested) await act(edit, "approve"); else { load(); onChanged(); } }} />}
    </div>
  );
}

function TryAi() {
  const [q, setQ] = useState("");
  const [r, setR] = useState(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (!q.trim() || busy) return;
    setBusy(true);
    try {
      setR((await api.post("/marketing/ai/try", { question: q })).data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card">
      <h3>Try it</h3>
      <p className="muted small">Type a message as a customer would. You'll see the reply the AI would send, and what it used. Nothing is sent.</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && run()} placeholder="e.g. kya ye sheesham wood hai? COD milega?" style={{ flex: 1, minWidth: 220 }} />
        <button className="btn btn-primary" disabled={busy || !q.trim()} onClick={run}>{busy ? "Thinking…" : "Ask the AI"}</button>
      </div>
      {r && (
        <div style={{ marginTop: 12 }}>
          {r.handover ? <div className="alert alert-warn">Hands over to staff: {r.handover}</div> : <div className="msg-bubble out" style={{ whiteSpace: "pre-wrap", background: "var(--green-50, #e8f5e9)", padding: 10, borderRadius: 8 }}>{r.text}</div>}
          <p className="muted small" style={{ marginTop: 8 }}>
            Used: {r.knowledge?.length || 0} approved answer(s){r.knowledge?.length ? ` (${r.knowledge.map((k) => `“${k.question}”`).join(", ")})` : ""} · {r.examples?.length || 0} team reply example(s) · {r.products?.length ? `products: ${r.products.join(", ")}` : "no products"}
          </p>
        </div>
      )}
    </div>
  );
}

function AiLearning({ s, writable, onChanged }) {
  const [f, setF] = useState(null);
  const [users, setUsers] = useState([]);
  const [busy, setBusy] = useState("");
  useEffect(() => setF({ ...s.settings, handoverWords: (s.settings.handoverWords || []).join(", ") }), [s]);
  useEffect(() => {
    api.get("/inbox/users").then((r) => setUsers(r.data)).catch(() => {});
  }, []);
  if (!f) return null;
  const save = async () => {
    setBusy("save");
    try {
      await api.put("/marketing/ai/settings", { handover: !!f.handover, handoverWords: f.handoverWords.split(",").map((x) => x.trim()).filter(Boolean), handoverTo: f.handoverTo || "", learn: f.learn, useProducts: !!f.useProducts });
      toast("Saved");
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const past = async () => {
    setBusy("past");
    try {
      await api.post("/marketing/ai/learn-past");
      toast("Reading your team's past replies — this takes a few minutes. Refresh this page later to see the count.");
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  const now = async () => {
    setBusy("now");
    try {
      const r = (await api.post("/marketing/ai/learn-now")).data;
      toast(r.added ? `${r.added} new answer(s) ${r.mode === "auto" ? "added" : "in Suggestions"}` : `Nothing new to learn${r.skipped ? ` (${r.skipped})` : ""}`);
      onChanged();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy("");
  };
  return (
    <>
      <div className="card">
        <h3>How it learns</h3>
        <p className="muted small">Every reply your team sends in the Inbox is kept as an example ({s.counts.examples} so far); the AI follows similar ones when it answers. When staff change an AI draft before sending, the new wording becomes a suggestion. Once a day the AI reads the team's new replies and writes general answers from them.</p>
        <Field label="Answers the AI learns each day">
          <select value={f.learn} disabled={!writable} onChange={(e) => setF({ ...f, learn: e.target.value })}>
            <option value="suggest">Wait for my approval (Suggestions tab) — recommended</option>
            <option value="auto">Use them straight away (fully automatic)</option>
            <option value="off">Don't learn daily</option>
          </select>
        </Field>
        <Toggle checked={f.useProducts} disabled={!writable} onChange={(v) => setF({ ...f, useProducts: v })} label="Look up matching products on Shopify (price, stock, link, description)" />
        {writable && (
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 10 }}>
            <button className="btn" disabled={!!busy} onClick={past}>{busy === "past" ? "Starting…" : "Learn from past chats (last 6 months)"}</button>
            <button className="btn" disabled={!!busy} onClick={now}>{busy === "now" ? "Learning…" : "Learn from recent replies now"}</button>
          </div>
        )}
        <p className="muted small">Last daily learning: {when(s.settings.lastMinedAt)}</p>
      </div>
      <div className="card" style={{ marginTop: 14 }}>
        <h3>Hand over to staff</h3>
        <Toggle checked={f.handover} disabled={!writable} onChange={(v) => setF({ ...f, handover: v })} label="Don't let the AI answer refunds, damage, complaints, or questions it has no facts for" />
        <p className="muted small">Instead of replying, the AI tags the chat <b>needs-human</b>, reopens it, and leaves an internal note. The tag goes away when someone from your team replies.</p>
        <Field label="Words that always go to staff" hint="Comma separated; checked before the AI is asked"><textarea rows={2} value={f.handoverWords} disabled={!writable} onChange={(e) => setF({ ...f, handoverWords: e.target.value })} /></Field>
        <Field label="Assign handed-over chats to">
          <select value={f.handoverTo || ""} disabled={!writable} onChange={(e) => setF({ ...f, handoverTo: e.target.value })}>
            <option value="">Nobody (leave unassigned)</option>
            {users.map((u) => <option key={u._id} value={u._id}>{u.name}</option>)}
          </select>
        </Field>
      </div>
      {writable && <div className="form-footer"><button className="btn btn-primary" disabled={!!busy} onClick={save}>{busy === "save" ? "Saving…" : "Save"}</button></div>}
    </>
  );
}

export function AiTraining() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [tab, setTab] = useState("answers");
  const [s, setS] = useState(null);
  const load = () => api.get("/marketing/ai/summary").then((r) => setS(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  if (!s) return <Spinner />;
  return (
    <>
      <PageHeader title="AI training" subtitle="What the AI knows when it replies to customers in the Inbox. Switch AI replies on in Auto-replies → Away, order status & AI." />
      {!s.providers.length && <div className="alert alert-warn" style={{ marginBottom: 12 }}>No AI connected. Add a free Google Gemini or Groq key in Settings → Integrations.</div>}
      {s.providers.length > 0 && <p className="muted small">AI in use: {s.providers.map((p) => ({ gemini: "Google Gemini", groq: "Groq" }[p])).join(", then ")}</p>}
      <div className="tabs">
        {[["answers", `Approved answers (${s.counts.active})`], ["suggested", `Suggestions (${s.counts.suggested})`], ["learning", "Learning & handover"], ["try", "Try it"], ["archived", `Archived (${s.counts.archived})`]].map(([k, l]) => (
          <button key={k} className={`tab ${tab === k ? "active" : ""}`} onClick={() => setTab(k)}>{l}</button>
        ))}
      </div>
      {tab === "answers" && <AnswerList status="active" writable={writable} onChanged={load} />}
      {tab === "suggested" && <AnswerList status="suggested" writable={writable} onChanged={load} />}
      {tab === "archived" && <AnswerList status="archived" writable={writable} onChanged={load} />}
      {tab === "learning" && <AiLearning s={s} writable={writable} onChanged={load} />}
      {tab === "try" && <TryAi />}
    </>
  );
}

// M4 — Marketing → Segments: saved audiences (rules, kept up to date) and fixed lists (pasted / CSV, or a snapshot).
export function Segments() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [d, setD] = useState(null);
  const [counts, setCounts] = useState({});
  const [edit, setEdit] = useState(null); // { kind, name, a, paste, _id }
  const [busy, setBusy] = useState(false);
  const load = () => api.get("/marketing/segments").then((r) => setD(r.data)).catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  const count = (id) => api.get(`/marketing/segments/${id}/count`).then((r) => setCounts((c) => ({ ...c, [id]: r.data }))).catch((e) => toast(errMsg(e), "error"));
  const parse = (txt) =>
    String(txt || "")
      .split(/\r?\n/)
      .map((l) => l.split(/[,;\t]/).map((x) => x.trim()))
      .filter((p) => p.some(Boolean) && !/^(phone|mobile|email|name)$/i.test(p[0]))
      .map((p) => {
        const email = p.find((x) => /@/.test(x)) || "";
        const phone = p.find((x) => /\d{10}/.test(x.replace(/\D/g, ""))) || "";
        const name = p.find((x) => x && x !== email && x !== phone) || "";
        return { phone, email, name };
      });
  const save = async () => {
    setBusy(true);
    try {
      if (edit._id) await api.put(`/marketing/segments/${edit._id}`, edit.kind === "rules" ? { name: edit.name, rules: audBody(edit.a) } : { name: edit.name, ...(edit.paste ? { addMembers: parse(edit.paste) } : {}) });
      else await api.post("/marketing/segments", { name: edit.name, kind: edit.kind, rules: edit.kind === "rules" ? audBody(edit.a) : {}, members: edit.kind === "list" ? parse(edit.paste) : [] });
      toast("Saved");
      setEdit(null);
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const archive = async (s) => {
    if (!window.confirm(`Archive "${s.name}"? It's kept, just hidden from the pickers.`)) return;
    await api.put(`/marketing/segments/${s._id}`, { archived: true }).then(load).catch((e) => toast(errMsg(e), "error"));
  };
  const file = (e) => {
    const f = e.target.files?.[0];
    if (!f) return;
    f.text().then((t) => setEdit((x) => ({ ...x, paste: `${x.paste ? `${x.paste}\n` : ""}${t}` })));
  };
  if (!d) return <Spinner />;
  return (
    <div>
      <PageHeader title="Segments" subtitle="Saved audiences for broadcasts: rules that stay up to date (who bought what, when, RFM groups), or fixed lists of people.">
        {writable && (
          <>
            <button className="btn" onClick={() => setEdit({ kind: "list", name: "", paste: "" })}>New List</button>
            <button className="btn btn-primary" onClick={() => setEdit({ kind: "rules", name: "", a: audForm({}) })}>New Segment</button>
          </>
        )}
      </PageHeader>
      {!d.list.length ? (
        <p className="muted">No segments yet.</p>
      ) : (
        <div className="table-wrap">
          <table className="table">
            <thead><tr><th>Name</th><th>Kind</th><th>Reach now</th><th></th></tr></thead>
            <tbody>
              {d.list.map((s) => (
                <tr key={s._id}>
                  <td><b>{s.name}</b><div className="small muted">by {s.createdByName || "—"} · {when(s.createdAt)}</div></td>
                  <td>{s.kind === "list" ? `List · ${s.memberCount} people` : "Rules"}</td>
                  <td className="small">
                    {counts[s._id] ? (
                      <>
                        WhatsApp {counts[s._id].whatsapp} · email {counts[s._id].email}
                        {Object.keys(counts[s._id].rfm || {}).length > 0 && <div className="muted">{Object.entries(counts[s._id].rfm).map(([k, n]) => `${(d.rfmGroups[k] || k).split(" (")[0]} ${n}`).join(" · ")}</div>}
                      </>
                    ) : (
                      <button className="btn btn-sm" onClick={() => count(s._id)}>Count</button>
                    )}
                  </td>
                  <td>
                    {writable && (
                      <span style={{ display: "flex", gap: 6 }}>
                        <button className="btn btn-sm" onClick={() => api.get(`/marketing/segments/${s._id}`).then((r) => setEdit({ _id: s._id, kind: s.kind, name: s.name, a: audForm(r.data.rules || {}), paste: "" }))}>{s.kind === "list" ? "Add people" : "Edit"}</button>
                        <button className="btn btn-sm" onClick={() => archive(s)}>Archive</button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {edit && (
        <Modal open wide title={edit._id ? `Edit ${edit.name}` : edit.kind === "list" ? "New list" : "New segment"} onClose={() => setEdit(null)} footer={<><button className="btn" onClick={() => setEdit(null)}>Cancel</button><button className="btn btn-primary" disabled={busy || !edit.name.trim()} onClick={save}>{busy ? "Saving…" : "Save"}</button></>}>
          <Field label="Name" required><input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} placeholder={edit.kind === "list" ? "Diwali stall visitors" : "Mumbai buyers, at risk"} /></Field>
          {edit.kind === "rules" ? (
            <AudienceEditor channel="whatsapp" a={edit.a} setA={(a) => setEdit({ ...edit, a: { ...a, segment: "" } })} />
          ) : (
            <>
              <Field label={edit._id ? "People to add" : "People"} hint="One per line: phone, email, name (any order; a CSV with these columns works too). Duplicates are left out. Consent and opt-outs are still checked when you send.">
                <textarea rows={8} value={edit.paste} onChange={(e) => setEdit({ ...edit, paste: e.target.value })} placeholder={"9876543210, asha@example.com, Asha\n9123456780, , Ravi"} />
              </Field>
              <input type="file" accept=".csv,.txt" onChange={file} />
              <p className="small muted">{parse(edit.paste).length} people read from the text.</p>
            </>
          )}
        </Modal>
      )}
    </div>
  );
}
