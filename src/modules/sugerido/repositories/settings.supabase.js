import { createHttpError } from "../../../shared/http/HttpError.js";
import { parseNumeric } from "./numeric.js";
import { normalizeFranja } from "../domain/dates.js";

const TABLE = "sugerido_settings";
const SEDE_TABLE = "sugerido_meat_sede_settings";
const SETTINGS_ID = 1;

// camelCase key -> column. Only these keys are ever written.
const COLUMNS = {
  ordinaryWeeklyHours: "ordinary_weekly_hours",
  overtimeWeeklyHours: "overtime_weekly_hours",
  dailyMaxHours: "daily_max_hours",
  utilization: "utilization",
  maxWorkingDaysPerWeek: "max_working_days_per_week",
  minCashiers: "min_cashiers",
  staleAfterDays: "stale_after_days",
  blockingAbsenceTypes: "blocking_absence_types",
};
// Meat counter settings (migration 017 + 020), exposed as `carnes: { ... }`. key -> [column, kind].
const CARNES_COLUMNS = {
  businessUnit: ["carnes_business_unit", "text"],
  productivity: ["carnes_productivity", "number"],
  minStaff: ["carnes_min_staff", "number"],
  openingCrew: ["carnes_opening_crew", "number"],
  openingStart: ["carnes_opening_start", "time"],
  closingEnd: ["carnes_closing_end", "time"],
  demandShiftMinutes: ["carnes_demand_shift_minutes", "number"],
  closingMarginMinutes: ["carnes_closing_margin_minutes", "number"], // migration 020
};
// Per-sede meat settings (migration 020, table sugerido_meat_sede_settings). key -> [column, kind].
const SEDE_COLUMNS = {
  minStaff: ["min_staff", "number"],
  openingCrew: ["opening_crew", "number"],
  openingStart: ["opening_start", "time"],
  weekdayClose: ["weekday_close", "time"], // nullable: null = the global closingEnd
  sundayOpen: ["sunday_open", "time"],
  sundayClose: ["sunday_close", "time"],
  holidayOpen: ["holiday_open", "time"],
  holidayClose: ["holiday_close", "time"],
  extraCargos: ["extra_cargos", "list"],
};
const NUMERIC_KEYS = Object.keys(COLUMNS).filter((k) => k !== "blockingAbsenceTypes");

const parseColumn = (row, column, kind) => {
  const value = row[column];
  if (value === null || value === undefined) return kind === "list" ? [] : null;
  if (kind === "number") return parseNumeric(value, column);
  if (kind === "time") return normalizeFranja(value);
  return value;
};

function toSettings(row) {
  const out = {};
  for (const [key, column] of Object.entries(COLUMNS)) {
    out[key] = NUMERIC_KEYS.includes(key) ? parseNumeric(row[column], column) : row[column];
  }
  // A row without the carnes columns (migration 017 not applied yet) has no `carnes` key: the service falls back to the defaults.
  const carnes = {};
  for (const [key, [column, kind]] of Object.entries(CARNES_COLUMNS)) {
    if (row[column] === undefined) continue; // e.g. carnes_closing_margin_minutes before migration 020
    carnes[key] = kind === "number" ? parseNumeric(row[column], column) : kind === "time" ? normalizeFranja(row[column]) : row[column];
  }
  if (Object.keys(carnes).length > 0) out.carnes = carnes;
  return { ...out, updatedBy: row.updated_by ?? null, updatedAt: row.updated_at ?? null };
}

const toSedeSettings = (row) => ({
  ...Object.fromEntries(Object.entries(SEDE_COLUMNS).map(([key, [column, kind]]) => [key, parseColumn(row, column, kind)])),
  updatedBy: row.updated_by ?? null,
  updatedAt: row.updated_at ?? null,
});

// 23514: a CHECK of the row rejected the patch, e.g. a closingEnd before the stored openingStart (the schema only
// compares the two when both come in the same patch). It is the caller's input, not a server failure.
const CHECK_VIOLATION = "23514";
const FK_VIOLATION = "23503";
// Migration 020 not applied yet: Postgres 42P01 (undefined_table), PostgREST PGRST205 (table not in the schema cache).
const isMissingTable = (error) => error?.code === "42P01" || error?.code === "PGRST205";

const invalid = (message) => createHttpError(400, message, "VALIDATION_ERROR");

function unwrapRow({ data, error }) {
  if (error?.code === CHECK_VIOLATION) throw invalid("Los ajustes no son válidos: revisa que el horario de apertura sea anterior al de cierre.");
  if (error) throw error;
  if (!data) throw new Error("Sugerido settings row not found");
  return data;
}

/** Merged sede row -> a 400 for what the CHECKs of the table would reject (clearer than a raw 23514). */
function assertSedeRow(sedeId, merged) {
  for (const [kind, open, close] of [["domingos", "sundayOpen", "sundayClose"], ["festivos", "holidayOpen", "holidayClose"]]) {
    if ((merged[open] === null) !== (merged[close] === null)) throw invalid(`Sede ${sedeId}: define la hora de apertura y de cierre de ${kind}.`);
    if (merged[open] !== null && merged[open] >= merged[close]) throw invalid(`Sede ${sedeId}: la apertura de ${kind} debe ser anterior al cierre.`);
  }
}

/** Global settings row (id = 1) + the per-sede meat rows. Supabase client and clock are injected. */
export function createSettingsRepo(client, { now = () => new Date(), logger = console } = {}) {
  let warned = false;

  const degradeSedes = (error) => {
    if (!isMissingTable(error)) throw error;
    if (!warned) {
      warned = true;
      logger?.warn?.("[sugerido] sugerido_meat_sede_settings is missing (apply migration 020); using the global meat settings");
    }
    return [];
  };

  /** Rows of the per-sede table (optionally only some sedes). A missing table degrades to no rows (warning once). */
  async function loadSedeRows(sedeIds = null) {
    let query = client.from(SEDE_TABLE).select("*");
    if (sedeIds) query = query.in("sede_id", sedeIds);
    const { data, error } = await query;
    if (error) return degradeSedes(error);
    return Array.isArray(data) ? data : [];
  }

  const sedesOf = (rows) => Object.fromEntries(rows.map((r) => [r.sede_id, toSedeSettings(r)]));

  /** Attaches carnes.sedes to the settings (only when the settings have a carnes block or any sede row exists). */
  const withSedes = (settings, rows) => {
    const sedes = sedesOf(rows);
    if (!settings.carnes && rows.length === 0) return settings;
    return { ...settings, carnes: { ...settings.carnes, sedes } };
  };

  async function upsertSedes(patchBySede, userId) {
    const ids = Object.keys(patchBySede);
    if (ids.length === 0) return;
    const existing = new Map((await loadSedeRows(ids)).map((r) => [r.sede_id, toSedeSettings(r)]));
    const stamp = { updated_by: userId, updated_at: now().toISOString() };
    const rows = ids.map((sedeId) => {
      const current = existing.get(sedeId);
      // A new row starts from the global staffing values (the 'sedes without a row' fallback), without Sunday/holiday hours.
      const merged = { ...(current ?? { minStaff: null, openingCrew: null, openingStart: null, weekdayClose: null, sundayOpen: null, sundayClose: null, holidayOpen: null, holidayClose: null, extraCargos: [] }) };
      for (const [key, value] of Object.entries(patchBySede[sedeId])) if (value !== undefined && key in SEDE_COLUMNS) merged[key] = value;
      assertSedeRow(sedeId, merged);
      const row = { sede_id: sedeId, ...stamp };
      for (const [key, [column]] of Object.entries(SEDE_COLUMNS)) row[column] = merged[key];
      return row;
    });
    const missing = rows.find((r) => r.min_staff === null || r.opening_crew === null || r.opening_start === null);
    if (missing) throw invalid(`Sede ${missing.sede_id}: para crear su configuración envía minStaff, openingCrew y openingStart.`);
    const { error } = await client.from(SEDE_TABLE).upsert(rows, { onConflict: "sede_id" });
    if (!error) return;
    if (error.code === FK_VIOLATION) throw createHttpError(404, "La sede no está configurada para el sugerido.", "SEDE_NOT_MAPPED");
    if (error.code === CHECK_VIOLATION) throw invalid("Los ajustes de la sede no son válidos: revisa los rangos y los horarios.");
    if (isMissingTable(error)) throw createHttpError(503, "Los ajustes por sede aún no están disponibles. Inténtalo más tarde.", "SEDE_SETTINGS_UNAVAILABLE");
    throw error;
  }

  return {
    async getSettings() {
      const settings = toSettings(unwrapRow(await client.from(TABLE).select("*").eq("id", SETTINGS_ID).maybeSingle()));
      return withSedes(settings, await loadSedeRows());
    },

    /** Partial update: only recognised keys with a defined value are written. carnes.sedes patches each sede row separately. */
    async updateSettings(patch, userId) {
      const row = {};
      for (const [key, column] of Object.entries(COLUMNS)) {
        if (patch[key] !== undefined) row[column] = patch[key];
      }
      for (const [key, [column]] of Object.entries(CARNES_COLUMNS)) {
        if (patch.carnes?.[key] !== undefined) row[column] = patch.carnes[key];
      }
      const sedesPatch = patch.carnes?.sedes && Object.keys(patch.carnes.sedes).length > 0 ? patch.carnes.sedes : null;
      if (Object.keys(row).length === 0 && !sedesPatch) throw new Error("No settings to update");
      // Sedes first: a rejected sede patch leaves the global row untouched. (A later global failure keeps the sede rows: they are independent.)
      if (sedesPatch) await upsertSedes(sedesPatch, userId);
      if (Object.keys(row).length === 0) return this.getSettings();
      row.updated_by = userId;
      row.updated_at = now().toISOString();
      const settings = toSettings(unwrapRow(await client.from(TABLE).update(row).eq("id", SETTINGS_ID).select().maybeSingle()));
      return withSedes(settings, await loadSedeRows());
    },
  };
}
