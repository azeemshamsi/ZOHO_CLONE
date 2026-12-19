// M8 — Marketing → Tracking page: the look and extras of the buyer's tracking page (ordexago.com/t/…) — logo, colour,
// offer banner, products to show, a video, the Google review link and the delivery rating — plus its views and ratings.
import { useEffect, useState } from "react";
import api, { errMsg } from "../lib/api";
import { PageHeader, Spinner, Field, toast } from "../components/ui";
import { useAuth } from "../lib/auth";
import { can } from "../components/Layout";

const when = (d) => (d ? new Date(d).toLocaleString("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : "—");
const EMPTY = { logoUrl: "", accent: "#1f6feb", banner: { text: "", image: "", url: "" }, products: [], productsTitle: "", videoUrl: "", videoTitle: "", reviewUrl: "", rating: true };

export default function TrackingPage() {
  const { user } = useAuth();
  const writable = can(user, "marketing", "full");
  const [d, setD] = useState(null);
  const [s, setS] = useState(EMPTY);
  const [busy, setBusy] = useState(false);
  const load = () =>
    api
      .get("/marketing/track-page")
      .then((r) => {
        setD(r.data);
        const x = r.data.settings || {};
        setS({ ...EMPTY, ...x, banner: { ...EMPTY.banner, ...(x.banner || {}) }, products: x.products || [], rating: x.rating !== false });
      })
      .catch((e) => toast(errMsg(e), "error"));
  useEffect(() => {
    load();
  }, []);
  if (!d) return <Spinner />;
  const set = (k, v) => setS({ ...s, [k]: v });
  const setB = (k, v) => setS({ ...s, banner: { ...s.banner, [k]: v } });
  const setP = (i, k, v) => setS({ ...s, products: s.products.map((p, j) => (j === i ? { ...p, [k]: v } : p)) });
  const save = async () => {
    setBusy(true);
    try {
      const body = { ...s, products: s.products.filter((p) => p.title && p.url).map((p) => ({ title: p.title, url: p.url, image: p.image || "", price: p.price === "" || p.price == null ? null : Number(p.price) })) };
      await api.put("/marketing/track-page", body);
      toast("Saved");
      load();
    } catch (e) {
      toast(errMsg(e), "error");
    } finally {
      setBusy(false);
    }
  };
  const st = d.stats || {};
  return (
    <div className="page">
      <PageHeader title="Tracking page" subtitle="What buyers see when they open the tracking link in their WhatsApp or email updates.">
        {d.sample && (
          <a className="btn" href={d.sample.link} target="_blank" rel="noreferrer">
            Open a sample ({d.sample.order})
          </a>
        )}
        {writable && (
          <button className="btn btn-primary" disabled={busy} onClick={save}>
            Save
          </button>
        )}
      </PageHeader>

      <div className="card" style={{ padding: 16, marginBottom: 16, display: "flex", gap: 32, flexWrap: "wrap" }}>
        <div><div className="muted">Pages opened ({st.days} days)</div><b style={{ fontSize: 20 }}>{st.pagesOpened || 0}</b></div>
        <div><div className="muted">Total views</div><b style={{ fontSize: 20 }}>{st.views || 0}</b></div>
        <div><div className="muted">Delivery ratings</div><b style={{ fontSize: 20 }}>{st.ratings || 0}</b></div>
        <div><div className="muted">Average</div><b style={{ fontSize: 20 }}>{st.average != null ? `${st.average} ★` : "—"}</b></div>
        <div className="muted" style={{ alignSelf: "end" }}>{[5, 4, 3, 2, 1].map((n) => `${n}★ ${st.dist?.[n - 1] || 0}`).join(" · ")}</div>
      </div>

      <fieldset disabled={!writable} style={{ border: 0, padding: 0, margin: 0 }}>
        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Look</h3>
          <div className="grid-2">
            <Field label="Logo image link" hint="https link to a PNG/JPG. Without it the store name shows."><input value={s.logoUrl} onChange={(e) => set("logoUrl", e.target.value)} placeholder="https://cdn.shopify.com/…/logo.png" /></Field>
            <Field label="Button colour"><input type="color" value={s.accent || "#1f6feb"} onChange={(e) => set("accent", e.target.value)} /></Field>
          </div>
        </div>

        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Offer banner</h3>
          <div className="grid-2">
            <Field label="Text" hint="Shown if there's no image."><input value={s.banner.text} onChange={(e) => setB("text", e.target.value)} placeholder="10% off your next order — code THANKYOU10" /></Field>
            <Field label="Image link (optional)"><input value={s.banner.image} onChange={(e) => setB("image", e.target.value)} placeholder="https://…/banner.jpg" /></Field>
            <Field label="Opens (optional)"><input value={s.banner.url} onChange={(e) => setB("url", e.target.value)} placeholder="https://woodentwist.com/collections/sale" /></Field>
          </div>
        </div>

        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Products to show (up to 4)</h3>
          <Field label="Heading"><input value={s.productsTitle} onChange={(e) => set("productsTitle", e.target.value)} placeholder="You may also like" /></Field>
          {s.products.map((p, i) => (
            <div key={i} style={{ display: "grid", gridTemplateColumns: "2fr 3fr 3fr 1fr auto", gap: 8, marginBottom: 8 }}>
              <input value={p.title} onChange={(e) => setP(i, "title", e.target.value)} placeholder="Name" />
              <input value={p.url} onChange={(e) => setP(i, "url", e.target.value)} placeholder="Product link" />
              <input value={p.image || ""} onChange={(e) => setP(i, "image", e.target.value)} placeholder="Image link" />
              <input type="number" min="0" value={p.price ?? ""} onChange={(e) => setP(i, "price", e.target.value)} placeholder="₹" />
              <button type="button" className="btn btn-sm" onClick={() => set("products", s.products.filter((_, j) => j !== i))}>Remove</button>
            </div>
          ))}
          {s.products.length < 4 && (
            <button type="button" className="btn btn-sm" onClick={() => set("products", [...s.products, { title: "", url: "", image: "", price: "" }])}>
              Add Product
            </button>
          )}
        </div>

        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>Video</h3>
          <div className="grid-2">
            <Field label="YouTube link"><input value={s.videoUrl} onChange={(e) => set("videoUrl", e.target.value)} placeholder="https://youtu.be/…" /></Field>
            <Field label="Heading"><input value={s.videoTitle} onChange={(e) => set("videoTitle", e.target.value)} placeholder="How our products are made" /></Field>
          </div>
        </div>

        <div className="card" style={{ padding: 16, marginBottom: 16 }}>
          <h3 style={{ marginTop: 0 }}>After delivery</h3>
          <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 12 }}>
            <input type="checkbox" checked={s.rating} onChange={(e) => set("rating", e.target.checked)} /> Ask buyers to rate the delivery (1–5 stars and a comment, once per order)
          </label>
          <Field label="Google review link" hint="One link, shown to every buyer after delivery, whatever their rating. Google doesn't allow asking only happy buyers or giving rewards for reviews.">
            <input value={s.reviewUrl} onChange={(e) => set("reviewUrl", e.target.value)} placeholder="https://g.page/r/…/review" />
          </Field>
        </div>
      </fieldset>

      <div className="card" style={{ padding: 16 }}>
        <h3 style={{ marginTop: 0 }}>Latest delivery ratings</h3>
        {!d.ratings?.length ? (
          <p className="muted">No ratings yet. They appear here once delivered buyers rate on the tracking page.</p>
        ) : (
          <table className="table">
            <thead>
              <tr><th>When</th><th>Order</th><th>Buyer</th><th>Stars</th><th>Comment</th></tr>
            </thead>
            <tbody>
              {d.ratings.map((r) => (
                <tr key={r.id}>
                  <td>{when(r.at)}</td>
                  <td>{r.order}</td>
                  <td>{r.name}</td>
                  <td style={{ color: "#f5a623" }}>{"★".repeat(r.stars)}<span style={{ color: "#d0d7de" }}>{"★".repeat(5 - r.stars)}</span></td>
                  <td>{r.comment || "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
