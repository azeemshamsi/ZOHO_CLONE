import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import api, { errMsg } from "../lib/api";
import { money } from "../lib/format";
import { STATES } from "../lib/constants";
import { readB64 } from "../components/PaymentProofs";
import {
  PageHeader,
  Field,
  useDebounced,
  useClickAway,
  toast,
} from "../components/ui";

// Store → Orders → New order: an order taken on the phone / WhatsApp / Instagram, created in Shopify (as a draft
// order, then completed), so it gets a Shopify order number, takes stock and comes back into Store → Orders.

const EMPTY_ADDR = {
  name: "",
  company: "",
  address1: "",
  address2: "",
  city: "",
  state: "",
  zip: "",
  phone: "",
};
const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const waNumber = (p) => {
  const d = String(p || "").replace(/\D/g, "");
  return d.length === 10 ? `91${d}` : d.replace(/^0+/, "");
};

// Live search against Shopify; shows results under the box and calls onPick.
function LiveSearch({
  path,
  placeholder,
  render,
  onPick,
  minLength = 0,
  autoFocus,
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [rows, setRows] = useState([]);
  const [busy, setBusy] = useState(false);
  const dq = useDebounced(q, 300);
  const ref = useClickAway(open, () => setOpen(false));
  useEffect(() => {
    if (!open || dq.trim().length < minLength) {
      setRows([]);
      return undefined;
    }
    let live = true;
    setBusy(true);
    api
      .get(path, { params: { q: dq } })
      .then((r) => live && setRows(r.data))
      .catch((e) => live && (toast(errMsg(e), "error"), setRows([])))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [dq, open]);
  return (
    <div ref={ref} style={{ position: "relative" }}>
      <input
        value={q}
        autoFocus={autoFocus}
        placeholder={placeholder}
        onFocus={() => setOpen(true)}
        onChange={(e) => (setQ(e.target.value), setOpen(true))}
      />
      {open &&
        (busy ||
          rows.length > 0 ||
          dq.trim().length >= Math.max(1, minLength)) && (
          <div
            className="dropdown"
            style={{
              left: 0,
              right: 0,
              top: "calc(100% + 4px)",
              maxHeight: 340,
              overflowY: "auto",
            }}
          >
            {busy && !rows.length && (
              <div className="muted small pad">Searching Shopify…</div>
            )}
            {!busy && !rows.length && (
              <div className="muted small pad">Nothing found</div>
            )}
            {rows.map((r, i) => (
              <button
                type="button"
                key={i}
                onClick={() => {
                  onPick(r);
                  setQ("");
                  setOpen(false);
                }}
              >
                {render(r)}
              </button>
            ))}
          </div>
        )}
    </div>
  );
}

export default function NewStoreOrder() {
  const nav = useNavigate();
  // Opened from Abandoned Checkouts: the cart's customer, address and items filled in (all editable).
  const navState = useLocation().state;
  // Opened from an Inbox chat (M9): the customer's name, phone and email filled in; tagged "Inbox chat".
  const fromChat = navState?.fromChat || null;
  const ck = navState?.checkout || fromChat || null;
  const ckLines = (ck?.items || []).filter((l) => l.variantId);
  const ckMissing = (ck?.items || []).length - ckLines.length;
  const [customerId, setCustomerId] = useState(ck?.customerId || null);
  const [customer, setCustomer] = useState(
    ck
      ? {
          name: ck.customer || "",
          email: ck.email || "",
          phone: ck.phone || "",
        }
      : { name: "", email: "", phone: "" },
  );
  const [addr, setAddr] = useState(
    ck
      ? {
          ...EMPTY_ADDR,
          ...ck.address,
          name: ck.address?.name || ck.customer || "",
          phone: ck.address?.phone || ck.phone || "",
        }
      : EMPTY_ADDR,
  );
  const [lines, setLines] = useState(() =>
    ckLines.map((l) => ({
      variantId: l.variantId,
      title: l.title,
      variant: l.variant,
      sku: l.sku,
      image: l.image,
      stock: l.stock,
      quantity: l.quantity,
      price: l.cartPrice || l.price,
      basePrice: l.listPrice || l.price,
    })),
  );
  const [shipping, setShipping] = useState({ title: "Shipping", amount: 0 });
  const [discount, setDiscount] = useState({
    type: "amount",
    value: 0,
    reason: "",
  });
  const [payment, setPayment] = useState("cod");
  // another channel's order (kept in OrdexaGo only, under that channel's order number)
  const [chan, setChan] = useState({ channel: "shopify", pick: "Pepperfry", custom: "", number: "", date: "" });
  // A company without its own (or a shared) Shopify store enters orders here only, from its own items.
  const [noStore, setNoStore] = useState(false);
  useEffect(() => {
    api
      .get("/shopify/store")
      .then((r) => {
        if (!r.data?.connected) {
          setNoStore(true);
          setChan((c) => (c.channel === "shopify" ? { ...c, channel: "custom", custom: c.custom || "WhatsApp" } : c));
        }
      })
      .catch(() => {});
  }, []);
  const other = chan.channel !== "shopify";
  const marketplace = chan.channel === "custom" ? chan.custom.trim() : chan.channel;
  const [note, setNote] = useState("");
  const [proofs, setProofs] = useState([]);
  const [proofRef, setProofRef] = useState("");
  const [advance, setAdvance] = useState("");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(null);

  const setA = (k) => (e) => setAddr({ ...addr, [k]: e.target.value });
  // Bill-to different from ship-to (e.g. a company paying for delivery at home)
  const [billDiff, setBillDiff] = useState(false);
  const [bill, setBill] = useState(EMPTY_ADDR);
  const setB = (k) => (e) => setBill({ ...bill, [k]: e.target.value });
  const setC = (k) => (e) => setCustomer({ ...customer, [k]: e.target.value });
  const pickCustomer = (c) => {
    setCustomerId(c.id);
    setCustomer({ name: c.name, email: c.email, phone: c.phone });
    setAddr({
      ...EMPTY_ADDR,
      ...c.address,
      name: c.address.name || c.name,
      phone: c.address.phone || c.phone,
    });
  };
  const addProduct = (p) => {
    const at = lines.findIndex((l) => l.variantId === p.variantId);
    if (at >= 0)
      setLines(
        lines.map((l, i) =>
          i === at ? { ...l, quantity: l.quantity + 1 } : l,
        ),
      );
    else setLines([...lines, { ...p, quantity: 1, basePrice: p.price }]);
  };
  const setLine = (i, k, v) =>
    setLines(lines.map((l, j) => (j === i ? { ...l, [k]: v } : l)));

  const sub = r2(
    lines.reduce(
      (t, l) => t + (Number(l.price) || 0) * (Number(l.quantity) || 0),
      0,
    ),
  );
  const disc =
    discount.type === "percent"
      ? r2((sub * (Number(discount.value) || 0)) / 100)
      : r2(Number(discount.value) || 0);
  const total = r2(sub - disc + (Number(shipping.amount) || 0));

  const submit = async (e) => {
    e.preventDefault();
    if (!lines.length) return toast("Add at least one product", "error");
    if (other && !marketplace) return toast("Enter the channel's name", "error");
    if (other && !chan.number.trim()) return toast(`Enter the ${marketplace} order number`, "error");
    if (!customer.phone && !addr.phone)
      return toast("Enter the customer's phone number", "error");
    if (payment === "advance" && !(Number(advance) > 0))
      return toast("Enter the advance amount received", "error");
    if (payment === "advance" && Number(advance) >= total)
      return toast(
        "The advance is the full amount — choose Already paid instead",
        "error",
      );
    const big = proofs.find((f) => f.size > 10 * 1024 * 1024);
    if (big) return toast(`${big.name} is over 10 MB`, "error");
    setBusy(true);
    try {
      const withProofs = ["paid", "advance"].includes(payment) ? proofs : [];
      const proofData = await Promise.all(
        withProofs.map(async (f) => ({
          name: f.name || "payment.png",
          type: f.type || "",
          data: await readB64(f),
        })),
      );
      const { data } = await api.post("/shopify/new-order", {
        customerId,
        customer: { ...customer, name: customer.name || addr.name },
        address: { ...addr, phone: addr.phone || customer.phone },
        ...(billDiff ? { billing: { ...bill, phone: bill.phone || customer.phone } } : {}),
        lines: lines.map((l) => ({
          variantId: l.variantId,
          quantity: Number(l.quantity),
          price: Number(l.price),
          basePrice: l.basePrice,
        })),
        shipping: {
          title: shipping.title,
          amount: Number(shipping.amount) || 0,
        },
        discount: { ...discount, value: Number(discount.value) || 0 },
        payment,
        advance: payment === "advance" ? Number(advance) : undefined,
        proofs: proofData,
        proofReference: proofRef.trim(),
        note,
        checkoutId: fromChat ? "" : ck?.id || "",
        tags: fromChat ? ["Inbox chat"] : ck ? ["Recovered checkout"] : [],
        ...(other ? { channel: "other", marketplace, orderNumber: chan.number.trim(), orderDate: chan.date || undefined } : {}),
      });
      if (data.order && other) {
        toast(`${data.order.marketplace} order ${data.order.name} saved in OrdexaGo`);
        for (const p of data.proofs || []) if (p.error) toast(`${p.name}: ${p.error}`, "error");
        nav(`/shopify-orders?tab=new&q=${encodeURIComponent(data.order.name)}`);
      } else if (data.order) {
        toast(`Order ${data.order.name} created in Shopify`);
        if (data.warning) toast(data.warning, "error");
        if (data.proofError) toast(data.proofError, "error");
        for (const p of data.proofs || [])
          if (p.error) toast(`${p.name}: ${p.error}`, "error");
        nav(
          data.order.id
            ? `/shopify-orders?tab=new&q=${encodeURIComponent(data.order.name)}`
            : "/shopify-orders?tab=new",
        );
      } else setDone(data.draft);
    } catch (err) {
      toast(errMsg(err), "error");
    }
    setBusy(false);
  };

  if (done) {
    const phone = addr.phone || customer.phone;
    const text = `Hi ${(customer.name || addr.name).split(" ")[0]}, here is the link to pay for your order of ${money(done.total)}: ${done.url}`;
    return (
      <>
        <PageHeader title="Payment link ready" />
        <div className="card" style={{ maxWidth: 640 }}>
          <p>
            Draft <strong>{done.name}</strong> is in Shopify for{" "}
            {money(done.total)}. Send the customer this link; the order is
            created as soon as they pay, and comes into Store → Orders with the
            next sync.
          </p>
          <input readOnly value={done.url} onFocus={(e) => e.target.select()} />
          <div
            style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 12 }}
          >
            {phone && (
              <a
                className="btn btn-primary"
                href={`https://wa.me/${waNumber(phone)}?text=${encodeURIComponent(text)}`}
                target="_blank"
                rel="noreferrer"
              >
                Send on WhatsApp
              </a>
            )}
            {customer.email && (
              <a
                className="btn"
                href={`mailto:${customer.email}?subject=${encodeURIComponent("Your order")}&body=${encodeURIComponent(text)}`}
              >
                Email
              </a>
            )}
            <button
              className="btn"
              onClick={() =>
                navigator.clipboard
                  ?.writeText(done.url)
                  .then(() => toast("Link copied"))
              }
            >
              Copy link
            </button>
            <button
              className="btn btn-ghost"
              onClick={() => nav("/shopify-orders")}
            >
              Back to orders
            </button>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <PageHeader
        title="New order"
        subtitle={other ? `A ${marketplace || "channel"} order: saved in OrdexaGo only, under its own order number — not created in Shopify` : "Created in Shopify with the next Shopify order number, then shown in Store → Orders"}
      />
      {fromChat && <p className="alert alert-info">Filled in from the Inbox chat with {fromChat.customer || "the customer"}. Add the products and address, then create the order.</p>}
      {ck && !fromChat && (
        <div className="alert" style={{ marginBottom: 12 }}>
          Filled in from abandoned checkout #{ck.id} ({ck.customer || "no name"}
          ). Check the details, change anything, choose the payment and create
          the order.
          {ckMissing > 0 && (
            <div className="text-red small">
              {ckMissing} item(s) from the cart are no longer in Shopify and
              were left out.
            </div>
          )}
        </div>
      )}
      <form className="form" onSubmit={submit}>
        <div className="card" style={{ marginBottom: 16 }}>
          <h4 className="section-title" style={{ marginTop: 0 }}>
            Channel
          </h4>
          <div className="row-2">
            <label>
              Order from
              <select value={chan.channel} onChange={(e) => (setChan({ ...chan, channel: e.target.value }), e.target.value !== "shopify" && payment === "link" && setPayment("cod"))}>
                {!noStore && <option value="shopify">Shopify (new Shopify order)</option>}
                <option value="Pepperfry">Pepperfry</option>
                <option value="Urban Ladder">Urban Ladder</option>
                <option value="Flipkart">Flipkart</option>
                <option value="Amazon">Amazon</option>
                <option value="custom">Other / custom…</option>
              </select>
            </label>
            {chan.channel === "custom" && (
              <label>
                Channel name
                <input value={chan.custom} placeholder="e.g. Meesho, Instagram, Dealer" maxLength={40} onChange={(e) => setChan({ ...chan, custom: e.target.value })} />
              </label>
            )}
          </div>
          {other && (
            <div className="row-2">
              <label>
                {marketplace || "Channel"} order number *
                <input value={chan.number} maxLength={60} onChange={(e) => setChan({ ...chan, number: e.target.value })} required />
              </label>
              <label>
                Order date
                <input type="date" value={chan.date} onChange={(e) => setChan({ ...chan, date: e.target.value })} />
              </label>
            </div>
          )}
          {other && <p className="small muted" style={{ margin: "4px 0 0" }}>Not created in Shopify and never synced to it. Invoice, courier booking, label, AWB scan and returns work as for any order; find it later by its order number or with the channel filter in Store → Orders.</p>}
        </div>
        <div className="card" style={{ marginBottom: 16 }}>
          <h4 className="section-title" style={{ marginTop: 0 }}>
            Products
          </h4>
          <LiveSearch
            path="/shopify/new-order/products"
            placeholder={noStore ? "Search your items by name or SKU…" : "Search Shopify products by name or SKU…"}
            render={(p) => (
              <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
                {p.image ? (
                  <img
                    src={p.image}
                    alt=""
                    width={34}
                    height={34}
                    style={{ objectFit: "cover", borderRadius: 4 }}
                  />
                ) : (
                  <span style={{ width: 34 }} />
                )}
                <span style={{ flex: 1 }}>
                  {p.title}
                  {p.variant ? ` — ${p.variant}` : ""}
                  <div className="muted small">
                    {p.sku || "no SKU"} · {money(p.price)}
                    {p.stock != null ? ` · ${p.stock} in stock` : ""}
                  </div>
                </span>
              </span>
            )}
            onPick={addProduct}
          />
          {lines.length > 0 && (
            <table className="table" style={{ marginTop: 12 }}>
              <thead>
                <tr>
                  <th>Product</th>
                  <th className="num" style={{ width: 90 }}>
                    Qty
                  </th>
                  <th className="num" style={{ width: 120 }}>
                    Price
                  </th>
                  <th className="num">Amount</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={l.variantId}>
                    <td data-label="Product">
                      {l.title}
                      {l.variant ? ` — ${l.variant}` : ""}
                      <div className="muted small">
                        {l.sku}
                        {l.stock != null && l.stock < l.quantity ? (
                          <span className="text-red">
                            {" "}
                            · only {l.stock} in stock
                          </span>
                        ) : (
                          ""
                        )}
                        {Number(l.price) !== Number(l.basePrice)
                          ? ` · list price ${money(l.basePrice)}`
                          : ""}
                      </div>
                    </td>
                    <td data-label="Qty" className="num">
                      <input
                        type="number"
                        min="1"
                        value={l.quantity}
                        onChange={(e) => setLine(i, "quantity", e.target.value)}
                        style={{ width: 70 }}
                      />
                    </td>
                    <td data-label="Price" className="num">
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        value={l.price}
                        onChange={(e) => setLine(i, "price", e.target.value)}
                        style={{ width: 100 }}
                      />
                    </td>
                    <td data-label="Amount" className="num">
                      {money(
                        (Number(l.price) || 0) * (Number(l.quantity) || 0),
                      )}
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-sm btn-ghost"
                        onClick={() =>
                          setLines(lines.filter((_, j) => j !== i))
                        }
                      >
                        Remove
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card" style={{ marginBottom: 16 }}>
          <h4 className="section-title" style={{ marginTop: 0 }}>
            Customer
            {customerId && (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => (
                  setCustomerId(null),
                  setCustomer({ name: "", email: "", phone: "" }),
                  setAddr(EMPTY_ADDR)
                )}
              >
                Clear
              </button>
            )}
          </h4>
          {!customerId && (
            <div style={{ marginBottom: 12 }}>
              <LiveSearch
                path="/shopify/new-order/customers"
                minLength={2}
                placeholder="Existing customer? Search by name, phone or email…"
                render={(c) => (
                  <span>
                    <strong>{c.name || "—"}</strong>{" "}
                    {c.orders > 0 && (
                      <span className="muted small">· {c.orders} orders</span>
                    )}
                    <div className="muted small">
                      {[c.phone, c.email, c.address.city]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                  </span>
                )}
                onPick={pickCustomer}
              />
              <div className="muted small" style={{ marginTop: 4 }}>
                Or type a new customer below — Shopify adds them as a customer.
              </div>
            </div>
          )}
          <div className="form-grid">
            <div className="row-2">
              <Field label="Phone" required>
                <input
                  value={customer.phone}
                  onChange={setC("phone")}
                  inputMode="tel"
                  placeholder="10-digit mobile"
                />
              </Field>
              <Field
                label="Email"
                hint="Shopify sends the order confirmation here"
              >
                <input
                  type="email"
                  value={customer.email}
                  onChange={setC("email")}
                />
              </Field>
            </div>
          </div>
          <h4 className="section-title">Delivery address</h4>
          <div className="form-grid">
            <div className="row-2">
              <Field label="Name" required>
                <input value={addr.name} onChange={setA("name")} required />
              </Field>
              <Field
                label="Phone at the address"
                hint="Leave blank to use the customer's phone"
              >
                <input
                  value={addr.phone}
                  onChange={setA("phone")}
                  inputMode="tel"
                />
              </Field>
            </div>
            <Field label="Address line 1" required>
              <input
                value={addr.address1}
                onChange={setA("address1")}
                required
              />
            </Field>
            <Field label="Address line 2 / landmark">
              <input value={addr.address2} onChange={setA("address2")} />
            </Field>
            <div className="row-2">
              <Field label="City" required>
                <input value={addr.city} onChange={setA("city")} required />
              </Field>
              <Field label="Pincode" required>
                <input
                  value={addr.zip}
                  onChange={setA("zip")}
                  inputMode="numeric"
                  pattern="\d{6}"
                  maxLength={6}
                  required
                />
              </Field>
            </div>
            <div className="row-2">
              <Field label="State" required>
                <select value={addr.state} onChange={setA("state")} required>
                  <option value="">Choose…</option>
                  {STATES.filter(([c]) => c !== "97").map(([c, n]) => (
                    <option key={c} value={c}>
                      {n}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Company (optional)">
                <input value={addr.company} onChange={setA("company")} />
              </Field>
            </div>
          </div>
          <label className="check" style={{ marginTop: 12 }}>
            <input type="checkbox" checked={billDiff} onChange={(e) => setBillDiff(e.target.checked)} /> Billing address is different (bill to someone else)
          </label>
          {billDiff && (
            <>
              <h4 className="section-title">Billing address (bill to)</h4>
              <div className="form-grid">
                <div className="row-2">
                  <Field label="Name" required>
                    <input value={bill.name} onChange={setB("name")} required />
                  </Field>
                  <Field label="Company">
                    <input value={bill.company} onChange={setB("company")} />
                  </Field>
                </div>
                <Field label="Address line 1" required>
                  <input value={bill.address1} onChange={setB("address1")} required />
                </Field>
                <Field label="Address line 2 / landmark">
                  <input value={bill.address2} onChange={setB("address2")} />
                </Field>
                <div className="row-2">
                  <Field label="City" required>
                    <input value={bill.city} onChange={setB("city")} required />
                  </Field>
                  <Field label="Pincode" required>
                    <input value={bill.zip} onChange={setB("zip")} inputMode="numeric" pattern="\d{6}" maxLength={6} required />
                  </Field>
                </div>
                <div className="row-2">
                  <Field label="State" required>
                    <select value={bill.state} onChange={setB("state")} required>
                      <option value="">Choose…</option>
                      {STATES.filter(([c]) => c !== "97").map(([c, n]) => (
                        <option key={c} value={c}>{n}</option>
                      ))}
                    </select>
                  </Field>
                  <Field label="Phone" hint="Leave blank to use the customer's phone">
                    <input value={bill.phone} onChange={setB("phone")} inputMode="tel" />
                  </Field>
                </div>
              </div>
            </>
          )}
        </div>

        <div className="card" style={{ marginBottom: 16 }}>
          <h4 className="section-title" style={{ marginTop: 0 }}>
            Payment
          </h4>
          <div className="form-grid">
            <label className="check">
              <input
                type="radio"
                name="pay"
                checked={payment === "cod"}
                onChange={() => setPayment("cod")}
              />{" "}
              Cash on delivery — order created now, payment pending
            </label>
            <label className="check">
              <input
                type="radio"
                name="pay"
                checked={payment === "paid"}
                onChange={() => setPayment("paid")}
              />{" "}
              Already paid (UPI / bank transfer) — order created now and marked
              paid
            </label>
            <label className="check">
              <input
                type="radio"
                name="pay"
                checked={payment === "advance"}
                onChange={() => setPayment("advance")}
              />{" "}
              Advance paid, rest on delivery — the advance is recorded, the
              balance is COD
            </label>
            {payment === "advance" && (
              <div className="row-2">
                <Field label="Advance received (₹)" required>
                  <input
                    type="number"
                    min="1"
                    step="0.01"
                    value={advance}
                    onChange={(e) => setAdvance(e.target.value)}
                  />
                </Field>
                <Field label="Balance to collect on delivery">
                  <input
                    readOnly
                    value={money(Math.max(0, total - (Number(advance) || 0)))}
                  />
                </Field>
              </div>
            )}
            {["paid", "advance"].includes(payment) && (
              <div
                className="card pad"
                style={{ display: "grid", gap: 6 }}
                onPaste={(e) =>
                  e.clipboardData?.files?.length &&
                  setProofs([...proofs, ...e.clipboardData.files])
                }
              >
                <div className="small">
                  Payment screenshot (optional) — saved with the order and added
                  to the Shopify order. You can also paste a screenshot here.
                </div>
                <div
                  style={{
                    display: "flex",
                    gap: 6,
                    flexWrap: "wrap",
                    alignItems: "center",
                  }}
                >
                  <input
                    placeholder="UTR / reference"
                    value={proofRef}
                    onChange={(e) => setProofRef(e.target.value)}
                    style={{ maxWidth: 220 }}
                  />
                  <label className="btn btn-sm">
                    + Add screenshot
                    <input
                      type="file"
                      hidden
                      multiple
                      accept="image/*,application/pdf"
                      onChange={(e) => (
                        setProofs([...proofs, ...e.target.files]),
                        (e.target.value = "")
                      )}
                    />
                  </label>
                </div>
                {proofs.map((f, i) => (
                  <div key={i} className="small">
                    {f.name} ·{" "}
                    <button
                      type="button"
                      className="link-btn"
                      onClick={() =>
                        setProofs(proofs.filter((_, j) => j !== i))
                      }
                    >
                      remove
                    </button>
                  </div>
                ))}
              </div>
            )}
            <label className="check" style={other ? { display: "none" } : undefined}>
              <input
                type="radio"
                name="pay"
                checked={payment === "link"}
                onChange={() => setPayment("link")}
              />{" "}
              Send a payment link — the order is created when the customer pays
              online
            </label>
            <div className="row-2">
              <Field label="Shipping charge">
                <input
                  type="number"
                  min="0"
                  step="0.01"
                  value={shipping.amount}
                  onChange={(e) =>
                    setShipping({ ...shipping, amount: e.target.value })
                  }
                />
              </Field>
              <Field label="Discount">
                <div style={{ display: "flex", gap: 6 }}>
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    value={discount.value}
                    onChange={(e) =>
                      setDiscount({ ...discount, value: e.target.value })
                    }
                  />
                  <select
                    value={discount.type}
                    onChange={(e) =>
                      setDiscount({ ...discount, type: e.target.value })
                    }
                    style={{ width: 80 }}
                  >
                    <option value="amount">₹</option>
                    <option value="percent">%</option>
                  </select>
                </div>
              </Field>
            </div>
            <Field label="Note (shows on the Shopify order)">
              <textarea
                rows={2}
                value={note}
                onChange={(e) => setNote(e.target.value)}
              />
            </Field>
          </div>
          <div style={{ marginTop: 12, textAlign: "right" }}>
            <div className="muted small">
              Items {money(sub)}
              {disc ? ` − discount ${money(disc)}` : ""}
              {Number(shipping.amount)
                ? ` + shipping ${money(shipping.amount)}`
                : ""}
            </div>
            <div style={{ fontSize: 20, fontWeight: 600 }}>{money(total)}</div>
            <div className="muted small">
              Taxes are worked out by Shopify as on your store (prices including
              GST stay as they are).
            </div>
          </div>
        </div>

        <div className="form-actions">
          <button className="btn btn-primary" disabled={busy || !lines.length}>
            {busy
              ? "Creating in Shopify…"
              : payment === "link"
                ? "Create & get payment link"
                : "Create order"}
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => nav("/shopify-orders")}
          >
            Cancel
          </button>
        </div>
      </form>
    </>
  );
}
