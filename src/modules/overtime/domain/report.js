import { createHttpError } from "../../../shared/http/HttpError.js";
import { addDays, diffDays, isoDow, toEpochDay } from "../../sugerido/domain/dates.js";
import { includedPersonOvertime, overtimeLimitsFor } from "../../horarios/domain/teamOvertime.js";
import { overtimeTeamKey } from "../../horarios/domain/teams.js";
import { roundHours } from "../../horarios/domain/payrollRules.js";

/** Longest report range, in whole weeks. */
export const REPORT_MAX_WEEKS = 26;
/** The payroll engine answers at most this many weeks per call (MAX_PERIOD_WEEKS): longer ranges are chunked. */
export const PAYROLL_WINDOW_WEEKS = 8;

const periodInvalid = (message) => createHttpError(400, message, "OVERTIME_REPORT_PERIOD_INVALID");
const isDate = (value) => {
  try {
    toEpochDay(value);
    return true;
  } catch {
    return false;
  }
};

/** Throws a 400 (Spanish message) unless [from, to] is whole Monday-Sunday weeks, at most REPORT_MAX_WEEKS. */
export function assertReportRange(from, to) {
  if (!isDate(from) || !isDate(to)) throw periodInvalid("Las fechas del reporte no son válidas.");
  if (isoDow(from) !== 1) throw periodInvalid("La fecha inicial debe ser un lunes.");
  if (isoDow(to) !== 7) throw periodInvalid("La fecha final debe ser un domingo.");
  if (diffDays(to, from) < 6) throw periodInvalid("La fecha final debe ser posterior a la inicial: el reporte cubre semanas completas.");
  const weeks = (diffDays(to, from) + 1) / 7;
  if (weeks > REPORT_MAX_WEEKS) throw periodInvalid(`El reporte admite máximo ${REPORT_MAX_WEEKS} semanas.`);
}

/** [from, to] split into windows of at most `maxWeeks` whole weeks: [{ from, to }]. */
export function chunkWeeks(from, to, maxWeeks = PAYROLL_WINDOW_WEEKS) {
  const windows = [];
  for (let start = from; diffDays(to, start) >= 6; start = addDays(start, maxWeeks * 7)) {
    const end = addDays(start, maxWeeks * 7 - 1);
    windows.push({ from: start, to: diffDays(end, to) > 0 ? to : end });
  }
  return windows;
}

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Teams without overtime control (neither cashiers nor meat) share one group per sede-week with teamKey null.
const teamOf = (teamKey) => overtimeTeamKey(teamKey) ?? null;

/**
 * Pure aggregation of the report.
 *   items     payroll.scheduledExtras items: { cedula, nombre, cargo, weekStart, sedeId, teamKey, extras, workedHours }
 *   requests  overtime requests (repo rows) of the range: { sedeId, weekStart, teamKey, hours, status }
 *   sedeIds   optional Set filter; team optional canonical team filter (CAJEROS or TEAM_MEAT)
 *   sedeNames Map sedeId -> nombre
 * A group is a sede-week-team with scheduled overtime OR any request. approvedHours/pendingHours/rejectedHours add the
 * requests by status. baseHours includes the personal allowances actually used (null for a team without control) and
 * overApprovedHours = max(0, scheduledExtras - (baseHours + approvedHours)): overtime scheduled beyond what was authorized.
 */
export function buildGroups({ items, requests, sedeIds = null, team = null, sedeNames = new Map() }) {
  const groups = new Map();
  const groupOf = (sedeId, weekStart, teamKey) => {
    const key = `${sedeId}|${weekStart}|${teamKey ?? ""}`;
    if (!groups.has(key)) {
      groups.set(key, { sedeId, sedeNombre: sedeNames.get(sedeId) ?? sedeId, weekStart, teamKey, scheduledExtras: 0, approvedHours: 0, pendingHours: 0, rejectedHours: 0, people: new Map() });
    }
    return groups.get(key);
  };
  const wanted = (sedeId, teamKey) => (!sedeIds || sedeIds.has(sedeId)) && (!team || teamKey === team);

  for (const item of items) {
    const teamKey = teamOf(item.teamKey);
    if (!wanted(item.sedeId, teamKey)) continue;
    const group = groupOf(item.sedeId, item.weekStart, teamKey);
    group.scheduledExtras += item.extras;
    const person = group.people.get(item.cedula) ?? { cedula: item.cedula, nombre: item.nombre ?? null, cargo: item.cargo ?? null, extras: 0, workedHours: 0 };
    person.extras += item.extras;
    person.workedHours += item.workedHours;
    group.people.set(item.cedula, person);
  }
  for (const request of requests) {
    const teamKey = teamOf(request.teamKey ?? "CAJEROS");
    if (!wanted(request.sedeId, teamKey)) continue;
    const group = groupOf(request.sedeId, request.weekStart, teamKey);
    const field = { APROBADA: "approvedHours", PENDIENTE: "pendingHours", RECHAZADA: "rejectedHours" }[request.status];
    if (field) group[field] += Number(request.hours);
  }

  return [...groups.values()]
    .map((g) => {
      const limits = overtimeLimitsFor(g.teamKey);
      const baseHours = limits ? roundHours(limits.teamBaseHours + [...g.people.values()]
        .reduce((sum, p) => sum + includedPersonOvertime(p.extras, limits), 0)) : null;
      const scheduledExtras = roundHours(g.scheduledExtras);
      const approvedHours = roundHours(g.approvedHours);
      return {
        sedeId: g.sedeId,
        sedeNombre: g.sedeNombre,
        weekStart: g.weekStart,
        teamKey: g.teamKey,
        scheduledExtras,
        baseHours,
        approvedHours,
        pendingHours: roundHours(g.pendingHours),
        rejectedHours: roundHours(g.rejectedHours),
        overApprovedHours: baseHours === null ? 0 : roundHours(Math.max(0, scheduledExtras - (baseHours + approvedHours))),
        people: [...g.people.values()]
          .map((p) => ({ ...p, extras: roundHours(p.extras), workedHours: roundHours(p.workedHours) }))
          .sort((a, b) => b.extras - a.extras || byText(a.nombre ?? "", b.nombre ?? "") || byText(a.cedula, b.cedula)),
      };
    })
    .filter((g) => g.scheduledExtras > 0 || g.approvedHours + g.pendingHours + g.rejectedHours > 0)
    .sort((a, b) => byText(b.weekStart, a.weekStart) || byText(a.sedeNombre, b.sedeNombre) || byText(a.teamKey ?? "", b.teamKey ?? ""));
}

/** Totals over groups. requestedHours counts every request of the range whatever its status. */
export function totalsOf(groups) {
  const sum = (key) => roundHours(groups.reduce((acc, g) => acc + (g[key] ?? 0), 0));
  return {
    scheduledExtras: sum("scheduledExtras"),
    // The base of a sede-week without scheduled overtime is not "used": only groups with overtime count.
    baseHours: roundHours(groups.filter((g) => g.scheduledExtras > 0).reduce((acc, g) => acc + (g.baseHours ?? 0), 0)),
    approvedHours: sum("approvedHours"),
    requestedHours: roundHours(groups.reduce((acc, g) => acc + g.approvedHours + g.pendingHours + g.rejectedHours, 0)),
    overApprovedHours: sum("overApprovedHours"),
  };
}
