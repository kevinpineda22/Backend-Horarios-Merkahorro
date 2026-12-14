import { z } from "zod";
import { isoDow, toEpochDay, weekDates } from "./domain/dates.js";
import { NOVEDAD_TYPES } from "../novedades/domain/novedadTypes.js";
import { DEFAULT_UNIT, UNITS } from "./domain/units.js";

export const MAX_OVERRIDE_ITEMS = 700;
const MAX_HEADCOUNT = 2_147_483_647; // Postgres int4: the column behind sugerido_overrides.headcount

const isRealDate = (v) => {
  try {
    toEpochDay(v);
    return true;
  } catch {
    return false;
  }
};

const dateOnly = z
  .string({ required_error: "La fecha es obligatoria" })
  .refine(isRealDate, { message: "Fecha inválida (use AAAA-MM-DD)" });

const sedeId = z.string({ required_error: "La sede es obligatoria" }).trim().min(1, "Sede inválida");

const weekStart = dateOnly.refine((v) => !isRealDate(v) || isoDow(v) === 1, {
  message: "La semana debe iniciar un lunes",
});

export const sedeParamsSchema = z.object({ sedeId });
export const weekParamsSchema = z.object({ sedeId, weekStart });
export const accuracyParamsSchema = z.object({ sedeId });
// GET /sedes/:sedeId/accuracy?weekStart=YYYY-MM-DD (a Monday)
export const accuracyQuerySchema = z.object({ weekStart });

// Demand unit of a request (?unit=CARNES or body { unit }). Optional: a request without it is CAJAS. Case-insensitive.
const unitField = z.preprocess(
  (v) => (typeof v === "string" ? v.trim().toUpperCase() : v),
  z.enum(UNITS, { errorMap: () => ({ message: `Unidad inválida (use ${UNITS.join(" o ")})` }) }),
);
export const unitQuerySchema = z.object({ unit: unitField.optional() });
export const unitBodySchema = z.preprocess((v) => v ?? {}, z.object({ unit: unitField.optional() }));
/** The unit of a request: query wins over body; CAJAS when neither is given. */
export const unitOf = (req) => req.query?.unit ?? req.body?.unit ?? DEFAULT_UNIT;

// 15-minute boundary, 'HH:MM' only (the database column is time).
const franja = z.string().regex(/^([01]\d|2[0-3]):(00|15|30|45)$/, "Franja inválida (use HH:MM en intervalos de 15 minutos)");

// value null removes the override; an omitted value is an error, never an implicit removal.
const value = z.union([z.number().int().min(0).max(MAX_HEADCOUNT), z.null()], {
  errorMap: () => ({ message: "El valor debe ser un entero no negativo o null" }),
});

/**
 * PUT overrides body for one week: an array of { fecha, franja, value }.
 * The week comes from the URL, so this is a factory. A weekStart that is not a real date
 * only skips the in-week check: the params schema reports that error on its own.
 */
export function createOverridesBodySchema(weekStartParam) {
  const days = isRealDate(weekStartParam) && isoDow(weekStartParam) === 1 ? new Set(weekDates(weekStartParam)) : null;
  const fecha = days
    ? dateOnly.refine((v) => days.has(v), { message: "La fecha debe estar dentro de la semana indicada" })
    : dateOnly;

  return z
    .array(z.object({ fecha, franja, value }), { invalid_type_error: "Se esperaba una lista de overrides" })
    .min(1, "Debes enviar al menos un override")
    .max(MAX_OVERRIDE_ITEMS, `No puedes enviar más de ${MAX_OVERRIDE_ITEMS} overrides`)
    .superRefine((items, ctx) => {
      const seen = new Set();
      items.forEach((item, index) => {
        const key = `${item.fecha}|${item.franja}`;
        if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Override duplicado para la misma fecha y franja", path: [index] });
        seen.add(key);
      });
    });
}

// ---------------------------------------------------------------------------
// Settings (PUT /settings). Ranges: utilization in (0, 1], hours > 0, working days 1..7 and
// blockingAbsenceTypes a subset of the novedad tipos (spec R6.3). The upper bounds on hours and
// counts are physical/sanity limits (a day has 24 h, a week 168 h), not business rules.
// ---------------------------------------------------------------------------
const MAX_WEEK_HOURS = 168;
const MAX_DAY_HOURS = 24;
const MAX_MIN_CASHIERS = 100;
const MAX_STALE_DAYS = 365;
const MIN_UTILIZATION = 0.1;
// Meat counter. The productivity floor works like MIN_UTILIZATION: required = docs / (productivity * utilization), so a
// typo near zero would blow every slot up. The ceiling and the staff limits are sanity limits, not business rules.
const MIN_MEAT_PRODUCTIVITY = 0.5;
const MAX_MEAT_PRODUCTIVITY = 100;
const MAX_MEAT_STAFF = 50;
const MAX_DEMAND_SHIFT_MINUTES = 60;

const hours = (max) =>
  z.number({ invalid_type_error: "Debe ser un número" }).finite().gt(0, "Debe ser mayor que 0").max(max, `No puede superar ${max}`);
const wholeNumber = (min, max) =>
  z.number({ invalid_type_error: "Debe ser un número entero" }).int("Debe ser un número entero").min(min, `Debe ser al menos ${min}`).max(max, `No puede superar ${max}`);

const slotTime = (label) => z.string({ invalid_type_error: `${label} debe ser una hora HH:MM` }).regex(/^([01]\d|2[0-3]):(00|15|30|45)$/, `${label} debe ser una hora HH:MM en intervalos de 15 minutos`);

const MAX_CLOSING_MARGIN_MINUTES = 120;
const MAX_SEDES_PER_PATCH = 20;
const MAX_EXTRA_CARGOS = 10;
const MAX_CARGO_LENGTH = 80;

// Cargos of the directory that also count as butchers in ONE sede (trimmed, inner spaces collapsed, uppercase, unique).
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const extraCargos = z
  .array(
    z
      .string({ invalid_type_error: "Cada cargo debe ser un texto" })
      .transform((v) => v.replace(/\s+/g, " ").trim().toUpperCase())
      .refine((v) => v.length >= 1 && v.length <= MAX_CARGO_LENGTH && !CONTROL_CHARS.test(v), { message: `Cada cargo debe tener entre 1 y ${MAX_CARGO_LENGTH} caracteres` }),
    { invalid_type_error: "Se esperaba una lista de cargos" },
  )
  .max(MAX_EXTRA_CARGOS, `No puedes enviar más de ${MAX_EXTRA_CARGOS} cargos`)
  .transform((cargos) => [...new Set(cargos)]);

/** Per-sede meat settings (migration 020): a partial object per sede; unknown keys are stripped. weekdayClose null = the global closing time. */
export const meatSedePatchSchema = z
  .object({
    minStaff: wholeNumber(0, MAX_MEAT_STAFF),
    openingCrew: wholeNumber(0, MAX_MEAT_STAFF),
    openingStart: slotTime("La hora de apertura del equipo"),
    weekdayClose: slotTime("El cierre entre semana").nullable(),
    sundayOpen: slotTime("La apertura de domingos"),
    sundayClose: slotTime("El cierre de domingos"),
    holidayOpen: slotTime("La apertura de festivos"),
    holidayClose: slotTime("El cierre de festivos"),
    extraCargos,
  })
  .partial()
  .refine((c) => Object.values(c).some((v) => v !== undefined), { message: "Debes enviar al menos un parámetro por sede" })
  .refine((c) => c.sundayOpen === undefined || c.sundayClose === undefined || c.sundayOpen < c.sundayClose, { message: "La apertura de domingos debe ser anterior al cierre" })
  .refine((c) => c.holidayOpen === undefined || c.holidayClose === undefined || c.holidayOpen < c.holidayClose, { message: "La apertura de festivos debe ser anterior al cierre" });

/** { [sedeId]: meatSedePatch }, at least one sede. */
export const meatSedesPatchSchema = z
  .record(sedeId, meatSedePatchSchema, { invalid_type_error: "Se esperaba un objeto con las sedes" })
  .refine((m) => Object.keys(m).length >= 1, { message: "Debes enviar al menos una sede" })
  .refine((m) => Object.keys(m).length <= MAX_SEDES_PER_PATCH, { message: `No puedes enviar más de ${MAX_SEDES_PER_PATCH} sedes` });

/** Meat counter settings: a partial object under `carnes`; unknown keys are stripped. */
export const carnesPatchSchema = z
  .object({
    businessUnit: z.string({ invalid_type_error: "Debe ser un texto" }).trim().regex(/^[0-9A-Za-z]{1,10}$/, "La unidad de negocio debe ser alfanumérica (1 a 10 caracteres)"),
    productivity: z
      .number({ invalid_type_error: "Debe ser un número" })
      .min(MIN_MEAT_PRODUCTIVITY, `Debe ser al menos ${MIN_MEAT_PRODUCTIVITY}`)
      .max(MAX_MEAT_PRODUCTIVITY, `No puede superar ${MAX_MEAT_PRODUCTIVITY}`),
    minStaff: wholeNumber(0, MAX_MEAT_STAFF),
    openingCrew: wholeNumber(0, MAX_MEAT_STAFF),
    openingStart: slotTime("La hora de apertura"),
    closingEnd: slotTime("La hora de cierre"),
    demandShiftMinutes: wholeNumber(-MAX_DEMAND_SHIFT_MINUTES, MAX_DEMAND_SHIFT_MINUTES).refine((n) => n % 15 === 0, "Debe ser múltiplo de 15 minutos"),
    closingMarginMinutes: wholeNumber(0, MAX_CLOSING_MARGIN_MINUTES),
    sedes: meatSedesPatchSchema,
  })
  .partial()
  .refine((c) => Object.values(c).some((v) => v !== undefined), { message: "Debes enviar al menos un parámetro de carnes" })
  .refine((c) => c.openingStart === undefined || c.closingEnd === undefined || c.openingStart < c.closingEnd, {
    message: "La apertura debe ser anterior al cierre",
  });

/**
 * Partial settings update: at least one recognised key, unknown keys are stripped (so id,
 * updatedBy or updatedAt can never be set from the body). Strict numbers: no string coercion.
 */
export const settingsPatchSchema = z
  .object({
    ordinaryWeeklyHours: hours(MAX_WEEK_HOURS),
    overtimeWeeklyHours: hours(MAX_WEEK_HOURS),
    dailyMaxHours: hours(MAX_DAY_HOURS),
    // Lower bound 0.1, not just > 0: headcount divides by productivity × utilization, so a
    // typo near zero would blow every sede's suggestion up to Infinity.
    utilization: z
      .number({ invalid_type_error: "Debe ser un número" })
      .min(MIN_UTILIZATION, `Debe ser al menos ${MIN_UTILIZATION}`)
      .max(1, "No puede superar 1"),
    maxWorkingDaysPerWeek: wholeNumber(1, 7),
    minCashiers: wholeNumber(0, MAX_MIN_CASHIERS),
    staleAfterDays: wholeNumber(0, MAX_STALE_DAYS),
    carnes: carnesPatchSchema,
    blockingAbsenceTypes: z
      .array(z.enum(NOVEDAD_TYPES, { errorMap: () => ({ message: "Tipo de ausencia inválido" }) }), {
        invalid_type_error: "Se esperaba una lista de tipos de ausencia",
      })
      .transform((types) => [...new Set(types)]),
  })
  .partial()
  .refine((patch) => Object.values(patch).some((v) => v !== undefined), { message: "Debes enviar al menos un parámetro" });

// ---------------------------------------------------------------------------
// Registers override (PUT /sedes/:sedeId/registers). 1..50 physical registers, or null to clear the override
// and fall back to the count derived from sales. The key is mandatory: an empty body is never an implicit clear.
// ---------------------------------------------------------------------------
export const MAX_REGISTERS = 50;

export const registersBodySchema = z.object({
  // One refine (not a union of number|null) so every bad value, in range or not, gets the same Spanish message.
  override: z.unknown().refine((v) => v === null || (Number.isInteger(v) && v >= 1 && v <= MAX_REGISTERS), {
    message: `El número de puestos debe ser un entero entre 1 y ${MAX_REGISTERS}, o null para quitar el ajuste`,
  }),
});
