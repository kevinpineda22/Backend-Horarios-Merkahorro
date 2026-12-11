import { addDays, diffDays } from "../../sugerido/domain/dates.js";

/**
 * Novedades in the payroll report: work scheduled while the person was absent is not worked, so it is not paid as
 * worked time (nor as its surcharges). The published schedule can be older than the novedad (an incapacidad reported
 * after publishing), which is exactly the case this protects against.
 *
 *   Incapacidades, Vacaciones, Licencias, Día de la Familia  the whole day, every day of the range.
 *   Permisos            porHoras: only the hours of detalles.horas [{ fecha, inicio, fin }]; otherwise whole days.
 *   Permisos académicos parcial: the hours of detalles.dias [{ fecha, inicio, fin }]; libre: the whole selected days;
 *                       redistribuir: nothing (the hours are moved, not lost). Anything else is left untouched.
 *
 * Returns blocks [{ fecha, start, end, tipo, subtipo }] inside [from, to]; start/end are minutes of the day (0-1440).
 */
export const FULL_DAY_TYPES = Object.freeze(["Incapacidades", "Vacaciones", "Licencias", "Día de la Familia"]);
export const PAYROLL_ABSENCE_TYPES = Object.freeze([...FULL_DAY_TYPES, "Permisos", "Permisos académicos"]);

const DAY = 1440;
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;
const toMinute = (value) => {
  const match = HHMM.exec(String(value ?? "").slice(0, 5));
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
};
const inPeriod = (fecha, from, to) => typeof fecha === "string" && fecha >= from && fecha <= to;

function wholeDays(start, end, from, to) {
  const days = [];
  const first = start > from ? start : from;
  const last = end < to ? end : to;
  for (let d = first; diffDays(last, d) >= 0; d = addDays(d, 1)) days.push(d);
  return days;
}

function partial(list, from, to) {
  return (Array.isArray(list) ? list : [])
    .map((h) => ({ fecha: h?.fecha, start: toMinute(h?.inicio), end: toMinute(h?.fin) }))
    .filter((h) => inPeriod(h.fecha, from, to) && h.start !== null && h.end !== null && h.end > h.start);
}

/** Blocks of ONE novedad row ({ tipo, subtipo, fecha_inicio, fecha_fin, detalles }) inside [from, to]. */
export function novedadBlocks(row, from, to) {
  const tipo = row?.tipo;
  const subtipo = row?.subtipo ?? null;
  const start = String(row?.fecha_inicio ?? "").slice(0, 10);
  const end = String(row?.fecha_fin ?? "").slice(0, 10);
  if (!start || !end || end < start) return [];
  const detalles = row?.detalles ?? {};
  const full = (fechas) => fechas.map((fecha) => ({ fecha, start: 0, end: DAY, tipo, subtipo }));
  const tag = (list) => list.map((b) => ({ ...b, tipo, subtipo }));

  if (FULL_DAY_TYPES.includes(tipo)) return full(wholeDays(start, end, from, to));
  if (tipo === "Permisos") {
    return detalles.porHoras === true ? tag(partial(detalles.horas, from, to)) : full(wholeDays(start, end, from, to));
  }
  if (tipo === "Permisos académicos") {
    if (detalles.modo === "parcial") return tag(partial(detalles.dias, from, to));
    if (detalles.modo === "libre") {
      const fechas = (Array.isArray(detalles.dias) ? detalles.dias : []).map((d) => d?.fecha).filter((f) => inPeriod(f, from, to));
      return full([...new Set(fechas)]);
    }
  }
  return [];
}

/** Map cedula -> blocks, from the non-cancelled novedades rows overlapping the period. */
export function absenceBlocksByCedula(rows, from, to) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || row.anulada === true) continue;
    const blocks = novedadBlocks(row, from, to);
    if (blocks.length === 0) continue;
    if (!map.has(row.cedula)) map.set(row.cedula, []);
    map.get(row.cedula).push(...blocks);
  }
  return map;
}

/** Blocks of one person as minute intervals relative to the Monday `weekStart` (only the days of that week). */
export function weekBlockedIntervals(blocks, weekStart) {
  const intervals = [];
  for (const b of blocks ?? []) {
    const day = diffDays(b.fecha, weekStart);
    if (day < 0 || day > 6) continue;
    intervals.push([day * DAY + b.start, day * DAY + b.end]);
  }
  return intervals;
}
