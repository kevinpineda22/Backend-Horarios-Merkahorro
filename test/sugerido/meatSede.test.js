import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import { computeMeatHeadcount } from "../../src/modules/sugerido/domain/meatHeadcount.js";
import { CARNES_DEFAULTS, resolveMeatSettings } from "../../src/modules/sugerido/domain/units.js";
import { getHoliday } from "../../src/modules/sugerido/domain/calendar.js";
import { slotLabel } from "../../src/modules/sugerido/domain/dates.js";
import { createSettingsRepo } from "../../src/modules/sugerido/repositories/settings.supabase.js";
import { createStaffPort } from "../../src/modules/sugerido/repositories/staff.port.js";
import { createSugeridoService } from "../../src/modules/sugerido/sugerido.service.js";
import { settingsPatchSchema } from "../../src/modules/sugerido/sugerido.schemas.js";
import { MEAT_POOL, SETTINGS, USER, WEEK, buildHistory, makeDeps } from "./api.helpers.js";
import { fakeSupabase } from "./helpers.js";

// ---------------------------------------------------------------------------
// The seven sedes of the meat manager (what migration 020 seeds), as the settings repo returns them.
// ---------------------------------------------------------------------------
const row = (minStaff, openingCrew, openingStart, sundayOpen, sundayClose, holidayOpen, holidayClose, extraCargos = []) => ({
  minStaff, openingCrew, openingStart, weekdayClose: null, sundayOpen, sundayClose, holidayOpen, holidayClose, extraCargos,
});
const SEDES = {
  copacabana: row(4, 2, "06:00", "07:00", "17:00", "08:00", "16:00", ["AUXILIAR DE HORNO"]),
  "girardota-parque": row(2, 2, "06:00", "07:00", "16:00", "07:00", "16:00"),
  "girardota-llano": row(1, 0, "06:00", "07:00", "16:00", "07:00", "16:00"),
  villahermosa: row(2, 1, "07:00", "08:00", "16:00", "08:00", "16:00"),
  barbosa: row(2, 1, "06:00", "07:00", "16:00", "07:00", "16:00"),
  "san-juan": row(1, 0, "06:00", "07:30", "15:00", "07:30", "15:00"),
  "las-vegas": row(1, 0, "06:00", "07:30", "15:00", "07:30", "15:00"),
};
const RAW = { ...CARNES_DEFAULTS, sedes: SEDES };

const SUNDAY = "2026-11-22"; // not a holiday
const HOLIDAY_ON_SUNDAY = "2023-01-01"; // Año Nuevo fell on a Sunday
const HOLIDAY = "2026-12-08"; // Tuesday, Inmaculada Concepción
const WEEKDAY = "2026-11-24";

const idx = (f) => Number(f.slice(0, 2)) * 4 + Number(f.slice(3)) / 15;
const flat = (from, to, docs) => Array.from({ length: idx(to) - idx(from) + 1 }, (_, i) => ({ franja: slotLabel(idx(from) + i), docs }));
const run = (sedeId, fecha, slots, raw = RAW) =>
  computeMeatHeadcount({ slots, productivity: 4.5, fecha, settings: { utilization: 0.85, carnes: resolveMeatSettings(raw, sedeId) } });
const at = (out, franja) => out.find((s) => s.franja === franja);
const lastStaffed = (out) => out.filter((s) => s.required > 0).at(-1).franja;
const req = (out, ...franjas) => franjas.map((f) => at(out, f)?.required);

test("the calendar facts the tests rely on", () => {
  assert.equal(getHoliday(SUNDAY), null);
  assert.ok(getHoliday(HOLIDAY_ON_SUNDAY));
  assert.ok(getHoliday(HOLIDAY));
  assert.equal(getHoliday(WEEKDAY), null);
});

// ---------------------------------------------------------------------------
// resolveMeatSettings
// ---------------------------------------------------------------------------
test("resolveMeatSettings: a sede without a row gets exactly the global values (and no sede block)", () => {
  const out = resolveMeatSettings({ ...CARNES_DEFAULTS, sedes: SEDES }, "otra-sede");
  assert.deepEqual(out, { ...CARNES_DEFAULTS });
  assert.equal("sede" in out, false);
  assert.deepEqual(resolveMeatSettings({ ...CARNES_DEFAULTS }, "copacabana"), { ...CARNES_DEFAULTS }, "no sedes at all (migration 020 pending)");
  assert.deepEqual(resolveMeatSettings(undefined, "copacabana"), { ...CARNES_DEFAULTS });
});

test("resolveMeatSettings: a sede row overrides staffing and adds the Sunday/holiday hours and the extra cargos; globals stay global", () => {
  const out = resolveMeatSettings({ ...CARNES_DEFAULTS, productivity: 5.5, sedes: SEDES }, "copacabana");
  assert.equal(out.productivity, 5.5);
  assert.equal(out.demandShiftMinutes, -15);
  assert.equal(out.closingMarginMinutes, 30);
  assert.equal(out.closingEnd, "20:30");
  assert.deepEqual([out.minStaff, out.openingCrew, out.openingStart], [4, 2, "06:00"]);
  assert.deepEqual(out.sede, {
    sedeId: "copacabana", weekdayClose: null,
    sunday: { open: "07:00", close: "17:00" }, holiday: { open: "08:00", close: "16:00" }, extraCargos: ["AUXILIAR DE HORNO"],
  });
  // A row with null staffing values falls back to the global ones; hours without both ends are no hours.
  const partial = resolveMeatSettings({ ...CARNES_DEFAULTS, sedes: { x: { minStaff: null, openingCrew: 0, sundayOpen: "08:00", sundayClose: null } } }, "x");
  assert.deepEqual([partial.minStaff, partial.openingCrew, partial.openingStart], [2, 0, "06:00"]);
  assert.equal(partial.sede.sunday, null);
});

// ---------------------------------------------------------------------------
// Headcount per sede
// ---------------------------------------------------------------------------
test("minStaff is per sede: the same quiet weekday is sized with each sede's minimum", () => {
  const quiet = flat("08:00", "19:45", 1); // 4 docs per hour: the demand alone needs 2
  for (const [sede, min] of [["copacabana", 4], ["girardota-parque", 2], ["girardota-llano", 1], ["san-juan", 1]]) {
    assert.equal(at(run(sede, WEEKDAY, quiet), "12:00").required, Math.max(min, 2), sede);
  }
  assert.equal(at(run("copacabana", WEEKDAY, quiet), "12:00").required, 4);
  assert.equal(at(run("girardota-llano", WEEKDAY, flat("08:00", "19:45", 0.2)), "12:00").required, 1, "a counter of one person");
});

test("weekday: the opening crew of the sede works from its openingStart until the first trading slot; no crew means none", () => {
  const demand = flat("08:00", "19:45", 6);
  const cop = run("copacabana", WEEKDAY, demand);
  assert.equal(cop[0].franja, "06:00");
  assert.deepEqual(req(cop, "06:00", "07:30", "07:45"), [2, 2, 7]);
  const vh = run("villahermosa", WEEKDAY, demand);
  assert.equal(vh[0].franja, "07:00");
  assert.deepEqual(req(vh, "06:45", "07:00", "07:30"), [undefined, 1, 1]);
  const llano = run("girardota-llano", WEEKDAY, demand);
  assert.equal(llano[0].franja, "07:45", "openingCrew 0: the first slot is the first trading one");
});

test("Sunday: demand outside [open, close + margin) is trimmed and the closing margin is 30 minutes after the store closes", () => {
  // Copacabana opens 07:00 and closes 17:00 on Sundays. The history trades 06:30..19:45.
  const out = run("copacabana", SUNDAY, flat("06:30", "19:45", 6));
  assert.equal(out[0].franja, "06:00");
  assert.equal(out.at(-1).franja, "17:15", "the last staffed slot is 17:15: close 17:00 + 30 minutes margin");
  assert.equal(at(out, "17:30"), undefined);
  assert.deepEqual(req(out, "06:00", "06:45"), [2, 2], "the crew works before the store opens, every day");
  assert.equal(at(out, "07:00").required, 7, "from the opening the demand sizes the counter");
  assert.equal(at(out, "17:00").required, 7, "the 17:15 checkout demand is still served inside the margin");
  assert.equal(at(out, "17:15").required, 7);
  // With the demand ending at 16:45 the margin is covered with the sede minimum.
  const early = run("copacabana", SUNDAY, flat("06:30", "16:45", 6));
  assert.deepEqual(req(early, "16:30", "16:45", "17:00", "17:15", "17:30"), [7, 4, 4, 4, undefined]);
});

test("Sunday margin follows the global closingMarginMinutes (and rounds up to a slot)", () => {
  const demand = flat("08:00", "13:45", 6);
  const noMargin = run("san-juan", SUNDAY, demand, { ...RAW, closingMarginMinutes: 0 });
  assert.equal(noMargin.at(-1).franja, "14:45", "close 15:00, no margin");
  const long = run("san-juan", SUNDAY, demand, { ...RAW, closingMarginMinutes: 50 });
  assert.equal(long.at(-1).franja, "15:45", "close 15:00 + 50 minutes -> 4 slots");
});

test("a holiday uses the holiday hours, and a holiday that falls on a Sunday is a holiday, not a Sunday", () => {
  const demand = flat("06:30", "19:45", 6);
  const holiday = run("copacabana", HOLIDAY, demand);
  assert.equal(holiday.at(-1).franja, "16:15", "08:00-16:00 + margin");
  assert.deepEqual(req(holiday, "06:00", "07:45", "08:00"), [2, 2, 7], "the crew covers until the 08:00 opening");

  const onSunday = run("copacabana", HOLIDAY_ON_SUNDAY, demand);
  assert.equal(onSunday.at(-1).franja, "16:15");
  assert.equal(at(onSunday, "07:00").required, 2, "07:00 is the SUNDAY opening: a holiday on a Sunday still opens at 08:00");
  assert.equal(at(onSunday, "08:00").required, 7);
  const plainSunday = run("copacabana", SUNDAY, demand);
  assert.equal(plainSunday.at(-1).franja, "17:15");
  assert.equal(at(plainSunday, "07:00").required, 7);
});

test("the opening crew exists only if openingStart is before the opening of the day", () => {
  const demand = flat("08:00", "13:45", 6);
  // Villahermosa Sunday opens 08:00 and its crew starts 07:00: it works 07:00-07:45.
  const withCrew = run("villahermosa", SUNDAY, demand);
  assert.deepEqual([withCrew[0].franja, withCrew[0].required], ["07:00", 1]);
  // Crew start AT the opening: no crew; the store minimum covers the open slots before the first sale.
  const atOpening = run("villahermosa", SUNDAY, flat("09:00", "13:45", 6), { ...RAW, sedes: { villahermosa: { ...SEDES.villahermosa, openingStart: "08:00", openingCrew: 3 } } });
  assert.deepEqual([atOpening[0].franja, atOpening[0].required], ["08:00", 2]);
  assert.deepEqual(req(atOpening, "08:00", "08:30", "08:45"), [2, 2, 7]);
  // Crew start AFTER the opening: no crew either.
  const after = run("villahermosa", SUNDAY, flat("09:00", "13:45", 6), { ...RAW, sedes: { villahermosa: { ...SEDES.villahermosa, openingStart: "09:00", openingCrew: 3 } } });
  assert.deepEqual([after[0].franja, after[0].required], ["08:00", 2]);
});

test("a per-sede weekday close replaces the global closingEnd on weekdays (plus the margin)", () => {
  const demand = flat("08:00", "19:45", 6);
  const raw = { ...RAW, sedes: { "san-juan": { ...SEDES["san-juan"], weekdayClose: "19:00" } } };
  const out = run("san-juan", WEEKDAY, demand, raw);
  assert.equal(lastStaffed(out), "19:15", "19:00 + 30 minutes");
  const global = run("san-juan", WEEKDAY, demand);
  assert.equal(lastStaffed(global), "20:15", "no weekday close: the global 20:30");
});

test("a sede without a row (or without a date) is sized like before: no Sunday trimming", () => {
  const demand = flat("06:30", "19:45", 6);
  const noRow = run("otra-sede", SUNDAY, demand);
  const noDate = computeMeatHeadcount({ slots: demand, productivity: 4.5, settings: { utilization: 0.85, carnes: resolveMeatSettings(RAW, "copacabana") } });
  const before = computeMeatHeadcount({ slots: demand, productivity: 4.5, settings: { utilization: 0.85, carnes: { ...CARNES_DEFAULTS } } });
  assert.deepEqual(noRow, before);
  assert.equal(noRow.at(-1).franja, "20:15");
  assert.equal(noDate.at(-1).franja, "20:15", "Sunday hours need the date");
});

// ---------------------------------------------------------------------------
// Settings repo round trip
// ---------------------------------------------------------------------------
const ok = (data) => ({ data, error: null });
const GLOBAL_ROW = {
  id: 1, ordinary_weekly_hours: "42", overtime_weekly_hours: "12", daily_max_hours: "10", utilization: "0.85", max_working_days_per_week: 6,
  min_cashiers: 1, stale_after_days: 1, blocking_absence_types: ["Vacaciones"], updated_by: "u1", updated_at: "2026-10-01T00:00:00Z",
  carnes_business_unit: "003", carnes_productivity: "5.5", carnes_min_staff: 2, carnes_opening_crew: 2,
  carnes_opening_start: "06:00:00", carnes_closing_end: "20:30:00", carnes_demand_shift_minutes: -15, carnes_closing_margin_minutes: 30,
};
const SEDE_ROW = {
  sede_id: "copacabana", min_staff: 4, opening_crew: 2, opening_start: "06:00:00", weekday_close: null,
  sunday_open: "07:00:00", sunday_close: "17:00:00", holiday_open: "08:00:00", holiday_close: "16:00:00",
  extra_cargos: ["AUXILIAR DE HORNO"], updated_by: "u2", updated_at: "2026-12-14T00:00:00Z",
};
const NOW = () => new Date("2026-12-14T12:00:00Z");

test("getSettings returns the margin and carnes.sedes with times as HH:MM", async () => {
  const sanJuan = { ...SEDE_ROW, sede_id: "san-juan", min_staff: 1, weekday_close: "20:00:00", sunday_open: null, sunday_close: null, extra_cargos: null };
  const { client } = fakeSupabase({ tables: { sugerido_settings: ok(GLOBAL_ROW), sugerido_meat_sede_settings: ok([SEDE_ROW, sanJuan]) } });
  const s = await createSettingsRepo(client).getSettings();
  assert.equal(s.carnes.closingMarginMinutes, 30);
  assert.equal(s.carnes.productivity, 5.5);
  assert.deepEqual(s.carnes.sedes.copacabana, {
    minStaff: 4, openingCrew: 2, openingStart: "06:00", weekdayClose: null, sundayOpen: "07:00", sundayClose: "17:00",
    holidayOpen: "08:00", holidayClose: "16:00", extraCargos: ["AUXILIAR DE HORNO"], updatedBy: "u2", updatedAt: "2026-12-14T00:00:00Z",
  });
  const sj = s.carnes.sedes["san-juan"];
  assert.deepEqual([sj.weekdayClose, sj.sundayOpen, sj.extraCargos], ["20:00", null, []]);
  // The repo output feeds resolveMeatSettings directly.
  assert.equal(resolveMeatSettings(s.carnes, "copacabana").minStaff, 4);
});

test("getSettings degrades to the global values (warning once) while migration 020 is missing", async () => {
  const warnings = [];
  const missing = { data: null, error: { code: "42P01", message: 'relation "sugerido_meat_sede_settings" does not exist' } };
  const { client } = fakeSupabase({ tables: { sugerido_settings: [ok(GLOBAL_ROW), ok(GLOBAL_ROW)], sugerido_meat_sede_settings: [missing, missing] } });
  const repo = createSettingsRepo(client, { logger: { warn: (m) => warnings.push(m) } });
  const first = await repo.getSettings();
  assert.deepEqual(first.carnes.sedes, {});
  assert.equal(first.carnes.productivity, 5.5);
  await repo.getSettings();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /migration 020/);
  // The same through the PostgREST code, and without the margin column (old global row).
  const { carnes_closing_margin_minutes: _m, ...oldRow } = GLOBAL_ROW;
  const old = fakeSupabase({ tables: { sugerido_settings: ok(oldRow), sugerido_meat_sede_settings: { data: null, error: { code: "PGRST205" } } } });
  const s = await createSettingsRepo(old.client, { logger: { warn() {} } }).getSettings();
  assert.equal("closingMarginMinutes" in s.carnes, false);
  assert.equal(resolveMeatSettings(s.carnes, "copacabana").closingMarginMinutes, 30, "the default applies");
  // Any other error fails closed.
  const broken = fakeSupabase({ tables: { sugerido_settings: ok(GLOBAL_ROW), sugerido_meat_sede_settings: { data: null, error: new Error("down") } } });
  await assert.rejects(createSettingsRepo(broken.client).getSettings(), /down/);
});

test("updateSettings: the global margin goes to its column; carnes.sedes upserts the merged row of each sede", async () => {
  const { client, log } = fakeSupabase({
    tables: {
      sugerido_settings: ok(GLOBAL_ROW),
      sugerido_meat_sede_settings: [ok([SEDE_ROW]), ok(null), ok([{ ...SEDE_ROW, min_staff: 5 }])],
    },
  });
  const repo = createSettingsRepo(client, { now: NOW });
  const out = await repo.updateSettings({ carnes: { closingMarginMinutes: 45, sedes: { copacabana: { minStaff: 5, weekdayClose: "20:00" } } } }, "user-9");
  const upsert = log.find((c) => c[0] === "upsert");
  assert.deepEqual(upsert[2], { onConflict: "sede_id" });
  assert.deepEqual(upsert[1], [{
    sede_id: "copacabana", updated_by: "user-9", updated_at: "2026-12-14T12:00:00.000Z",
    min_staff: 5, opening_crew: 2, opening_start: "06:00", weekday_close: "20:00",
    sunday_open: "07:00", sunday_close: "17:00", holiday_open: "08:00", holiday_close: "16:00", extra_cargos: ["AUXILIAR DE HORNO"],
  }]);
  const update = log.find((c) => c[0] === "update");
  assert.equal(update[1].carnes_closing_margin_minutes, 45);
  assert.equal(out.carnes.sedes.copacabana.minStaff, 5);
});

test("updateSettings with only carnes.sedes does not touch the global row; a new sede needs its staffing values", async () => {
  const { client, log } = fakeSupabase({
    tables: { sugerido_settings: ok(GLOBAL_ROW), sugerido_meat_sede_settings: [ok([]), ok(null), ok([SEDE_ROW])] },
  });
  const patch = { carnes: { sedes: { copacabana: { minStaff: 4, openingCrew: 2, openingStart: "06:00", extraCargos: ["AUXILIAR DE HORNO"] } } } };
  await createSettingsRepo(client, { now: NOW }).updateSettings(patch, "u");
  assert.equal(log.some((c) => c[0] === "update"), false);
  assert.ok(log.some((c) => c[0] === "upsert"));

  const bare = fakeSupabase({ tables: { sugerido_meat_sede_settings: ok([]) } });
  await assert.rejects(
    createSettingsRepo(bare.client, { now: NOW }).updateSettings({ carnes: { sedes: { copacabana: { minStaff: 3 } } } }, "u"),
    (e) => e.statusCode === 400 && e.code === "VALIDATION_ERROR",
  );
  assert.equal(bare.log.some((c) => c[0] === "upsert"), false);
});

test("updateSettings rejects hours that would break the table checks, maps FK and missing-table errors", async () => {
  const withRow = (error) => fakeSupabase({ tables: { sugerido_meat_sede_settings: [ok([SEDE_ROW]), { data: null, error }] } });
  const patch = { carnes: { sedes: { copacabana: { minStaff: 3 } } } };
  const expectError = (error, status, code) =>
    assert.rejects(createSettingsRepo(withRow(error).client, { now: NOW }).updateSettings(patch, "u"), (e) => e.statusCode === status && e.code === code);
  await expectError({ code: "23503" }, 404, "SEDE_NOT_MAPPED");
  await expectError({ code: "23514" }, 400, "VALIDATION_ERROR");
  await expectError({ code: "42P01" }, 503, "SEDE_SETTINGS_UNAVAILABLE");

  const only = fakeSupabase({ tables: { sugerido_meat_sede_settings: ok([SEDE_ROW]) } });
  await assert.rejects(
    createSettingsRepo(only.client, { now: NOW }).updateSettings({ carnes: { sedes: { copacabana: { sundayOpen: "18:00" } } } }, "u"),
    (e) => e.statusCode === 400 && e.code === "VALIDATION_ERROR" && /domingos/.test(e.message),
  );
  assert.equal(only.log.some((c) => c[0] === "upsert"), false);
});

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------
test("settings patch: carnes.closingMarginMinutes and carnes.sedes are validated (15-minute slots, ordered hours, ranges)", () => {
  const good = [
    { carnes: { closingMarginMinutes: 0 } },
    { carnes: { closingMarginMinutes: 120 } },
    { carnes: { sedes: { copacabana: { minStaff: 4 } } } },
    { carnes: { sedes: { "san-juan": { weekdayClose: null, sundayOpen: "07:30", sundayClose: "15:00", extraCargos: [] } } } },
  ];
  for (const b of good) assert.equal(settingsPatchSchema.safeParse(b).success, true, JSON.stringify(b));
  const bad = [
    { carnes: { closingMarginMinutes: 121 } },
    { carnes: { closingMarginMinutes: -1 } },
    { carnes: { closingMarginMinutes: 10.5 } },
    { carnes: { sedes: {} } },
    { carnes: { sedes: { copacabana: {} } } },
    { carnes: { sedes: { copacabana: { minStaff: 51 } } } },
    { carnes: { sedes: { copacabana: { openingCrew: -1 } } } },
    { carnes: { sedes: { copacabana: { openingStart: "06:10" } } } },
    { carnes: { sedes: { copacabana: { sundayOpen: "17:00", sundayClose: "07:00" } } } },
    { carnes: { sedes: { copacabana: { holidayOpen: "08:00", holidayClose: "08:00" } } } },
    { carnes: { sedes: { copacabana: { sundayOpen: null } } } },
    { carnes: { sedes: { copacabana: { extraCargos: "AUXILIAR DE HORNO" } } } },
    { carnes: { sedes: { copacabana: { extraCargos: [""] } } } },
    { carnes: { sedes: { "": { minStaff: 1 } } } },
  ];
  for (const b of bad) assert.equal(settingsPatchSchema.safeParse(b).success, false, JSON.stringify(b));
});

test("settings patch: extra cargos are normalized, unknown sede keys are stripped, messages are Spanish", () => {
  const parsed = settingsPatchSchema.parse({ carnes: { sedes: { copacabana: { extraCargos: ["  auxiliar   de horno ", "AUXILIAR DE HORNO"], bogus: 1, updatedBy: "x" } } } });
  assert.deepEqual(parsed.carnes.sedes.copacabana, { extraCargos: ["AUXILIAR DE HORNO"] });
  const failure = settingsPatchSchema.safeParse({ carnes: { sedes: { copacabana: { sundayOpen: "17:00", sundayClose: "07:00" } } } });
  assert.match(failure.error.issues[0].message, /domingos/);
});

// ---------------------------------------------------------------------------
// Pool: extra cargos count only where configured
// ---------------------------------------------------------------------------
const emp = (cedula, cargo, sedeId) => ({ cedula, nombre: "N", cargo, sedeId, activo: true, unmappedSede: false, restriccionOperativa: null });

test("the oven cargo counts as a butcher only where the sede lists it (copacabana), accent and case insensitive", async () => {
  const rows = [
    emp("111", "AUXILIAR DE CÁRNICOS", "copacabana"),
    emp("222", "Auxiliar de Horno", "copacabana"),
    emp("333", "AUXILIAR DE HORNO", "barbosa"),
    emp("444", "AUXILIAR DE CARNICOS", "barbosa"),
    emp("555", "CAJERA", "copacabana"),
  ];
  const empleados = { async list(_a, f) { const data = f?.sede ? rows.filter((r) => r.sedeId === f.sede) : rows; return { data, total: data.length }; } };
  const port = createStaffPort(empleados, { async getSede(id) { return { sedeId: id }; } });
  const cedulas = async (sede, extra) => (await port.getMeatPool(sede, null, extra)).map((p) => p.cedula).sort();
  assert.deepEqual(await cedulas("copacabana", ["AUXILIAR DE HORNO"]), ["111", "222"]);
  assert.deepEqual(await cedulas("copacabana", []), ["111"], "no extra cargos configured: only the meat cargo");
  assert.deepEqual(await cedulas("copacabana"), ["111"]);
  assert.deepEqual(await cedulas("barbosa", []), ["444"], "the oven cargo of another sede is not a butcher");
});

// ---------------------------------------------------------------------------
// Service: the snapshot freezes what the run used
// ---------------------------------------------------------------------------
const MEAT_HISTORY = buildHistory({ docs: 4, withProductivity: false });

test("a CARNES run resolves the settings of ITS sede, freezes them and hands the extra cargos to the pool", async () => {
  const carnes = { ...CARNES_DEFAULTS, productivity: 5.5, sedes: { s1: SEDES.copacabana, s2: SEDES.villahermosa } };
  const ctx = makeDeps({ history: MEAT_HISTORY, settings: { ...SETTINGS, carnes } });
  const service = createSugeridoService(ctx.deps);
  const view = await service.computeRun(USER, "s1", WEEK, "CARNES");

  assert.deepEqual(ctx.calls.meatStaff, [{ sedeId: "s1", weekStart: WEEK, extraCargos: ["AUXILIAR DE HORNO"] }]);
  const frozen = ctx.repo.calls.saveRun[0].settings.carnes;
  assert.deepEqual([frozen.minStaff, frozen.openingCrew, frozen.openingStart, frozen.productivity, frozen.closingMarginMinutes], [4, 2, "06:00", 5.5, 30]);
  assert.deepEqual(frozen.sede.sunday, { open: "07:00", close: "17:00" });
  assert.deepEqual(frozen.sede.extraCargos, ["AUXILIAR DE HORNO"]);
  assert.equal("sedes" in frozen, false, "only the sede of the run is frozen, not the whole table");
  assert.deepEqual(view.settings.carnes, frozen);
  // The counter minimum of the sede applies (Monday 2026-11-23 is a weekday).
  const slot = view.days.find((d) => d.fecha === WEEK).slots.find((s) => s.franja === "20:15");
  assert.equal(slot.required, 4);

  // The other sede of the same settings gets its own values.
  await service.computeRun(USER, "s2", WEEK, "CARNES");
  const second = ctx.repo.calls.saveRun[1].settings.carnes;
  assert.deepEqual([second.minStaff, second.openingStart], [2, "07:00"]);
});

test("a CARNES run of a sede without a row keeps the global values and passes no extra cargos", async () => {
  const carnes = { ...CARNES_DEFAULTS, sedes: { s2: SEDES.villahermosa } };
  const ctx = makeDeps({ history: MEAT_HISTORY, settings: { ...SETTINGS, carnes } });
  await createSugeridoService(ctx.deps).computeRun(USER, "s1", WEEK, "CARNES");
  assert.deepEqual(ctx.calls.meatStaff, [{ sedeId: "s1", weekStart: WEEK }]);
  assert.deepEqual(ctx.repo.calls.saveRun[0].settings.carnes, { ...CARNES_DEFAULTS });
});

test("the meat run plans no overtime: the capacity picture allows at most the 2 h cap per person", async () => {
  const meat = makeDeps({ history: MEAT_HISTORY });
  const view = await createSugeridoService(meat.deps).computeRun(USER, "s1", WEEK, "CARNES");
  assert.equal(meat.repo.calls.saveRun[0].settings.overtimeWeeklyHours, 2);
  assert.equal(view.capacity.maxCapH, 44 * MEAT_POOL.length);
  const cashiers = makeDeps();
  await createSugeridoService(cashiers.deps).computeRun(USER, "s1", WEEK);
  assert.equal(cashiers.repo.calls.saveRun[0].settings.overtimeWeeklyHours, 12, "cashiers unchanged");
});

// ---------------------------------------------------------------------------
// Migration 020 (static)
// ---------------------------------------------------------------------------
const read = (rel) => readFileSync(new URL(`../../db/${rel}`, import.meta.url), "utf8");
const flatSql = (s) => s.toLowerCase().replace(/--[^\n]*/g, "").replace(/\s+/g, " ");
const up = flatSql(read("migrations/020_meat_sede_settings.sql"));

test("migration 020: the per-sede table, the global margin and the checks", () => {
  assert.ok(up.includes("create table if not exists sugerido_meat_sede_settings"));
  assert.ok(up.includes("sede_id text primary key references sugerido_sedes (sede_id)"));
  assert.ok(up.includes("extra_cargos text[] not null default '{}'"));
  assert.ok(up.includes("add column if not exists carnes_closing_margin_minutes int not null default 30"));
  assert.ok(up.includes("check (carnes_closing_margin_minutes between 0 and 120)"));
  assert.ok(up.includes("min_staff int not null check (min_staff between 0 and 50)"));
  assert.ok(up.includes("sunday_open < sunday_close") && up.includes("holiday_open < holiday_close"));
  assert.ok(up.includes("alter table sugerido_meat_sede_settings enable row level security"));
  assert.doesNotMatch(up, /create policy/);
});

test("migration 020: the seven sedes are seeded in one DO block, idempotently and without temp tables", () => {
  for (const sede of Object.keys(SEDES)) assert.ok(up.includes(`'${sede}'`), sede);
  assert.ok(up.includes("on conflict (sede_id) do nothing"));
  assert.doesNotMatch(up, /horno/, "no oven cargo is seeded until it exists in the directory");
  assert.doesNotMatch(up, /temp(orary)? table/);
  assert.ok(up.indexOf("do $$") > up.indexOf("enable row level security"), "the seed runs after the table exists");
});

test("rollback 020 keeps a backup and never overwrites one; the verify script rolls back", () => {
  const down = flatSql(read("migrations/rollback/020_meat_sede_settings.down.sql"));
  assert.ok(down.includes("sugerido_meat_sede_settings_backup_020"));
  assert.ok(down.includes("raise exception"));
  assert.ok(down.indexOf("create table sugerido_meat_sede_settings_backup_020") < down.indexOf("drop table sugerido_meat_sede_settings"));
  assert.ok(down.includes("drop column if exists carnes_closing_margin_minutes"));
  const verify = flatSql(read("verification/020_meat_sede_settings_verify.sql"));
  assert.ok(verify.trim().startsWith("begin;") && verify.trim().endsWith("rollback;") && verify.includes("all checks passed"));
  for (const s of [read("migrations/020_meat_sede_settings.sql"), read("migrations/rollback/020_meat_sede_settings.down.sql"), read("verification/020_meat_sede_settings_verify.sql")]) {
    assert.equal(s.includes("\u0000"), false);
  }
});

// ---------------------------------------------------------------------------
// Routes: admin-only, validated before the repository
// ---------------------------------------------------------------------------
import { withSugeridoApp } from "./api.helpers.js";

test("PUT /settings: carnes.sedes and the margin reach the repository validated; invalid hours are 400; non-admins are 403", () =>
  withSugeridoApp({}, async ({ call, calls }) => {
    const body = { carnes: { closingMarginMinutes: 40, sedes: { copacabana: { minStaff: 4, extraCargos: [" auxiliar de horno "] } } } };
    const r = await call("PUT", "/settings", "t-admin", body);
    assert.equal(r.status, 200);
    assert.deepEqual(calls.updateSettings, [{ patch: { carnes: { closingMarginMinutes: 40, sedes: { copacabana: { minStaff: 4, extraCargos: ["AUXILIAR DE HORNO"] } } } }, userId: "u-admin" }]);

    for (const bad of [
      { carnes: { sedes: { copacabana: { sundayOpen: "17:00", sundayClose: "07:00" } } } },
      { carnes: { sedes: { copacabana: { openingStart: "06:10" } } } },
      { carnes: { closingMarginMinutes: 500 } },
    ]) {
      const res = await call("PUT", "/settings", "t-admin", bad);
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    assert.equal(calls.updateSettings.length, 1, "nothing invalid reached the repository");
    assert.equal((await call("PUT", "/settings", "t-planner", body)).status, 403);
    assert.equal((await call("GET", "/settings", "t-planner")).status, 403);
  }));
