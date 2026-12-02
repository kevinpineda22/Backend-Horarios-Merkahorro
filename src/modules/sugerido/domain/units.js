/**
 * Demand units of the suggestion. CAJAS (cashiers) is the original one and stays the default everywhere:
 * a request without a unit is CAJAS. CARNES is the butcher (meat) counter.
 */
export const UNIT_CAJAS = "CAJAS";
export const UNIT_CARNES = "CARNES";
export const UNITS = Object.freeze([UNIT_CAJAS, UNIT_CARNES]);
export const DEFAULT_UNIT = UNIT_CAJAS;

export const isCarnes = (unit) => unit === UNIT_CARNES;

/**
 * Meat settings defaults (mirrors the column defaults of migration 017).
 * productivity is an ESTIMATE: Copacabana 9-22 Nov 2026 had 3,151 meat invoices for 835 butcher-hours (~3.8/h),
 * rounded up to 4.5 because the busiest slots are the ones that size the counter. To be confirmed with the meat manager.
 */
export const CARNES_DEFAULTS = Object.freeze({
  businessUnit: "003", // SIESA business unit of meat
  productivity: 4.5, // invoices per butcher-hour
  minStaff: 2, // never a single butcher while the counter is open
  openingCrew: 2, // delivery orders + stocking the counter
  openingStart: "06:00",
  closingEnd: "20:30", // store closes at 20:00, the closing crew stays to clean and finish serving
  demandShiftMinutes: -15, // the invoice is the CHECKOUT time: the counter served the customer a bit earlier
});

/** Settings row -> complete meat config (missing keys fall back to the defaults, e.g. before migration 017). */
export function resolveCarnes(raw) {
  const out = { ...CARNES_DEFAULTS };
  for (const key of Object.keys(CARNES_DEFAULTS)) if (raw?.[key] !== undefined && raw[key] !== null) out[key] = raw[key];
  return out;
}
