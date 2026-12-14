import test from "node:test";
import assert from "node:assert/strict";

const { buildComparison, demandByKey } = await import("../../src/modules/overtime/domain/comparison.js");

const WEEK = "2026-11-23"; // Monday
const MON = "2026-11-23";
const TUE = "2026-11-24";

// Sugerido week view (composeWeek shape): only the fields the comparison reads.
const slot = (franja, suggested, final = suggested) => ({ franja, suggested, final });
const sugerido = (days) => ({ run: { id: "run-1" }, days });

// Snake_case shift rows as the repo returns them (HH:MM:SS), 4 h without break = 16 franjas.
const shift = (cedula, fecha, start, end, extra = {}) => ({ cedula, fecha, tipo: "TRABAJO", start_time: `${start}:00`, end_time: `${end}:00`, break_minutes: 0, lunch_start: null, ...extra });

test("demandByKey: final wins over suggested; slots without a number are left out", () => {
  const map = demandByKey(sugerido([{ fecha: MON, slots: [slot("08:00", 2, 3), slot("08:15", 2), slot("08:30", null, null)] }]));
  assert.deepEqual([...map], [[`${MON}|08:00`, 3], [`${MON}|08:15`, 2]]);
});

test("no sugerido run and no schedule: everything unavailable, nothing invented", () => {
  const out = buildComparison({ weekStart: WEEK, week: { run: null, days: [] }, shifts: null, requestedHours: 6 });
  assert.deepEqual(out.available, { sugerido: false, schedule: false });
  assert.equal(out.summary.suggestedHours, null);
  assert.equal(out.summary.scheduledHours, null);
  assert.equal(out.summary.diffHours, null);
  assert.equal(out.summary.teamOvertimeHours, null);
  assert.equal(out.summary.requestedHours, 6);
  assert.equal(out.days.length, 7);
  assert.ok(out.days.every((d) => d.suggestedHours === null && d.scheduledHours === null && d.diffHours === null && d.overSlots.length === 0));
  assert.deepEqual(out.people, []);
});

test("only the schedule: scheduled hours and people are reported, the comparison is not", () => {
  const out = buildComparison({ weekStart: WEEK, week: null, shifts: [shift("1", MON, "08:00", "12:00")], requestedHours: 2 });
  assert.deepEqual(out.available, { sugerido: false, schedule: true });
  assert.equal(out.summary.scheduledHours, 4);
  assert.equal(out.summary.suggestedHours, null);
  assert.equal(out.summary.diffHours, null);
  assert.deepEqual(out.people, [{ cedula: "1", hours: 4, overtimeHours: 0 }]);
});

test("only the sugerido: suggested hours, no schedule", () => {
  const out = buildComparison({ weekStart: WEEK, week: sugerido([{ fecha: MON, slots: [slot("08:00", 2), slot("08:15", 2)] }]), shifts: null, requestedHours: 2 });
  assert.deepEqual(out.available, { sugerido: true, schedule: false });
  assert.equal(out.summary.suggestedHours, 1); // 4 person-franjas x 0.25
  assert.equal(out.summary.scheduledHours, null);
  assert.equal(out.days[0].suggestedHours, 1);
  assert.equal(out.days[1].suggestedHours, 0);
});

test("over- and under-staffed franjas are merged into ranges and add up per day and week", () => {
  const week = sugerido([
    { fecha: MON, slots: [slot("08:00", 1), slot("08:15", 1), slot("08:30", 1), slot("08:45", 1)] },
    { fecha: TUE, slots: [slot("08:00", 2), slot("08:15", 2)] },
  ]);
  // Monday: 2 people 08:00-09:00 -> over by 1 in 4 franjas. Tuesday: 1 person 08:00-08:30 -> under by 1 in 2 franjas.
  const shifts = [shift("1", MON, "08:00", "09:00"), shift("2", MON, "08:00", "09:00"), shift("1", TUE, "08:00", "08:30")];
  const out = buildComparison({ weekStart: WEEK, week, shifts, requestedHours: 4 });
  assert.deepEqual(out.days[0].overSlots, [{ franja: "08:00", until: "09:00", suggested: 1, scheduled: 2 }]);
  assert.deepEqual(out.days[0].underSlots, []);
  assert.deepEqual(out.days[1].underSlots, [{ franja: "08:00", until: "08:30", suggested: 2, scheduled: 1 }]);
  assert.equal(out.days[0].suggestedHours, 1);
  assert.equal(out.days[0].scheduledHours, 2);
  assert.equal(out.days[0].diffHours, 1);
  assert.equal(out.days[0].overHours, 1);
  assert.equal(out.days[1].diffHours, -0.5);
  assert.equal(out.days[1].underHours, 0.5);
  assert.equal(out.summary.suggestedHours, 2);
  assert.equal(out.summary.scheduledHours, 2.5);
  assert.equal(out.summary.diffHours, 0.5);
  assert.equal(out.summary.overHours, 1);
  assert.equal(out.summary.underHours, 0.5);
});

test("the planner override (final) is the demand", () => {
  const week = sugerido([{ fecha: MON, slots: [slot("08:00", 1, 3)] }]);
  const out = buildComparison({ weekStart: WEEK, week, shifts: [shift("1", MON, "08:00", "08:15")], requestedHours: 1 });
  assert.deepEqual(out.days[0].underSlots, [{ franja: "08:00", until: "08:15", suggested: 3, scheduled: 1 }]);
});

test("franjas the sugerido does not list are NOT over-staffing: reported apart as outsideHours and left out of the totals", () => {
  const week = sugerido([{ fecha: MON, slots: [slot("08:00", 1), slot("08:15", 1)] }]);
  // 07:00-08:30: 4 franjas before the sugerido opens (1 h outside) + the 2 listed ones.
  const out = buildComparison({ weekStart: WEEK, week, shifts: [shift("1", MON, "07:00", "08:30")], requestedHours: 1 });
  assert.deepEqual(out.days[0].overSlots, []);
  assert.equal(out.days[0].outsideHours, 1);
  assert.equal(out.days[0].scheduledHours, 0.5);
  assert.equal(out.days[0].suggestedHours, 0.5);
  assert.equal(out.days[0].diffHours, 0);
  assert.equal(out.summary.outsideHours, 1);
  assert.equal(out.summary.scheduledHours, 0.5);
  assert.equal(out.summary.diffHours, 0);
});

test("a slot listed without a number is unknown demand: neither over nor under, counted as outside", () => {
  const week = sugerido([{ fecha: MON, slots: [slot("08:00", null, null)] }]);
  const out = buildComparison({ weekStart: WEEK, week, shifts: [shift("1", MON, "08:00", "08:15")], requestedHours: 1 });
  assert.deepEqual(out.days[0].overSlots, []);
  assert.equal(out.days[0].outsideHours, 0.3);
});

test("stockers count only while a register is short; unknown stockers count everybody and say so", () => {
  const week = sugerido([{ fecha: MON, slots: [slot("08:00", 2), slot("08:15", 2)] }]);
  const shifts = [shift("1", MON, "08:00", "08:30"), shift("2", MON, "08:00", "08:30"), shift("9", MON, "08:00", "08:30")];
  const known = buildComparison({ weekStart: WEEK, week, shifts, requestedHours: 1, stockers: new Set(["9"]) });
  assert.equal(known.stockersKnown, true);
  assert.equal(known.days[0].scheduledHours, 1); // 2 cashiers; the stocker stays out (no register short)
  assert.deepEqual(known.days[0].overSlots, []);
  const short = buildComparison({ weekStart: WEEK, week, shifts: shifts.slice(1), requestedHours: 1, stockers: new Set(["9"]) });
  assert.equal(short.days[0].scheduledHours, 1);
  const filled = buildComparison({ weekStart: WEEK, week, shifts: [shifts[0], shifts[2]], requestedHours: 1, stockers: new Set(["9"]) });
  assert.equal(filled.days[0].scheduledHours, 1); // 1 cashier + the stocker covers the short register
  assert.deepEqual(filled.days[0].underSlots, []);
  const unknown = buildComparison({ weekStart: WEEK, week, shifts, requestedHours: 1, stockers: null });
  assert.equal(unknown.stockersKnown, false);
  assert.equal(unknown.days[0].scheduledHours, 1.5);
  assert.equal(unknown.days[0].overHours, 0.5);
  assert.equal(buildComparison({ weekStart: WEEK, week, shifts, requestedHours: 1 }).stockersKnown, true);
});

test("lunch does not count as presence", () => {
  const week = sugerido([{ fecha: MON, slots: [slot("08:00", 1), slot("08:15", 1), slot("08:30", 1), slot("08:45", 1)] }]);
  const out = buildComparison({ weekStart: WEEK, week, shifts: [shift("1", MON, "08:00", "09:00", { break_minutes: 30, lunch_start: "08:15:00" })], requestedHours: 1 });
  assert.equal(out.days[0].scheduledHours, 0.5);
  assert.deepEqual(out.days[0].underSlots, [{ franja: "08:15", until: "08:45", suggested: 1, scheduled: 0 }]);
});

test("people: weekly worked hours and overtime above 42 h, most overtime first; team overtime is the sum", () => {
  const days = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28"];
  // 6 days x 8 h = 48 h -> 6 h overtime; the other person 2 days x 8 h = 16 h.
  const shifts = [...days.map((d) => shift("100", d, "08:00", "16:00")), shift("200", MON, "08:00", "16:00"), shift("200", TUE, "08:00", "16:00")];
  const out = buildComparison({ weekStart: WEEK, week: null, shifts, requestedHours: 6 });
  assert.deepEqual(out.people, [
    { cedula: "100", hours: 48, overtimeHours: 6 },
    { cedula: "200", hours: 16, overtimeHours: 0 },
  ]);
  assert.equal(out.summary.teamOvertimeHours, 6);
  assert.equal(out.summary.weeklyLimitHours, 42);
});

test("non-work rows (rest days) are ignored", () => {
  const out = buildComparison({ weekStart: WEEK, week: null, shifts: [{ cedula: "1", fecha: MON, tipo: "DESCANSO", start_time: null, end_time: null }], requestedHours: 1 });
  assert.equal(out.summary.scheduledHours, 0);
  assert.deepEqual(out.people, []);
});
