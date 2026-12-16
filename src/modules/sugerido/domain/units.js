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
  closingMarginMinutes: 30, // staff stays after the store closes; per-sede close times (migration 020) get this margin
});

/** Settings row -> complete meat config (missing keys fall back to the defaults, e.g. before migration 017). */
export function resolveCarnes(raw) {
  const out = { ...CARNES_DEFAULTS };
  for (const key of Object.keys(CARNES_DEFAULTS)) if (raw?.[key] !== undefined && raw[key] !== null) out[key] = raw[key];
  return out;
}

// ---------------------------------------------------------------------------
// Per-sede meat settings (migration 020). The global carnes_* values stay the fallback of a sede without a row.
// ---------------------------------------------------------------------------

/** Closing margin after the store closes (staff finishes serving and tidies). Global; mirrors the column default of migration 020. */
export const DEFAULT_CLOSING_MARGIN_MINUTES = 30;

/**
 * Global settings + the row of ONE sede -> the config a meat run actually uses (this is what the run snapshot freezes).
 * raw: the `carnes` object of the settings repo ({ ...global, closingMarginMinutes, sedes: { [sedeId]: row } }).
 *
 * minStaff / openingCrew / openingStart come from the sede row when there is one (the global value otherwise).
 * `sede` is absent without a row (the day is then sized exactly as before: no Sunday/holiday hours, no extra cargos);
 * with a row it carries { sedeId, weekdayClose, sunday, holiday, extraCargos }. `sunday` / `holiday` are { open, close } or null.
 * NOTE extraCargos: a cargo listed there joins the meat team of that sede, so it must NOT also be scheduled as its own team
 * (manual cargo panel): the same people would be double-booked. Keep the list empty unless that cargo is scheduled only here.
 */
export function resolveMeatSettings(raw, sedeId) {
  const { sedes: _sedes, ...globals } = raw ?? {};
  const base = resolveCarnes(globals);
  const row = raw?.sedes?.[sedeId] ?? null;
  if (!row) return base;
  const pick = (key) => (row[key] !== undefined && row[key] !== null ? row[key] : base[key]);
  const hours = (open, close) => (row[open] && row[close] ? { open: row[open], close: row[close] } : null);
  return {
    ...base,
    minStaff: pick("minStaff"),
    openingCrew: pick("openingCrew"),
    openingStart: pick("openingStart"),
    sede: {
      sedeId,
      weekdayClose: row.weekdayClose ?? null,
      sunday: hours("sundayOpen", "sundayClose"),
      holiday: hours("holidayOpen", "holidayClose"),
      extraCargos: [...(row.extraCargos ?? [])],
    },
  };
}
