import { createHttpError } from "../../../shared/http/HttpError.js";
import { parseNumeric } from "./numeric.js";
import { normalizeFranja } from "../domain/dates.js";

const TABLE = "sugerido_settings";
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
// Meat counter settings (migration 017), exposed as `carnes: { ... }`. key -> [column, kind].
const CARNES_COLUMNS = {
  businessUnit: ["carnes_business_unit", "text"],
  productivity: ["carnes_productivity", "number"],
  minStaff: ["carnes_min_staff", "number"],
  openingCrew: ["carnes_opening_crew", "number"],
  openingStart: ["carnes_opening_start", "time"],
  closingEnd: ["carnes_closing_end", "time"],
  demandShiftMinutes: ["carnes_demand_shift_minutes", "number"],
};
const NUMERIC_KEYS = Object.keys(COLUMNS).filter((k) => k !== "blockingAbsenceTypes");

function toSettings(row) {
  const out = {};
  for (const [key, column] of Object.entries(COLUMNS)) {
    out[key] = NUMERIC_KEYS.includes(key) ? parseNumeric(row[column], column) : row[column];
  }
  // A row without the carnes columns (migration 017 not applied yet) has no `carnes` key: the service falls back to the defaults.
  const carnes = {};
  for (const [key, [column, kind]] of Object.entries(CARNES_COLUMNS)) {
    if (row[column] === undefined) continue;
    carnes[key] = kind === "number" ? parseNumeric(row[column], column) : kind === "time" ? normalizeFranja(row[column]) : row[column];
  }
  if (Object.keys(carnes).length > 0) out.carnes = carnes;
  return { ...out, updatedBy: row.updated_by ?? null, updatedAt: row.updated_at ?? null };
}

// 23514: a CHECK of the row rejected the patch, e.g. a closingEnd before the stored openingStart (the schema only
// compares the two when both come in the same patch). It is the caller's input, not a server failure.
const CHECK_VIOLATION = "23514";

function unwrapRow({ data, error }) {
  if (error?.code === CHECK_VIOLATION) throw createHttpError(400, "Los ajustes no son válidos: revisa que el horario de apertura sea anterior al de cierre.", "VALIDATION_ERROR");
  if (error) throw error;
  if (!data) throw new Error("Sugerido settings row not found");
  return data;
}

/** Global settings row (id = 1). Supabase client and clock are injected. */
export function createSettingsRepo(client, { now = () => new Date() } = {}) {
  return {
    async getSettings() {
      return toSettings(unwrapRow(await client.from(TABLE).select("*").eq("id", SETTINGS_ID).maybeSingle()));
    },

    /** Partial update: only recognised keys with a defined value are written. */
    async updateSettings(patch, userId) {
      const row = {};
      for (const [key, column] of Object.entries(COLUMNS)) {
        if (patch[key] !== undefined) row[column] = patch[key];
      }
      for (const [key, [column]] of Object.entries(CARNES_COLUMNS)) {
        if (patch.carnes?.[key] !== undefined) row[column] = patch.carnes[key];
      }
      if (Object.keys(row).length === 0) throw new Error("No settings to update");
      row.updated_by = userId;
      row.updated_at = now().toISOString();
      return toSettings(unwrapRow(await client.from(TABLE).update(row).eq("id", SETTINGS_ID).select().maybeSingle()));
    },
  };
}
