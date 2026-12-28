/**
 * Pincode serviceability and expected courier charges.
 * Each courier's API is asked first (live serviceability, and the rate where the API has one).
 * When the API gives no rate, the courier's manual rate card is used.
 *
 * Quote input q: { from, to, weight (kg), length, breadth, height (cm), cod, codAmount, value }
 * Result: { serviceable: true | false | null (couldn't check), charge, source: "api" | "rate card", etd, note, options[] }
 */
const { request, short } = require("./http");
const { CARRIERS } = require("./index");

const r2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const qs = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== "")).toString();
const yes = (v) => (v === undefined || v === null || v === "" ? null : /^(y|yes|true|1)$/i.test(String(v)));

/* ---------------- rate card (same format and maths as the Maganova/BillFlow calculator) ---------------- */
// acc.rateCard = { enabled, rate_type: "slab"|"per_kg", volumetric_divisor, default_zone,
//   zones: [{ zone, slabs: [{ up_to_kg, price }], additional_per_kg, per_kg_rate }],
//   extras: { fuel_surcharge_pct, docket_charge, ecc_charge, ecc_slabs, owsp_slabs, ecc_districts: [{state, district}],
//             ras_states, ras_per_kg, gst_pct, cod_flat, cod_pct, idc_pct, efss_pct, fov_pct,
//             custom1_label, custom1_type: fixed|pct_freight|pct_value, custom1_value, custom2_… } }
// Pincode lists (zone / edl / ecc) are in CourierPincode.
const num = (v) => Number(v) || 0;

function volumetricWeight(l, w, h, divisor) {
  if (divisor <= 0 || l * w * h <= 0) return 0;
  return (l * w * h) / divisor;
}

// Chargeable weight: the higher of dead and volumetric, rounded UP to a whole kg.
function chargeableWeight(q, rc = {}) {
  const divisor = num(rc.volumetric_divisor) || 5000;
  const volumetric = volumetricWeight(num(q.length), num(q.breadth), num(q.height), divisor);
  return { weight: Math.ceil(Math.max(num(q.weight), volumetric)), volumetric: r2(volumetric), divisor };
}

// rate_type per_kg → weight × per_kg_rate. slab → the lowest of: each slab's price (weight within it)
// or its price + excess kg × additional_per_kg.
function slabFreight(cw, zoneRate, rateType) {
  if (rateType === "per_kg") return cw * num(zoneRate.per_kg_rate);
  const slabs = [...(zoneRate.slabs || [])].sort((a, b) => num(a.up_to_kg) - num(b.up_to_kg));
  if (!slabs.length) return 0;
  const add = num(zoneRate.additional_per_kg);
  return Math.min(...slabs.map((s) => (cw <= num(s.up_to_kg) ? num(s.price) : num(s.price) + (cw - num(s.up_to_kg)) * add)));
}

const nrm = (s) => String(s || "").split(/\s+/).filter(Boolean).join(" ").toLowerCase();
const stripAlias = (n) => (n.includes("(") && n.includes(")") ? n.split("(")[0].trim() : n.trim());
const extractAlias = (n) => (n.includes("(") && n.includes(")") ? n.split("(").slice(1).join("(").split(")")[0].trim() : "");
const slabPrice = (slabs, cw) => {
  const sorted = [...slabs].sort((a, b) => num(a.up_to_kg) - num(b.up_to_kg));
  const hit = sorted.find((s) => cw <= num(s.up_to_kg));
  return num((hit || sorted[sorted.length - 1]).price);
};

/**
 * The charge for one shipment from a rate card (pure; lookups already done).
 * ctx: { zone, cw, orderValue, isCod, destState, destDistrict, eccListed, eccListConfigured }
 */
function computeRateCard(rc, ctx) {
  const zoneRate = (rc.zones || []).find((z) => z.zone === ctx.zone);
  if (!zoneRate) return { error: `No rate set for zone '${ctx.zone}'` };
  const cw = ctx.cw;
  const x = rc.extras || {};
  const freight = slabFreight(cw, zoneRate, rc.rate_type || "slab");
  let fuel = (freight * num(x.fuel_surcharge_pct)) / 100;
  const docket = num(x.docket_charge);

  // ECC: destination district in the courier's list (or the pincode in its ECC list)
  let ecc = 0;
  let eccMatched = false;
  const eccDistricts = x.ecc_districts || [];
  if (eccDistricts.length && ctx.destDistrict) {
    const d = nrm(ctx.destDistrict);
    const st = nrm(ctx.destState);
    eccMatched = eccDistricts.some((e) => {
      const ed = e.district || "";
      const alias = nrm(extractAlias(ed));
      if (d !== nrm(stripAlias(ed)) && !(alias && d === alias)) return false;
      const es = nrm(e.state);
      return !es || st === es;
    });
  }
  if (!eccMatched && ctx.eccListConfigured) eccMatched = !!ctx.eccListed;
  if (eccMatched) ecc = (x.ecc_slabs || []).length ? slabPrice(x.ecc_slabs, cw) : num(x.ecc_charge);
  else if (!(eccDistricts.length || ctx.eccListConfigured)) ecc = num(x.ecc_charge); // nothing set up → flat fee

  // OWSP: over-weight surcharge slabs, on every shipment
  const owsp = (x.owsp_slabs || []).length ? slabPrice(x.owsp_slabs, cw) : 0;

  // RAS: per kg for chosen destination states
  let ras = 0;
  const rasStates = (x.ras_states || []).filter((s) => typeof s === "string");
  if (num(x.ras_per_kg) > 0 && rasStates.length && ctx.destState && rasStates.map(nrm).includes(nrm(ctx.destState))) ras = num(x.ras_per_kg) * cw;

  const value = num(ctx.orderValue);
  const idc = (freight * num(x.idc_pct)) / 100;
  const efss = (freight * num(x.efss_pct)) / 100;
  const fov = (value * num(x.fov_pct)) / 100;
  const custom = (t, v) => {
    v = num(v);
    if (v <= 0) return 0;
    if (t === "pct_freight") return (freight * v) / 100;
    if (t === "pct_value") return (value * v) / 100;
    return v;
  };
  const custom1 = custom(x.custom1_type || "fixed", x.custom1_value);
  const custom2 = custom(x.custom2_type || "fixed", x.custom2_value);
  const cod = ctx.isCod ? Math.max(num(x.cod_flat), (value * num(x.cod_pct)) / 100) : 0;
  // Some couriers (DTDC franchises) put the fuel surcharge on freight + COD charge.
  if (x.fuel_on_cod && cod > 0) fuel += (cod * num(x.fuel_surcharge_pct)) / 100;

  const taxable = freight + fuel + docket + ecc + owsp + ras + idc + efss + fov + custom1 + custom2 + cod;
  const gst = (taxable * (x.gst_pct === undefined || x.gst_pct === "" || x.gst_pct === null ? 18 : num(x.gst_pct))) / 100;
  return {
    zone: ctx.zone,
    chargeableWeight: cw,
    breakdown: {
      freight: r2(freight),
      fuel_surcharge: r2(fuel),
      docket: r2(docket),
      ecc: r2(ecc),
      owsp: r2(owsp),
      ras: r2(ras),
      idc: r2(idc),
      efss: r2(efss),
      fov: r2(fov),
      custom1: custom1 > 0 ? { label: x.custom1_label || "Custom 1", amount: r2(custom1) } : null,
      custom2: custom2 > 0 ? { label: x.custom2_label || "Custom 2", amount: r2(custom2) } : null,
      cod_charge: r2(cod),
      gst: r2(gst),
    },
    total: r2(taxable + gst),
  };
}

const rateCardOn = (acc) => !!acc.rateCard?.enabled && Array.isArray(acc.rateCard.zones) && acc.rateCard.zones.length > 0;

// Pincode → state and district, cached.
async function locatePincode(pincode) {
  const PincodeLookup = require("../../models/PincodeLookup");
  if (!/^\d{6}$/.test(pincode || "")) return {};
  const hit = await PincodeLookup.findOne({ pincode }).lean();
  if (hit) return { state: hit.state, district: hit.district };
  let state = null;
  let district = null;
  try {
    const { data } = await request(`https://api.postalpincode.in/pincode/${pincode}`, { timeout: 10000 });
    const e = Array.isArray(data) ? data[0] : data?.["0"] || {};
    const po = e?.PostOffice?.[0];
    if (e?.Status === "Success" && po) [state, district] = [(po.State || "").trim() || null, (po.District || "").trim() || null];
  } catch {}
  await PincodeLookup.updateOne({ pincode }, { pincode, state, district, at: new Date() }, { upsert: true }).catch(() => {});
  return { state, district };
}

// Count / find in a courier's pincode lists (zone, edl, ecc).
async function listInfo(acc, kind, pincode) {
  const CourierPincode = require("../../models/CourierPincode");
  const configured = !!(await CourierPincode.exists({ account: acc._id, kind }));
  if (!configured) return { configured: false };
  const row = await CourierPincode.findOne({ account: acc._id, kind, pincode }).lean();
  return { configured: true, row };
}

// The rate card quote, with the zone from the courier's pincode list (or its default zone).
async function rateCardQuote(acc, q, cw) {
  const rc = acc.rateCard;
  const zl = await listInfo(acc, "zone", q.to);
  let zone;
  if (!zl.configured) {
    zone = rc.default_zone;
    if (!zone) return { error: "No pincode list uploaded and no default zone set" };
  } else {
    if (!zl.row) return { notListed: true, error: `${q.to} isn't in ${acc.name}'s pincode list` };
    zone = zl.row.zone;
  }
  const [loc, ecc] = await Promise.all([locatePincode(q.to), listInfo(acc, "ecc", q.to)]);
  const r = computeRateCard(rc, { zone, cw, orderValue: q.value, isCod: q.cod, destState: loc.state, destDistrict: loc.district, eccListed: !!ecc.row, eccListConfigured: ecc.configured });
  return { ...r, listed: zl.configured, destState: loc.state, destDistrict: loc.district };
}

/* ---------------- courier APIs ---------------- */
const QUOTES = {
  async shiprocket(acc, q) {
    const c = CARRIERS.shiprocket;
    if (!q.from) return { serviceable: null, note: "Add the pickup pincode to this courier (Store Settings → Couriers) to check rates" };
    const { status, data } = await c.call(acc, `/courier/serviceability/?${qs({ pickup_postcode: q.from, delivery_postcode: q.to, weight: q.weight, cod: q.cod ? 1 : 0, declared_value: q.value, length: q.length, breadth: q.breadth, height: q.height, ...(q.reverse ? { is_return: 1 } : {}) })}`);
    const list = data.data?.available_courier_companies || [];
    if (!list.length) {
      if (status === 404 || data.status === 404 || /not serviceable|no courier/i.test(data.message || "")) return { serviceable: false, note: data.message || "No courier serves this pincode" };
      throw new Error(data.message || `Shiprocket rate check failed (${status})`);
    }
    const options = list
      .map((x) => ({ courierId: String(x.courier_company_id), name: x.courier_name, charge: r2(x.rate ?? x.freight_charge), etd: x.etd || (x.estimated_delivery_days ? `${x.estimated_delivery_days} days` : "") }))
      .filter((o) => o.charge > 0)
      .sort((a, b) => a.charge - b.charge);
    const want = acc.options?.courierId ? String(acc.options.courierId) : String(data.data?.recommended_courier_company_id || data.data?.shiprocket_recommended_courier_id || "");
    if (acc.options?.courierId && !options.some((o) => o.courierId === want)) return { serviceable: false, note: `Your chosen Shiprocket courier (ID ${want}) doesn't serve this pincode`, options };
    const pick = options.find((o) => o.courierId === want) || options[0];
    return { serviceable: true, charge: pick?.charge, etd: pick?.etd, courierName: pick?.name, courierId: pick?.courierId, options: options.slice(0, 8) };
  },

  async delhivery(acc, q) {
    const c = CARRIERS.delhivery;
    if (!acc.credentials?.token) return { serviceable: null, note: "Add the API token" };
    const { data } = await request(`${c.base(acc)}/c/api/pin-codes/json/?filter_codes=${q.to}`, { headers: c.h(acc), timeout: 12000 });
    if (!Array.isArray(data.delivery_codes)) throw new Error(data.detail || data.error || "Delhivery pincode check failed");
    const pc = data.delivery_codes[0]?.postal_code;
    if (!pc) return { serviceable: false, note: `Delhivery doesn't deliver to ${q.to}` };
    if (/embargo/i.test(pc.remarks || "")) return { serviceable: false, note: `Delhivery: ${q.to} is under embargo` };
    if (q.cod && yes(pc.cod) === false && yes(pc.cash) !== true) return { serviceable: false, note: `Delhivery: no COD to ${q.to}` };
    if (!q.cod && yes(pc.pre_paid) === false) return { serviceable: false, note: `Delhivery: no prepaid delivery to ${q.to}` };
    const out = { serviceable: true };
    if (q.from) {
      const md = /express/i.test(acc.options?.shippingMode || "") ? "E" : "S";
      const r = await request(`${c.base(acc)}/api/kinko/v1/invoice/charges/.json?${qs({ md, ss: "Delivered", d_pin: q.to, o_pin: q.from, cgm: Math.round(q.cw * 1000), pt: q.cod ? "COD" : "Pre-paid", cod: q.cod ? q.codAmount : undefined, l: q.length > 0 ? Math.round(q.length) : undefined, b: q.breadth > 0 ? Math.round(q.breadth) : undefined, h: q.height > 0 ? Math.round(q.height) : undefined })}`, { headers: c.h(acc), timeout: 12000 }).catch(() => null);
      const row = Array.isArray(r?.data) ? r.data[0] : r?.data && typeof r.data === "object" ? r.data : null;
      const total = Number(row?.total_amount || row?.gross_amount || 0);
      if (total > 0) {
        out.charge = r2(total);
        const gross = Number(row.gross_amount || 0);
        out.breakdown = { freight: r2(gross), cod_charge: r2(row.cod_charges || 0), gst: r2(row.tax_value ?? total - gross) };
        out.zone = String(row.zone || "");
      }
    }
    return out;
  },

  async bluedart(acc, q) {
    const c = CARRIERS.bluedart;
    if (!acc.credentials?.loginId || !acc.credentials?.licenceKey || !acc.credentials?.clientId) return { serviceable: null, note: "Add the Blue Dart credentials" };
    const tok = await c.token(acc);
    const { data } = await request(`${c.base(acc)}/finder/v1/GetServicesforPincode`, { method: "POST", headers: { JWTToken: tok }, json: { pinCode: q.to, profile: c.profile(acc) }, timeout: 12000 });
    const r = data.GetServicesforPincodeResult || data;
    if (r.IsError) {
      if (/invalid|not.*servic|no record/i.test(r.ErrorMessage || "")) return { serviceable: false, note: `Blue Dart: ${r.ErrorMessage}` };
      throw new Error(r.ErrorMessage || short(data));
    }
    const surface = (acc.options?.productCode || "A") === "E";
    const key = `eTail${q.cod ? "COD" : "PrePaid"}${surface ? "Ground" : "Air"}Inbound`;
    let ok = yes(r[key]);
    if (ok === null) ok = yes(surface ? r.GroundInbound : r.ApexInbound);
    return ok === false ? { serviceable: false, note: `Blue Dart: no ${q.cod ? "COD" : "prepaid"} ${surface ? "surface" : "air"} service to ${q.to}` } : { serviceable: ok };
  },

  async dtdc(acc, q) {
    if (!q.from) return { serviceable: null, note: "Add the pickup pincode to check serviceability" };
    const url = acc.options?.pincodeUrl || "https://smarttrack.ctbsplus.dtdc.com/ratecalapi/PincodeApiCall";
    const { status, data } = await request(url, { method: "POST", json: { orgPincode: q.from, desPincode: q.to }, timeout: 12000 });
    const z = data.ZIPCODE_RESP?.[0];
    if (!z) throw new Error(`DTDC pincode check failed (${status})`);
    const flag = yes(z.SERVFLAG);
    if (flag === false) return { serviceable: false, note: z.MESSAGE && !/success/i.test(z.MESSAGE) ? `DTDC: ${z.MESSAGE}` : `DTDC doesn't deliver to ${q.to}` };
    return { serviceable: flag };
  },

  // Shiprocket Cargo's rate calculator: every carrier on the route, ordered by the account's courier rules.
  async shiprocket_cargo(acc, q) {
    const c = CARRIERS.shiprocket_cargo;
    if (!q.from) return { serviceable: null, note: "Add the pickup pincode to this courier to check rates" };
    const { stateName } = require("./index");
    const pk = c.packages(q);
    const { status, data } = await c.call(acc, "/api/shipment/charges/", {
      method: "POST",
      timeout: 14000,
      json: {
        from_pincode: q.from,
        from_city: q.fromCity || "-",
        from_state: stateName(q.fromState) || "-",
        to_pincode: q.to,
        to_city: q.toCity || "-",
        to_state: q.toState || "-",
        quantity: pk.length,
        invoice_value: Math.max(1, r2(q.value)),
        is_cod: !!q.cod,
        ...(q.cod ? { cod_amount: Math.max(1, r2(q.codAmount)) } : {}),
        packaging_unit_details: pk,
      },
    });
    if (status >= 400) throw new Error(typeof data === "object" ? Object.values(data).flat().join("; ").slice(0, 200) : `rate check failed (${status})`);
    const options = Object.entries(data || {})
      .filter(([k, v]) => k !== "success" && v && typeof v === "object" && v.id)
      .map(([, v]) => ({
        courierId: `${v.id}:${v.mode_id}`,
        name: `${v.delivery_partner} (${v.mode_name})`,
        charge: Number(v.rates) > 0 ? r2(v.rates) : null,
        etd: "",
        breakdown: v.working ? { freight: r2(v.working.freight || 0), fuel_surcharge: r2(v.working.fsc || 0), gst: r2(v.working.gst || 0) } : undefined,
        zone: v.working?.recipient_zone || "",
      }))
      .filter((o) => o.charge != null);
    if (!options.length) return { serviceable: false, note: `Shiprocket Cargo has no carrier for ${q.to}` };
    const want = String(acc.options?.deliveryPartnerId || "");
    const pick = (want && options.find((o) => o.courierId.split(":")[0] === want)) || options[0];
    return { serviceable: true, charge: pick.charge, courierName: pick.name, courierId: pick.courierId, breakdown: pick.breakdown, zone: pick.zone, options: options.slice(0, 8) };
  },

  // Velocity's rate API: every courier on the route with its forward charge (weight in grams).
  async velocity(acc, q) {
    const c = CARRIERS.velocity;
    if (!q.from) return { serviceable: null, note: "Add the pickup pincode to this courier to check rates" };
    const { short } = require("./http");
    const { status, data } = await c.call(acc, "/rates", {
      journey_type: "forward",
      origin_pincode: String(q.from),
      destination_pincode: String(q.to),
      dead_weight: Math.max(1, Math.round((Number(q.weight) || 0.5) * 1000)),
      length: Number(q.length) || 10,
      width: Number(q.breadth) || 10,
      height: Number(q.height) || 10,
      payment_method: q.cod ? "cod" : "prepaid",
      shipment_value: Math.max(1, r2(q.cod ? q.codAmount || q.value : q.value)),
    });
    const res = data?.result || data?.payload || data || {};
    const list = res.serviceable_couriers || res.couriers || res.serviceability_results || (Array.isArray(res) ? res : []);
    const num = (v) => Number(String(v ?? "").replace(/[^0-9.]/g, "")) || 0;
    const options = list
      .filter((x) => x && (x.carrier_id || x.id))
      .map((x) => {
        const ch = x.charges || {};
        const total = num(ch.total_forward_charges ?? ch.total_charges ?? ch.total ?? x.total_charges ?? x.rate ?? x.charge);
        const txt = (v) => (v == null ? "" : typeof v === "object" ? Object.values(v).filter((y) => typeof y !== "object").join(" ") : String(v));
        const ed = x.expected_delivery;
        return {
          courierId: txt(x.carrier_id || x.id),
          name: txt(x.carrier_name || x.carrier_code || x.name || x.carrier_id),
          charge: total > 0 ? r2(total + num(x.platform_fee)) : null,
          etd: txt(ed && typeof ed === "object" ? ed.delivery || ed.edd || "" : ed),
          breakdown: total > 0 ? { freight: r2(num(ch.forward_freight_charges)), cod_charge: r2(num(ch.cod_charges)) } : undefined,
        };
      })
      .sort((a, b) => (a.charge ?? 1e12) - (b.charge ?? 1e12));
    if (!options.length) {
      // The rate API gave nothing usable: ask the serviceability API, and show what Velocity said.
      const sv = await c
        .call(acc, "/serviceability", { from: String(q.from), to: String(q.to), payment_mode: q.cod ? "cod" : "prepaid", shipment_type: "forward" })
        .catch(() => null);
      const sl = sv?.data?.result?.serviceability_results || [];
      if (sl.length) {
        const opts = sl.map((x) => ({ courierId: String(x.carrier_id), name: String(x.carrier_name || x.carrier_id), charge: null, etd: "" }));
        const want = String(acc.options?.carrierId || "");
        const pick = opts.find((o) => o.courierId === want) || opts[0];
        return { serviceable: true, courierName: pick.name, courierId: pick.courierId, options: opts.slice(0, 8), note: `Velocity serves ${q.to}; no rate given (${short(data?.message || data?.error || data).slice(0, 120)})` };
      }
      const why = data?.message || data?.error || data?.errors || data;
      if (status >= 400 || data?.status === "FAILURE" || data?.status === 0) throw new Error(short(why).slice(0, 200));
      return { serviceable: false, note: `Velocity has no courier for ${q.to} at ${q.weight} kg (${short(why).slice(0, 150)})` };
    }
    const want = String(acc.options?.carrierId || "");
    if (want && !options.some((o) => o.courierId === want)) return { serviceable: false, note: `Your chosen Velocity carrier (${want}) doesn't serve ${q.to}`, options };
    const pick = options.find((o) => o.courierId === want) || options[0];
    return { serviceable: true, charge: pick.charge ?? undefined, etd: pick.etd, courierName: pick.name, courierId: pick.courierId, breakdown: pick.breakdown, zone: String(res.shipment_details?.zone || ""), options: options.slice(0, 8) };
  },

  // BigShip's rate calculator (B2C, owner's risk): every courier with its total, cheapest first.
  async bigship(acc, q) {
    const c = CARRIERS.bigship;
    if (!q.from) return { serviceable: null, note: "Add the pickup pincode to this courier to check rates" };
    const { data } = await c.call(acc, "user-rate-calculator", {
      json: {
        segment_type: "domestic_b2c",
        sourcePincode: String(q.from),
        destPincode: String(q.to),
        invoiceValue: Math.max(1, r2(q.value)),
        paymentModeId: q.cod ? 2 : 1,
        ...(q.cod ? { codAmount: String(r2(q.codAmount)) } : {}),
        riskTypeId: 2,
        boxes: [{ box_length: Math.max(1, Math.round(q.length || 10)), box_width: Math.max(1, Math.round(q.breadth || 10)), box_height: Math.max(1, Math.round(q.height || 10)), box_dead_weight: Math.max(1, Math.ceil(Number(q.weight) || 0.5)), no_of_box: 1 }],
      },
    });
    if (data?.status === false) throw new Error(String(data.message || "rate check failed").slice(0, 200));
    const options = (Array.isArray(data?.data) ? data.data : [])
      .filter((x) => x && x.courier_partner_id && !x.restricted_pincode_message)
      .map((x) => ({ courierId: String(x.courier_partner_id), name: String(x.courierName || x.courier_partner_id), charge: Number(x.totalCharge) > 0 ? r2(x.totalCharge) : null, etd: x.tat ? `${x.tat} days` : "" }))
      .filter((o) => o.charge != null)
      .sort((a, b) => a.charge - b.charge);
    if (!options.length) return { serviceable: false, note: `BigShip has no courier for ${q.to}` };
    const want = String(acc.options?.courierId || "");
    const pick = options.find((o) => o.courierId === want) || options[0];
    return { serviceable: true, charge: pick.charge, etd: pick.etd, courierName: pick.name, courierId: pick.courierId, options: options.slice(0, 8) };
  },

  // GatiVia's rate API: every carrier on the route with the total taken from the wallet, cheapest first.
  async gativia(acc, q) {
    const c = CARRIERS.gativia;
    const { status, data } = await c.call(acc, "/carriers/rates", {
      method: "POST",
      json: {
        ...(acc.options?.warehouseId ? { warehouseId: acc.options.warehouseId } : {}),
        destinationPincode: String(q.to),
        weightKg: Math.max(0.1, Number(q.cw) || Number(q.weight) || 0.5),
        paymentMethod: q.cod ? "COD" : "PREPAID",
        orderAmount: Math.max(1, r2(q.cod ? q.codAmount || q.value : q.value)),
        shipmentType: q.reverse ? "REV" : "FWD",
      },
    });
    if (status >= 400 || data?.success === false) {
      const e = data?.error || {};
      throw new Error(String(e.message || e.code || data?.message || `rate check failed (${status})`).slice(0, 200));
    }
    const num = (v) => Number(v) || 0;
    const options = (Array.isArray(data?.data) ? data.data : [])
      .filter((x) => x && x.carrierId)
      .map((x) => ({
        courierId: String(x.carrierId),
        name: String(x.carrierName || x.carrierId) + (x.deliveryMethod ? ` (${x.deliveryMethod})` : ""),
        charge: num(x.totalCharge) > 0 ? r2(x.totalCharge) : null,
        etd: "",
        zone: String(x.zone || ""),
        breakdown: { freight: r2(num(x.baseCharge)), cod_charge: r2(num(x.codCharge)), ...Object.fromEntries((x.extraCharges || []).map((e) => [String(e.code || e.name || "extra").toLowerCase(), r2(num(e.amount))])) },
      }))
      .filter((o) => o.charge != null)
      .sort((a, b) => a.charge - b.charge);
    if (!options.length) return { serviceable: false, note: `GatiVia has no carrier for ${q.to}` };
    const want = String(acc.options?.carrierId || "");
    if (want && !options.some((o) => o.courierId === want)) return { serviceable: false, note: `Your chosen GatiVia carrier (${want}) doesn't serve ${q.to}`, options: options.slice(0, 8) };
    const pick = options.find((o) => o.courierId === want) || options[0];
    return { serviceable: true, charge: pick.charge, courierName: pick.name, courierId: pick.courierId, breakdown: pick.breakdown, zone: pick.zone, options: options.slice(0, 8) };
  },

  // Shipway's rate API: every courier on the route with its delivery charge, cheapest first.
  async shipway(acc, q) {
    const c = CARRIERS.shipway;
    if (!q.from) return { serviceable: null, note: "Add the pickup pincode to this courier to check rates" };
    const { status, data } = await c.call(
      acc,
      `getshipwaycarrierrates?${qs({ fromPincode: q.from, toPincode: q.to, paymentType: q.cod ? "cod" : "prepaid", length: Math.max(1, Math.round(q.length || 10)), breadth: Math.max(1, Math.round(q.breadth || 10)), height: Math.max(1, Math.round(q.height || 10)), weight: Math.max(0.1, Number(q.weight) || 0.5), shipment_type: 1, ...(q.cod ? { cummulativePrice: r2(q.codAmount || q.value) } : {}) })}`,
    );
    if (status >= 400) throw new Error(String(data?.message || data?.error || `rate check failed (${status})`).slice(0, 200));
    const num = (v) => Number(v) || 0;
    const options = (Array.isArray(data?.rate_card) ? data.rate_card : [])
      .filter((x) => x && x.carrier_id)
      .map((x) => ({ courierId: String(x.carrier_id), name: String(x.courier_name || x.carrier_id), charge: num(x.delivery_charge) > 0 ? r2(num(x.delivery_charge)) : null, etd: "", zone: String(x.zone ?? ""), breakdown: { freight: r2(num(x.delivery_charge)), rto: r2(num(x.rto_charge)) } }))
      .filter((o) => o.charge != null)
      .sort((a, b) => a.charge - b.charge);
    if (!options.length) return { serviceable: false, note: `Shipway has no courier for ${q.to}${data?.message && typeof data.message === "string" ? ` (${data.message.slice(0, 120)})` : ""}` };
    const want = String(acc.options?.carrierId || "");
    if (want && !options.some((o) => o.courierId === want)) return { serviceable: false, note: `Your chosen Shipway courier (${want}) doesn't serve ${q.to}`, options: options.slice(0, 8) };
    const pick = options.find((o) => o.courierId === want) || options[0];
    return { serviceable: true, charge: pick.charge, courierName: pick.name, courierId: pick.courierId, breakdown: pick.breakdown, zone: pick.zone, options: options.slice(0, 8) };
  },

  // Shadowfax's rate calculator (pre-GST rate + GST); no rate = not serviceable for that pair.
  async shadowfax(acc, q) {
    const c = CARRIERS.shadowfax;
    if (!acc.credentials?.token) return { serviceable: null, note: "Add the API token" };
    if (!q.from) return { serviceable: null, note: "Add the pickup pincode to this courier to check rates" };
    const { status, data } = await request(`${c.base(acc)}/api/v1/clients/rate_calculator/`, {
      method: "POST",
      headers: c.h(acc),
      timeout: 12000,
      json: { origin_pincode: Number(q.from), destination_pincode: Number(q.to), service: "forward", weight: Math.max(0.1, Number(q.weight) || 0.5) },
    });
    if (status === 401) throw new Error("Shadowfax rejected the API token");
    if (status >= 400) throw new Error(data?.message || `Shadowfax rate check failed (${status})`);
    const rate = Number(data?.shipping_rate);
    if (!(rate > 0)) return { serviceable: false, note: `Shadowfax has no rate for ${q.from} → ${q.to}` };
    const gst = Number(data.gst) || 0;
    return { serviceable: true, charge: r2(rate + gst), zone: data.zone || "", breakdown: { freight: r2(rate), gst: r2(gst) }, note: q.cod ? "COD charge not included" : "" };
  },

  async custom(acc, q) {
    const pins = String(acc.options?.pincodes || "").split(/[\s,;]+/).filter(Boolean);
    if (!pins.length) return { serviceable: null };
    return pins.includes(q.to) ? { serviceable: true } : { serviceable: false, note: `${acc.name} doesn't deliver to ${q.to}` };
  },
};

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("The courier didn't answer in time")), ms))]);

// One courier: live check, then the rate card for the charge if the API had none.
// Same courier, same route, same parcel within 20 minutes: the answer it gave (opening an order again is instant).
const quoteCache = new Map();
async function quoteAccount(acc, s) {
  const key = JSON.stringify([String(acc._id), String(acc.updatedAt || ""), acc.pickup?.pincode || "", s.consignee?.pincode, s.weight, s.length, s.breadth, s.height, !!s.cod, Math.round(s.codAmount || 0), Math.round(s.value || 0), s.packages?.length || 0, !!s.reverse]);
  const hit = quoteCache.get(key);
  if (hit && Date.now() - hit.at < 20 * 60000) return { ...hit.out };
  const t0 = Date.now();
  const out = await quoteAccountLive(acc, s);
  const ms = Date.now() - t0;
  if (ms > 5000) console.log(`[rates] ${acc.name} took ${(ms / 1000).toFixed(1)}s${out.checkFailed ? ` (${out.note})` : ""}`);
  if (!out.checkFailed) {
    quoteCache.set(key, { at: Date.now(), out });
    if (quoteCache.size > 5000) quoteCache.delete(quoteCache.keys().next().value);
  }
  return out;
}

async function quoteAccountLive(acc, s) {
  const p = acc.pickup || {};
  const q = { from: p.pincode || "", to: s.consignee.pincode, weight: s.weight, length: s.length, breadth: s.breadth, height: s.height, cod: s.cod, codAmount: s.codAmount, value: s.value, fromCity: p.city || "", fromState: p.state || "", toCity: s.consignee.city || "", toState: s.consignee.stateName || "", packages: s.packages, reverse: !!s.reverse };
  // Chargeable weight with this courier's volumetric divisor, rounded up to a whole kg.
  const cwt = chargeableWeight(q, acc.rateCard || {});
  q.cw = cwt.weight;
  const out = { account: String(acc._id), name: acc.name, carrier: acc.carrier, test: !!acc.test, isDefault: !!acc.isDefault, serviceable: null, charge: null, source: "", etd: "", note: "", chargeableWeight: cwt.weight, volumetricWeight: cwt.volumetric };
  if (!/^\d{6}$/.test(q.to || "")) return { ...out, serviceable: false, note: "The order has no valid 6-digit pincode" };
  if (s.cod && acc.options?.codEnabled === false) return { ...out, serviceable: false, note: `${acc.name} is set up for prepaid only` };
  if (!s.cod && acc.options?.codOnly) return { ...out, serviceable: false, note: `${acc.name} is set up for COD only` };
  try {
    const r = await withTimeout(QUOTES[acc.carrier](acc, q), 10000);
    // Courier APIs can answer with objects where text is expected: only text reaches the page.
    const t = (v) => (v == null ? "" : typeof v === "object" ? JSON.stringify(v).slice(0, 200) : String(v));
    const opts = Array.isArray(r.options)
      ? r.options.map((o) => ({ ...o, courierId: t(o.courierId), name: t(o.name), etd: t(o.etd), charge: Number(o.charge) > 0 ? Number(o.charge) : null }))
      : undefined;
    Object.assign(out, { serviceable: r.serviceable ?? null, etd: t(r.etd), note: t(r.note), courierName: r.courierName == null ? undefined : t(r.courierName), courierId: r.courierId == null ? undefined : t(r.courierId), options: opts });
    if (r.charge > 0) Object.assign(out, { charge: r.charge, source: "api", breakdown: r.breakdown, zone: r.zone });
  } catch (e) {
    const tls = /CERT|certificate|SSL|TLS/i.test(e.message);
    out.note = tls ? `${acc.name}'s pincode check server isn't working right now (its security certificate is wrong) — pincode not checked` : `Couldn't check: ${e.message}`;
    out.checkFailed = true;
  }
  if (rateCardOn(acc)) {
    try {
      if (out.charge == null && out.serviceable !== false) {
        const r = await rateCardQuote(acc, q, q.cw);
        if (r.notListed) {
          // Not in the courier's pincode list: not serviceable, unless its API says it is.
          if (out.serviceable !== true) Object.assign(out, { serviceable: false, note: r.error });
          else out.note = [out.note, r.error].filter(Boolean).join(" · ");
        } else if (r.error) out.note = [out.note, r.error].filter(Boolean).join(" · ");
        else {
          Object.assign(out, { charge: r.total, source: "rate card", breakdown: r.breakdown, zone: r.zone, destState: r.destState, destDistrict: r.destDistrict });
          if (out.serviceable === null && r.listed) out.serviceable = true; // in the courier's pincode list
        }
      }
      // EDL: in the courier's out-of-delivery-area list
      const edl = await listInfo(acc, "edl", q.to);
      out.edl = !!edl.row;
    } catch (e) {
      out.note = [out.note, `Rate card: ${e.message}`].filter(Boolean).join(" · ");
    }
  }
  return out;
}

// Cheapest first among couriers that can deliver or have a price (a rate-card price whose pincode check couldn't run
// counts too: owner, 26 Dec 2026); unpriced unknowns after; couriers that can't deliver at the end.
function sortQuotes(rows) {
  const rank = (r) => (r.serviceable === false ? 2 : r.serviceable === null && r.charge == null ? 1 : 0);
  return rows.sort((a, b) => rank(a) - rank(b) || (a.charge ?? 1e12) - (b.charge ?? 1e12) || a.name.localeCompare(b.name));
}

module.exports = { quoteAccount, sortQuotes, computeRateCard, slabFreight, chargeableWeight, volumetricWeight, rateCardOn, locatePincode };
