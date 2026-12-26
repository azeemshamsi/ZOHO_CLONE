import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { money } from "../lib/format";
import { PageHeader, Confirm, toast } from "../components/ui";
import { useAuth } from "../lib/auth";
import { MarketplaceSelect, ScanHistory } from "./AwbScan";
import SearchSelect from "../components/SearchSelect";
import { QcPanel } from "./CustomerApp";

// Scan sounds, one per result so staff know without looking (owner, 26 Dec 2026):
//   ok       — two rising notes (scanned)
//   already  — two same notes (scanned before)
//   notfound — falling notes (no such order / AWB)
//   bad      — low buzz (any other error)
//   warn     — one middle note (scanned, something to do)
// One AudioContext, unlocked by the first tap (iPhone only plays sound after a tap).
let audio = null;
function ctxOf() {
  try {
    if (!audio) audio = new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === "suspended") audio.resume().catch(() => {});
    return audio;
  } catch {
    return null;
  }
}
if (typeof window !== "undefined") {
  const unlock = () => ctxOf();
  window.addEventListener("pointerdown", unlock, { passive: true });
  window.addEventListener("keydown", unlock);
}
const TUNES = {
  ok: { notes: [[880, 0.09], [1320, 0.14]], wave: "sine", vib: 60 },
  already: { notes: [[660, 0.12], [0, 0.06], [660, 0.12]], wave: "triangle", vib: [40, 60, 40] },
  warn: { notes: [[620, 0.22]], wave: "triangle", vib: 80 },
  notfound: { notes: [[523, 0.14], [392, 0.14], [262, 0.24]], wave: "square", vib: [120, 60, 120] },
  bad: { notes: [[160, 0.45]], wave: "sawtooth", vib: [200, 80, 200] },
};
export function scanSound(kind) {
  const t = TUNES[kind] || TUNES.bad;
  try {
    const ctx = ctxOf();
    if (ctx) {
      let at = ctx.currentTime + 0.01;
      for (const [f, d] of t.notes) {
        if (f) {
          const o = ctx.createOscillator();
          const g = ctx.createGain();
          o.type = t.wave;
          o.frequency.value = f;
          g.gain.setValueAtTime(0.0001, at);
          g.gain.exponentialRampToValueAtTime(t.wave === "sine" ? 0.35 : 0.18, at + 0.01);
          g.gain.exponentialRampToValueAtTime(0.0001, at + d);
          o.connect(g).connect(ctx.destination);
          o.start(at);
          o.stop(at + d + 0.02);
        }
        at += d;
      }
    }
    if (navigator.vibrate) navigator.vibrate(t.vib);
  } catch {}
}
// Old callers: true = scanned, false = a problem.
export function beep(ok) {
  scanSound(ok ? "ok" : "bad");
}
// Kind of a scan result: the server's answer, or the error.
export function kindOf(data, e) {
  if (e) return e?.response?.status === 404 ? "notfound" : "bad";
  if (data?.already) return "already";
  if (data?.needsItems) return "warn";
  return "ok";
}

// Barcode types found on courier labels and Shopify packing slips.
const NATIVE_FORMATS = ["code_128", "code_39", "code_93", "codabar", "itf", "ean_13", "ean_8", "upc_a", "qr_code", "data_matrix", "pdf417"];

// Camera scanner. Uses the phone's built-in barcode detector when there is one (Chrome on Android:
// fast and good with long courier barcodes), otherwise ZXing (iPhone / other browsers).
export function Camera({ onCodes, onClose, last, busy }) {
  const video = useRef();
  const [err, setErr] = useState("");
  const [engine, setEngine] = useState("");
  const [torch, setTorch] = useState(null); // null = not supported
  const [seen, setSeen] = useState("");
  const trackRef = useRef(null);
  useEffect(() => {
    let stopped = false;
    let stream;
    let zx;
    let timer;
    let last = "";
    let lastAt = 0;
    const emit = (codes) => {
      const list = [...new Set(codes.map((c) => String(c || "").trim()).filter((c) => c.length >= 4))];
      if (!list.length) return;
      // Longest first: the AWB is usually the longest barcode on a label.
      list.sort((a, b) => b.length - a.length);
      const key = list.join("|");
      if (key === last && Date.now() - lastAt < 3000) return; // same label still in view
      last = key;
      lastAt = Date.now();
      setSeen(list[0]);
      onCodes(list);
    };
    (async () => {
      try {
        if (!window.isSecureContext) throw new Error("The camera only works on https:// — open https://ordexago.com");
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: "environment" }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        });
        if (stopped) return stream.getTracks().forEach((t) => t.stop());
        const track = stream.getVideoTracks()[0];
        trackRef.current = track;
        const caps = track.getCapabilities?.() || {};
        const adv = [];
        if (caps.focusMode?.includes("continuous")) adv.push({ focusMode: "continuous" });
        if (adv.length) await track.applyConstraints({ advanced: adv }).catch(() => {});
        if (caps.torch) setTorch(false);
        video.current.srcObject = stream;
        await video.current.play().catch(() => {});

        // Read only the middle of the picture (where the box is), at most 1280 px wide: much faster than the
        // whole full-HD frame, for both readers.
        const canvas = document.createElement("canvas");
        const c2d = canvas.getContext("2d", { willReadFrequently: true });
        const grab = () => {
          const v = video.current;
          if (!v || v.readyState < 2 || !v.videoWidth) return null;
          const sw = Math.round(v.videoWidth * 0.92);
          const sh = Math.round(v.videoHeight * 0.6);
          const sx = Math.round((v.videoWidth - sw) / 2);
          const sy = Math.round((v.videoHeight - sh) / 2);
          const k = Math.min(1, 1280 / sw);
          canvas.width = Math.round(sw * k);
          canvas.height = Math.round(sh * k);
          c2d.drawImage(v, sx, sy, sw, sh, 0, 0, canvas.width, canvas.height);
          return canvas;
        };
        let native = null;
        if ("BarcodeDetector" in window) {
          const supported = await window.BarcodeDetector.getSupportedFormats().catch(() => []);
          const formats = NATIVE_FORMATS.filter((f) => supported.includes(f));
          if (formats.length) native = new window.BarcodeDetector({ formats });
        }
        if (native) {
          setEngine("built-in");
          let n = 0;
          const tick = async () => {
            if (stopped) return;
            try {
              // mostly the middle (fast); every 4th try the whole frame, for a label held off-centre
              const src = ++n % 4 === 0 ? video.current : grab();
              if (src && (src !== video.current || video.current.readyState >= 2)) {
                const found = await native.detect(src);
                if (found.length) emit(found.map((b) => b.rawValue));
              }
            } catch {}
            timer = setTimeout(tick, 50);
          };
          tick();
        } else {
          setEngine("zxing");
          const { BrowserMultiFormatReader } = await import("@zxing/browser");
          const { DecodeHintType, BarcodeFormat } = await import("@zxing/library");
          const formats = [BarcodeFormat.CODE_128, BarcodeFormat.CODE_39, BarcodeFormat.CODE_93, BarcodeFormat.ITF, BarcodeFormat.CODABAR, BarcodeFormat.EAN_13, BarcodeFormat.QR_CODE, BarcodeFormat.DATA_MATRIX];
          const quick = new Map([[DecodeHintType.POSSIBLE_FORMATS, formats]]);
          const hard = new Map([[DecodeHintType.POSSIBLE_FORMATS, formats], [DecodeHintType.TRY_HARDER, true]]);
          const fast = new BrowserMultiFormatReader(quick);
          const careful = new BrowserMultiFormatReader(hard);
          let n = 0;
          const tick = () => {
            if (stopped) return;
            const c = grab();
            if (c) {
              try {
                // quick tries most of the time, a careful one every 3rd
                const r = (++n % 3 === 0 ? careful : fast).decodeFromCanvas(c);
                if (r) emit([r.getText()]);
              } catch {}
            }
            timer = setTimeout(tick, 70);
          };
          tick();
        }
      } catch (e) {
        const m = e?.name || e?.message || String(e);
        setErr(/Permission|NotAllowed/i.test(m) ? "Camera permission was refused. Allow camera access for this site in your browser settings, then try again." : /NotFound|Overconstrained/i.test(m) ? "No camera found on this device." : e?.message || `Couldn't start the camera: ${m}`);
      }
    })();
    return () => {
      stopped = true;
      clearTimeout(timer);
      zx?.stop?.();
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);
  // a coloured flash over the picture for each result (green / blue / orange / red)
  const [flash, setFlash] = useState("");
  useEffect(() => {
    if (!last?.at || busy) return;
    setFlash(last.kind);
    const t = setTimeout(() => setFlash(""), 700);
    return () => clearTimeout(t);
  }, [last?.at, busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggleTorch = async () => {
    const on = !torch;
    await trackRef.current?.applyConstraints({ advanced: [{ torch: on }] }).catch(() => {});
    setTorch(on);
  };
  return (
    <div className={`scan-camera${flash ? ` flash-${flash}` : ""}`}>
      {err ? <div className="alert alert-error">{err}</div> : <video ref={video} playsInline muted autoPlay />}
      {!err && <div className="scan-frame" />}
      {(busy || last) && (
        <div className={`scan-banner ${busy ? "busy" : last.kind}`}>
          {busy ? (
            <strong>Checking…</strong>
          ) : (
            <>
              <strong>
                {{ ok: "✓ ", already: "↺ Already scanned · ", warn: "! ", notfound: "✕ Not found · " }[last.kind] || "✕ "}
                {last.message}
              </strong>
              {last.order && (
                <span>
                  {last.order.customer} · {last.order.awb} · {money(last.order.total)}
                </span>
              )}
              {last.pending && !last.sync && <span>Updating Shopify and the books…</span>}
              {last.sync?.state === "done" && last.sync.creditNoteNumber && <span>Credit note {last.sync.creditNoteNumber} made</span>}
              {last.sync?.state === "error" && <span>{last.sync.message} — scan again to retry</span>}
              {last.warning && <span>{last.warning}</span>}
            </>
          )}
        </div>
      )}
      <div className="scan-cam-bar">
        <span className="muted small">{seen ? `Read: ${seen}` : engine ? "Hold the barcode flat, 10–20 cm away, filling the box" : "Starting camera…"}</span>
        {torch !== null && (
          <button className="btn btn-sm" onClick={toggleTorch}>
            {torch ? "Light off" : "Light on"}
          </button>
        )}
        <button className="btn btn-sm" onClick={onClose}>
          Close camera
        </button>
      </div>
    </div>
  );
}

// Scan Returns has two tabs (owner, 25 Dec 2026): "Scan returns" — scan every parcel that comes in (returns close;
// marketplace parcels are recorded) — and "QC" — later, open a parcel, scan it again and check it (Good / Bad →
// Claim / No claim). The same QC as Customer App → Inwarding & QC.
export function ReturnScan() {
  const [mode, setMode] = useState(() => {
    try {
      return localStorage.getItem("returnScanMode") || "scan";
    } catch {
      return "scan";
    }
  });
  const pickMode = (m) => {
    setMode(m);
    try {
      localStorage.setItem("returnScanMode", m);
    } catch {}
  };
  return (
    <>
      <div style={{ display: "flex", gap: 8, marginBottom: 10 }}>
        <button className={`btn${mode === "scan" ? " btn-primary" : ""}`} onClick={() => pickMode("scan")}>
          Scan returns
        </button>
        <button className={`btn${mode === "qc" ? " btn-primary" : ""}`} onClick={() => pickMode("qc")}>
          QC
        </button>
      </div>
      {mode === "qc" ? <QcScan /> : <ScanReturnsTab />}
    </>
  );
}

function QcScan() {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState(null);
  const [msg, setMsg] = useState("");
  const [camera, setCamera] = useState(false);
  const [doneList, setDoneList] = useState([]);
  const input = useRef();
  const focus = () => setTimeout(() => input.current?.focus(), 50);
  useEffect(() => {
    focus();
  }, []);
  const find = async (value) => {
    const c = String(value ?? code).trim();
    if (!c || busy) return;
    setBusy(true);
    setMsg("");
    try {
      const { data } = await api.get("/app-requests/qc-find", { params: { code: c } });
      setCode("");
      setCamera(false);
      if (data.ready) {
        scanSound("ok");
        setFound(data);
      } else {
        scanSound("already");
        setMsg(`${data.number} (${data.orderName}) is ${String(data.stageLabel || data.stage).toLowerCase()} — nothing to check`);
      }
    } catch (e) {
      scanSound(kindOf(null, e));
      setMsg(errMsg(e));
    }
    setBusy(false);
    if (!found) focus();
  };
  return (
    <div className="scan-page">
      <PageHeader title="QC" subtitle="Open a returned parcel, scan it again and check each product: Good (back on its rack) or Bad (Claim / No claim)." />
      {!found && (
        <form
          className="scan-box card"
          onSubmit={(e) => {
            e.preventDefault();
            find();
          }}
        >
          <input ref={input} className="scan-input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Scan the parcel: AWB / order no. / return no." autoComplete="off" autoCapitalize="characters" enterKeyHint="go" />
          <div className="scan-actions">
            <button className="btn btn-primary" disabled={busy || !code.trim()}>
              {busy ? "Finding…" : "Check this parcel"}
            </button>
            <button type="button" className="btn" onClick={() => setCamera(!camera)}>
              {camera ? "Stop camera" : "📷 Scan with camera"}
            </button>
          </div>
          {msg && <p className="small text-amber">{msg}</p>}
        </form>
      )}
      {camera && !found && <Camera onCodes={(list) => find(list[0])} onClose={() => setCamera(false)} last={null} busy={busy} />}
      {found && (
        <QcPanel
          id={found.id}
          onBack={() => (setFound(null), focus())}
          onDone={() => {
            setDoneList((l) => [`${found.number} (${found.orderName}) checked`, ...l].slice(0, 30));
            setFound(null);
            focus();
          }}
        />
      )}
      {doneList.length > 0 && (
        <div className="scan-log">
          <div className="label-sm">This session: {doneList.length} checked</div>
          {doneList.map((x, i) => (
            <div key={i} className="scan-result ok">
              <strong>{x}</strong>
            </div>
          ))}
        </div>
      )}
      <p className="muted small" style={{ marginTop: 16 }}>
        Claims go to Customer App → Claims, with the photos, for the office to send to the courier or marketplace.
      </p>
    </div>
  );
}

function ScanReturnsTab() {
  const [code, setCode] = useState("");
  // Returned parcels that aren't orders in OrdexaGo (Pepperfry, Amazon, Flipkart, Urban Ladder…) are recorded under this.
  const [channel, setChannel] = useState(() => {
    try {
      return localStorage.getItem("returnScanChannel") || "";
    } catch {
      return "";
    }
  });
  // The camera keeps calling the submit it started with, so read the latest choice from a ref.
  const channelRef = useRef(channel);
  channelRef.current = channel;
  const pickChannel = (v) => {
    setChannel(v);
    channelRef.current = v;
    try {
      localStorage.setItem("returnScanChannel", v);
    } catch {}
  };
  const [busy, setBusy] = useState(false);
  const [camera, setCamera] = useState(false);
  const cameraRef = useRef(false);
  cameraRef.current = camera;
  const [log, setLog] = useState([]);
  const input = useRef();
  const focus = () => setTimeout(() => input.current?.focus(), 50);
  useEffect(() => {
    focus();
  }, []);

  const busyRef = useRef(false);
  // Shopify return + credit note finish in the background: check back a few times.
  const follow = (id, at) => {
    let n = 0;
    const check = async () => {
      n += 1;
      try {
        const { data } = await api.get(`/shopify/returns/${id}/sync`);
        if (data.state === "pending" && n < 8) return setTimeout(check, 2500);
        setLog((l) => l.map((x) => (x.at === at ? { ...x, sync: data } : x)));
      } catch {}
    };
    setTimeout(check, 2000);
  };
  const submit = async (value) => {
    const codes = (Array.isArray(value) ? value : [String(value ?? code)]).map((x) => x.trim()).filter(Boolean);
    if (!codes.length || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setCode("");
    const at = new Date();
    const shown = codes[0];
    try {
      const { data } = await api.post("/shopify/returns/scan", { codes, channel: channelRef.current });
      const kind = kindOf(data);
      scanSound(kind);
      setLog((l) => [{ code: data.order?.awb && codes.includes(data.order.awb) ? data.order.awb : shown, kind, ...data, at }, ...l].slice(0, 50));
      if (data.pending && data.order?._id) follow(data.order._id, at);
    } catch (e) {
      const kind = kindOf(null, e);
      scanSound(kind);
      setLog((l) => [{ code: shown, kind, message: errMsg(e), at }, ...l].slice(0, 50));
    }
    busyRef.current = false;
    setBusy(false);
    if (!cameraRef.current) focus();
  };

  const closed = log.filter((x) => x.kind === "ok" && !x.unmatched).length;
  const recorded = log.filter((x) => x.kind === "ok" && x.unmatched).length;
  return (
    <div className="scan-page">
      <PageHeader title="Scan Returns" subtitle="Scan the AWB or order number on each returned parcel (RTO or customer return). Check them later in the QC tab." />
      <form
        className="scan-box card"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <input ref={input} className="scan-input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="Scan or type AWB / order no." autoComplete="off" autoCapitalize="characters" enterKeyHint="go" inputMode="text" />
        <div className="scan-actions">
          <button className="btn btn-primary" disabled={busy || !code.trim()}>
            {busy ? "Checking…" : "Close Return"}
          </button>
          <button type="button" className="btn" onClick={() => setCamera(!camera)}>
            {camera ? "Stop camera" : "📷 Scan with camera"}
          </button>
        </div>
        <label className="small" style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
          Returns not in OrdexaGo came from
          <MarketplaceSelect value={channel} onChange={pickChannel} empty="— ask me (show an error) —" />
        </label>
        <p className="muted small">A barcode scanner works here too — it types the number and presses Enter.</p>
      </form>
      {camera && <Camera onCodes={(list) => submit(list)} onClose={() => setCamera(false)} last={log[0]} busy={busy} />}
      {log.length > 0 && (
        <div className="scan-log">
          <div className="label-sm">
            This session: {closed} closed{recorded ? `, ${recorded} marketplace returns recorded` : ""}
            {log.length - closed - recorded ? `, ${log.length - closed - recorded} not closed` : ""}
          </div>
          {log.map((x, i) => (
            <div key={i} className={`scan-result ${x.kind}`}>
              {x.order?.image ? <img src={x.order.image} alt="" className="ship-thumb" /> : null}
              <div>
                <strong>{x.message}</strong>
                {x.order && (
                  <div className="small">
                    {x.order.customer} · {x.order.courier ? `${x.order.courier} ${x.order.awb}` : x.order.awb} · {money(x.order.total)}
                    <div className="muted">{x.order.items.join(", ")}</div>
                  </div>
                )}
                {x.warning && <div className="small text-amber">{x.warning}</div>}
                {x.needsItems && !x.stockDone && (
                  <StockBackForm
                    entry={x}
                    onDone={(msg, data) => setLog((l) => l.map((y) => (y === x ? { ...y, stockDone: msg, putAway: data?.putAway, putAwayOrg: data?.putAwayOrg } : y)))}
                  />
                )}
                {x.stockDone && <div className="small text-paid">{x.stockDone}</div>}
                {x.putAway?.length > 0 && !x.putDone && (
                  <PutAwayForm
                    plan={x.putAway}
                    org={x.putAwayOrg}
                    ref_={x.order?.name || x.orderId || x.code}
                    onDone={(msg) => setLog((l) => l.map((y) => (y === x ? { ...y, putDone: msg } : y)))}
                  />
                )}
                {x.putDone && <div className="small text-paid">{x.putDone}</div>}
                {x.pending && !x.sync && <div className="muted small">Updating Shopify and the books…</div>}
                {x.sync?.state === "done" && <div className="small text-paid">{x.sync.creditNoteNumber ? `Credit note ${x.sync.creditNoteNumber} made` : "Shopify updated"}{x.sync.message ? ` · ${x.sync.message}` : ""}</div>}
                {x.sync?.state === "error" && <div className="small text-amber">{x.sync.message} — scan again to retry</div>}
                <div className="muted small">
                  Scanned "{x.code}" at {x.at.toLocaleTimeString("en-IN")}
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
      <ScanHistory version={log.length} url="/shopify/returns/scans" title="Returns scanned" file="return-scans" />
      <p className="muted small" style={{ marginTop: 16 }}>
        Closing a return marks the order Returned, closes it in Shopify, and for invoiced orders makes a credit note so the stock comes back. <Link to="/shopify-orders?tab=returned">Returned orders</Link>
      </p>
      <NoStockBack />
    </div>
  );
}

// Which rack each returned item goes back on: the suggested rack (picked from / where it's kept) or another one,
// typed or scanned from the rack's QR label.
function PutAwayForm({ plan, org, ref_, onDone }) {
  const [rows, setRows] = useState(plan.map((p) => ({ ...p, rack: p.suggest || "" })));
  const [busy, setBusy] = useState(false);
  const save = async () => {
    const lines = rows.filter((r) => r.rack.trim()).map((r) => ({ item: r.item, rack: r.rack.trim().toUpperCase(), qty: r.qty }));
    if (!lines.length) return toast("Enter the rack", "error");
    setBusy(true);
    try {
      const { data } = await api.post("/shopify/returns/put-away", { org: org || "", ref: ref_ || "", lines });
      toast(data.message);
      onDone(data.message);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card" style={{ padding: 10, marginTop: 6 }}>
      <div className="label-sm">Put back on rack</div>
      {rows.map((r, i) => (
        <div key={r.item} style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 6 }}>
          {r.image ? <img src={r.image} alt="" className="ship-thumb" /> : null}
          <div style={{ flex: "1 1 160px" }}>
            <b>{r.qty} × {r.sku || r.name}</b>
            <div className="muted small">
              {r.name}
              {r.suggest ? ` · ${r.why} ${r.suggest}` : ""}
              {r.racks.length ? ` · now on ${r.racks.map((x) => `${x.code} (${x.qty})`).join(", ")}` : ""}
            </div>
          </div>
          <input
            style={{ width: 110, fontSize: 18, fontWeight: 700, textTransform: "uppercase" }}
            value={r.rack}
            placeholder="Rack"
            list={`racks-${r.item}`}
            onChange={(e) => setRows(rows.map((y, j) => (j === i ? { ...y, rack: e.target.value } : y)))}
            onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), save())}
          />
          <datalist id={`racks-${r.item}`}>
            {r.racks.map((x) => (
              <option key={x.code} value={x.code} />
            ))}
          </datalist>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
        <button className="btn btn-primary" disabled={busy} onClick={save}>
          {busy ? "Saving…" : "Put Back on Rack"}
        </button>
        <button className="btn" onClick={() => onDone("Left off the racks — put it away later in Items → Inventory")}>
          Later
        </button>
      </div>
    </div>
  );
}

// Returns whose credit note didn't put the stock back (before 16 Dec 2026 only Shopify-synced products came back):
// check, then put the stock back with an inventory adjustment per order (admins).
// A marketplace return OrdexaGo knows nothing about: staff enter the order ID and the product(s) that came back,
// and the stock goes back once (the order's refund in a later daily upload / month-end import won't add it again).
function StockBackForm({ entry, onDone }) {
  const [items, setItems] = useState(null);
  const [orderId, setOrderId] = useState(entry.orderId || "");
  const [rows, setRows] = useState([{ item: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.get("/shopify/returns/stock-items").then((r) => setItems(r.data)).catch((e) => toast(errMsg(e), "error"));
  }, []);
  const options = (items || []).map((i) => ({ value: i._id, label: i.name, sub: i.sku || "", search: `${i.sku} ${i.other}` }));
  const save = async () => {
    const lines = rows.filter((r) => r.item).map((r) => ({ item: r.item, quantity: Number(r.quantity) || 1 }));
    if (!orderId.trim()) return toast("Enter the order ID printed on the parcel's label", "error");
    if (!lines.length) return toast("Choose the product that came back", "error");
    setBusy(true);
    try {
      const { data } = await api.post("/shopify/returns/stock-back", { channel: entry.channel || "other", orderId: orderId.trim(), code: entry.code || "", lines });
      toast(data.message);
      onDone(data.message, data);
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  return (
    <div className="card" style={{ marginTop: 8, padding: 10, borderColor: "var(--amber, #d97706)" }}>
      <div className="small" style={{ fontWeight: 600, marginBottom: 6 }}>{entry.qc ? "Which product came back? — it goes to the quality check (Customer App → Inwarding & QC)" : "Put this return back in stock — OrdexaGo doesn't know its product"}</div>
      <label className="small" style={{ display: "block", marginBottom: 6 }}>
        Order ID (on the label)
        <input value={orderId} onChange={(e) => setOrderId(e.target.value)} placeholder="e.g. 408-1424572-7127528 / OD…" />
      </label>
      {!items ? (
        <div className="muted small">Loading products…</div>
      ) : (
        rows.map((r, i) => (
          <div key={i} style={{ display: "flex", gap: 6, marginBottom: 6, alignItems: "center" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <SearchSelect value={r.item} options={options} onChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, item: v } : x)))} placeholder="Type the product's name or SKU…" />
            </div>
            <input type="number" min="1" value={r.quantity} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, quantity: e.target.value } : x)))} style={{ width: 70 }} aria-label="Quantity" />
          </div>
        ))
      )}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button type="button" className="btn btn-sm" onClick={() => setRows([...rows, { item: "", quantity: 1 }])}>
          + Another product
        </button>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy || !items} onClick={save}>
          {busy ? "Saving…" : entry.qc ? "Send to QC" : "Put back in stock"}
        </button>
      </div>
    </div>
  );
}

function NoStockBack() {
  const { user } = useAuth();
  const admin = user?.superadmin || ["admin", "owner"].includes(user?.role);
  const [list, setList] = useState(null);
  const [pick, setPick] = useState(new Set());
  const [busy, setBusy] = useState(false);
  const [ask, setAsk] = useState(false);
  if (!admin) return null;
  const check = async () => {
    setBusy(true);
    try {
      const r = await api.get("/shopify/returns/no-stock");
      setList(r.data);
      setPick(new Set(r.data.map((x) => x.id)));
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
  };
  const fix = async () => {
    setBusy(true);
    try {
      const r = await api.post("/shopify/returns/no-stock/fix", { ids: [...pick] });
      const ok = r.data.done.filter((x) => !x.error).length;
      const bad = r.data.done.filter((x) => x.error);
      toast(`Fixed ${ok} return${ok === 1 ? "" : "s"}${bad.length ? ` · ${bad.length} failed: ${bad[0].order} ${bad[0].error}` : ""}`, bad.length ? "error" : undefined);
      await check();
    } catch (e) {
      toast(errMsg(e), "error");
    }
    setBusy(false);
    setAsk(false);
  };
  const units = (list || []).filter((x) => pick.has(x.id)).reduce((s, x) => s + x.lines.reduce((a, l) => a + l.quantity, 0), 0);
  return (
    <div className="card" style={{ marginTop: 18 }}>
      <h3 style={{ marginTop: 0 }}>Returns without stock back</h3>
      <p className="muted small">Returned orders whose stock never came back: (a) the credit note was made without stock (before 16 Dec 2026 only products with “push stock to Shopify” on came back) — an inventory adjustment per order puts it back, dated the day the parcel came back, at cost; (b) the order was invoiced only after it came back, so it has no return credit note — its credit note is made now, which reverses the sale and puts the stock back.</p>
      <button className="btn btn-sm" disabled={busy} onClick={check}>{busy && !list ? "Checking…" : "Check"}</button>
      {list && !list.length && <p className="small" style={{ marginTop: 8 }}>None — every return's stock is back.</p>}
      {list && list.length > 0 && (
        <>
          <div className="table-wrap" style={{ maxHeight: 360, overflowY: "auto", marginTop: 10 }}>
            <table className="table">
              <thead><tr><th><input type="checkbox" checked={pick.size === list.length} onChange={(e) => setPick(new Set(e.target.checked ? list.map((x) => x.id) : []))} /></th><th>Order</th><th>Came back</th><th>Credit note</th><th>Products</th></tr></thead>
              <tbody>
                {list.map((x) => (
                  <tr key={x.id}>
                    <td><input type="checkbox" checked={pick.has(x.id)} onChange={(e) => setPick((p) => { const n = new Set(p); e.target.checked ? n.add(x.id) : n.delete(x.id); return n; })} /></td>
                    <td>{x.order}</td>
                    <td>{x.date}</td>
                    <td>{x.kind === "no_credit_note" ? <span className="text-red">none — will be made (invoice {x.invoiceNumber})</span> : x.creditNote}</td>
                    <td className="small">{x.lines.map((l) => `${l.quantity} × ${l.sku || l.name}`).join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button className="btn btn-primary" style={{ marginTop: 10 }} disabled={busy || !pick.size} onClick={() => setAsk(true)}>Put stock back for {pick.size} return{pick.size === 1 ? "" : "s"} ({units} units)</button>
        </>
      )}
      <Confirm open={ask} title={`Put stock back for ${pick.size} returns?`} text={`Adds ${units} units to stock with an inventory adjustment per order (reason “Sales return”, at cost). Take a backup first (Superadmin → Backups).`} confirmLabel="Put stock back" danger={false} onConfirm={fix} onCancel={() => setAsk(false)} />
    </div>
  );
}
