// All money is integer paise. All pricing/tax/discount/commission math lives
// here and runs only on the server; the browser never computes totals.
//
// GST rule (documented): a product has gst_bps (e.g. 1800 = 18%) and
// gst_inclusive (default true, the Indian retail norm: MRP/price includes
// GST). Inclusive: tax portion = price - price*10000/(10000+gst_bps), shown
// as breakup, not added. Exclusive: tax = price*gst_bps/10000, added on top.
// Coupon discount is computed on the merchandise subtotal and allocated to
// lines proportionally; tax is reduced in the same proportion.
export function lineTax(unitPricePaise, qty, gstBps, gstInclusive) {
  const gross = unitPricePaise * qty;
  if (!gstBps) return 0;
  if (gstInclusive) return gross - Math.round((gross * 10000) / (10000 + gstBps));
  return Math.round((gross * gstBps) / 10000);
}
export function couponDiscount(coupon, subtotalPaise) {
  if (!coupon) return 0;
  let d;
  if (coupon.type === 'percent') d = Math.round((subtotalPaise * coupon.value) / 10000); // value = bps
  else d = coupon.value; // fixed paise
  if (coupon.max_discount_paise) d = Math.min(d, coupon.max_discount_paise);
  return Math.max(0, Math.min(d, subtotalPaise));
}
// lines: [{unit_price_paise, qty, gst_bps, gst_inclusive, ...}]
export function computeTotals(lines, coupon, settings) {
  const subtotal = lines.reduce((s, l) => s + l.unit_price_paise * l.qty, 0);
  const discount = couponDiscount(coupon, subtotal);
  let tax = 0, exclusiveTax = 0;
  const outLines = lines.map((l) => {
    const gross = l.unit_price_paise * l.qty;
    const share = subtotal ? gross / subtotal : 0;
    const lineDiscount = Math.round(discount * share);
    const rawTax = lineTax(l.unit_price_paise, l.qty, l.gst_bps, l.gst_inclusive);
    const adjTax = Math.round(rawTax * (gross ? (gross - lineDiscount) / gross : 1));
    tax += adjTax;
    if (!l.gst_inclusive) exclusiveTax += adjTax;
    const lineTotal = gross - lineDiscount + (l.gst_inclusive ? 0 : adjTax);
    return { ...l, line_subtotal_paise: gross, line_discount_paise: lineDiscount, line_tax_paise: adjTax, line_total_paise: lineTotal };
  });
  // Fix rounding drift so line discounts sum to the coupon discount.
  const drift = discount - outLines.reduce((s, l) => s + l.line_discount_paise, 0);
  if (drift && outLines.length) { outLines[0].line_discount_paise += drift; outLines[0].line_total_paise -= drift; }
  const shippingFee = settings.shipping_fee_paise ?? 0;
  const freeAbove = settings.free_shipping_above_paise ?? 0;
  const merchandise = subtotal - discount;
  const shipping = lines.length === 0 ? 0 : (freeAbove && merchandise >= freeAbove ? 0 : shippingFee);
  const total = merchandise + exclusiveTax + shipping;
  return { lines: outLines, subtotal_paise: subtotal, discount_paise: discount, tax_paise: tax, shipping_paise: shipping, total_paise: total };
}
// Commission resolution: seller-specific rate > category rate > global default.
export function resolveCommissionBps({ sellerBps, categoryBps, globalBps }) {
  if (sellerBps !== null && sellerBps !== undefined) return sellerBps;
  if (categoryBps !== null && categoryBps !== undefined) return categoryBps;
  return globalBps ?? 0;
}
export const commissionPaise = (lineTotalPaise, bps) => Math.round((lineTotalPaise * bps) / 10000);
