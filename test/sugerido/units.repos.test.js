import test from "node:test";
import assert from "node:assert/strict";

import { createSuggestionsRepo } from "../../src/modules/sugerido/repositories/suggestions.supabase.js";
import { createSettingsRepo } from "../../src/modules/sugerido/repositories/settings.supabase.js";
import { fakeSupabase, has } from "./helpers.js";

const ok = (data) => ({ data, error: null });
const RUN_ROW = {
  id: "r1", sede_id: "villahermosa", week_start: "2026-11-02", version: 2, method: "blend", settings: {}, inputs: {}, flags: {}, warnings: [],
  data_as_of: "2026-10-28", created_by: "u1", created_at: "2026-10-29T00:00:00Z",
};
const RUN_INPUT = {
  sedeId: "villahermosa", weekStart: "2026-11-02", method: "blend", settings: { utilization: 0.85 }, inputs: {}, flags: {}, warnings: [], dataAsOf: "2026-10-28", createdBy: "u1",
  slots: [{ fecha: "2026-11-02", franja: "08:00", forecastDocs: 1, forecastVenta: 1, required: 2, available: 2, suggested: 2, shortfall: 0, status: "ok" }],
};

test("saveRun sends the unit to the rpc: CAJAS by default, CARNES when asked", async () => {
  for (const [extra, expected] of [[{}, "CAJAS"], [{ unit: "CAJAS" }, "CAJAS"], [{ unit: "CARNES" }, "CARNES"]]) {
    const { client, log } = fakeSupabase({ rpcs: { sugerido_save_run: ok({ id: "r1", version: 1 }) } });
    await createSuggestionsRepo(client).saveRun({ ...RUN_INPUT, ...extra });
    assert.equal(log.find((c) => c[0] === "rpc")[2].p_unit, expected, JSON.stringify(extra));
  }
});

test("applyOverrides sends the unit to the rpc: CAJAS by default, CARNES when asked", async () => {
  for (const [extra, expected] of [[{}, "CAJAS"], [{ unit: "CARNES" }, "CARNES"]]) {
    const { client, log } = fakeSupabase({ rpcs: { sugerido_apply_overrides: ok({ upserted: 1, deleted: 0 }) } });
    await createSuggestionsRepo(client).applyOverrides({ sedeId: "s", userId: "u", items: [{ fecha: "2026-11-02", franja: "08:00", value: 1 }], ...extra });
    assert.equal(log.find((c) => c[0] === "rpc")[2].p_unit, expected, JSON.stringify(extra));
  }
});

test("run reads filter by unit (CAJAS by default) and expose it on the run", async () => {
  const latest = fakeSupabase({ tables: { sugerido_runs: ok({ ...RUN_ROW, unit: "CARNES" }), sugerido_slots: ok([]) } });
  const run = await createSuggestionsRepo(latest.client).getLatestRun("villahermosa", "2026-11-02", "CARNES");
  assert.ok(has(latest.log, "eq", "unit", "CARNES"));
  assert.equal(run.unit, "CARNES");

  const byDefault = fakeSupabase({ tables: { sugerido_runs: ok(RUN_ROW), sugerido_slots: ok([]) } });
  const old = await createSuggestionsRepo(byDefault.client).getLatestRun("villahermosa", "2026-11-02");
  assert.ok(has(byDefault.log, "eq", "unit", "CAJAS"));
  assert.equal(old.unit, "CAJAS", "a row without the column reads as CAJAS");

  const version = fakeSupabase({ tables: { sugerido_runs: ok(RUN_ROW), sugerido_slots: ok([]) } });
  await createSuggestionsRepo(version.client).getRunByVersion("villahermosa", "2026-11-02", 2);
  assert.ok(has(version.log, "eq", "unit", "CAJAS"), "accuracy (cashiers) keeps reading CAJAS runs");
  assert.ok(has(version.log, "eq", "version", 2));
});

test("getOverrides filters by unit (CAJAS by default)", async () => {
  const range = { desde: "2026-11-02", hasta: "2026-11-08" };
  const carnes = fakeSupabase({ tables: { sugerido_overrides: ok([]) } });
  await createSuggestionsRepo(carnes.client).getOverrides("villahermosa", { ...range, unit: "CARNES" });
  assert.ok(has(carnes.log, "eq", "unit", "CARNES"));
  const cajas = fakeSupabase({ tables: { sugerido_overrides: ok([]) } });
  await createSuggestionsRepo(cajas.client).getOverrides("villahermosa", range);
  assert.ok(has(cajas.log, "eq", "unit", "CAJAS"));
});

// ---------------------------------------------------------------------------
// Settings: the meat counter parameters under `carnes`.
// ---------------------------------------------------------------------------
const ROW = {
  id: 1, ordinary_weekly_hours: "42", overtime_weekly_hours: "12", daily_max_hours: "10", utilization: "0.85", max_working_days_per_week: 6,
  min_cashiers: 1, stale_after_days: 1, blocking_absence_types: ["Vacaciones"], updated_by: "u1", updated_at: "2026-10-01T00:00:00Z",
};
const MEAT_ROW = {
  ...ROW, carnes_business_unit: "003", carnes_productivity: "4.5", carnes_min_staff: 2, carnes_opening_crew: 2,
  carnes_opening_start: "06:00:00", carnes_closing_end: "20:30:00", carnes_demand_shift_minutes: -15,
};

test("getSettings exposes the meat parameters under `carnes` (numbers parsed, times as HH:MM)", async () => {
  const { client } = fakeSupabase({ tables: { sugerido_settings: ok(MEAT_ROW) } });
  const s = await createSettingsRepo(client).getSettings();
  assert.deepEqual(s.carnes, { businessUnit: "003", productivity: 4.5, minStaff: 2, openingCrew: 2, openingStart: "06:00", closingEnd: "20:30", demandShiftMinutes: -15, sedes: {} });
  assert.equal(s.utilization, 0.85, "cashier keys are untouched");
});

test("getSettings without the meat columns (migration 017 pending) has no `carnes` key; bad meat numbers fail", async () => {
  const { client } = fakeSupabase({ tables: { sugerido_settings: ok(ROW) } });
  assert.equal("carnes" in (await createSettingsRepo(client).getSettings()), false);
  const bad = fakeSupabase({ tables: { sugerido_settings: ok({ ...MEAT_ROW, carnes_productivity: "abc" }) } });
  await assert.rejects(createSettingsRepo(bad.client).getSettings(), /carnes_productivity/);
});

test("updateSettings maps `carnes` keys to their columns, alone or with cashier keys; unknown meat keys are ignored", async () => {
  const { client, log } = fakeSupabase({ tables: { sugerido_settings: ok(MEAT_ROW) } });
  const repo = createSettingsRepo(client, { now: () => new Date("2026-11-30T12:00:00Z") });
  await repo.updateSettings({ utilization: 0.8, carnes: { productivity: 5, openingStart: "05:45", bogus: 1 } }, "user-9");
  assert.ok(has(log, "update", { utilization: 0.8, carnes_productivity: 5, carnes_opening_start: "05:45", updated_by: "user-9", updated_at: "2026-11-30T12:00:00.000Z" }));

  const only = fakeSupabase({ tables: { sugerido_settings: ok(MEAT_ROW) } });
  await createSettingsRepo(only.client, { now: () => new Date("2026-11-30T12:00:00Z") }).updateSettings({ carnes: { minStaff: 3 } }, "u");
  assert.ok(has(only.log, "update", { carnes_min_staff: 3, updated_by: "u", updated_at: "2026-11-30T12:00:00.000Z" }));

  const none = fakeSupabase();
  await assert.rejects(createSettingsRepo(none.client).updateSettings({ carnes: { bogus: 1 } }, "u"), /no settings/i);
  assert.equal(none.log.length, 0);
});
