import { addDays, diffDays } from "../../sugerido/domain/dates.js";
import { spanMinutes } from "./weekPayload.js";
import { workedIntervals } from "./weekRules.js";
import { weekBlockedIntervals } from "./payrollAbsences.js";

/**
 * Payroll novelties engine (pure). Port of the old scheduler's labor-engine.calculateWeek and
 * reports.calculateEmployeeRow, validated against a golden fixture (payrollParity.json).
 *
 * Rows are camelCase: { cedula, sedeId, fecha, tipo, startTime, endTime, breakMinutes } and belong to
 * ONE cedula (every sede, every tipo). Only TRABAJO rows work. Times are Bogota wall clock.
 */

export const NIGHT_START_MINUTE = 19 * 60;
export const NIGHT_END_MINUTE = 6 * 60;
export const ORDINARY_WEEK_MINUTES = 42 * 60;
// 2: work scheduled during a novedad (incapacidad, vacaciones, permiso...) is not counted (payrollAbsences.js).
export const PAYROLL_ENGINE_VERSION = "2";

const DAY = 1440;
const WEEK = 7 * DAY;

export const hours = (minutes) => Math.round((Number(minutes || 0) / 60) * 100) / 100;
export const roundHours = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

/**
 * Classifies every worked minute of the Monday-Sunday week starting at `weekStart`.
 * `holidays` is an injected Set of 'YYYY-MM-DD' dates. Overlapping minutes count once.
 * `blocked` are week-relative [from, to) minute intervals of a novedad: scheduled minutes inside them are not worked;
 * they are counted per day in `absentByDay` instead.
 */
export function weekMinuteBuckets(rows, weekStart, holidays, blocked = [], attribution = null) {
  const occupied = new Uint8Array(WEEK);
  const absent = new Uint8Array(WEEK);
  // Optional audit output: which row (index in `rows`) each counted minute came from. Never changes the buckets.
  const owner = attribution ? new Int32Array(WEEK).fill(-1) : null;
  for (const [from, to] of blocked) for (let m = Math.max(0, from); m < Math.min(WEEK, to); m += 1) absent[m] = 1;
  const absentByDay = [0, 0, 0, 0, 0, 0, 0];
  let hasOverlap = false;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    if (row.tipo !== "TRABAJO" || !row.startTime || !row.endTime) continue;
    const span = spanMinutes(row.startTime, row.endTime);
    const breakMinutes = Math.min(Number(row.breakMinutes || 0), span);
    for (const [from, to] of workedIntervals({ ...row, breakMinutes }, weekStart)) {
      for (let m = from; m < to; m += 1) {
        if (occupied[m]) hasOverlap = true;
        else {
          occupied[m] = 1;
          if (owner) owner[m] = rowIndex; // overlapping minutes belong to the first row in engine order
          if (absent[m]) {
            absentByDay[Math.floor(m / DAY)] += 1;
            if (owner) attribution[rowIndex].discountedByNovedad += 1;
          }
        }
      }
    }
  }

  const isHoliday = Array.from({ length: 7 }, (_, d) => holidays.has(addDays(weekStart, d)));
  const buckets = {
    total: 0,
    ordinaryDay: 0,
    ordinaryNight: 0,
    extraDay: 0,
    extraNight: 0,
    sunday: 0,
    festive: 0,
    sundayFestive: 0,
    hasOverlap,
    absent: absentByDay.reduce((a, b) => a + b, 0),
    absentByDay,
  };
  let count = 0;
  for (let m = 0; m < WEEK; m += 1) {
    if (!occupied[m] || absent[m]) continue;
    count += 1;
    const day = Math.floor(m / DAY);
    const mod = m % DAY;
    const night = mod >= NIGHT_START_MINUTE || mod < NIGHT_END_MINUTE;
    const extra = count > ORDINARY_WEEK_MINUTES;
    buckets.total += 1;
    if (extra) buckets[night ? "extraNight" : "extraDay"] += 1;
    else buckets[night ? "ordinaryNight" : "ordinaryDay"] += 1;
    // Sunday and holiday are independent flags: a holiday Sunday counts in both on purpose.
    const sunday = day === 6;
    if (sunday) buckets.sunday += 1;
    if (isHoliday[day]) buckets.festive += 1;
    if (sunday && isHoliday[day]) buckets.sundayFestive += 1;
    if (owner) {
      const a = attribution[owner[m]];
      a.worked += 1;
      a[extra ? (night ? "extraNight" : "extraDay") : night ? "ordinaryNight" : "ordinaryDay"] += 1;
      if (sunday) a.sunday += 1;
      if (isHoliday[day]) a.holiday += 1;
    }
  }
  return buckets;
}

/** Zeroed per-row accumulators for the `attribution` argument of weekMinuteBuckets (one per row). */
export const newAttribution = (rowCount) =>
  Array.from({ length: rowCount }, () => ({
    worked: 0,
    ordinaryDay: 0,
    ordinaryNight: 0,
    extraDay: 0,
    extraNight: 0,
    sunday: 0,
    holiday: 0,
    discountedByNovedad: 0,
  }));

/** Weekly payroll concepts from the minute buckets. */
export function weekNovelties(buckets, weekStart) {
  return {
    weekStart,
    weekEnd: addDays(weekStart, 6),
    workedHours: roundHours(hours(buckets.total)),
    extras: roundHours(hours(buckets.extraDay + buckets.extraNight)),
    nocturnas: roundHours(hours(buckets.ordinaryNight) + hours(buckets.extraNight)),
    dominicales: roundHours(hours(buckets.sunday)),
    festivos: roundHours(hours(buckets.festive)),
    sundayFestiveHours: hours(buckets.sundayFestive),
    absentHours: roundHours(hours(buckets.absent ?? 0)),
    hasOverlap: buckets.hasOverlap,
  };
}

const TOTAL_KEYS = ["workedHours", "extras", "nocturnas", "dominicales", "festivos", "sundayFestiveHours", "absentHours"];

/**
 * One employee over a cut of whole weeks [from, to] (from = Monday, to = Sunday). `absences` are the person's novedad
 * blocks (payrollAbsences.js). `absentDays` lists every date with scheduled minutes that were not counted.
 * `trace` (optional, audit only): when an object is given it receives `trace.weeks = [{ weekStart, buckets,
 * attribution }]`, where attribution[i] holds the minutes of rows[i] in that week. The return value is the same.
 */
export function employeeNovelties(rows, from, to, holidays, absences = [], trace = null) {
  const weeks = [];
  const absentDays = [];
  for (let start = from; diffDays(to, start) >= 6; start = addDays(start, 7)) {
    const attribution = trace ? newAttribution(rows.length) : null;
    const buckets = weekMinuteBuckets(rows, start, holidays, weekBlockedIntervals(absences, start), attribution);
    if (trace) (trace.weeks ??= []).push({ weekStart: start, buckets, attribution });
    buckets.absentByDay.forEach((minutes, day) => {
      if (minutes > 0) absentDays.push({ fecha: addDays(start, day), hours: hours(minutes) });
    });
    weeks.push(weekNovelties(buckets, start));
  }
  const totals = {};
  for (const key of TOTAL_KEYS) {
    totals[key] = roundHours(weeks.reduce((acc, w) => acc + w[key], 0));
  }
  return { weeks, totals, absentDays };
}

/** The 20 SIESA novelty columns, verbatim from the old export (checked by the parity fixture). */
export const SIESA_HEADERS = Object.freeze([
  "CODIGO DEL EMPLEADO (Obligatorio)",
  "SUCURSAL (Obligatorio)",
  "CODIGO DEL CONCEPTO (Obligatorio)",
  "CENTRO DE OPERACION (No obligatorio, Vacío asume el centro de operación del contrato)",
  "CENTRO DE COSTO (No obligatorio, Vacío asume el centro de costo del contrato)",
  "FECHA MOVIMIENTO (YYYYMMDD, No obligatorio)",
  "HORAS (Puede recibir dos decimales con separador punto (.), Obligatorio)",
  "VALOR (Puede recibir dos decimales con separador punto (.), Obligatorio)",
  "CANTIDAD (No obligatorio)",
  "PROYECTO (No obligatorio, Vacío asume el proyecto del contrato)",
  "NUMERO DE CONTRATO DEL EMPLEADO (No obligatorio, si el empleado tiene 1 contrato activo, se toma este, de lo contrario genera error)",
  "UNIDAD DE NEGOCIO (No obligatorio, Vacío asume la unidad de negocio del contrato)",
  "FECHA DE CAUSACION (YYYYMMDD, No obligatorio)",
  "NUMERO DE CUOTA (No obligatorio)",
  "FECHA INICIAL (Obligatorio si el concepto es liquidacion por agrupacion, YYYYMMDD)",
  "FECHA FINAL (Obligatorio si el concepto es liquidacion por agrupacion, YYYYMMDD)",
  "ID AGRUPACION (Obligatorio si el concepto es liquidacion por agrupacion)",
  "IND LIQUIDACION (Obligatorio si el concepto es liquidacion por agrupacion, 0 = Sueldo, 1 = Sueldo+Promedio, 2 = Promedio de agrupacion)",
  "DIAS (No Obligatorio)",
  "NOTAS (No obligatorio)",
]);

// Export order of the concepts: 103 Sunday, 105 holiday, 108 extras, 113 night surcharge.
export const SIESA_CONCEPTS = [
  { code: 103, key: "dominicales", name: "Dominical" },
  { code: 105, key: "festivos", name: "Festivo" },
  { code: 108, key: "extras", name: "Horas extras" },
  { code: 113, key: "nocturnas", name: "Recargo nocturno" },
];

const siesaIdentifier = (value) => {
  const text = String(value ?? "").trim();
  return /^\d{1,15}$/.test(text) ? Number(text) : text;
};

// SUCURSAL column of the payroll file. Payroll lives in ONE Siesa branch: the payroll team uploads every employee
// with 001 whatever their store (confirmed Dec 2026). The store stays on the report row (siesaCode) for reference.
export const SIESA_PAYROLL_BRANCH = "001";

/**
 * SIESA rows (20 cells each) for lines [{ cedula, weeks: [weekNovelties] }]. The branch is always SIESA_PAYROLL_BRANCH.
 * Concepts with <= 0 hours are skipped; the same cedula + concept is summed.
 * The contract number column stays empty (SIESA picks the single active contract).
 */
export function siesaTuples(lines) {
  const grouped = new Map();
  for (const line of lines) {
    const cedula = String(line.cedula ?? "").trim();
    const branch = SIESA_PAYROLL_BRANCH;
    for (const concept of SIESA_CONCEPTS) {
      const total = roundHours((line.weeks || []).reduce((acc, w) => acc + Number(w[concept.key] || 0), 0));
      if (total <= 0) continue;
      const key = [cedula, branch, "", concept.code].join("|");
      const current = grouped.get(key);
      if (current) current.hours = roundHours(current.hours + total);
      else grouped.set(key, { cedula, branch, code: concept.code, hours: total });
    }
  }
  return [...grouped.values()].map((g) => [
    siesaIdentifier(g.cedula), g.branch, g.code, "", "", "", g.hours, 0, "", "", "",
    "", "", "", "", "", "", "", "", "",
  ]);
}

/** Compares a cut total with the previous one (hours). Mirrors the old analyticsVariation. */
export function variation(current, previous) {
  const cur = roundHours(current);
  if (previous === null || previous === undefined) {
    return { current: cur, previous: null, delta: null, percent: null, kind: "none", review: false };
  }
  const prev = roundHours(previous);
  const delta = roundHours(cur - prev);
  if (prev === 0) {
    return {
      current: cur,
      previous: prev,
      delta,
      percent: cur === 0 ? 0 : null,
      kind: cur > 0 ? "new" : "flat",
      review: cur >= 4,
    };
  }
  const percent = Math.round(((cur - prev) / prev) * 1000) / 10;
  return {
    current: cur,
    previous: prev,
    delta,
    percent,
    kind: delta > 0 ? "up" : delta < 0 ? "down" : "flat",
    review: Math.abs(delta) >= 4 && Math.abs(percent) >= 25,
  };
}
