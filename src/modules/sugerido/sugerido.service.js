import { createHttpError } from "../../shared/http/HttpError.js";
import { canAccessSede } from "../../shared/http/authorize.js";
import { addDays, bogotaToday } from "./domain/dates.js";
import { RECENT_LOOKBACK_DAYS, HOLIDAY_LOOKBACK_DAYS } from "./domain/calendar.js";
import { forecastWeek, TREND_WINDOW_DAYS, YEAR_OFFSET_DAYS } from "./domain/forecast.js";
import { computeProductivity, PRODUCTIVITY_WINDOW_DAYS } from "./domain/productivity.js";
import { assembleWeek, applyOverrides } from "./domain/merge.js";
import { computeFreshness } from "./domain/freshness.js";
import { isWeekInRange } from "./domain/weekRange.js";
import { createAccuracyService } from "./accuracy.service.js";
import { computeMeatHeadcount } from "./domain/meatHeadcount.js";
import { DEFAULT_UNIT, UNITS, isCarnes, resolveMeatSettings } from "./domain/units.js";
import { MEAT_PERSON_MAX_OVERTIME_HOURS } from "../horarios/domain/teamOvertime.js";
import { capSlots, countOverRegisters, derivedRegisters, effectiveRegisters, reconcileSlots, registersWarning } from "./domain/registers.js";

const METHOD = "forecast-blend-v1";
const METHOD_CARNES = "forecast-blend-v1+carnes";
// The derived register count changes on the scale of months, so read paths reuse it for a few minutes.
const REGISTERS_CACHE_TTL_MS = 10 * 60 * 1000;
// After a failed load the read paths answer "unknown" without touching the database again for this long.
const REGISTERS_RETRY_AFTER_MS = 60 * 1000;
// Sales history needed before the target week: the longest look-back any domain module walks.
export const HISTORY_LOOKBACK_DAYS = Math.max(
  HOLIDAY_LOOKBACK_DAYS,
  RECENT_LOOKBACK_DAYS,
  YEAR_OFFSET_DAYS + TREND_WINDOW_DAYS,
  PRODUCTIVITY_WINDOW_DAYS,
);
// Only the tunable parameters are snapshotted (not who edited them or when).
const SNAPSHOT_KEYS = [
  "ordinaryWeeklyHours", "overtimeWeeklyHours", "dailyMaxHours", "utilization",
  "maxWorkingDaysPerWeek", "minCashiers", "staleAfterDays", "blockingAbsenceTypes",
];

const snapshotOf = (settings) => {
  const out = Object.fromEntries(SNAPSHOT_KEYS.map((k) => [k, settings[k]]));
  return { ...out, blockingAbsenceTypes: [...out.blockingAbsenceTypes] };
};

// The meat run also freezes the meat parameters it used, already resolved for THE SEDE of the run (per-sede staffing, Sunday and
// holiday hours, extra cargos; the global values when the sede has no row). The cashier snapshot is unchanged.
// Meat schedules are built without planned overtime: the capacity picture allows at most the per-person weekly cap.
const snapshotFor = (settings, unit, sedeId) =>
  isCarnes(unit)
    ? {
        ...snapshotOf(settings),
        overtimeWeeklyHours: Math.min(settings.overtimeWeeklyHours, MEAT_PERSON_MAX_OVERTIME_HOURS),
        carnes: resolveMeatSettings(settings.carnes, sedeId),
      }
    : snapshotOf(settings);

// The counter has no checkout registers: no derived count, no override, no cap.
const NO_REGISTERS = Object.freeze({ derived: null, override: null, effective: null });

/**
 * A planner may add coverage outside the historical pattern (a slot the run did not suggest), so such
 * overrides are kept and shown: final = override, with no suggestion or requirement to compare against.
 */
const orphanOverrideSlots = (day, overrides) => {
  const known = new Set(day.slots.map((s) => s.franja));
  return overrides
    .filter((o) => o.fecha === day.fecha && !known.has(o.franja))
    .map((o) => ({
      franja: o.franja, forecastDocs: 0, required: null, available: null, suggested: null, shortfall: null, status: "unknown",
      override: o.headcount, final: o.headcount, difference: null,
    }));
};

// 'HH:MM' zero-padded strings order correctly with a plain comparison (no locale involved).
const byFranja = (a, b) => (a.franja < b.franja ? -1 : a.franja > b.franja ? 1 : 0);

// CAJAS views keep their historical shape byte for byte; any other unit says which one it is.
const unitKey = (unit) => (unit === DEFAULT_UNIT ? {} : { unit });

const emptyWeek = (sedeId, weekStart, registers, unit) => ({ sedeId, ...unitKey(unit), weekStart, run: null, freshness: null, flags: null, warnings: [], registers, days: [] });

const toRegisters = (derived, override) => ({ derived, override: override ?? null, effective: effectiveRegisters({ derived, override }) });

/**
 * Sugerido use cases. Everything external is injected (repos, ports, clock), so the service is
 * testable offline. Authorization (role / sede scope) is enforced by the routes; the service only
 * resolves the sede and applies business rules.
 */
export function createSugeridoService({ suggestionsRepo, settingsRepo, salesRepo, staffPort, absencesPort, snapshotsRepo = null, shiftsPort = null, now = () => new Date() }) {
  // bodega -> { count, at }. Only the read paths use it; a run always asks the database.
  const registersCache = new Map();
  const registersFailedAt = new Map(); // bodega -> ms of the last failed load (negative cache)
  const registersInFlight = new Map(); // bodega -> promise of the load that is covering it

  /** Loads `bodegas` in one query. Never rejects: a failure is remembered and the bodegas stay unknown / stale. */
  async function loadRegisters(bodegas, at) {
    await null; // always yield once, so the caller registers the in-flight entry before `finally` clears it
    try {
      const counts = await salesRepo.loadRegisterCounts({ bodegas });
      for (const b of bodegas) {
        registersCache.set(b, { count: counts[b] ?? 0, at });
        registersFailedAt.delete(b);
      }
    } catch {
      for (const b of bodegas) registersFailedAt.set(b, at);
    } finally {
      for (const b of bodegas) registersInFlight.delete(b);
    }
  }

  /**
   * Current derived register count per bodega, from the cache or one query for the bodegas still missing.
   * A failing source degrades to "unknown" (stale cache if any) and is not retried for REGISTERS_RETRY_AFTER_MS:
   * displaying a sede or validating an edit must not depend on, nor hammer, the analytics database.
   * Concurrent callers share the load that is already in flight for a bodega.
   */
  async function derivedByBodega(bodegas) {
    const at = now().getTime();
    const wanted = [...new Set(bodegas)].filter((b) => {
      const cached = registersCache.get(b);
      const stale = !cached || at - cached.at >= REGISTERS_CACHE_TTL_MS;
      const failedAt = registersFailedAt.get(b);
      return stale && !(failedAt !== undefined && at - failedAt < REGISTERS_RETRY_AFTER_MS);
    });
    const pending = new Set(wanted.filter((b) => registersInFlight.has(b)).map((b) => registersInFlight.get(b)));
    const fresh = wanted.filter((b) => !registersInFlight.has(b));
    if (fresh.length > 0) {
      const load = loadRegisters(fresh, at);
      for (const b of fresh) registersInFlight.set(b, load);
      pending.add(load);
    }
    await Promise.all(pending);
    return Object.fromEntries(bodegas.map((b) => [b, registersCache.get(b)?.count ?? 0]));
  }

  async function currentRegisters(sede) {
    return toRegisters(derivedRegisters(sede.bodegas, await derivedByBodega(sede.bodegas)), sede.registersOverride);
  }

  /**
   * One run -> the week view. Freshness is derived from the clock here, never read from storage.
   * `registers` is the CURRENT state of the sede; `inputs.registers` is the snapshot the run was computed with.
   */
  function composeWeek(sedeId, weekStart, run, overrides, registers, unit = DEFAULT_UNIT) {
    const { days: dayMeta, capacity, ...inputs } = run.inputs;
    const slotsByDay = new Map();
    for (const s of run.slots) {
      const slot = {
        franja: s.franja, forecastDocs: s.forecastDocs, required: s.required, available: s.available,
        suggested: s.suggested, shortfall: s.shortfall, status: s.status,
      };
      slotsByDay.set(s.fecha, [...(slotsByDay.get(s.fecha) ?? []), slot]);
    }
    const days = applyOverrides(dayMeta.map((d) => ({ ...d, slots: slotsByDay.get(d.fecha) ?? [] })), overrides).map((d) => ({
      ...d,
      // The stored run and overrides are untouched; only the view is aligned with the CURRENT registers.
      slots: reconcileSlots(
        [
          ...d.slots.map(({ diff, ...slot }) => ({ ...slot, difference: diff })),
          ...orphanOverrideSlots(d, overrides),
        ].sort(byFranja),
        registers.effective,
      ),
    }));

    return {
      sedeId,
      ...unitKey(unit),
      weekStart,
      run: { id: run.id, version: run.version, method: run.method, createdAt: run.createdAt, createdBy: run.createdBy, persisted: run.id !== null },
      settings: run.settings,
      freshness: computeFreshness({ dataAsOf: run.dataAsOf, today: bogotaToday(now()), staleAfterDays: run.settings.staleAfterDays }),
      flags: run.flags,
      warnings: run.warnings,
      registers,
      inputs,
      capacity,
      days,
    };
  }

  /** Rejects an unknown unit before any source or repository is touched (the routes validate it too). */
  function assertUnit(unit) {
    if (!UNITS.includes(unit)) throw createHttpError(400, "Unidad inválida.", "INVALID_UNIT");
  }

  /** Rejects weeks outside the allowed window before any source or repository is touched. */
  function assertWeekInRange(weekStart) {
    if (!isWeekInRange(weekStart, bogotaToday(now()))) throw createHttpError(400, "La semana está fuera del rango permitido.", "WEEK_OUT_OF_RANGE");
  }

  // Cashier calls keep their original arguments; only another unit adds the unit.
  const loadOverrides = (sedeId, weekStart, unit = DEFAULT_UNIT) =>
    suggestionsRepo.getOverrides(sedeId, { desde: weekStart, hasta: addDays(weekStart, 6), ...unitKey(unit) });
  const latestRun = (sedeId, weekStart, unit) =>
    unit === DEFAULT_UNIT ? suggestionsRepo.getLatestRun(sedeId, weekStart) : suggestionsRepo.getLatestRun(sedeId, weekStart, unit);

  const registersOf = (sede, unit) => (isCarnes(unit) ? NO_REGISTERS : currentRegisters(sede));

  async function readWeek(sede, weekStart, unit = DEFAULT_UNIT) {
    const registers = await registersOf(sede, unit);
    const run = await latestRun(sede.sedeId, weekStart, unit);
    if (!run) return emptyWeek(sede.sedeId, weekStart, registers, unit);
    return composeWeek(sede.sedeId, weekStart, run, await loadOverrides(sede.sedeId, weekStart, unit), registers, unit);
  }

  // Read-only accuracy of a published week (needs the publish snapshots repo; without it the use case throws).
  const accuracy = createAccuracyService({ suggestionsRepo, settingsRepo, salesRepo, snapshotsRepo, shiftsPort, staffPort, now });

  return {
    /** Accuracy of a closed, published week (admin-only at the route). See accuracy.service.js for the contract. */
    getAccuracy: (sedeId, weekStart) => accuracy.getAccuracy(sedeId, weekStart),

    /** Active sedes the caller may see: admins and all-sedes callers get all, scoped callers their own. */
    async listSedes(access) {
      const sedes = (await suggestionsRepo.listSedes()).filter((s) => canAccessSede(access, s.sedeId));
      const counts = sedes.length > 0 ? await derivedByBodega(sedes.flatMap((s) => s.bodegas)) : {};
      return sedes.map(({ registersOverride, ...sede }) => ({ ...sede, registers: toRegisters(derivedRegisters(sede.bodegas, counts), registersOverride) }));
    },

    /**
     * Sedes the daily job must also compute the meat counter (CARNES) for: the ones with a per-sede meat row (migration 020) or
     * with at least one schedulable butcher. A sede whose pool cannot be read is KEPT (the run itself reports the failure
     * instead of silently skipping the sede). Same access filter as listSedes.
     */
    async listMeatSedes(access) {
      const sedes = (await suggestionsRepo.listSedes()).filter((s) => canAccessSede(access, s.sedeId));
      if (sedes.length === 0) return [];
      const rows = (await settingsRepo.getSettings()).carnes?.sedes ?? {};
      const hasMeat = async ({ sedeId }) => {
        const row = rows[sedeId];
        if (row) return true;
        try {
          return (await staffPort.getMeatPool(sedeId, null, [])).length > 0;
        } catch {
          return true;
        }
      };
      const flags = [];
      for (const sede of sedes) flags.push(await hasMeat(sede)); // sequential: the directory behind the pool is cached, but never fan out
      return sedes.filter((_, i) => flags[i]).map(({ sedeId }) => ({ sedeId }));
    },

    /** Admin sets (1..50) or clears (null) the manual register count. Only runs computed afterwards use it. */
    async setRegistersOverride(sedeId, override) {
      await suggestionsRepo.getSede(sedeId); // unmapped / inactive -> 404 before any write
      const sede = await suggestionsRepo.setRegistersOverride(sedeId, override);
      return currentRegisters(sede);
    },

    /** Global tunable parameters (admin-only at the route). */
    getSettings() {
      return settingsRepo.getSettings();
    },

    /** Partial update. The patch is already validated; the repo stamps who and when. */
    updateSettings(user, patch) {
      return settingsRepo.updateSettings(patch, user.id);
    },

    async computeRun(user, sedeId, weekStart, unit = DEFAULT_UNIT) {
      assertWeekInRange(weekStart);
      assertUnit(unit);
      const sede = await suggestionsRepo.getSede(sedeId); // unmapped / inactive -> 404 before any source
      const settings = await settingsRepo.getSettings();
      const snapshot = snapshotFor(settings, unit, sedeId);
      const meat = isCarnes(unit);

      // A failing source rejects the whole run: an unavailable pool is never an empty pool.
      const hasta = addDays(weekStart, 6);
      // The sales pool has ONE connection: the two sales queries go one after the other. Run at once,
      // the second waited for the first and, past the pool's 5 s acquire timeout, failed as
      // "La base de ventas no está disponible". The other sources are not Postgres and stay parallel.
      const salesData = (async () => {
        const window = { bodegas: sede.bodegas, desde: addDays(weekStart, -HISTORY_LOOKBACK_DAYS), hasta };
        // The counter has no registers to count: it never asks the sales database for them.
        if (meat) return [await salesRepo.loadSlotHistory({ ...window, unit, businessUnit: snapshot.carnes.businessUnit }), {}];
        const historyData = await salesRepo.loadSlotHistory(window);
        const counts = await salesRepo.loadRegisterCounts({ bodegas: sede.bodegas, hasta });
        return [historyData, counts];
      })();
      const [[history, registerCounts], pool, absenceResult] = await Promise.all([
        salesData,
        meat ? staffPort.getMeatPool(sedeId, weekStart, snapshot.carnes.sede?.extraCargos ?? []) : staffPort.getCashierPool(sedeId, weekStart),
        absencesPort.getAbsences({ weekStart, blockingTypes: snapshot.blockingAbsenceTypes }),
      ]);

      // Without sales data the forecast degrades to noHistory days (zeros), it is never invented.
      const dataAsOf = history.dataAsOf ?? null;
      const forecast = forecastWeek({ weekStart, dataAsOf: dataAsOf ?? addDays(weekStart, -1), slots: history.slots, daily: history.daily });
      // Meat productivity is a setting (invoices per butcher-hour): there are no per-person rows to derive it from.
      const productivity = meat ? snapshot.carnes.productivity : dataAsOf ? computeProductivity(history.productivityRows, dataAsOf) : null;
      const week = assembleWeek({ weekStart, forecast, productivity, settings: snapshot, pool, absences: absenceResult.absences, ...(meat ? { headcountFn: computeMeatHeadcount } : {}) });

      const venta = new Map(forecast.days.flatMap((d) => d.slots.map((s) => [`${d.fecha}|${s.franja}`, s.venta])));
      const uncappedSlots = week.days.flatMap((d) =>
        d.slots.map((s) => ({
          fecha: d.fecha, franja: s.franja, forecastDocs: s.forecastDocs, forecastVenta: venta.get(`${d.fecha}|${s.franja}`) ?? 0,
          required: s.required, available: s.available, suggested: s.suggested, shortfall: s.shortfall, status: s.status,
        })),
      );
      // Physical registers cap simultaneous cashiers: suggested (hence final) is limited, required keeps the real demand.
      const registers = meat ? NO_REGISTERS : toRegisters(derivedRegisters(sede.bodegas, registerCounts), sede.registersOverride);
      const slots = capSlots(uncappedSlots, registers.effective);
      const capWarning = registersWarning({ registers: registers.effective, cappedSlots: countOverRegisters(uncappedSlots, registers.effective) });
      const flags = {
        noHistory: week.days.every((d) => d.noHistory),
        lowHistory: week.days.some((d) => d.lowHistory),
        noProductivity: week.flags.noProductivity,
      };
      const { settings: _settings, ...forecastInputs } = week.inputs;
      const inputs = {
        ...forecastInputs,
        productivity,
        poolSize: pool.length,
        registers,
        capacity: week.capacity,
        days: week.days.map(({ slots: _slots, ...meta }) => meta),
      };
      const run = { method: meat ? METHOD_CARNES : METHOD, settings: snapshot, inputs, flags, warnings: capWarning ? [...absenceResult.warnings, capWarning] : absenceResult.warnings, dataAsOf, createdBy: user.id, slots };

      // sugerido_save_run rejects a run without slots (no day had any history): answer from memory.
      if (slots.length === 0) {
        return composeWeek(sedeId, weekStart, { ...run, id: null, version: null, createdAt: now().toISOString() }, [], registers, unit);
      }
      // Compose from the run THIS call saved: re-reading "latest" could return a concurrent recompute's run.
      const saved = await suggestionsRepo.saveRun({ sedeId, weekStart, ...unitKey(unit), ...run });
      const savedRun = await suggestionsRepo.getRunById(saved.id);
      if (!savedRun) throw new Error("Saved run could not be read back");
      return composeWeek(sedeId, weekStart, savedRun, await loadOverrides(sedeId, weekStart, unit), registers, unit);
    },

    /** Latest run + overrides, or an explicit empty state (200) when the week has no run yet. */
    async getWeek(_user, sedeId, weekStart, unit = DEFAULT_UNIT) {
      assertWeekInRange(weekStart);
      assertUnit(unit);
      return readWeek(await suggestionsRepo.getSede(sedeId), weekStart, unit);
    },

    /** items: [{ fecha, franja, value }]; value null removes the override. */
    async saveOverrides(user, sedeId, weekStart, items, unit = DEFAULT_UNIT) {
      assertWeekInRange(weekStart);
      assertUnit(unit);
      const sede = await suggestionsRepo.getSede(sedeId);
      const run = await latestRun(sedeId, weekStart, unit);
      if (!run) throw createHttpError(409, "Calcula el sugerido de la semana antes de ajustarlo.", "NO_RUN");
      // Nobody can sit more cashiers than there are registers. Unknown registers never block (and the counter has none).
      const registers = await registersOf(sede, unit);
      if (registers.effective !== null) {
        const exceeded = items.filter((i) => i.value !== null && i.value > registers.effective).map(({ fecha, franja, value }) => ({ fecha, franja, value }));
        if (exceeded.length > 0) {
          const err = createHttpError(422, `La sede tiene ${registers.effective} puestos de pago: no puedes programar más cajeras a la vez.`, "REGISTERS_EXCEEDED");
          err.details = { registers: registers.effective, exceeded };
          throw err;
        }
      }
      // A slot the run has no suggestion for is still accepted (see orphanOverrideSlots): it records suggestedAtEdit null.
      const suggested = new Map(run.slots.map((s) => [`${s.fecha}|${s.franja}`, s.suggested]));
      await suggestionsRepo.applyOverrides({
        sedeId,
        userId: user.id,
        ...unitKey(unit),
        items: items.map(({ fecha, franja, value }) => ({ fecha, franja, value, suggestedAtEdit: suggested.get(`${fecha}|${franja}`) ?? null })),
      });
      return readWeek(sede, weekStart, unit);
    },
  };
}
