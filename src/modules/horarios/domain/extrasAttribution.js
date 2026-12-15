/**
 * Splits `totalHours` (already rounded to cents) among `weights` (any non-negative numbers, e.g. minutes) in proportion,
 * in whole cents with the largest-remainder rule, so the parts always add up to EXACTLY the total (no 0.01 drift).
 * Returns an array aligned with `weights`. A zero total weight yields all zeros.
 */
export function splitHours(totalHours, weights) {
  const cents = Math.round(Number(totalHours || 0) * 100);
  const sum = weights.reduce((a, w) => a + Math.max(0, Number(w) || 0), 0);
  if (cents <= 0 || sum <= 0) return weights.map(() => 0);
  const shares = weights.map((w, i) => {
    const exact = (cents * Math.max(0, Number(w) || 0)) / sum;
    return { i, floor: Math.floor(exact), frac: exact - Math.floor(exact) };
  });
  let left = cents - shares.reduce((a, s) => a + s.floor, 0);
  // Largest fractional part first; the earlier index wins a tie so the result is deterministic.
  for (const s of [...shares].sort((a, b) => b.frac - a.frac || a.i - b.i)) {
    if (left <= 0) break;
    s.floor += 1;
    left -= 1;
  }
  return shares.map((s) => s.floor / 100);
}

const hoursOf = (minutes) => Math.round((minutes / 60) * 100) / 100;
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * One person-week with extras (`week` from employeeNovelties) -> [{ sedeId, teamKey, extras, workedHours }] per sede-team.
 * `shifts` are the person's snake_case shift rows (with `team_key`) and `attribution[i]` the engine's minutes of shifts[i]
 * in that week. The extras are split in proportion to the extra minutes each sede-team owns. If no extra minute is
 * attributed (it should not happen) the extras go to the sede-team of the last work shift of the week and `onFallback`
 * gets a message with the week and counts only (no personal data); with no work shift in the week nothing is returned.
 */
export function attributeWeekExtras({ week, shifts, attribution, onFallback = () => {} }) {
  const groups = new Map();
  const add = (shift, extraMinutes, workedMinutes) => {
    const teamKey = shift.team_key ?? "CAJEROS";
    const key = `${shift.sede_id}|${teamKey}`;
    const group = groups.get(key) ?? { sedeId: shift.sede_id, teamKey, extraMinutes: 0, workedMinutes: 0 };
    group.extraMinutes += extraMinutes;
    group.workedMinutes += workedMinutes;
    groups.set(key, group);
  };
  shifts.forEach((shift, i) => {
    const minutes = attribution[i];
    if (!minutes.worked && !minutes.extraDay && !minutes.extraNight) return;
    add(shift, minutes.extraDay + minutes.extraNight, minutes.worked);
  });
  if (![...groups.values()].some((g) => g.extraMinutes > 0)) {
    const inWeek = shifts
      .filter((s) => s.tipo === "TRABAJO" && s.fecha >= week.weekStart && s.fecha <= week.weekEnd)
      .sort((a, b) => byText(b.fecha, a.fecha) || byText(String(b.start_time), String(a.start_time)));
    if (!inWeek.length) return [];
    onFallback(`extras without attributed minutes in week ${week.weekStart} (${week.extras} h, ${shifts.length} shifts): given to the last shift's sede-team`);
    const worked = new Map([...groups].map(([k, g]) => [k, g.workedMinutes]));
    groups.clear();
    add(inWeek[0], 1, 0);
    for (const [k, g] of groups) g.workedMinutes = worked.get(k) ?? 0;
  }
  const list = [...groups.values()].sort((a, b) => byText(a.sedeId, b.sedeId) || byText(a.teamKey, b.teamKey));
  const parts = splitHours(week.extras, list.map((g) => g.extraMinutes));
  return list.flatMap((g, i) => (parts[i] > 0 ? [{ sedeId: g.sedeId, teamKey: g.teamKey, extras: parts[i], workedHours: hoursOf(g.workedMinutes) }] : []));
}
