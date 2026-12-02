import { SLOTS_PER_DAY, SLOT_MINUTES, slotIndex, slotLabel } from "./dates.js";
import { computeHeadcount } from "./headcount.js";

function assertCount(name, value) {
  if (!Number.isInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
}

/**
 * Butchers needed per 15-minute slot of ONE day.
 *
 * slots: [{ franja, docs }] forecast meat documents per slot (the invoice time = checkout time).
 * settings: { utilization, carnes: { minStaff, openingCrew, openingStart, closingEnd, demandShiftMinutes } }.
 * productivity: invoices per butcher-hour (a plain number, not derived from history).
 *
 * 1. Demand is shifted by demandShiftMinutes (-15: the demand of the 10:00 checkout is served in the 09:45 slot).
 * 2. While the store trades: computeHeadcount, i.e. max(minStaff, ceil(smoothed docs per hour / (productivity * utilization))).
 * 3. Opening crew: openingCrew people from openingStart until the first trading slot.
 * 4. Closing: minStaff people from the last trading slot until closingEnd.
 * Days without any trading slot (no forecast) get neither crew. There is no register cap for the counter.
 *
 * Returns [{ franja, forecastDocs, smoothedDocsPerHour, required, status }] sorted by franja. forecastDocs is the
 * forecast of that franja as given (not shifted). Crew slots outside the forecast have forecastDocs 0 and status "ok",
 * so the shortfall logic downstream treats them like any other slot.
 */
export function computeMeatHeadcount({ slots, productivity, settings }) {
  const { carnes, utilization } = settings;
  if (!carnes) throw new Error("settings.carnes is required");
  const { minStaff, openingCrew, openingStart, closingEnd, demandShiftMinutes } = carnes;
  assertCount("minStaff", minStaff);
  assertCount("openingCrew", openingCrew);
  if (!Number.isInteger(demandShiftMinutes) || demandShiftMinutes % SLOT_MINUTES !== 0) {
    throw new Error("demandShiftMinutes must be a multiple of 15");
  }
  const openingIdx = slotIndex(openingStart);
  const closingIdx = slotIndex(closingEnd); // first slot AFTER closing: 20:30 means the last staffed slot is 20:15
  const shift = demandShiftMinutes / SLOT_MINUTES;

  const forecastDocs = new Map(slots.map((s) => [slotIndex(s.franja), s.docs]));
  const shifted = [];
  for (const [i, docs] of forecastDocs) {
    const j = i + shift;
    if (j >= 0 && j < SLOTS_PER_DAY) shifted.push({ franja: slotLabel(j), docs });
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
    if (openingCrew > 0) for (let i = openingIdx; i < first; i += 1) crew(i, openingCrew);
    // A quiet slot inside the trading day (no invoice in 15 minutes) still needs the minimum crew.
    for (let i = first + 1; i < last; i += 1) crew(i, minStaff);
    // From closingEnd on nobody is scheduled: the stray tail stays "closed" (computeHeadcount already trimmed it).
    for (let i = last + 1; i < closingIdx; i += 1) crew(i, minStaff);
  }
  // Receipts registered after closingEnd (a late checkout) never keep the counter staffed past it.
  for (const [i, h] of byIndex) if (i >= closingIdx && h.status === "ok") byIndex.set(i, { ...h, required: 0, status: "closed" });

  return [...byIndex.values()].sort((a, b) => (a.franja < b.franja ? -1 : a.franja > b.franja ? 1 : 0));
}
