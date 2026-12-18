import { spanMinutes } from "./weekPayload.js";
import { ORDINARY_WEEK_MINUTES } from "./payrollRules.js";
import { TEAM_CAJEROS, TEAM_MEAT, overtimeTeamKey } from "./teams.js";

/**
 * Team overtime control (pure). Cashiers may publish up to TEAM_OVERTIME_HOURS of overtime per sede-week without
 * approval; the meat team has a personal allowance, not a shared base. Beyond the base, approved overtime requests
 * are needed. Twin of frontend utils/overtime.js.
 *
 * Rows are camelCase: { cedula, tipo, startTime, endTime, breakMinutes }. Only THIS schedule's rows count
 * (no neighbor sedes): the budget belongs to the team schedule being published.
 */

export const TEAM_OVERTIME_HOURS = 10;
export const MEAT_PERSON_BASE_HOURS = 2;
export const MEAT_PERSON_MAX_OVERTIME_HOURS = 12;

export const includedPersonOvertime = (hours, limits) => Math.min(hours, limits?.perPersonBaseHours ?? 0);

/**
 * Overtime limits of a team, for the checks and for the clients that mirror them:
 *   teamBaseHours              overtime hours the team may publish per sede-week WITHOUT approved requests
 *   perPersonMaxOvertimeHours  hard cap per person (hours above 42 h in the week), or null for no cap
 * null for a team without overtime control.
 */
export function overtimeLimitsFor(teamKey) {
  const team = overtimeTeamKey(teamKey);
  if (team === TEAM_MEAT) return { teamBaseHours: 0, perPersonBaseHours: MEAT_PERSON_BASE_HOURS, perPersonMaxOvertimeHours: MEAT_PERSON_MAX_OVERTIME_HOURS };
  if (team === TEAM_CAJEROS) return { teamBaseHours: TEAM_OVERTIME_HOURS, perPersonMaxOvertimeHours: null };
  return null;
}
export const TEAM_WEEKLY_LIMIT_MINUTES = ORDINARY_WEEK_MINUTES; // 42 h: beyond it, a person works overtime

const workedMinutes = (row) => Math.max(0, spanMinutes(row.startTime, row.endTime) - (row.breakMinutes ?? 0));

/** cedula -> worked minutes of the week (TRABAJO rows only). */
function workedByCedula(rows) {
  const byCedula = new Map();
  for (const row of rows) {
    if (row.tipo !== "TRABAJO") continue;
    byCedula.set(row.cedula, (byCedula.get(row.cedula) ?? 0) + workedMinutes(row));
  }
  return byCedula;
}

/** Sum over people of max(0, worked - 42 h), in integer minutes. */
export function teamOvertimeMinutes(rows) {
  let total = 0;
  for (const minutes of workedByCedula(rows).values()) total += Math.max(0, minutes - TEAM_WEEKLY_LIMIT_MINUTES);
  return total;
}

/** cedula -> overtime minutes (max(0, worked - 42 h)) of the people who have any. */
export function personOvertimeMinutes(rows) {
  const out = new Map();
  for (const [cedula, minutes] of workedByCedula(rows)) if (minutes > TEAM_WEEKLY_LIMIT_MINUTES) out.set(cedula, minutes - TEAM_WEEKLY_LIMIT_MINUTES);
  return out;
}

export function overtimeBudgetUsage(rows, teamKey) {
  const limits = overtimeLimitsFor(teamKey);
  const people = personOvertimeMinutes(rows);
  let total = 0;
  let included = 0;
  for (const minutes of people.values()) {
    total += minutes;
    included += Math.min(minutes, (limits?.perPersonBaseHours ?? 0) * 60);
  }
  return { total, included, charged: total - included };
}

/** People whose overtime exceeds `maxHours`: [{ cedula, overtimeHours, workedHours }], sorted by cedula. */
export function peopleOverOvertimeCap(rows, maxHours) {
  const capMinutes = Math.round(maxHours * 60);
  return [...personOvertimeMinutes(rows)]
    .filter(([, minutes]) => minutes > capMinutes)
    .map(([cedula, minutes]) => ({ cedula, overtimeHours: minutes / 60, workedHours: (minutes + TEAM_WEEKLY_LIMIT_MINUTES) / 60 }))
    .sort((a, b) => (a.cedula < b.cedula ? -1 : a.cedula > b.cedula ? 1 : 0));
}
