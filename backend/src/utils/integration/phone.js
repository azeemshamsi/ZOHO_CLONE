/**
 * Phone numbers for the customer-app API: one normalised form, "+91XXXXXXXXXX" for Indian mobiles
 * (10 digits, or 0 / 91 / +91 in front), "+<digits>" otherwise. Lookups and request checks compare this
 * exactly — never a partial match.
 */
function normPhone(v) {
  let d = String(v ?? "").replace(/\D/g, "");
  if (!d) return "";
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10 && /^[6-9]/.test(d)) return `+91${d}`;
  if (d.length === 12 && d.startsWith("91") && /^[6-9]/.test(d.slice(2))) return `+${d}`;
  if (d.length === 13 && d.startsWith("091")) return `+${d.slice(1)}`;
  return d.length >= 8 && d.length <= 15 ? `+${d}` : "";
}
// The order's own number: the customer's phone, else the shipping address phone, else billing.
const orderPhone = (o) => normPhone(o?.customer?.phone) || normPhone(o?.shippingAddress?.phone) || normPhone(o?.billingAddress?.phone);

module.exports = { normPhone, orderPhone };
