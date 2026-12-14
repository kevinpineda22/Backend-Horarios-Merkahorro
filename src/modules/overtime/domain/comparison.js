import { SLOT_MINUTES, weekDates } from "../../sugerido/domain/dates.js";
import { atRegister, coverageByKey } from "../../sugerido/domain/shiftCoverage.js";
import { normalizeCedula } from "../../../shared/cedula.js";
import { TEAM_WEEKLY_LIMIT_MINUTES, personOvertimeMinutes } from "../../horarios/domain/teamOvertime.js";
import { spanMinutes } from "../../horarios/domain/weekPayload.js";

// Suggested vs scheduled (pure). Everything is measured in person-hours: people present in a 15-minute franja x 0.25 h.
// A positive difference means the draft schedules MORE people than the sugerido asks for.

const SLOT_HOURS = SLOT_MINUTES / 60;
export const WEEKLY_LIMIT_HOURS = TEAM_WEEKLY_LIMIT_MINUTES / 60;

const round1 = (n) => Math.round(n * 10) / 10;
const hoursOf = (slotCount) => round1(slotCount * SLOT_HOURS);

const minutesOf = (franja) => {
  const [h, m] = String(franja).split(":").map(Number);
  return h * 60 + m;
};
const timeOf = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/** "HH:MM:SS" (database) or "HH:MM" -> "HH:MM". */
const toHHMM = (value) => (typeof value === "string" ? value.slice(0, 5) : value);

/** Shift rows as the repo returns them (snake_case) or camelCase -> the camelCase shape teamOvertime expects. */
export const toOvertimeRows = (shifts) =>
  (shifts ?? []).map((s) => ({
    cedula: s.cedula,
    fecha: s.fecha,
    tipo: s.tipo,
    startTime: toHHMM(s.startTime ?? s.start_time),
    endTime: toHHMM(s.endTime ?? s.end_time),
    breakMinutes: s.breakMinutes ?? s.break_minutes ?? 0,
  }));

/** The people asked per "fecha|franja": `final` (planner override) or else `suggested`. Slots without a number are left out. */
export function demandByKey(week) {
  const out = new Map();
  for (const day of week?.days ?? []) {
    for (const slot of day.slots ?? []) {
      const demand = slot.final ?? slot.suggested;
      if (Number.isFinite(demand)) out.set(`${day.fecha}|${slot.franja}`, demand);
    }
  }
  return out;
}

/** Contiguous franjas with the same numbers -> ranges { franja (from), until, suggested, scheduled }, ordered by time. */
function mergeSlots(slots) {
  const sorted = [...slots].sort((a, b) => minutesOf(a.franja) - minutesOf(b.franja));
  const out = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && minutesOf(last.until) === minutesOf(s.franja) && last.suggested === s.suggested && last.scheduled === s.scheduled) {
      last.until = timeOf(minutesOf(s.franja) + SLOT_MINUTES);
    } else {
      out.push({ franja: s.franja, until: timeOf(minutesOf(s.franja) + SLOT_MINUTES), suggested: s.suggested, scheduled: s.scheduled });
    }
  }
  return out;
}

/**
 * People present per "fecha|franja": with a stocker set, cajeras always count and a cajero-surtidor only while a register
 * is short (atRegister, like the accuracy service); without it everybody counts.
 * @returns {(key: string, need: number) => number} and the keys with somebody
 */
function presenceOf(shifts, stockers) {
  if (!(stockers instanceof Set)) {
    const all = coverageByKey(shifts);
    return { keys: [...all.keys()], at: (key) => all.get(key) ?? 0 };
  }
  const isStocker = (r) => stockers.has(normalizeCedula(r.cedula));
  const cajeras = coverageByKey(shifts.filter((r) => !isStocker(r)));
  const flexible = coverageByKey(shifts.filter(isStocker));
  return { keys: [...new Set([...cajeras.keys(), ...flexible.keys()])], at: (key, need) => atRegister(cajeras.get(key) ?? 0, flexible.get(key) ?? 0, need) };
}

/**
 * @param {object}  args
 * @param {string}  args.weekStart       Monday, YYYY-MM-DD
 * @param {object|null} args.week        the sugerido week view (composeWeek) or null/with run null when there is none
 * @param {Array|null}  args.shifts      the shifts of the team schedule (draft or published) or null without a schedule
 * @param {number}  args.requestedHours
 * @param {Set<string>|null|undefined} args.stockers  cedulas of the cajero-surtidor (CAJAS); null = could not be loaded
 *                                       (everybody counts, stockersKnown false); undefined = not applicable (meat)
 * @returns {{ available, stockersKnown, summary, days, people }}
 *   difference = scheduled - suggested (null when either side is missing); overSlots: scheduled > asked; underSlots: scheduled < asked.
 *   Only the franjas the sugerido lists with a number are compared. People scheduled in any other franja (opening or
 *   closing prep) are reported apart as outsideHours and never count as over-staffing.
 */
export function buildComparison({ weekStart, week, shifts, requestedHours, stockers }) {
  const hasSugerido = Boolean(week?.run) && (week.days?.length ?? 0) > 0;
  const hasSchedule = Array.isArray(shifts);
  const demand = hasSugerido ? demandByKey(week) : new Map();
  const dates = weekDates(weekStart);
  const dateSet = new Set(dates);
  const presence = hasSchedule ? presenceOf(shifts, stockers) : { keys: [], at: () => 0 };
  const both = hasSugerido && hasSchedule;

  const zero = () => new Map(dates.map((d) => [d, 0]));
  const suggestedSlots = zero();
  for (const [key, n] of demand) {
    const fecha = key.slice(0, 10);
    if (dateSet.has(fecha)) suggestedSlots.set(fecha, suggestedSlots.get(fecha) + n);
  }
  const scheduledSlots = zero();
  const outsideSlots = zero();
  const over = new Map(dates.map((d) => [d, []]));
  const under = new Map(dates.map((d) => [d, []]));
  const overCount = zero();
  const underCount = zero();

  for (const key of new Set([...(both ? demand.keys() : []), ...presence.keys])) {
    const fecha = key.slice(0, 10);
    if (!dateSet.has(fecha)) continue;
    const listed = demand.has(key);
    const scheduled = presence.at(key, demand.get(key) ?? 0);
    if (both && !listed) {
      outsideSlots.set(fecha, outsideSlots.get(fecha) + scheduled);
      continue;
    }
    scheduledSlots.set(fecha, scheduledSlots.get(fecha) + scheduled);
    if (!both) continue;
    const suggested = demand.get(key);
    const franja = key.slice(11);
    if (scheduled > suggested) {
      over.get(fecha).push({ franja, suggested, scheduled });
      overCount.set(fecha, overCount.get(fecha) + (scheduled - suggested));
    } else if (scheduled < suggested) {
      under.get(fecha).push({ franja, suggested, scheduled });
      underCount.set(fecha, underCount.get(fecha) + (suggested - scheduled));
    }
  }

  const days = dates.map((fecha) => {
    const suggestedHours = hasSugerido ? hoursOf(suggestedSlots.get(fecha)) : null;
    const scheduledHours = hasSchedule ? hoursOf(scheduledSlots.get(fecha)) : null;
    return {
      fecha,
      suggestedHours,
      scheduledHours,
      diffHours: both ? round1((scheduledSlots.get(fecha) - suggestedSlots.get(fecha)) * SLOT_HOURS) : null,
      overHours: both ? hoursOf(overCount.get(fecha)) : null,
      underHours: both ? hoursOf(underCount.get(fecha)) : null,
      outsideHours: both ? hoursOf(outsideSlots.get(fecha)) : null,
      overSlots: mergeSlots(over.get(fecha)),
      underSlots: mergeSlots(under.get(fecha)),
    };
  });

  const sum = (key) => (days.some((d) => d[key] === null) ? null : round1(days.reduce((acc, d) => acc + d[key], 0)));
  const total = (map) => [...map.values()].reduce((a, b) => a + b, 0);
  const rows = hasSchedule ? toOvertimeRows(shifts) : [];
  const overtime = personOvertimeMinutes(rows);
  const teamOvertimeMinutes = [...overtime.values()].reduce((a, b) => a + b, 0);

  return {
    available: { sugerido: hasSugerido, schedule: hasSchedule },
    stockersKnown: stockers !== null,
    summary: {
      suggestedHours: hasSugerido ? hoursOf(total(suggestedSlots)) : null,
      scheduledHours: hasSchedule ? hoursOf(total(scheduledSlots)) : null,
      diffHours: both ? round1((total(scheduledSlots) - total(suggestedSlots)) * SLOT_HOURS) : null,
      overHours: sum("overHours"),
      underHours: sum("underHours"),
      outsideHours: sum("outsideHours"),
      teamOvertimeHours: hasSchedule ? round1(teamOvertimeMinutes / 60) : null,
      requestedHours: Number(requestedHours),
      weeklyLimitHours: WEEKLY_LIMIT_HOURS,
    },
    days,
    people: hasSchedule ? peopleOf(rows, overtime) : [],
  };
}

/** Worked hours of the week (break excluded, as the overtime rule counts them) and overtime per person, most overtime first. */
function peopleOf(rows, overtime) {
  const worked = new Map();
  for (const r of rows) {
    if (r.tipo !== "TRABAJO") continue;
    worked.set(r.cedula, (worked.get(r.cedula) ?? 0) + Math.max(0, spanMinutes(r.startTime, r.endTime) - (r.breakMinutes ?? 0)));
  }
  return [...worked]
    .map(([cedula, minutes]) => ({ cedula, hours: round1(minutes / 60), overtimeHours: round1((overtime.get(cedula) ?? 0) / 60) }))
    .sort((a, b) => b.overtimeHours - a.overtimeHours || b.hours - a.hours || (a.cedula < b.cedula ? -1 : 1));
}
