import { SLOTS_PER_DAY, SLOT_MINUTES, slotIndex, slotLabel } from "./dates.js";
import { computeHeadcount } from "./headcount.js";
import { dayType } from "./calendar.js";

function assertCount(name, value) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
}

/** Slots the staff stays after the store closes: ceil(margin / 15). */
const marginSlots = (minutes) => Math.ceil((Number.isFinite(minutes) && minutes > 0 ? minutes : 0) / SLOT_MINUTES);

/**
 * The staffing window of ONE day.
 *   openIdx    first slot the store is open on a Sunday / holiday of a sede with hours; null on a weekday (the demand decides).
 *   closingIdx first slot AFTER the last staffed one: store close + margin on a Sunday / holiday, weekdayClose + margin on a
 *              weekday with a per-sede close, the global closingEnd otherwise (it already includes the margin).
 */
function dayWindow(carnes, fecha) {
  const margin = marginSlots(carnes.closingMarginMinutes ?? 30);
  const sede = carnes.sede ?? null;
  const type = sede && fecha ? dayType(fecha) : "weekday";
  // A holiday on a Sunday uses the holiday hours; without them, the Sunday hours.
  const sunday = fecha && new Date(`${fecha}T12:00:00`).getDay() === 0;
  const hours = type === "holiday" ? sede?.holiday ?? (sunday ? sede?.sunday : null) : type === "sunday" ? sede?.sunday : null;
  if (hours) return { openIdx: slotIndex(hours.open), closingIdx: Math.min(SLOTS_PER_DAY, slotIndex(hours.close) + margin) };
  if (sede?.weekdayClose) return { openIdx: null, closingIdx: Math.min(SLOTS_PER_DAY, slotIndex(sede.weekdayClose) + margin) };
  return { openIdx: null, closingIdx: slotIndex(carnes.closingEnd) };
}

/**
 * Butchers needed per 15-minute slot of ONE day.
 *
 * slots: [{ franja, docs }] forecast meat documents per slot (the invoice time = checkout time).
 * settings: { utilization, carnes: { minStaff, openingCrew, openingStart, closingEnd, demandShiftMinutes,
 *             closingMarginMinutes?, sede? } } (carnes as resolved by resolveMeatSettings for ONE sede).
 * productivity: invoices per butcher-hour (a plain number, not derived from history).
 * fecha: 'YYYY-MM-DD' of the day (optional). Needed for the Sunday / holiday hours of carnes.sede; without it every day is a weekday.
 *
 * 1. Demand is shifted by demandShiftMinutes (-15: the demand of the 10:00 checkout is served in the 09:45 slot).
 * 2. While the store trades: computeHeadcount, i.e. max(minStaff, ceil(smoothed docs per hour / (productivity * utilization))).
 * 3. Opening crew: openingCrew people from openingStart until the first trading slot (on a Sunday / holiday with hours: until the
 *    store opens, and only when openingStart is before the opening; from the opening on, minStaff).
 * 4. Closing: minStaff people from the last trading slot until the closing slot (see dayWindow).
 * On a Sunday / holiday with hours the demand outside [open, close + margin) is not staffed.
 * Days without any trading slot (no forecast) get neither crew. There is no register cap for the counter.
 *
 * Returns [{ franja, forecastDocs, smoothedDocsPerHour, required, status }] sorted by franja. forecastDocs is the
 * forecast of that franja as given (not shifted). Crew slots outside the forecast have forecastDocs 0 and status "ok",
 * so the shortfall logic downstream treats them like any other slot.
 */
export function computeMeatHeadcount({ slots, productivity, settings, fecha = null }) {
  const { carnes, utilization } = settings;
  if (!carnes) throw new Error("settings.carnes is required");
  const { minStaff, openingCrew, openingStart, demandShiftMinutes } = carnes;
  assertCount("minStaff", minStaff);
  assertCount("openingCrew", openingCrew);
  if (!Number.isInteger(demandShiftMinutes) || demandShiftMinutes % SLOT_MINUTES !== 0) {
    throw new Error("demandShiftMinutes must be a multiple of 15");
  }
  const { openIdx, closingIdx } = dayWindow(carnes, fecha);
  const openingIdx = slotIndex(openingStart);
  const shift = demandShiftMinutes / SLOT_MINUTES;

  const forecastDocs = new Map(slots.map((s) => [slotIndex(s.franja), s.docs]));
  const shifted = [];
  for (const [i, docs] of forecastDocs) {
    const j = i + shift;
    if (j < 0 || j >= SLOTS_PER_DAY) continue;
    // Sunday / holiday: the demand outside the opening hours is not staffed.
    if (openIdx !== null && (j < openIdx || j >= closingIdx)) continue;
    shifted.push({ franja: slotLabel(j), docs });
  }

  const base = computeHeadcount({ slots: shifted, productivity, settings: { utilization, minCashiers: minStaff } });
  const byIndex = new Map(base.map((h) => [slotIndex(h.franja), { ...h, forecastDocs: forecastDocs.get(slotIndex(h.franja)) ?? 0 }]));

  const trading = [...byIndex].filter(([, h]) => h.status === "ok").map(([i]) => i);
  if (trading.length > 0) {
    const first = Math.min(...trading);
    const last = Math.max(...trading);
    // A slot the demand already sized ("ok") is never touched; a missing or closed one becomes crew.
    const crew = (i, required) => {
      const h = byIndex.get(i);
      if (!h) byIndex.set(i, { franja: slotLabel(i), forecastDocs: forecastDocs.get(i) ?? 0, smoothedDocsPerHour: 0, required, status: "ok" });
      else if (h.status !== "ok") byIndex.set(i, { ...h, required, status: "ok" });
    };
    if (openIdx === null) {
      if (openingCrew > 0) for (let i = openingIdx; i < first; i += 1) crew(i, openingCrew);
    } else {
      // The crew works BEFORE the store opens, and only if its start is earlier than the opening.
      if (openingCrew > 0 && openingIdx < openIdx) for (let i = openingIdx; i < openIdx; i += 1) crew(i, openingCrew);
      // The store is open: the counter minimum applies even before the first invoice.
      for (let i = openIdx; i < first; i += 1) crew(i, minStaff);
    }
    // A quiet slot inside the trading day (no invoice in 15 minutes) still needs the minimum crew.
    for (let i = first + 1; i < last; i += 1) crew(i, minStaff);
    // From the closing slot on nobody is scheduled: the stray tail stays "closed" (computeHeadcount already trimmed it).
    for (let i = last + 1; i < closingIdx; i += 1) crew(i, minStaff);
  }
  // Receipts registered after the closing slot (a late checkout) never keep the counter staffed past it.
  for (const [i, h] of byIndex) if (i >= closingIdx && h.status === "ok") byIndex.set(i, { ...h, required: 0, status: "closed" });

  return [...byIndex.values()].sort((a, b) => (a.franja < b.franja ? -1 : a.franja > b.franja ? 1 : 0));
}
