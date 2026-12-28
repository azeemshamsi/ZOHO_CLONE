/**
 * Courier integrations. Each carrier exposes:
 *   book(acc, s)      → { awb, courierName, labelUrl?, trackingUrl?, refs? }
 *   track(acc, sh)    → { status: picked|in_transit|out_for_delivery|delivered|rto|cancelled|pending, text, events[] }
 *   label(acc, sh)    → { url } | { pdf: Buffer } | null   (null → OrdexaGo prints its own 4x6 label)
 *   cancel(acc, sh)
 * `s` is the shipment built from a Shopify order (see shipmentFrom); `sh` is order.shipment.
 */
const { request, short } = require("./http");
const { STATES } = require("../states");

const stateName = (code) => STATES.find(([c]) => c === code)?.[1] || code || "";
const phone10 = (p) => String(p || "").replace(/\D/g, "").slice(-10);
const ymd = (d) => new Date(d.getTime() + 5.5 * 3600000).toISOString().slice(0, 10);
const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const need = (acc, keys) => {
  const miss = keys.filter((k) => !acc.credentials?.[k]);
  if (miss.length) throw new Error(`${acc.name}: add ${miss.join(", ")} in Shopify Settings → Couriers`);
};
const need2 = (acc, keys) => {
  const miss = keys.filter((k) => !acc.options?.[k]);
  if (miss.length) throw new Error(`${acc.name}: add ${miss.join(", ")} in Shopify Settings → Couriers`);
};
const pickupOk = (acc) => {
  const p = acc.pickup || {};
  if (!p.pincode || !p.address || !p.phone) throw new Error(`${acc.name}: fill in the pickup address, pincode and phone in Shopify Settings → Couriers`);
};

// Map courier status text to OrdexaGo's tracking states.
function normStatus(text) {
  const t = String(text || "").toLowerCase();
  if (/rto|return(ed)? to origin|returned|return delivered|rt[- ]?(in|delivered)/.test(t)) return "rto";
  // "Pickup cancelled" is the pickup, not the AWB: still booked, waiting for a pickup.
  if (/cancel/.test(t) && !/pick ?up|pickup/.test(t)) return "cancelled";
  if (/^delivered|delivered$|\bdelivered\b/.test(t) && !/not delivered|undelivered/.test(t)) return "delivered";
  if (/out for delivery|ofd/.test(t)) return "out_for_delivery";
  // Booked but not yet with the courier — checked before the "picked / transit" words ("Not Picked", "Out for pickup").
  if (/not picked|pick ?up (scheduled|generated|pending|rescheduled|exception|error|failed|on hold|cancelled|queued)|out for pick ?up|assigned[ _]for[ _]pick ?up|pick ?up[ _]on[ _]hold|pending pick ?up|ready (to ship|for pick ?up)|awb assigned|label generated|shipment (created|booked)|order (placed|created)|softdata|^manifest(ed)?$|^booked|^new$|^open$|^created$|^not yet picked/.test(t)) return "pending";
  if (/picked|in transit|transit|dispatched|shipped|reached|arrived|connected|bagged|in-transit|manifested at hub|received at|departed|forwarded/.test(t)) return "in_transit";
  // Anything else isn't proof the parcel left: keep it ready to ship until a pickup / transit scan.
  return "pending";
}

// A pickup or transit scan in the history means the courier has the parcel, whatever the latest status says.
const HANDED_OVER = /picked up|pickup done|picked|in transit|in-transit|dispatched|received at|bagged|departed|forwarded|reached|arrived/i;
const handedOver = (events) => (events || []).some((e) => HANDED_OVER.test(String(e.status || "")) && !/not picked|not yet picked|out for pick ?up/i.test(String(e.status || "")));

// The courier account with its pickup address swapped for the customer's (reverse pickups).
const pickupAt = (acc, c) => {
  const pickup = { name: c.name, address: [c.address1, c.address2].filter(Boolean).join(", "), pincode: c.pincode, phone: c.phone, city: c.city, state: c.state };
  return new Proxy(acc, { get: (t, k) => (k === "pickup" ? pickup : k === "_sellerView" ? false : Reflect.get(t, k, t)), set: (t, k, v) => ((t[k] = v), true) });
};

/* ---------------- Shiprocket ---------------- */
const shiprocket = {
  title: "Shiprocket",
  fields: { credentials: ["email", "password"], options: ["pickupLocation", "courierId", "autoPickup"] },
  help: "Shiprocket → Settings → API → Create an API user (a separate email). Pickup location = the nickname of your pickup address in Shiprocket. Courier ID is optional (blank = Shiprocket's recommended courier).",
  base: (acc) => (acc.baseUrl || "https://apiv2.shiprocket.in").replace(/\/$/, ""),
  async token(acc) {
    if (acc.token && acc.tokenExpires > new Date()) return acc.token;
    need(acc, ["email", "password"]);
    const { status, data } = await request(`${this.base(acc)}/v1/external/auth/login`, { method: "POST", json: { email: acc.credentials.email, password: acc.credentials.password } });
    if (!data.token) throw new Error(`Shiprocket login failed (${status}): ${data.message || short(data)}`);
    acc.token = data.token;
    acc.tokenExpires = new Date(Date.now() + 9 * 86400000);
    await acc.save();
    return acc.token;
  },
  async call(acc, path, opts = {}) {
    const tok = await this.token(acc);
    const res = await request(`${this.base(acc)}/v1/external${path}`, { ...opts, headers: { authorization: `Bearer ${tok}` } });
    if (res.status === 401) {
      acc.tokenExpires = new Date(0);
      throw new Error("Shiprocket session expired; try again");
    }
    return res;
  },
  async book(acc, s, manual = {}) {
    need2(acc, ["pickupLocation"]);
    const [first, ...rest] = s.consignee.name.split(" ");
    const { status, data } = await this.call(acc, "/orders/create/adhoc", {
      method: "POST",
      json: {
        order_id: s.reference,
        order_date: `${ymd(s.orderDate)} ${new Date(s.orderDate.getTime() + 5.5 * 3600000).toISOString().slice(11, 16)}`,
        pickup_location: acc.options.pickupLocation,
        billing_customer_name: first || s.consignee.name,
        billing_last_name: rest.join(" "),
        billing_address: s.consignee.address1,
        billing_address_2: s.consignee.address2,
        billing_city: s.consignee.city,
        billing_pincode: s.consignee.pincode,
        billing_state: s.consignee.stateName,
        billing_country: "India",
        billing_email: s.consignee.email,
        billing_phone: s.consignee.phone,
        shipping_is_billing: true,
        order_items: s.items.map((i) => ({ name: i.name, sku: i.sku || i.name.slice(0, 40), units: i.quantity, selling_price: r2(i.price), discount: 0, tax: i.taxRate, hsn: i.hsn })),
        payment_method: s.cod ? "COD" : "Prepaid",
        sub_total: s.value,
        length: s.length,
        breadth: s.breadth,
        height: s.height,
        weight: s.weight,
      },
    });
    if (!data.shipment_id) throw new Error(`Shiprocket didn't create the order (${status}): ${data.message || short(data.errors || data)}`);
    const refs = { orderId: data.order_id, shipmentId: data.shipment_id };
    const a = await this.call(acc, "/courier/assign/awb", { method: "POST", json: { shipment_id: data.shipment_id, ...(manual.courierId || acc.options.courierId ? { courier_id: String(manual.courierId || acc.options.courierId) } : {}) } });
    const awbData = a.data?.response?.data || {};
    if (!awbData.awb_code) throw new Error(`Shiprocket created order ${data.order_id} but couldn't assign an AWB: ${awbData.awb_assign_error || a.data?.message || short(a.data)}`);
    if (acc.options.autoPickup) await this.call(acc, "/courier/generate/pickup", { method: "POST", json: { shipment_id: [data.shipment_id] } }).catch(() => {});
    let labelUrl = "";
    try {
      const l = await this.call(acc, "/courier/generate/label", { method: "POST", json: { shipment_id: [data.shipment_id] } });
      labelUrl = l.data?.label_url || "";
    } catch {}
    return { awb: String(awbData.awb_code), courierName: awbData.courier_name || "Shiprocket", labelUrl, trackingUrl: `https://shiprocket.co/tracking/${awbData.awb_code}`, refs };
  },
  // Reverse pickup (return): picked up from the customer (s.from), delivered to acc.pickup.
  async reverse(acc, s) {
    const c = s.from;
    const to = acc.pickup || {};
    const [first, ...rest] = (c.name || "Customer").split(" ");
    const now = new Date(Date.now() + 330 * 60000);
    const { status, data } = await this.call(acc, "/orders/create/return", {
      method: "POST",
      json: {
        order_id: s.reference,
        order_date: now.toISOString().slice(0, 10),
        pickup_customer_name: first,
        pickup_last_name: rest.join(" "),
        pickup_address: c.address1,
        pickup_address_2: c.address2 || "",
        pickup_city: c.city,
        pickup_state: c.stateName,
        pickup_country: "India",
        pickup_pincode: c.pincode,
        pickup_email: c.email || "",
        pickup_phone: c.phone,
        shipping_customer_name: to.name || s.seller.name,
        shipping_last_name: "",
        shipping_address: to.address,
        shipping_address_2: "",
        shipping_city: to.city || "",
        shipping_state: stateName(to.state),
        shipping_country: "India",
        shipping_pincode: to.pincode,
        shipping_phone: phone10(to.phone),
        order_items: s.items.map((i) => ({ name: i.name, sku: i.sku || i.name.slice(0, 40), units: i.quantity, selling_price: r2(i.price), discount: 0, hsn: i.hsn, qc_enable: false })),
        payment_method: "PREPAID",
        sub_total: s.value,
        length: s.length,
        breadth: s.breadth,
        height: s.height,
        weight: s.weight,
      },
    });
    if (!data.shipment_id) throw new Error(`Shiprocket didn't create the return (${status}): ${data.message || short(data.errors || data)}`);
    const a = await this.call(acc, "/courier/assign/awb", { method: "POST", json: { shipment_id: data.shipment_id, is_return: 1 } });
    const awbData = a.data?.response?.data || {};
    if (!awbData.awb_code) throw new Error(`Shiprocket created return ${data.order_id} but couldn't assign an AWB: ${awbData.awb_assign_error || a.data?.message || short(a.data)}`);
    return { awb: String(awbData.awb_code), courierName: awbData.courier_name || "Shiprocket", trackingUrl: `https://shiprocket.co/tracking/${awbData.awb_code}`, refs: { orderId: data.order_id, shipmentId: data.shipment_id } };
  },
  async track(acc, sh) {
    const { data } = await this.call(acc, `/courier/track/awb/${encodeURIComponent(sh.awb)}`);
    const td = data.tracking_data || {};
    if (td.error) throw new Error(td.error);
    const cur = td.shipment_track?.[0]?.current_status || td.shipment_status || "";
    const events = (td.shipment_track_activities || []).map((e) => ({ at: new Date(e.date), status: e.activity || e["sr-status-label"], location: e.location }));
    return { status: normStatus(cur), text: cur, events };
  },
  async label(acc, sh) {
    if (!sh.refs?.shipmentId) return null;
    const { data } = await this.call(acc, "/courier/generate/label", { method: "POST", json: { shipment_id: [sh.refs.shipmentId] } });
    return data.label_url ? { url: data.label_url } : null;
  },
  async cancel(acc, sh) {
    const { status, data } = await this.call(acc, "/orders/cancel/shipment/awbs", { method: "POST", json: { awbs: [sh.awb] } });
    if (status >= 400) throw new Error(data.message || short(data));
  },
};

/* ---------------- Delhivery ---------------- */
const delhivery = {
  title: "Delhivery",
  fields: { credentials: ["token"], options: ["clientName", "pickupLocation", "shippingMode"] },
  help: "Delhivery One → Settings → API Setup for the API token. Pickup location must match the warehouse (facility) name registered in Delhivery exactly. Shipping mode: Surface or Express.",
  base: (acc) => (acc.baseUrl || (acc.test ? "https://staging-express.delhivery.com" : "https://track.delhivery.com")).replace(/\/$/, ""),
  h: (acc) => ({ authorization: `Token ${acc.credentials.token}` }),
  async book(acc, s) {
    need(acc, ["token"]);
    need2(acc, ["pickupLocation"]);
    const p = acc.pickup || {};
    const shipment = {
      name: s.consignee.name,
      add: [s.consignee.address1, s.consignee.address2].filter(Boolean).join(", "),
      pin: s.consignee.pincode,
      city: s.consignee.city,
      state: s.consignee.stateName,
      country: "India",
      phone: s.consignee.phone,
      order: s.reference,
      payment_mode: s.reverse ? "Pickup" : s.cod ? "COD" : "Prepaid",
      return_pin: p.pincode || "",
      return_city: p.city || "",
      return_phone: phone10(p.phone),
      return_add: p.address || "",
      return_state: stateName(p.state),
      return_country: "India",
      products_desc: s.description,
      hsn_code: s.items.map((i) => i.hsn).filter(Boolean).join(","),
      cod_amount: s.cod ? String(s.codAmount) : "0",
      order_date: ymd(s.orderDate),
      total_amount: String(s.value),
      seller_add: s.seller.address,
      seller_name: s.seller.name,
      seller_inv: s.invoiceNumber || "",
      quantity: String(s.items.reduce((n, i) => n + i.quantity, 0)),
      waybill: "",
      shipment_length: String(s.length),
      shipment_width: String(s.breadth),
      shipment_height: String(s.height),
      weight: String(Math.round(s.weight * 1000)),
      seller_gst_tin: s.seller.gstin || "",
      shipping_mode: acc.options.shippingMode || "Surface",
      address_type: "home",
    };
    const payload = { shipments: [shipment], pickup_location: { name: acc.options.pickupLocation } };
    const { status, data } = await request(`${this.base(acc)}/api/cmu/create.json`, { method: "POST", headers: this.h(acc), form: `format=json&data=${encodeURIComponent(JSON.stringify(payload))}` });
    const pkg = data.packages?.[0];
    if (!pkg?.waybill || (pkg.status && !/success/i.test(pkg.status))) {
      const why = (pkg?.remarks || []).join("; ") || data.rmk || data.error || data.detail || short(data);
      throw new Error(`Delhivery didn't book the shipment (${status}): ${why}`);
    }
    return { awb: String(pkg.waybill), courierName: `Delhivery ${acc.options.shippingMode || "Surface"}`, trackingUrl: `https://www.delhivery.com/track-v2/package/${pkg.waybill}`, refs: { refnum: pkg.refnum, routing: pkg.sort_code || "" } };
  },
  // Reverse pickup: Delhivery's "Pickup" mode — collected from the customer, back to the pickup location.
  reverse(acc, s) {
    return this.book(acc, { ...s, consignee: s.from, cod: false, codAmount: 0, reverse: true });
  },
  async track(acc, sh) {
    const { data } = await request(`${this.base(acc)}/api/v1/packages/json/?waybill=${encodeURIComponent(sh.awb)}`, { headers: this.h(acc) });
    const sd = data.ShipmentData?.[0]?.Shipment;
    if (!sd) throw new Error(data.Error || data.detail || "No tracking yet");
    const st = sd.Status || {};
    let status = normStatus(st.Status);
    if (st.StatusType === "DL" && /rto/i.test(st.Status) === false) status = "delivered";
    if (st.StatusType === "RT" || /rto/i.test(st.Status)) status = st.StatusType === "DL" || /delivered/i.test(st.Status) ? "rto" : "rto";
    if (st.StatusType === "CN") status = "cancelled";
    const events = (sd.Scans || []).map((x) => x.ScanDetail).filter(Boolean).map((d) => ({ at: new Date(d.ScanDateTime || d.StatusDateTime), status: d.Instructions || d.Scan, location: d.ScannedLocation }));
    return { status, text: st.Status, events };
  },
  async label(acc, sh) {
    const { data } = await request(`${this.base(acc)}/api/p/packing_slip?wbns=${encodeURIComponent(sh.awb)}&pdf=true`, { headers: this.h(acc) });
    const link = data.packages?.[0]?.pdf_download_link;
    return link ? { url: link } : null;
  },
  async cancel(acc, sh) {
    const { status, data } = await request(`${this.base(acc)}/api/p/edit`, { method: "POST", headers: this.h(acc), json: { waybill: sh.awb, cancellation: "true" } });
    if (status >= 400 || data.status === false) throw new Error(data.error || data.remark || short(data));
  },
};

/* ---------------- Blue Dart ---------------- */
// Blue Dart tracking response → { Status, StatusType, Scans: { ScanDetail: [...] } }, tolerant of malformed XML.
function bdShipment(xml) {
  const dec = (t) => String(t ?? "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&").trim();
  const tag = (src, name) => {
    const m = String(src).match(new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`));
    return m ? dec(m[1]) : "";
  };
  const block = (String(xml).match(/<Shipment[\s>][\s\S]*?<\/Shipment>/) || [])[0];
  if (!block) return null;
  const scans = [...block.matchAll(/<ScanDetail>([\s\S]*?)<\/ScanDetail>/g)].map((m) => ({ Scan: tag(m[1], "Scan"), ScanDate: tag(m[1], "ScanDate"), ScanTime: tag(m[1], "ScanTime"), ScannedLocation: tag(m[1], "ScannedLocation") }));
  // Status fields: read them from the shipment with its scans taken out (they can come before or after <Scans>),
  // so a scan's own tags can't match.
  const head = block.replace(/<Scans[\s>][\s\S]*?<\/Scans>/, "").replace(/<ScanDetail>[\s\S]*?<\/ScanDetail>/g, "");
  return { Status: tag(head, "Status"), StatusType: tag(head, "StatusType"), Scans: { ScanDetail: scans } };
}

const bluedart = {
  title: "Blue Dart",
  fields: { credentials: ["licenceKey", "loginId", "clientId", "clientSecret", "trackingKey"], options: ["customerCode", "originArea", "productCode", "vendorCode", "autoPickup"] },
  help: "From Blue Dart (NetConnect / API portal): Licence key, Login ID, Client ID and secret, and the separate tracking API key if you have one. Customer code and pickup area code are on your contract. Service: A = eTail Apex (air), E = Surface. COD orders are sent as COD automatically.",
  base: (acc) => (acc.baseUrl || (acc.test ? "https://apigateway-sandbox.bluedart.com/in/transportation" : "https://apigateway.bluedart.com/in/transportation")).replace(/\/$/, ""),
  profile: (acc) => ({ LoginID: acc.credentials.loginId, LicenceKey: acc.credentials.licenceKey, Api_type: "S" }),
  async token(acc) {
    if (acc.token && acc.tokenExpires > new Date()) return acc.token;
    need(acc, ["clientId", "clientSecret"]);
    const { status, data } = await request(`${this.base(acc)}/token/v1/login`, { headers: { ClientID: acc.credentials.clientId, clientSecret: acc.credentials.clientSecret } });
    if (!data.JWTToken) throw new Error(`Blue Dart login failed (${status}): ${short(data)}`);
    acc.token = data.JWTToken;
    acc.tokenExpires = new Date(Date.now() + 6 * 3600000);
    await acc.save();
    return acc.token;
  },
  async book(acc, s) {
    need(acc, ["loginId", "licenceKey"]);
    need2(acc, ["customerCode", "originArea"]);
    pickupOk(acc);
    const tok = await this.token(acc);
    const p = acc.pickup;
    let wantPickup = this.pickupOn(acc);
    const when = this.pickupDay();
    // a reverse pickup starts in the customer's Blue Dart area (as on Blue Dart's portal), not ours
    let area = s.reverse ? (await this.areaOf(acc, p.pincode)) || acc.options.originArea : await this.areaFor(acc);
    const split = (t) => [t.slice(0, 30), t.slice(30, 60), t.slice(60, 90)];
    const [c1, c2, c3] = split([s.consignee.address1, s.consignee.address2, s.consignee.city].filter(Boolean).join(", "));
    const [p1, p2, p3] = split(p.address);
    const body = {
      Request: {
        Consignee: { ConsigneeName: s.consignee.name.slice(0, 30), ConsigneeAddress1: c1, ConsigneeAddress2: c2, ConsigneeAddress3: c3, ConsigneePincode: s.consignee.pincode, ConsigneeMobile: s.consignee.phone, ConsigneeEmailID: s.consignee.email, ConsigneeAttention: s.consignee.name.slice(0, 30) },
        Shipper: { CustomerCode: acc.options.customerCode, CustomerName: (p.name || s.seller.name).slice(0, 30), CustomerAddress1: p1, CustomerAddress2: p2, CustomerAddress3: p3, CustomerPincode: p.pincode, CustomerMobile: phone10(p.phone), OriginArea: area, Sender: s.seller.name.slice(0, 30), VendorCode: acc.options.vendorCode || "", IsToPayCustomer: !!s.reverse, CustomerGSTNumber: s.seller.gstin || "" },
        Returnadds: { ReturnAddress1: p1, ReturnAddress2: p2, ReturnAddress3: p3, ReturnPincode: p.pincode, ReturnMobile: phone10(p.phone), ReturnContact: p.name || s.seller.name },
        Services: {
          ProductCode: acc.options.productCode || "A",
          SubProductCode: s.cod ? "C" : "P",
          ActualWeight: String(s.weight),
          CollectableAmount: s.cod ? s.codAmount : 0,
          DeclaredValue: s.value,
          // Blue Dart takes letters and digits only here: "201265-2" (a re-booking) → "201265R2"; invoice
          // "SH/26-27/381" → "SH2627381" (the order number when not invoiced yet).
          CreditReferenceNo: bdRef(s.reference),
          InvoiceNo: bdInvoice(s.invoiceNumber || s.reference),
          PieceCount: "1",
          Dimensions: [{ Length: s.length, Breadth: s.breadth, Height: s.height, Count: 1 }],
          PickupDate: `/Date(${when.ms})/`,
          PickupTime: "1600",
          RegisterPickup: wantPickup,
          // Blue Dart (Yogesh Pandey, IT-Ops, 9 Dec 2026): a reverse pickup is the normal waybill with
          // IsReversePickup and "to pay" set — the freight is billed to us, not collected from the customer.
          IsReversePickup: !!s.reverse,
          PDFOutputNotRequired: false,
          Commodity: { CommodityDetail1: s.description.slice(0, 30) },
          itemdtl: s.items.map((i) => ({ ItemName: i.name.slice(0, 50), Itemquantity: i.quantity, ItemValue: r2(i.price * i.quantity), HSCode: i.hsn, SKUNumber: i.sku })),
        },
      },
      Profile: this.profile(acc),
    };
    const call = async () => {
      body.Request.Shipper.OriginArea = area;
      body.Request.Services.RegisterPickup = wantPickup;
      const { status, data } = await request(`${this.base(acc)}/waybill/v1/GenerateWayBill`, { method: "POST", headers: { JWTToken: tok }, json: body });
      const r = data.GenerateWayBillResult || data;
      if (!r.AWBNo || r.IsError) {
        const why = (r.Status || []).map((x) => x.StatusInformation).join("; ") || data["error-response"]?.[0]?.Status?.[0]?.StatusInformation || short(data);
        const err = new Error(`Blue Dart didn't generate a waybill (${status}): ${why}`);
        err.areaProblem = /not authori[sz]ed to register pickup|does not belong to (the )?same region|area/i.test(why);
        throw err;
      }
      return r;
    };
    let r;
    let pickupNote = "";
    try {
      r = await call();
    } catch (e) {
      // Reverse pickups: Blue Dart may refuse the customer's area for this customer code. Try ours, then the
      // waybill alone (the pickup is then arranged on Blue Dart's portal / by its team).
      if (!s.reverse || !e.areaProblem) throw e;
      const first = e;
      r = null;
      if (acc.options.originArea && area !== acc.options.originArea) {
        area = acc.options.originArea;
        r = await call().catch(() => null);
      }
      if (!r && wantPickup) {
        area = (await this.areaOf(acc, p.pincode)) || acc.options.originArea;
        wantPickup = false;
        r = await call().catch(() => null);
        if (r) pickupNote = `Blue Dart made the AWB but wouldn't register the pickup for the customer's area (${first.message.replace(/^Blue Dart didn't generate a waybill \(\d+\): /, "")}) — register the pickup for this AWB on Blue Dart's portal or ask your Blue Dart contact`;
      }
      if (!r) throw first;
    }
    const out = { awb: String(r.AWBNo), courierName: "Blue Dart", trackingUrl: `https://www.bluedart.com/web/guest/trackdartresultthirdparty?trackFor=0&trackNo=${r.AWBNo}`, refs: { routing: [r.DestinationArea, r.DestinationLocation].filter(Boolean).join("/"), area } };
    if (Array.isArray(r.AWBPrintContent) && r.AWBPrintContent.length) out.labelPdf = Buffer.from(r.AWBPrintContent);
    if (pickupNote) out.refs.pickupError = pickupNote;
    // Pickup: the waybill call registers it when it can (token comes back); otherwise it's registered on its own.
    if (wantPickup) {
      if (r.TokenNumber && String(r.TokenNumber) !== "0") Object.assign(out.refs, { token: String(r.TokenNumber), pickupDate: when.day });
      else {
        try {
          Object.assign(out.refs, await this.registerPickup(acc, { ...s, awb: out.awb, area }));
        } catch (e) {
          out.refs.pickupError = e.message;
        }
      }
    }
    return out;
  },
  // On unless switched off in the account (Blue Dart doesn't come for a parcel without a registered pickup).
  pickupOn: (acc) => acc.options?.autoPickup !== false && acc.options?.autoPickup !== "false",
  // Today if booked before 2 pm (India), else the next day; never a Sunday. → { ms, day: "YYYY-MM-DD" }
  pickupDay(now = Date.now()) {
    const ist = new Date(now + 330 * 60000);
    if (ist.getUTCHours() >= 14) ist.setUTCDate(ist.getUTCDate() + 1);
    if (ist.getUTCDay() === 0) ist.setUTCDate(ist.getUTCDate() + 1);
    const day = ist.toISOString().slice(0, 10);
    return { ms: Date.parse(`${day}T12:00:00+05:30`), day };
  },
  // Reverse pickup: Blue Dart collects from the customer (as the shipper) and delivers to acc.pickup.
  async reverse(acc, s) {
    const c = s.from;
    const accRev = pickupAt(acc, c);
    const to = acc.pickup || {};
    const consignee = { name: to.name || s.seller.name, address1: to.address || "", address2: "", city: to.city || "", pincode: to.pincode, phone: phone10(to.phone), email: "", state: to.state, stateName: stateName(to.state) };
    return this.book(accRev, { ...s, consignee, seller: { ...s.seller, name: c.name || s.seller.name }, cod: false, codAmount: 0, reverse: true });
  },
  // Blue Dart area code of the pickup. A customer code works only in its own area, so it's the seller's own
  // area + customer code when saved on the seller (Store → Sellers → courier codes), else the account's.
  async areaFor(acc) {
    return acc.options.originArea;
  },
  // Blue Dart's area code for a pincode (its pincode finder), "" when it can't say.
  async areaOf(acc, pincode) {
    if (!/^\d{6}$/.test(String(pincode || ""))) return "";
    try {
      const tok = await this.token(acc);
      const { data } = await request(`${this.base(acc)}/finder/v1/GetServicesforPincode`, { method: "POST", headers: { JWTToken: tok }, json: { pinCode: String(pincode), profile: this.profile(acc) }, timeout: 12000 });
      const r = data.GetServicesforPincodeResult || data;
      return r.IsError ? "" : String(r.AreaCode || "").trim();
    } catch {
      return "";
    }
  },
  // Register the pickup of a booked waybill → { token, pickupDate }.
  async registerPickup(acc, s) {
    const tok = await this.token(acc);
    const p = acc.pickup;
    const when = this.pickupDay();
    const split = (t) => [t.slice(0, 30), t.slice(30, 60), t.slice(60, 90)];
    const [p1, p2, p3] = split(p.address || "");
    const body = {
      request: {
        AWBNo: [s.awb],
        AreaCode: s.area || acc.options.originArea,
        CISDDN: false,
        ContactPersonName: (p.name || s.seller?.name || "").slice(0, 30),
        CustomerAddress1: p1,
        CustomerAddress2: p2,
        CustomerAddress3: p3,
        CustomerCode: acc.options.customerCode,
        CustomerName: (p.name || s.seller?.name || "").slice(0, 30),
        CustomerPincode: p.pincode,
        CustomerTelephoneNumber: "",
        DoxNDox: "2",
        EmailID: "",
        IsForcePickup: false,
        IsReversePickup: !!s.reverse,
        MobileTelNo: phone10(p.phone),
        NumberofPieces: "1",
        OfficeCloseTime: "1800",
        PackType: "",
        ProductCode: acc.options.productCode || "A",
        ReferenceNo: s.reference || "",
        Remarks: "",
        RouteCode: "",
        ShipmentPickupDate: `/Date(${when.ms})/`,
        ShipmentPickupTime: "1600",
        SubProducts: ["E-Tailing"],
        VolumeWeight: Number(s.weight) || 0.5,
        WeightofShipment: Number(s.weight) || 0.5,
        isToPayShipper: false,
      },
      profile: this.profile(acc),
    };
    const { status, data } = await request(`${this.base(acc)}/pickup/v1/RegisterPickup`, { method: "POST", headers: { JWTToken: tok }, json: body });
    const r = data.RegisterPickupResult || data;
    if (r.IsError || !r.TokenNumber) {
      const errs = [...(r.Status || []), ...(data["error-response"] || []).flatMap((x) => x.Status || [x])];
      const why = errs.map((x) => x.StatusInformation).filter(Boolean).join("; ") || short(data);
      // Area code + customer code that don't belong together (e.g. a seller's pickup in another Blue Dart area).
      if (errs.some((x) => /UnauthorizedUser/i.test(x.StatusCode || "")) || /not authori[sz]ed/i.test(why)) {
        if (s.area && s.area !== acc.options.originArea) return this.registerPickup(acc, { ...s, area: acc.options.originArea });
        throw new Error(
          acc._sellerView && !acc.options._sellerArea
            ? `Blue Dart won't take a pickup at ${p.pincode} on customer code ${acc.options.customerCode} (area ${body.request.AreaCode}): that code is for your own pickup area. Ask Blue Dart for a customer code and area code for this seller's pickup address, and save them on the seller (Store → Sellers → courier codes).`
            : `Blue Dart says customer code ${acc.options.customerCode} isn't allowed to book pickups in area ${body.request.AreaCode}. Check the customer code and pickup area code in the Blue Dart account (Store → Settings → Couriers) with Blue Dart.`
        );
      }
      throw new Error(`Blue Dart didn't register the pickup (${status}): ${why}`);
    }
    return { token: String(r.TokenNumber), pickupDate: when.day, pickupError: "" };
  },
  async track(acc, sh) {
    need(acc, ["loginId"]);
    const key = acc.credentials.trackingKey || acc.credentials.licenceKey;
    const url = `${acc.options.trackUrl || "https://api.bluedart.com/servlet/RoutingServlet"}?${new URLSearchParams({ handler: "tnt", action: "custawbquery", loginid: acc.credentials.loginId, awb: "awb", numbers: sh.awb, format: "xml", lickey: key, verno: "1.3", scan: "1" })}`;
    // A dropped connection (ECONNRESET) is retried once before giving up on this AWB for the hour.
    const res = await request(url).catch((e) => (/ECONNRESET|ETIMEDOUT|socket hang up|reach the courier/i.test(e.message) ? request(url) : Promise.reject(e)));
    const xml = res.data.raw || "";
    // Blue Dart's tracking XML isn't always well-formed (stray "<" / "&" in remarks and addresses), which made a
    // strict parser fail on many AWBs: read the few tags needed straight from the text instead.
    const sh0 = bdShipment(xml);
    if (!sh0 || sh0.StatusType === "NF" || !sh0.Status) {
      // What Blue Dart said, in a few words (its own message when there is one), so "no tracking" can be told apart
      // from a wrong login / key or an AWB under another account.
      const said = String(xml).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 160);
      throw new Error(sh0?.Status || `No tracking yet${said ? ` (Blue Dart: ${said})` : ""}`);
    }
    const scans = sh0.Scans?.ScanDetail || [];
    // Dates come as "25-Nov-2026" or "25 November 2026", times as "23:15" or "2315" (India time).
    const when = (d, t) => {
      const day = String(d || "").replace(/-/g, " ");
      const tm = /^\d{3,4}$/.test(String(t || "").trim()) ? String(t).trim().padStart(4, "0").replace(/(\d{2})(\d{2})/, "$1:$2") : String(t || "").trim();
      const v = new Date(`${day} ${tm || "00:00"} GMT+0530`);
      return Number.isNaN(+v) ? null : v;
    };
    const events = scans.map((d) => ({ at: when(d.ScanDate, d.ScanTime), status: d.Scan, location: d.ScannedLocation }));
    let status = normStatus(sh0.Status);
    if (sh0.StatusType === "DL") status = /rto|return/i.test(sh0.Status) ? "rto" : "delivered";
    if (sh0.StatusType === "RT") status = "rto";
    return { status, text: sh0.Status, events };
  },
  async label() {
    return null;
  },
  async cancel(acc, sh) {
    const tok = await this.token(acc);
    const { data } = await request(`${this.base(acc)}/waybill/v1/CancelWaybill`, { method: "POST", headers: { JWTToken: tok }, json: { Request: { AWBNo: sh.awb }, Profile: this.profile(acc) } });
    const r = data.CancelWaybillResult || data;
    if (r.IsError) throw new Error((r.Status || []).map((x) => x.StatusInformation).join("; ") || short(data));
  },
};

/* ---------------- DTDC (Shipsy) ---------------- */
const dtdc = {
  title: "DTDC",
  fields: { credentials: ["apiKey", "trackingToken"], options: ["customerCode", "reverseCustomerCode", "serviceType", "commodityId"] },
  help: "From your DTDC account manager: the API key and customer code for booking, and the tracking access token (looks like CUSTOMERCODE_trk_json:…). Service type as enabled on your account, e.g. B2C SMART EXPRESS, B2C PRIORITY, GROUND EXPRESS.",
  base: (acc) => (acc.baseUrl || (acc.test ? "https://demodashboardapi.shipsy.in" : "https://dtdcapi.shipsy.io")).replace(/\/$/, ""),
  addr(a) {
    return { name: a.name, phone: a.phone, address_line_1: a.address1, address_line_2: a.address2 || "", pincode: a.pincode, city: a.city, state: a.stateName };
  },
  async book(acc, s) {
    need(acc, ["apiKey"]);
    need2(acc, ["customerCode"]);
    pickupOk(acc);
    const p = acc.pickup;
    const origin = { name: p.name || s.seller.name, phone: phone10(p.phone), address1: p.address, address2: "", pincode: p.pincode, city: p.city, stateName: stateName(p.state) };
    // DTDC gives reverse pickups their own customer code; a forward code is refused ("Invalid Consignment Type").
    const code = s.reverse ? acc.options.reverseCustomerCode || acc.options.customerCode : acc.options.customerCode;
    const consignment = {
      customer_code: code,
      service_type_id: acc.options.serviceType || "B2C SMART EXPRESS", // the settings form's first choice
      load_type: "NON-DOCUMENT",
      description: s.description,
      dimension_unit: "cm",
      length: String(s.length),
      width: String(s.breadth),
      height: String(s.height),
      weight_unit: "kg",
      weight: String(s.weight),
      declared_value: String(s.value),
      num_pieces: "1",
      customer_reference_number: s.reference,
      commodity_id: acc.options.commodityId || "99",
      is_risk_surcharge_applicable: false,
      cod_collection_mode: s.cod ? "cash" : "",
      cod_amount: s.cod ? String(s.codAmount) : "",
      invoice_number: s.invoiceNumber || "",
      origin_details: this.addr(origin),
      return_details: this.addr(s.reverse ? s.consignee : origin),
      destination_details: this.addr(s.consignee),
      ...(s.reverse ? { consignment_type: "reverse" } : {}),
    };
    const { status, data } = await request(`${this.base(acc)}/api/customer/integration/consignment/softdata`, { method: "POST", headers: { "api-key": acc.credentials.apiKey }, json: { consignments: [consignment] } });
    const r = data.data?.[0];
    if (!r?.success || !r.reference_number) {
      const why = r?.message || r?.reason || data.error?.message || data.message || short(data);
      if (/NO_SERIES_AVAILABLE/i.test(why)) throw new Error(`DTDC has no AWB numbers left for customer code ${acc.options.customerCode} with service "${consignment.service_type_id}" (NO_SERIES_AVAILABLE). Try another service type in the courier settings, or ask DTDC to allot an AWB series for API bookings on this service.`);
      if (s.reverse && /consignment type|forward customer/i.test(why)) throw new Error(`DTDC refused the reverse pickup: customer code ${code} is set up for forward shipments only. Ask DTDC for a reverse-pickup customer code and enter it as "Reverse pickup customer code" in Store settings → Couriers → DTDC.`);
      throw new Error(`DTDC didn't book the shipment (${status}): ${why}`);
    }
    return { awb: String(r.reference_number), courierName: "DTDC", trackingUrl: `https://www.dtdc.in/trace.asp?strCnno=${r.reference_number}`, refs: {} };
  },
  // Reverse pickup: a "reverse" consignment from the customer to acc.pickup.
  reverse(acc, s) {
    const c = s.from;
    const to = acc.pickup || {};
    const accRev = pickupAt(acc, c);
    const consignee = { name: to.name || s.seller.name, phone: phone10(to.phone), address1: to.address || "", address2: "", pincode: to.pincode, city: to.city || "", stateName: stateName(to.state) };
    return this.book(accRev, { ...s, consignee, cod: false, codAmount: 0, reverse: true });
  },
  async track(acc, sh) {
    need(acc, ["trackingToken"]);
    const base = acc.options.trackBaseUrl || "https://blktracksvc.dtdc.com/dtdc-api";
    const { data } = await request(`${base}/rest/JSONCnTrk/getTrackDetails`, { method: "POST", headers: { "X-Access-Token": acc.credentials.trackingToken }, json: { trkType: "cnno", strcnno: sh.awb, addtnlDtl: "Y" } });
    const st = data.trackHeader?.strStatus || "";
    if (!st) throw new Error(data.statusMessage || data.errorDetails?.[0]?.value || "No tracking yet");
    const events = (data.trackDetails || []).map((d) => ({ at: new Date(`${(d.strActionDate || "").replace(/(\d{2})(\d{2})(\d{4})/, "$3-$2-$1")}T${(d.strActionTime || "0000").replace(/(\d{2})(\d{2})/, "$1:$2")}:00+05:30`), status: d.strAction, location: d.strOrigin }));
    return { status: normStatus(st), text: st, events };
  },
  async label(acc, sh) {
    const res = await request(`${this.base(acc)}/api/customer/integration/consignment/shippinglabel/stream?reference_number=${encodeURIComponent(sh.awb)}&label_code=SHIP_LABEL_4X6&label_format=pdf`, { headers: { "api-key": acc.credentials.apiKey }, binary: true });
    if (res.buffer) return { pdf: res.buffer };
    const b64 = res.data?.data?.[0]?.label || res.data?.label;
    return b64 ? { pdf: Buffer.from(b64, "base64") } : null;
  },
  async cancel(acc, sh) {
    const { data } = await request(`${this.base(acc)}/api/customer/integration/consignment/cancel`, { method: "POST", headers: { "api-key": acc.credentials.apiKey }, json: { AWBNo: [sh.awb], customerCode: acc.options.customerCode } });
    if (data.success === false || data.status === "FAILED") throw new Error(data.message || short(data));
  },
};

/* ---------------- Shadowfax ---------------- */
// Shadowfax status_id → OrdexaGo status (developer.shadowfax.in → Order Lifecycle).
const SFX_STATUS = {
  new: "pending",
  pickup_scheduled: "pending",
  picked: "in_transit",
  recd_at_fwd_hub: "in_transit",
  recd_at_fwd_dc: "in_transit",
  ofd: "out_for_delivery",
  delivered: "delivered",
  cid: "in_transit",
  nc: "in_transit",
  na: "in_transit",
  on_hold: "in_transit",
  reopen_ndr: "in_transit",
  rts: "rto",
  rts_d: "rto",
  rto: "rto",
  rto_d: "rto",
  lost: "cancelled",
  cancelled: "cancelled",
  cancelled_by_client: "cancelled",
};
// Return pickups (developer.shadowfax.in → Reverse Logistics → Order Lifecycle): back at the seller / warehouse
// (rts_d / rto_d) closes the return.
const SFX_REV_STATUS = {
  new: "pending",
  assigned_for_pickup: "pending",
  ofp: "pending",
  cid: "pending",
  nc: "pending",
  na: "pending",
  on_hold: "pending",
  qc_failed: "pending",
  reopen: "pending",
  picked: "in_transit",
  recd_at_rev_hub: "in_transit",
  recd_at_dc: "in_transit",
  rts_in_process: "in_transit",
  rts_nd: "in_transit",
  rto_nd: "in_transit",
  rts_d: "delivered",
  rto_d: "delivered",
  cancelled_by_customer: "cancelled",
  cancelled: "cancelled",
  lost: "cancelled",
};
const sfxStatus = (code, label) => SFX_STATUS[String(code || "").toLowerCase()] || normStatus(String(label || code || "").replace(/_/g, " "));
const sfxErr = (d) => {
  if (!d || typeof d !== "object") return String(d || "");
  const e = d.errors;
  const es = !e ? "" : typeof e === "string" ? e : Array.isArray(e) ? e.join("; ") : Object.entries(e).map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v}`).join("; ");
  return [d.message && d.message !== "Failure" ? d.message : "", es, d.responseMsg || ""].filter(Boolean).join(" — ") || short(d);
};
const shadowfax = {
  title: "Shadowfax",
  fields: { credentials: ["token"], options: ["returnType"] },
  help: "API token from Shadowfax (developer.shadowfax.in → your account; staging and live tokens differ — tick Test for staging). Failed deliveries go back to the pickup address (return type 'seller'), or to your warehouse with 'origin'.",
  base: (acc) => (acc.baseUrl || (acc.test ? "https://dale.staging.shadowfax.in" : "https://dale.shadowfax.in")).replace(/\/$/, ""),
  h: (acc) => ({ authorization: `Token ${acc.credentials.token}` }),
  async book(acc, s, manual = {}) {
    need(acc, ["token"]);
    pickupOk(acc);
    const p = acc.pickup;
    const addr = { name: p.name || s.seller.name, contact: phone10(p.phone), address_line_1: p.address, city: p.city, state: stateName(p.state), pincode: Number(p.pincode) };
    const value = r2(s.value);
    const eway = String(manual.ewayBill || "").replace(/\s/g, "");
    if (value >= 50000 && !eway) throw new Error(`Shadowfax needs an e-way bill number for orders of ₹50,000 or more (this one is ₹${value}) — enter it in the booking box`);
    const body = {
      order_type: "marketplace",
      order_details: {
        client_order_id: s.reference,
        product_value: value,
        total_amount: value,
        payment_mode: s.cod ? "cod" : "prepaid",
        cod_amount: s.cod ? r2(s.codAmount) : 0,
        order_service: "Regular",
        actual_weight: Math.round(s.weight * 1000),
        volumetric_weight: Math.round(((s.length * s.breadth * s.height) / 5000) * 1000),
        ...(eway ? { eway_bill: eway } : {}),
        ...(s.shopifyId ? { shopify_order_id: String(s.shopifyId).replace(/\D/g, "") } : {}),
      },
      customer_details: { name: s.consignee.name, contact: s.consignee.phone, address_line_1: [s.consignee.address1, s.consignee.address2].filter(Boolean).join(", "), city: s.consignee.city, state: s.consignee.stateName, pincode: Number(s.consignee.pincode), ...(s.consignee.email ? {} : {}) },
      pickup_details: { pickup_type: "seller", ...addr },
      return_details: { return_type: acc.options?.returnType === "origin" ? "origin" : "seller", ...addr },
      product_details: s.items.map((i) => ({
        sku_name: i.name,
        sku_id: i.sku || i.name.slice(0, 30),
        price: r2(i.price * i.quantity),
        category: i.category || "Home Decor",
        hsn_code: i.hsn || "",
        invoice_no: s.invoiceNumber || s.reference,
        seller_details: { seller_name: s.seller.name, seller_address: s.seller.address, seller_state: s.seller.stateName, gstin_number: s.seller.gstin || "" },
      })),
    };
    const { status, data } = await request(`${this.base(acc)}/api/v3/clients/orders/`, { method: "POST", headers: this.h(acc), json: body });
    // Shadowfax answers 200 with message "Failure" for rejections: check the message, not the status.
    const awb = data?.data?.awb_number || data?.awb_number;
    if (!awb || (data?.message && data.message !== "Success")) throw new Error(`Shadowfax didn't book the shipment (${status}): ${sfxErr(data)}`);
    return { awb: String(awb), courierName: "Shadowfax", trackingUrl: `https://tracker.shadowfax.in/#/track/${awb}`, refs: { id: data.data?.id, sortCode: data.data?.sort_code || "" } };
  },
  // Return pickup from the customer back to the pickup address.
  async reverse(acc, s) {
    need(acc, ["token"]);
    const c = s.from;
    const to = acc.pickup || {};
    const { status, data } = await request(`${this.base(acc)}/api/v1/clients/pickup/orders/`, {
      method: "POST",
      headers: this.h(acc),
      json: {
        customer_details: { name: c.name, contact: c.phone, address: [c.address1, c.address2].filter(Boolean).join(", "), city: c.city, pincode: Number(c.pincode) },
        return_details: { return_type: acc.options?.returnType === "origin" ? "origin" : "seller", name: to.name || s.seller.name, contact: phone10(to.phone), address: to.address, city: to.city || "", pincode: Number(to.pincode) },
        order_details: { client_order_id: s.reference, price: r2(s.value), total_amount: r2(s.value) },
        sku_details: s.items.map((i) => ({
          sku_name: i.name,
          sku_id: i.sku || i.name.slice(0, 30),
          price: r2(i.price * i.quantity),
          return_reason: s.reason || "Customer return",
          qc_required: false,
          hsn_code: i.hsn || "",
          additional_details: { quantity_value: i.quantity },
          seller_details: { seller_name: s.seller.name, seller_address: s.seller.address, seller_state: s.seller.stateName, gstin_number: s.seller.gstin || null },
        })),
      },
    });
    const awb = data?.data?.awb_number || data?.awb_number;
    if (!awb) throw new Error(`Shadowfax didn't book the pickup (${status}): ${sfxErr(data)}`);
    return { awb: String(awb), courierName: "Shadowfax", trackingUrl: `https://tracker.shadowfax.in/#/track/${awb}`, refs: { reverse: true } };
  },
  async track(acc, sh) {
    const url = sh.refs?.reverse
      ? `${this.base(acc)}/api/v4/clients/requests/${encodeURIComponent(sh.awb)}`
      : `${this.base(acc)}/api/v4/clients/orders/${encodeURIComponent(sh.awb)}/track/?format=json`;
    const { data } = await request(url, { headers: this.h(acc) });
    if (sh.refs?.reverse) {
      // Pickup request: top-level status and pickup_request_state_histories.
      const code = data?.status;
      if (!code) throw new Error(sfxErr(data));
      const events = (data.pickup_request_state_histories || []).map((d) => ({ at: new Date(d.created_at), status: [d.state, d.comment].filter(Boolean).join(" — "), location: d.current_location || "" }));
      return { status: SFX_REV_STATUS[String(code).toLowerCase()] || "in_transit", text: String(code).replace(/_/g, " "), events };
    }
    const od = data?.order_details || data?.data || {};
    const code = od.status || data?.status;
    if (!code) throw new Error(sfxErr(data));
    const events = (data.tracking_details || []).map((d) => ({ at: new Date(d.created), status: [d.status || d.status_id, d.remarks].filter(Boolean).join(" — "), location: d.location || "" }));
    return { status: sfxStatus(code, od.status_display), text: od.status_display || code, events };
  },
  // Label: a link (valid 2 days), only before pickup.
  async label(acc, sh) {
    const { status, data } = await request(`${this.base(acc)}/api/client/generate_label/`, { method: "POST", headers: this.h(acc), json: { awb_number: sh.awb, file_type: "pdf" } });
    const url = data?.data?.label_url || data?.label_url;
    if (!url) {
      if (status === 400) throw new Error(`Shadowfax gives labels only before pickup: ${sfxErr(data)}`);
      return null;
    }
    return { url };
  },
  async cancel(acc, sh) {
    // Return pickups cancel on their own endpoint (only before the rider picks it up).
    const path = sh.refs?.reverse ? "/api/v2/clients/requests/mark_cancel" : "/api/v3/clients/orders/cancel/";
    const { status, data } = await request(`${this.base(acc)}${path}`, { method: "POST", headers: this.h(acc), json: { request_id: sh.awb, cancel_remarks: "Cancelled by seller" } });
    if (status >= 400 || (data?.responseCode && data.responseCode >= 400)) throw new Error(sfxErr(data));
  },
};

/* ---------------- Custom / manual ---------------- */
const custom = {
  title: "Custom courier",
  fields: { credentials: [], options: ["awbPool", "pincodes"] },
  help: "Couriers without an API (self delivery, local couriers, India Post…): paste a stock of AWB numbers to use one per shipment, or type the AWB when booking. Optionally limit it to certain pincodes. Tracking link: use {awb} where the number goes.",
  async book(acc, s, manual = {}) {
    const pins = String(acc.options.pincodes || "").split(/[\s,;]+/).filter(Boolean);
    if (pins.length && !pins.includes(s.consignee.pincode)) throw new Error(`${acc.name} doesn't deliver to ${s.consignee.pincode}`);
    let awb = (manual.awb || "").trim();
    if (!awb && acc.options?.manualAwb) throw new Error("Enter the AWB / tracking number and the courier's name");
    if (!awb) {
      // Next unused AWB from the uploaded stock.
      const pool = String(acc.options.awbPool || "").split(/[\s,;]+/).filter(Boolean);
      if (!pool.length) throw new Error(`Enter the AWB, or upload AWB numbers for ${acc.name} in Shopify Settings → Couriers`);
      awb = pool.shift();
      acc.options = { ...acc.options, awbPool: pool.join("\n") };
      acc.markModified("options");
      await acc.save();
    }
    // A tracking link typed when booking wins ({awb} is filled in), else the courier's own.
    const link = String(manual.trackingUrl || "").trim() || acc.trackingUrl || "";
    return { awb, courierName: String(manual.courierName || "").trim() || acc.name, trackingUrl: link ? link.replace("{awb}", encodeURIComponent(awb)) : "", refs: {} };
  },
  // Tracked through another courier account of the same company (its API), when one is chosen.
  async track(acc, sh) {
    const via = acc.options?.trackWith;
    if (!via) throw new Error("Custom couriers aren't tracked automatically — choose an API account to track with, or update the status from the order");
    const CourierAccount = require("../../models/CourierAccount");
    const other = await CourierAccount.findOne({ _id: via, organization: acc.organization });
    if (!other || other.carrier === "custom") throw new Error("The courier account chosen for tracking no longer exists");
    return CARRIERS[other.carrier].track(other, { awb: sh.awb, refs: {} });
  },
  async label() {
    return null;
  },
  async cancel() {},
};


/* ---------------- Shiprocket Cargo (B2B, api-cargo.shiprocket.in) ---------------- */
// One docket for all the boxes of an order. Booking is two steps: order_creation (gives the carriers and the
// transporter ID for the e-way bill) then order_shipment_association (books it: docket number + label, or, when
// the account is set to async, a shipment ID whose docket comes later — tracking picks it up).
const CARGO_TRACK = (awb) => `https://app-cargo.shiprocket.in/tracking/${encodeURIComponent(awb)}`;
const cargoEmail = (v) => (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(v || "").trim()) ? String(v).trim() : "");
const cargoErr = (d) => {
  if (!d || typeof d !== "object") return String(d || "");
  const flat = (v) => (Array.isArray(v) ? v.map(flat).join(", ") : v && typeof v === "object" ? Object.entries(v).map(([k, x]) => `${k}: ${flat(x)}`).join("; ") : String(v));
  const head = d.message || d.detail || d.error;
  // "Validation failed" alone says nothing: add the field errors that come with it
  const more = ["errors", "error_details", "errors_list", "data", "non_field_errors"].map((k) => d[k]).filter((v) => v && typeof v === "object");
  if (head && typeof head !== "object") return `${head}${more.length ? ` — ${more.map(flat).join("; ")}` : ""}`.slice(0, 500);
  if (head) return flat(head).slice(0, 500);
  return Object.entries(d)
    .filter(([k]) => k !== "success")
    .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" ? JSON.stringify(v) : v}`)
    .join("; ")
    .slice(0, 400);
};
// Blue Dart's reference: letters and digits, at most 20. A box or re-booking suffix ("-B2", "-2" → "R2") is always kept —
// a long order number (Flipkart "OD3393…", 20 characters) is shortened from the front instead, so box 2 doesn't end up
// with box 1's reference (Blue Dart refuses a repeated reference).
// Blue Dart's invoice no.: letters and digits, at most 10. Before invoicing it's the order number; a long one
// (Flipkart "OD339331634448734100") keeps its last 10 characters, which tell orders apart.
function bdInvoice(no) {
  const core = String(no || "").replace(/-B?\d+$/, "").replace(/[^A-Za-z0-9]/g, "");
  return core.length <= 10 ? core : core.slice(-10);
}
function bdRef(ref) {
  const raw = String(ref || "");
  const m = raw.match(/-(B?\d+)$/);
  const tail = m ? (m[1].startsWith("B") ? m[1] : `R${m[1]}`) : "";
  const core = (m ? raw.slice(0, -m[0].length) : raw).replace(/[^A-Za-z0-9]/g, "");
  return core.length + tail.length <= 20 ? core + tail : core.slice(-(20 - tail.length)) + tail;
}
const shiprocket_cargo = {
  title: "Shiprocket Cargo",
  multiPackage: true, // several boxes go on one docket
  fields: { credentials: ["accessToken", "refreshToken"], options: ["clientId", "warehouseName", "senderEmail", "cargoMode", "deliveryPartnerId"] },
  help: "Shiprocket Cargo → Account Settings → Additional Settings → API Tokens: copy the Client ID, then Generate API token and copy the Access and Refresh tokens. Warehouse name = the name your pickup address gets in Cargo (it's created on the first booking). Delivery partner ID is optional (blank = the carrier Cargo assigns).",
  base: (acc) => (acc.baseUrl || "https://api-cargo.shiprocket.in").replace(/\/$/, ""),
  async token(acc) {
    if (acc.token && acc.tokenExpires > new Date()) return acc.token;
    need(acc, ["accessToken", "refreshToken"]);
    const { status, data } = await request(`${this.base(acc)}/api/token/refresh/`, {
      method: "POST",
      headers: { authorization: `Bearer ${acc.credentials.accessToken}` },
      json: { refresh: acc.credentials.refreshToken },
      timeout: 20000,
    });
    if (!data.access) throw new Error(`Shiprocket Cargo login failed (${status}): ${cargoErr(data) || "check the access and refresh tokens"}`);
    acc.token = data.access;
    acc.tokenExpires = new Date(Date.now() + 20 * 3600000); // valid a day
    await acc.save();
    return acc.token;
  },
  async call(acc, path, opts = {}) {
    const tok = await this.token(acc);
    const res = await request(`${this.base(acc)}${path}`, { timeout: 40000, ...opts, headers: { authorization: `Bearer ${tok}` } });
    if (res.status === 401) {
      acc.tokenExpires = new Date(0);
      await acc.save().catch(() => {});
      throw new Error("Shiprocket Cargo session expired; try again");
    }
    return res;
  },
  clientId(acc) {
    const id = parseInt(acc.options?.clientId, 10);
    if (!id) throw new Error(`${acc.name}: add the Client ID (Cargo → API Tokens) in Shopify Settings → Couriers`);
    return id;
  },
  packages(s) {
    const list = s.packages?.length ? s.packages : [{ weight: s.weight, length: s.length, breadth: s.breadth, height: s.height }];
    return list.map((p) => ({ units: 1, weight: r2(Math.max(0.1, Number(p.weight) || 0.5)), length: r2(Number(p.length) || 10), height: r2(Number(p.height) || 10), width: r2(Number(p.breadth) || 10), unit: "cm" }));
  },
  async book(acc, s, manual = {}) {
    pickupOk(acc);
    const client_id = this.clientId(acc);
    const p = acc.pickup || {};
    const pk = this.packages(s);
    const value = Math.max(1, r2(s.value));
    const eway = String(manual.ewayBill || "").replace(/\s/g, "");
    if (value > 50000 && !eway) throw new Error(`Shiprocket Cargo needs an e-way bill number for invoices above ₹50,000 (this one is ₹${value}) — enter it in the booking box`);
    const senderEmail = cargoEmail(acc.options?.senderEmail) || cargoEmail(p.email);
    if (!senderEmail) throw new Error(`${acc.name}: add the sender email in Shopify Settings → Couriers`);
    const c = s.consignee;
    const today = ymd(new Date());
    const invNo = String(s.invoiceNumber || s.reference).slice(0, 20);
    const mode = String(acc.options?.cargoMode || "surface").toLowerCase();
    // Cargo needs the invoice copy as a link it can download (supporting_docs): a signed, 30-day link to the PDF.
    if (!s.invoiceId || !s.invoiceOrg) throw new Error("Shiprocket Cargo needs the invoice copy — create the invoice for this order first, then book");
    const docs = [require("../docLinks").urlFor(s.invoiceOrg, "invoice", s.invoiceId, 30)];
    const o = await this.call(acc, "/api/external/order_creation/", {
      method: "POST",
      json: {
        client_id,
        client_order_id: s.reference,
        no_of_packages: pk.length,
        approx_weight: r2(pk.reduce((t, x) => t + x.weight, 0)),
        invoice_value: value,
        invoice_number: invNo,
        invoice_date: today,
        is_insured: false,
        is_to_pay: false,
        to_pay_amount: null,
        is_cod: !!s.cod,
        ...(s.cod ? { cod_amount: r2(s.codAmount) } : {}),
        mode_name: mode,
        source_warehouse_name: String(acc.options?.warehouseName || p.name || s.seller.name).slice(0, 50),
        source_address_line1: String(p.address).slice(0, 200),
        source_address_line2: "",
        source_pincode: String(p.pincode),
        source_city: p.city || "",
        source_state: stateName(p.state),
        sender_contact_person_name: p.name || s.seller.name,
        sender_contact_person_email: senderEmail,
        sender_contact_person_contact_no: phone10(p.phone),
        destination_warehouse_name: `${c.name} ${s.reference}`.slice(0, 50),
        destination_address_line1: c.address1,
        destination_address_line2: c.address2 || "",
        destination_pincode: c.pincode,
        destination_city: c.city,
        destination_state: c.stateName,
        recipient_contact_person_name: c.name,
        recipient_contact_person_email: cargoEmail(c.email) || senderEmail,
        recipient_contact_person_contact_no: c.phone,
        packaging_unit_details: pk,
        channel_partner: null,
        po_no: null,
        po_expiry_date: null,
        is_appointment_taken: false,
        supporting_docs: docs,
        source: "API",
      },
    });
    const od = o.data || {};
    if (!od.order_id) throw new Error(`Shiprocket Cargo didn't create the order (${o.status}): ${cargoErr(od)}`);
    // The carrier: the one chosen in the booking box ("partnerId:modeId"), else the account's, else Cargo's pick.
    const list = od.carrier_list || [];
    const [wantDp, wantMode] = String(manual.courierId || acc.options?.deliveryPartnerId || "").split(":");
    const hit =
      (wantDp && list.find((x) => String(x.delivery_partner_id) === wantDp && (!wantMode || String(x.mode_id) === wantMode))) ||
      (od.delivery_partner_id ? { delivery_partner_id: od.delivery_partner_id, mode_id: od.mode_id, delivery_partner_name: od.delivery_partner_name } : list[0]);
    if (!hit) throw new Error(`Shiprocket Cargo created order ${od.order_id} but no carrier serves ${c.pincode}`);
    if (wantDp && String(hit.delivery_partner_id) !== wantDp) throw new Error(`Shiprocket Cargo order ${od.order_id}: delivery partner ${wantDp} isn't offered for this route`);
    const pickupAt = od.scheduled_pickup_date ? `${od.scheduled_pickup_date} 11:00:00` : `${today} 15:00:00`;
    const refs = { orderId: od.order_id, deliveryPartnerId: hit.delivery_partner_id, modeId: hit.mode_id, transporterId: hit.transportar_id || od.transportar_id || "" };
    const a = await this.call(acc, "/api/order_shipment_association/", {
      method: "POST",
      json: {
        client_id,
        order_id: od.order_id,
        remarks: `Order ${s.reference}`,
        recipient_GST: null,
        mode_id: hit.mode_id,
        delivery_partner_id: hit.delivery_partner_id,
        ...(eway ? { eway_bill_no: eway } : {}),
        invoice_value: value,
        invoice_number: invNo,
        invoice_date: today,
        pickup_date_time: pickupAt,
        ...(s.cod ? { cod_amount: r2(s.codAmount) } : {}),
        supporting_docs: docs,
        source: "API",
      },
    });
    const sd = a.data || {};
    if (!sd.id) throw new Error(`Shiprocket Cargo created order ${od.order_id} but didn't book it (${a.status}): ${cargoErr(sd)}`);
    refs.shipmentId = sd.id;
    let awb = sd.waybill_no || "";
    let labelUrl = sd.label_url || "";
    // Async accounts: the docket number comes a little later.
    for (const wait of [5000, 10000, 15000]) {
      if (awb) break;
      await new Promise((r) => setTimeout(r, wait));
      const g = await this.call(acc, `/api/external/get_shipment/${sd.id}`).catch(() => null);
      awb = g?.data?.waybill_no || "";
      labelUrl = g?.data?.label_url || labelUrl;
    }
    if (sd.child_waybill_nos?.length) refs.childAwbs = sd.child_waybill_nos;
    const courierName = `Shiprocket Cargo · ${hit.delivery_partner_name || sd.delivery_partner?.name || "carrier"}`;
    if (!awb) {
      // Booked: the docket number is fetched on the next tracking update.
      refs.awbPending = true;
      return { awb: `CARGO-${sd.id}`, courierName, labelUrl, trackingUrl: "", refs };
    }
    return { awb: String(awb), courierName, labelUrl, trackingUrl: CARGO_TRACK(awb), refs };
  },
  async track(acc, sh) {
    let awb = sh.awb;
    let extra = {};
    if (sh.refs?.awbPending || /^CARGO-/.test(awb)) {
      const { data } = await this.call(acc, `/api/external/get_shipment/${sh.refs?.shipmentId || awb.replace(/^CARGO-/, "")}`);
      if (!data?.waybill_no) return { status: "pending", text: data?.status || "Booked — waiting for the docket number", events: [] };
      awb = String(data.waybill_no);
      extra = { awb, labelUrl: data.label_url || "", trackingUrl: CARGO_TRACK(awb), refs: { ...(sh.refs || {}), awbPending: false } };
    }
    const { status, data } = await this.call(acc, `/api/shipment/track/${encodeURIComponent(awb)}/`);
    if (status === 404) return { status: "pending", text: "Not scanned yet", events: [], ...extra };
    const d = Array.isArray(data) ? data[0] || {} : data || {};
    const cur = d.status || "";
    const map = /^(undelivered|rto)/i.test(cur) ? "rto" : /^(lost|damaged|destroyed|disposed off|failed)$/i.test(cur) ? "cancelled" : normStatus(cur);
    const events = (d.status_history || []).map((e) => ({ at: new Date(e.timestamp || e.added_at), status: e.status + (e.remarks ? ` — ${e.remarks}` : ""), location: e.location || "" }));
    return { status: /^undelivered$/i.test(cur) ? "in_transit" : map, text: cur, events, ...extra };
  },
  async label(acc, sh) {
    if (sh.labelUrl) return { url: sh.labelUrl };
    if (!sh.refs?.shipmentId) return null;
    const { data } = await this.call(acc, `/api/external/get_shipment/${sh.refs.shipmentId}`);
    return data?.label_url ? { url: data.label_url } : null;
  },
  async cancel() {
    throw new Error("Shiprocket Cargo's API can't cancel a docket — cancel it in the Cargo dashboard (app-cargo.shiprocket.in), then mark it cancelled here");
  },
};

/* ---------------- Velocity Shipping (shazam.velocity.in) ---------------- */
// Two steps: forward-order (creates the order at the warehouse) then forward-order-shipment (assigns the courier:
// the one chosen in the booking box, the account's, or Velocity's shipping rules) → AWB + label.
const velErr = (d) => (d && typeof d === "object" ? d.message || d.error || d.errors || d.payload?.message || d : d);
const velocity = {
  title: "Velocity Shipping",
  fields: { credentials: ["apiKey"], options: ["warehouseId", "pickupLocation", "carrierId", "returnWarehouseId"] },
  help: "Velocity dashboard → Settings → API Keys → Generate API Key (up to 365 days; shown once). Warehouse ID and pickup location name are on your warehouse in Velocity. Carrier ID is optional (blank = your Velocity shipping rules).",
  base: (acc) => (acc.baseUrl || "https://shazam.velocity.in").replace(/\/$/, ""),
  async call(acc, path, json) {
    need(acc, ["apiKey"]);
    const key = String(acc.credentials.apiKey).replace(/^Bearer\s+/i, "");
    const res = await request(`${this.base(acc)}/custom/api/v1${path}`, { method: "POST", headers: { authorization: `Bearer ${key}` }, json, timeout: 40000 });
    if (res.status === 401) throw new Error("Velocity rejected the API key — generate a new one (Settings → API Keys) and save it here");
    return res;
  },
  // A light call to check the key (Couriers → Save).
  async token(acc) {
    const { status, data } = await this.call(acc, "/serviceability", { from: acc.pickup?.pincode || "110001", to: "110001", payment_mode: "prepaid", shipment_type: "forward" });
    if (status >= 400) throw new Error(`Velocity: ${short(velErr(data))}`);
    return "ok";
  },
  async book(acc, s, manual = {}) {
    need2(acc, ["warehouseId", "pickupLocation"]);
    const c = s.consignee;
    const at = new Date(s.orderDate.getTime() + 5.5 * 3600000).toISOString();
    const o = await this.call(acc, "/forward-order", {
      order_id: s.reference,
      order_date: `${at.slice(0, 10)} ${at.slice(11, 16)}`,
      billing_customer_name: c.name,
      billing_last_name: "",
      billing_address: [c.address1, c.address2].filter(Boolean).join(", "),
      billing_city: c.city,
      billing_pincode: c.pincode,
      billing_state: c.stateName,
      billing_country: "India",
      billing_email: c.email || "",
      billing_phone: c.phone,
      shipping_is_billing: true,
      print_label: true,
      order_items: s.items.map((i) => ({ name: i.name, sku: i.sku || i.name.slice(0, 40), units: i.quantity, selling_price: r2(i.price), hsn: i.hsn || "" })),
      payment_method: s.cod ? "COD" : "PREPAID",
      sub_total: r2(s.value),
      cod_collectible: s.cod ? r2(s.codAmount) : 0,
      shipping_charges: 0,
      length: s.length,
      breadth: s.breadth,
      height: s.height,
      weight: s.weight,
      pickup_location: acc.options.pickupLocation,
      warehouse_id: acc.options.warehouseId,
    });
    const p1 = o.data?.payload || {};
    if (o.status >= 400 || !p1.shipment_id) throw new Error(`Velocity didn't create the order (${o.status}): ${short(velErr(o.data))}`);
    const refs = { orderId: p1.order_id, shipmentId: p1.shipment_id };
    // Courier auto-assignment on the account may already have given the AWB.
    if (p1.awb_code) return { awb: String(p1.awb_code), courierName: p1.courier_name || "Velocity", labelUrl: p1.label_url || "", refs };
    const a = await this.call(acc, "/forward-order-shipment", { shipment_id: p1.shipment_id, carrier_id: String(manual.courierId || acc.options.carrierId || "") });
    const p2 = a.data?.payload || {};
    if (!p2.awb_code) throw new Error(`Velocity created order ${p1.order_id} but couldn't assign a courier: ${short(velErr(a.data))}`);
    return { awb: String(p2.awb_code), courierName: p2.courier_name || "Velocity", labelUrl: p2.label_url || "", refs };
  },
  // Reverse pickup: reverse-order-orchestration creates the return, assigns the courier and schedules the pickup
  // from the customer; it comes back to the return warehouse (or your pickup warehouse).
  async reverse(acc, s) {
    const wh = acc.options.returnWarehouseId || acc.options.warehouseId;
    if (!wh) throw new Error("Velocity: enter the Warehouse ID (or Return warehouse ID) on this courier (Store → Couriers)");
    const c = s.from || s.consignee; // the customer
    const back = acc.pickup || {}; // you, or the seller
    if (!back.pincode) throw new Error("Velocity: the return address has no pincode (courier's pickup address)");
    const at = new Date(Date.now() + 5.5 * 3600000).toISOString();
    const { status, data } = await this.call(acc, "/reverse-order-orchestration", {
      order_id: s.reference,
      order_date: `${at.slice(0, 10)} ${at.slice(11, 16)}`,
      carrier_id: String(acc.options.carrierId || ""),
      pickup_customer_name: c.name,
      pickup_last_name: "",
      pickup_address: [c.address1, c.address2].filter(Boolean).join(", ") || c.address || "",
      pickup_city: c.city,
      pickup_state: c.stateName || c.state || "",
      pickup_country: "India",
      pickup_pincode: String(c.pincode || ""),
      pickup_email: c.email || "",
      pickup_phone: String(c.phone || "").replace(/\D/g, "").slice(-10),
      pickup_isd_code: "91",
      shipping_customer_name: back.name || "",
      shipping_last_name: "",
      shipping_address: back.address || "",
      shipping_city: back.city || "",
      shipping_state: back.state || "",
      shipping_country: "India",
      shipping_pincode: String(back.pincode),
      shipping_email: back.email || "",
      shipping_phone: String(back.phone || "").replace(/\D/g, "").slice(-10),
      shipping_isd_code: "91",
      warehouse_id: String(wh),
      order_items: s.items.map((i) => ({ name: i.name, sku: i.sku || i.name.slice(0, 40), units: i.quantity, selling_price: r2(i.price), discount: 0 })),
      payment_method: "PREPAID",
      total_discount: 0,
      sub_total: r2(s.value),
      length: s.length,
      breadth: s.breadth,
      height: s.height,
      weight: s.weight,
      request_pickup: true,
    });
    const p = data?.payload || {};
    if (status >= 400 || !p.awb_code) throw new Error(`Velocity didn't book the reverse pickup (${status}): ${short(velErr(data))}`);
    return {
      awb: String(p.awb_code),
      courierName: p.courier_name || "Velocity",
      trackingUrl: "",
      refs: { orderId: p.order_id, shipmentId: p.shipment_id, charge: p.charges?.reverse_charges || "" },
    };
  },
  async track(acc, sh) {
    const { status, data } = await this.call(acc, "/order-tracking", { awbs: [sh.awb] });
    if (status >= 400) throw new Error(short(velErr(data)));
    const td = data.result?.[sh.awb]?.tracking_data || Object.values(data.result || {})[0]?.tracking_data || {};
    const cur = td.shipment_status || td.shipment_track?.[0]?.current_status || "";
    const events = (td.shipment_track_activities || []).map((e) => ({ at: new Date(String(e.date).replace(" ", "T") + "+05:30"), status: e.activity, location: e.location || "" }));
    return { status: normStatus(String(cur).replace(/_/g, " ")), text: cur, events, ...(td.track_url ? { trackingUrl: td.track_url } : {}) };
  },
  async label(acc, sh) {
    return sh.labelUrl ? { url: sh.labelUrl } : null;
  },
  async cancel(acc, sh) {
    const { status, data } = await this.call(acc, "/cancel-order", { awbs: [sh.awb] });
    if (status >= 400) throw new Error(short(velErr(data)));
  },
};

/* ---------------- BigShip (Unified Outbound API, api.bigship.direct) ---------------- */
// login (username + password + access key → token, ~1 hour) → create-order (B2C) → courier-wise-shipment-cost →
// place-order (courier) → AWB. Labels come as a file from download-shipment-documents.
const bsMsg = (d) => (d && typeof d === "object" ? d.message || (d.errors ? JSON.stringify(d.errors) : "") || JSON.stringify(d) : String(d || "")).slice(0, 300);
const bigship = {
  title: "BigShip",
  fields: { credentials: ["username", "password", "accessKey"], options: ["warehouseId", "returnWarehouseId", "courierId", "categoryId"] },
  help: "BigShip → Settings → API: your login email/username, password and the API access key. Warehouse ID = the pickup address's ID in BigShip (Settings → Warehouses). Courier ID is optional (blank = choose per order, cheapest first).",
  base: (acc) => (acc.baseUrl || "https://api.bigship.direct").replace(/\/$/, ""),
  async token(acc) {
    if (acc.token && acc.tokenExpires > new Date()) return acc.token;
    need(acc, ["username", "password", "accessKey"]);
    const { status, data } = await request(`${this.base(acc)}/api/outbound/login`, {
      method: "POST",
      json: { username: acc.credentials.username, password: acc.credentials.password, access_key: acc.credentials.accessKey },
      timeout: 20000,
    });
    const tok = data?.data?.token;
    if (!tok) throw new Error(`BigShip login failed (${status}): ${bsMsg(data)}`);
    acc.token = tok;
    acc.tokenExpires = new Date(Date.now() + 50 * 60000);
    await acc.save();
    return tok;
  },
  async call(acc, path, { method = "POST", json, query, form } = {}) {
    const tok = await this.token(acc);
    const qs = query ? `?${new URLSearchParams(query)}` : "";
    // form: multipart (place-order); fetch sets the boundary itself.
    const res = await request(`${this.base(acc)}/api/outbound/${path}${qs}`, { method, ...(form ? { raw: form } : { json }), headers: { authorization: `Bearer ${tok}` }, timeout: 40000 });
    if (res.status === 401 || res.status === 403) {
      acc.tokenExpires = new Date(0);
      await acc.save().catch(() => {});
      throw new Error("BigShip session expired; try again");
    }
    return res;
  },
  async book(acc, s, manual = {}) {
    need2(acc, ["warehouseId"]);
    const c = s.consignee;
    const wh = parseInt(acc.options.warehouseId, 10);
    const cod = s.cod ? r2(s.codAmount) : 0;
    // BigShip: the invoice amount must equal the products' total, so shipping charged to the customer is a line too.
    const lines = s.items.map((i) => ({ name: i.name, hsn: i.hsn || "", qty: i.quantity, unit: r2(i.price), total: r2(i.price * i.quantity) }));
    const extra = r2(r2(s.value) - lines.reduce((t, l) => t + l.total, 0));
    if (extra >= 1) lines.push({ name: "Shipping & handling", hsn: "", qty: 1, unit: extra, total: extra });
    const tot = r2(lines.reduce((t, l) => t + l.total, 0)) || 1;
    let left = cod;
    const products = lines.map((l, n) => {
      const col = n === lines.length - 1 ? r2(left) : r2(Math.min(l.total, (cod * l.total) / tot));
      left = r2(left - col);
      return { productName: l.name.slice(0, 100), hsn: l.hsn, qty: String(l.qty), amount: String(l.unit), totalAmount: l.total, collectableAmount: s.cod ? col : 0, categoryId: String(acc.options.categoryId || "1") };
    });
    const intDim = (v) => Math.max(1, Math.round(Number(v) || 10));
    const now = new Date().toISOString().replace("T", " ").slice(0, 19);
    // BigShip wants a new invoice number per order: booking the same order again (an earlier try that stopped after
    // the order was made, a cancelled shipment, a reship) gets "-2", "-3"… after it.
    const baseInv = String(s.invoiceNumber || s.reference).slice(0, 26);
    let o;
    for (let n = 1; n <= 6; n++) {
    o = await this.call(acc, "create-order", {
      json: {
        segment_type: "domestic_b2c",
        MasterOrderPickUpLocation: wh,
        MasterOrderReturnLocation: parseInt(acc.options.returnWarehouseId, 10) || wh,
        MasterOrderDate: now,
        MasterOrderPaymentMode: s.cod ? 2 : 1,
        OrderInvoiceNo: n === 1 ? baseInv : `${baseInv}-${n}`,
        MasterOrderInvoiceAmount: tot,
        MasterOrderShippingName: c.name,
        ...(c.email ? { MasterOrderShippingEmail: c.email } : {}),
        MasterOrderShippingMobileNo: c.phone,
        MasterOrderShippingAddress: c.address1,
        MasterOrderShippingAddress2: c.address2 || "",
        MasterOrderShippingLandmark: "",
        MasterOrderShippingZipCode: c.pincode,
        MasterOrderShippingCountry: "India",
        MasterOrderShippingState: c.stateName,
        MasterOrderShippingCity: c.city,
        totalNumOfBoxes: 1,
        boxes: [{ weight_unit: "kg", dimension_unit: "cm", noOfBoxes: 1, dimensions: [{ length: intDim(s.length), breadth: intDim(s.breadth), height: intDim(s.height), weight: Math.max(1, Math.ceil(Number(s.weight) || 0.5)) }], products }],
      },
    });
      if (o.data?.status || !/invoice\s*number.*unique|unique.*invoice/i.test(bsMsg(o.data))) break;
    }
    const orderId = o.data?.data?.CustomGlobalOrderId;
    if (!o.data?.status || !orderId) throw new Error(`BigShip didn't create the order (${o.status}): ${bsMsg(o.data)}`);
    const refs = { orderId: String(orderId) };
    const r = await this.call(acc, "courier-wise-shipment-cost", { json: { MasterCustomOrderId: String(orderId) } });
    const rates = (r.data?.data?.calculatedRates || []).map((x) => ({ id: parseInt(x.courierId, 10), name: x.courierName, total: Number(String(x.total ?? x.total_freight ?? "").replace(/[^0-9.]/g, "")) || 0 }));
    if (!rates.length) throw new Error(`BigShip created order ${orderId} but no courier serves ${c.pincode}: ${bsMsg(r.data)}`);
    const want = parseInt(manual.courierId || acc.options.courierId, 10);
    const pick = (want && rates.find((x) => x.id === want)) || [...rates].sort((a, b) => (a.total || 1e12) - (b.total || 1e12))[0];
    if (want && pick.id !== want) throw new Error(`BigShip order ${orderId}: courier ${want} isn't offered for ${c.pincode}`);
    const fd = new FormData();
    fd.append("MasterCustomOrderId", String(orderId));
    fd.append("courierId", String(pick.id));
    fd.append("riskTypeId", "2");
    const p = await this.call(acc, "place-order", { form: fd });
    if (!p.data?.status) throw new Error(`BigShip created order ${orderId} but couldn't book ${pick.name}: ${bsMsg(p.data)}`);
    refs.courierId = pick.id;
    let awb = p.data?.data?.awb_assigned ? String(p.data.data.awb_assigned) : "";
    for (const wait of [3000, 6000]) {
      if (awb) break;
      await new Promise((res) => setTimeout(res, wait));
      const d = await this.call(acc, "order-shipment-details", { method: "GET", query: { MasterCustomOrderId: String(orderId) } }).catch(() => null);
      awb = d?.data?.data?.getOrderDetails?.AwbNumber || "";
    }
    const courierName = `BigShip · ${pick.name}`;
    if (!awb) return { awb: `BIGSHIP-${orderId}`, courierName, refs: { ...refs, awbPending: true } };
    return { awb, courierName, refs };
  },
  async track(acc, sh) {
    const id = sh.refs?.orderId || String(sh.awb).replace(/^BIGSHIP-/, "");
    let extra = {};
    if (sh.refs?.awbPending) {
      const d = await this.call(acc, "order-shipment-details", { method: "GET", query: { MasterCustomOrderId: id } });
      const awb = d.data?.data?.getOrderDetails?.AwbNumber;
      if (!awb) return { status: "pending", text: "Booked — waiting for the AWB", events: [] };
      extra = { awb: String(awb), refs: { ...sh.refs, awbPending: false } };
    }
    const real = extra.awb || (/^BIGSHIP-/.test(sh.awb) ? "" : sh.awb);
    const { data } = await this.call(acc, "track-order", { method: "GET", query: sh.refs?.orderId || !real ? { CustomGlobalOrderId: id } : { TrackingNumber: real } });
    if (!data?.status) throw new Error(bsMsg(data));
    const d = data.data || {};
    const cur = d.order_status || d.tag || "";
    const events = (d.checkpoints || d.tracking_histories || []).map((e) => ({ at: new Date(String(e.checkpoint_time).replace(" ", "T") + (/[zZ+]/.test(e.checkpoint_time) ? "" : "+05:30")), status: [e.order_status, e.message].filter(Boolean).join(" — "), location: "" }));
    return { status: normStatus(cur), text: cur, events, ...extra };
  },
  async label(acc, sh) {
    const id = sh.refs?.orderId;
    if (!id) return null;
    const { data } = await this.call(acc, "download-shipment-documents", { method: "GET", query: { CustomGlobalOrderId: id, document_type: "label" } });
    const doc = data?.data?.AttachmentData;
    if (!doc) return null;
    return /^https?:\/\//.test(doc) ? { url: doc } : { pdf: Buffer.from(String(doc).replace(/^data:[^,]+,/, ""), "base64") };
  },
  async cancel(acc, sh) {
    const id = sh.refs?.orderId;
    if (!id) throw new Error("No BigShip order ID on this shipment");
    const { status, data } = await this.call(acc, "cancel-order", { json: { CustomGlobalOrderId: id } });
    if (status >= 400 || data?.status === false) throw new Error(bsMsg(data));
  },
};

/* ---------------- GatiVia (Auditrax merchant API, api.auditrax.in) ---------------- */
// One call books it (POST /shipments: order + courier + AWB, charge taken from the GatiVia wallet). The API has no
// label, cancel or reverse-pickup endpoints: OrdexaGo prints its own 4x6 label (or print GatiVia's from its panel),
// and cancels / reverse pickups are done in the GatiVia panel.
const gvErr = (d) => {
  const e = d?.error;
  if (e && typeof e === "object") return [e.message || e.code, e.details ? (typeof e.details === "object" ? JSON.stringify(e.details) : String(e.details)) : ""].filter(Boolean).join(" — ").slice(0, 300);
  return short(d?.message || d || "");
};
const gativia = {
  title: "GatiVia",
  fields: { credentials: ["apiKey"], options: ["warehouseId", "carrierId"] },
  help: "GatiVia panel → Developer / API → create an API key (atx_live_…). Warehouse ID is optional (blank = your default pickup warehouse in GatiVia). Carrier ID is optional (blank = cheapest carrier, or the one you pick when booking). Shipping charges come out of your GatiVia wallet, so keep it recharged.",
  base: (acc) => (acc.baseUrl || "https://api.auditrax.in").replace(/\/$/, ""),
  async call(acc, path, { method = "GET", json } = {}) {
    need(acc, ["apiKey"]);
    const res = await request(`${this.base(acc)}/api/v1${path}`, { method, headers: { "X-API-Key": String(acc.credentials.apiKey).trim() }, json, timeout: 40000 });
    if (res.status === 401) throw new Error("GatiVia rejected the API key — create a new one in the GatiVia panel and save it here");
    return res;
  },
  // A light call to check the key (Couriers → Save).
  async token(acc) {
    const { status, data } = await this.call(acc, `/carriers${acc.options?.warehouseId ? `?warehouseId=${encodeURIComponent(acc.options.warehouseId)}` : ""}`);
    if (status >= 400 || data?.success === false) throw new Error(`GatiVia: ${gvErr(data)}`);
    return "ok";
  },
  orderOf(s) {
    const c = s.consignee;
    const addr = { name: c.name, phone: c.phone, ...(c.email ? { email: c.email } : {}), addressLine1: c.address1 || c.address2, ...(c.address1 && c.address2 ? { addressLine2: c.address2 } : {}), city: c.city, state: c.stateName, pincode: String(c.pincode), country: "India" };
    return {
      orderNumber: s.reference,
      customerName: c.name,
      customerPhone: c.phone,
      ...(c.email ? { customerEmail: c.email } : {}),
      paymentMethod: s.cod ? "COD" : "PREPAID",
      totalAmount: r2(s.cod ? s.codAmount : s.value),
      weightKg: Number(s.weight) || 0.5,
      shippingAddress: addr,
      items: s.items.map((i) => ({ name: i.name, ...(i.sku ? { sku: i.sku } : {}), quantity: i.quantity, price: r2(i.price), ...(i.hsn ? { hsn: String(i.hsn) } : {}) })),
      metadata: { source: "OrdexaGo", ...(s.invoiceNumber ? { invoiceNumber: s.invoiceNumber } : {}), orderValue: r2(s.value) },
    };
  },
  async book(acc, s, manual = {}) {
    const carrierId = String(manual.courierId || acc.options?.carrierId || "");
    const { status, data } = await this.call(acc, "/shipments", {
      method: "POST",
      json: {
        order: this.orderOf(s),
        ...(acc.options?.warehouseId ? { warehouseId: acc.options.warehouseId } : {}),
        ...(carrierId ? { carrierId } : {}),
        length: s.length,
        breadth: s.breadth,
        height: s.height,
        weightKg: Number(s.weight) || 0.5,
      },
    });
    const d = data?.data || {};
    if (status >= 400 || data?.success === false || !d.awb_number) throw new Error(`GatiVia didn't book it (${status}): ${gvErr(data)}`);
    return { awb: String(d.awb_number), courierName: d.courier_name || "GatiVia", trackingUrl: /^https?:\/\//i.test(d.tracking_url || "") ? d.tracking_url : "", refs: { orderId: d.order_id, shipmentId: d.shipment_id, courierCode: d.courier_code || "", charge: d.shipping_cost ?? "" } };
  },
  async track(acc, sh) {
    const { status, data } = await this.call(acc, `/shipments/${encodeURIComponent(sh.awb)}`);
    if (status >= 400 || data?.success === false) throw new Error(gvErr(data));
    const t = data?.data?.tracking || {};
    const cur = t.status || data?.data?.shipment?.shipmentStatus || "";
    const events = (t.activities || []).map((e) => ({ at: new Date(e.timestamp), status: e.status || e.description || "", location: e.location || "", ...(e.description ? { text: e.description } : {}) }));
    return { status: normStatus(String(cur).replace(/_/g, " ")), text: String(cur).replace(/_/g, " "), events };
  },
  async label() {
    return null; // no label API: OrdexaGo's own 4x6 label
  },
  async cancel(acc, sh) {
    throw new Error(`GatiVia's API can't cancel a shipment: cancel AWB ${sh.awb} in the GatiVia panel (app.gativia.in), then cancel it here as already cancelled at the courier`);
  },
};

/* ---------------- Shipway (app.shipway.com/api) ---------------- */
// Basic auth: Shipway login email + Licence key (Shipway → Profile → Manage profile). One call books it: v2orders with
// carrier_id (the courier picked when booking, the account's, or blank = Shipway's recommended one) returns the AWB
// and the label link. Cancel: /Cancel/ by AWB. Reverse pickups are done in the Shipway panel.
const SW_STATUS = { DEL: "Delivered", OFD: "Out for delivery", INT: "In transit", SCH: "Pickup scheduled", PKF: "Pickup failed", PCAN: "Pickup cancelled", NFI: "Pickup pending", RTO: "RTO", RTD: "RTO delivered", RTI: "RTO in transit", CAN: "Cancelled", UND: "Undelivered", NDR: "Undelivered" };
const swErr = (d) => (d && typeof d === "object" ? d.message || d.error || d.awb_response?.message || JSON.stringify(d) : String(d || "")).toString().slice(0, 300);
const shipway = {
  title: "Shipway",
  fields: { credentials: ["email", "licenceKey"], options: ["warehouseId", "returnWarehouseId", "carrierId"] },
  help: "Shipway login email + Licence key (Shipway → Profile → Manage profile). Warehouse ID: Shipway → Settings → Warehouses (the pickup address). Carrier ID is optional (blank = the courier you pick when booking, else Shipway's recommended one).",
  base: (acc) => (acc.baseUrl || "https://app.shipway.com").replace(/\/$/, ""),
  async call(acc, path, { method = "GET", json } = {}) {
    need(acc, ["email", "licenceKey"]);
    const auth = Buffer.from(`${String(acc.credentials.email).trim()}:${String(acc.credentials.licenceKey).trim()}`).toString("base64");
    const res = await request(`${this.base(acc)}/api/${path}`, { method, headers: { authorization: `Basic ${auth}` }, json, timeout: 40000 });
    if (res.status === 401) throw new Error("Shipway rejected the email / Licence key — check them in Shipway → Profile → Manage profile");
    return res;
  },
  // A light call to check the login (Couriers → Save).
  async token(acc) {
    const { status, data } = await this.call(acc, "getwarehouses");
    if (status >= 400 || data?.success === 0 || data?.success === false) throw new Error(`Shipway: ${swErr(data)}`);
    if (acc.options?.warehouseId && data?.message && typeof data.message === "object" && !data.message[String(acc.options.warehouseId)]) throw new Error(`Shipway: no warehouse with ID ${acc.options.warehouseId} — see Shipway → Settings → Warehouses`);
    return "ok";
  },
  orderOf(s, acc, reference, carrierId) {
    const c = s.consignee;
    const [first, ...rest] = String(c.name || "").trim().split(/\s+/);
    const addr = (p) => ({ [`${p}_address`]: c.address1 || c.address2 || "", [`${p}_address2`]: c.address1 && c.address2 ? c.address2 : "", [`${p}_city`]: c.city, [`${p}_state`]: c.stateName, [`${p}_country`]: "India", [`${p}_firstname`]: first || "", [`${p}_lastname`]: rest.join(" "), [`${p}_phone`]: c.phone, [`${p}_zipcode`]: String(c.pincode) });
    const at = new Date(s.orderDate.getTime() + 5.5 * 3600000).toISOString();
    return {
      order_id: reference,
      ...(carrierId ? { carrier_id: Number(carrierId) || carrierId } : {}),
      warehouse_id: String(acc.options.warehouseId),
      return_warehouse_id: String(acc.options.returnWarehouseId || acc.options.warehouseId),
      ...(s.ewaybill ? { ewaybill: s.ewaybill } : {}),
      products: s.items.map((i) => ({ product: i.name, price: String(r2(i.price)), product_code: i.sku || i.name.slice(0, 40), product_quantity: String(i.quantity), discount: "0" })),
      discount: "0",
      shipping: "0",
      order_total: String(r2(s.cod ? s.codAmount : s.value)),
      payment_type: s.cod ? "C" : "P",
      email: c.email || "",
      ...addr("billing"),
      ...addr("shipping"),
      order_weight: String(Math.max(1, Math.round((Number(s.weight) || 0.5) * 1000))),
      box_length: String(Math.max(1, Math.round(s.length || 10))),
      box_breadth: String(Math.max(1, Math.round(s.breadth || 10))),
      box_height: String(Math.max(1, Math.round(s.height || 10))),
      order_date: `${at.slice(0, 10)} ${at.slice(11, 19)}`,
      ...(s.invoiceNumber ? { invoice_number: String(s.invoiceNumber) } : {}),
    };
  },
  async book(acc, s, manual = {}) {
    need2(acc, ["warehouseId"]);
    const carrierId = String(manual.courierId || acc.options?.carrierId || "");
    // An order number Shipway already has (booked and cancelled before) gets -2, -3… like BigShip
    for (let n = 1; n <= 5; n++) {
      const reference = n === 1 ? s.reference : `${s.reference}-${n}`;
      const { status, data } = await this.call(acc, "v2orders", { method: "POST", json: this.orderOf(s, acc, reference, carrierId) });
      const a = data?.awb_response || {};
      if (a.AWB) return { awb: String(a.AWB), courierName: a.courier_name || "Shipway", labelUrl: /^https?:\/\//i.test(a.shipping_url || "") ? a.shipping_url : "", refs: { orderId: reference, carrierId: String(a.carrier_id || carrierId || "") } };
      const msg = swErr(data?.success === false || status >= 400 ? data : a.message ? a : data);
      if (/already exist|duplicate/i.test(msg) && n < 5) continue;
      if (data?.success && !a.AWB) throw new Error(`Shipway took order ${reference} but gave no AWB: ${swErr(a.message ? a : data)} — assign the courier in the Shipway panel, or cancel it there and book again`);
      throw new Error(`Shipway didn't book it (${status}): ${msg}`);
    }
  },
  async track(acc, sh) {
    const { status, data } = await this.call(acc, `tracking?awb_numbers=${encodeURIComponent(sh.awb)}&tracking_history=1`);
    if (status >= 400) throw new Error(swErr(data));
    const row = (Array.isArray(data) ? data : []).find((x) => String(x.awb) === String(sh.awb)) || (Array.isArray(data) ? data[0] : null) || {};
    const t = row.tracking_details || {};
    const d = (t.shipment_details || [])[0] || {};
    const code = String(t.shipment_status || "").toUpperCase();
    const text = d.current_status || SW_STATUS[code] || code;
    const events = (t.tracking_history || []).map((e) => ({ at: new Date(String(e.timestamp || "").replace(" ", "T") + (/[+Z]/.test(String(e.timestamp || "").slice(10)) ? "" : "+05:30")), status: e.status || "", location: e.location || "", ...(e.remarks ? { text: e.remarks } : {}) }));
    const st = SW_STATUS[code] ? normStatus(SW_STATUS[code]) : normStatus(text);
    return { status: st, text, events, ...(/^https?:\/\//i.test(t.track_url || "") ? { trackingUrl: t.track_url } : {}) };
  },
  async label(acc, sh) {
    return sh.labelUrl ? { url: sh.labelUrl } : null;
  },
  async cancel(acc, sh) {
    const { status, data } = await this.call(acc, "Cancel/", { method: "POST", json: { awb_number: [String(sh.awb)] } });
    if (status >= 400 || data?.success === false || data?.error === true) throw new Error(swErr(data));
    if (String(data?.shipment_failed_tracking_numbers || "").includes(String(sh.awb)) || String(data?.invalid_tracking_numbers || "").includes(String(sh.awb))) throw new Error(`Shipway couldn't cancel AWB ${sh.awb}: ${swErr(data)}`);
  },
};

const CARRIERS = { shiprocket, shiprocket_cargo, velocity, bigship, gativia, shipway, delhivery, bluedart, dtdc, shadowfax, custom };

// Amount to collect on delivery: all of a COD order, the unpaid part of a partly paid one.
function codOf(order) {
  if (order.paymentMode === "prepaid") return 0;
  if (order.codAmount > 0) return r2(order.codAmount);
  return order.paymentMode === "cod" ? r2(order.outstanding > 0 ? order.outstanding : order.total) : 0;
}

// The courier's order reference: the order number, plus -2, -3… after earlier bookings were cancelled.
function refOf(order) {
  const base = String(order.name || order.orderNumber).replace(/^#/, "");
  const cancelled = Math.max((order.cancelledShipments || []).length, (String(order.remarks || "").match(/Shipment .+ cancelled on/g) || []).length);
  return cancelled ? `${base}-${cancelled + 1}` : base;
}

// Everything a carrier needs, from a Shopify order.
function shipmentFrom(order, org, pkg, itemMap = new Map()) {
  const a = order.shippingAddress || {};
  const items = order.lines.filter((l) => l.quantity > 0).map((l) => ({ name: l.variantTitle ? `${l.title} - ${l.variantTitle}` : l.title, sku: l.sku, quantity: l.quantity, price: l.quantity ? r2(l.total / l.quantity) : 0, hsn: itemMap.get(String(l.item))?.hsnSac || l.hsn || "", taxRate: itemMap.get(String(l.item))?.taxRate ?? (l.shopifyTaxRate || 0), category: l.productType || "" }));
  const orgAddr = org.address || {};
  return {
    reference: refOf(order),
    orderDate: order.orderDate,
    cod: codOf(order) > 0,
    codAmount: codOf(order),
    prepaidAmount: r2(order.prepaidAmount || 0),
    value: r2(order.total),
    invoiceNumber: order.invoiceNumber || "",
    invoiceId: order.invoice ? String(order.invoice) : "",
    invoiceOrg: String(order.invoiceOrg || org._id || ""),
    description: items.map((i) => i.name).join(", ").slice(0, 100) || "Goods",
    items,
    weight: Number(pkg.weight) || 0.5,
    length: Number(pkg.length) || 10,
    breadth: Number(pkg.breadth) || 10,
    height: Number(pkg.height) || 10,
    consignee: { name: a.name || order.customer?.name || "Customer", phone: phone10(a.phone || order.customer?.phone), email: order.customer?.email || "", address1: a.address1 || "", address2: a.address2 || "", city: a.city || "", state: a.state, stateName: a.province || stateName(a.state), pincode: a.zip || "" },
    seller: { name: org.name, gstin: org.gstin || "", address: [orgAddr.street, orgAddr.city, orgAddr.pincode].filter(Boolean).join(", "), stateName: stateName(org.state) },
  };
}

function checkShipment(s) {
  const c = s.consignee;
  const miss = [];
  if (!c.address1) miss.push("address");
  if (!/^\d{6}$/.test(c.pincode)) miss.push("6-digit pincode");
  if (c.phone.length !== 10) miss.push("10-digit phone");
  if (!c.city) miss.push("city");
  if (miss.length) throw new Error(`Shipping address is missing: ${miss.join(", ")} — fix it in Shopify and sync again`);
}

module.exports = {
  bdRef,
  bdInvoice, handedOver, CARRIERS, shipmentFrom, checkShipment, normStatus, stateName, codOf };
