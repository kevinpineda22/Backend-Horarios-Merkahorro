import test from "node:test";
import assert from "node:assert/strict";

import { createSugeridoService } from "../../src/modules/sugerido/sugerido.service.js";
import { CARNES_DEFAULTS } from "../../src/modules/sugerido/domain/units.js";
import { addDays } from "../../src/modules/sugerido/domain/dates.js";
import { HISTORY_LOOKBACK_DAYS } from "../../src/modules/sugerido/sugerido.service.js";
import { MEAT_POOL, POOL, SETTINGS, USER, WEEK, buildHistory, makeDeps } from "./api.helpers.js";

// Meat history: 4 invoices per slot (16 per hour) -> ceil(16 / (4.5 * 0.85)) = 5 butchers at the peak plateau.
const MEAT_HISTORY = buildHistory({ docs: 4, withProductivity: false });
const setup = (opts) => {
  const ctx = makeDeps({ history: MEAT_HISTORY, ...opts });
  return { ...ctx, service: createSugeridoService(ctx.deps) };
};
const slotOf = (view, fecha, franja) => view.days.find((d) => d.fecha === fecha).slots.find((s) => s.franja === franja);
const rejectsWith = (p, status, code) => assert.rejects(p, (e) => e.statusCode === status && e.code === code);

test("CARNES computeRun reads the meat demand and the meat pool, never the registers nor the cashier pool", async () => {
  const { service, calls, repo } = setup();
  const view = await service.computeRun(USER, "s1", WEEK, "CARNES");

  assert.deepEqual(calls.sales, [{ bodegas: ["B1", "B2"], desde: addDays(WEEK, -HISTORY_LOOKBACK_DAYS), hasta: addDays(WEEK, 6), unit: "CARNES", businessUnit: "003" }]);
  assert.deepEqual(calls.meatStaff, [{ sedeId: "s1", weekStart: WEEK }]);
  assert.deepEqual([calls.staff.length, calls.registers.length], [0, 0]);

  const saved = repo.calls.saveRun[0];
  assert.equal(saved.unit, "CARNES");
  assert.equal(saved.method, "forecast-blend-v1+carnes");
  assert.deepEqual(saved.settings.carnes, CARNES_DEFAULTS);
  assert.equal(repo.runs[0].inputs.productivity, 4.5);
  assert.equal(repo.runs[0].inputs.poolSize, MEAT_POOL.length);

  assert.equal(view.unit, "CARNES");
  assert.deepEqual(view.registers, { derived: null, override: null, effective: null });
  assert.deepEqual(view.flags, { noHistory: false, lowHistory: false, noProductivity: false });
  assert.equal(view.run.persisted, true);
});

test("CARNES applies the opening crew, the demand shift, the peak size and the closing minimum", async () => {
  const { service } = setup();
  const view = await service.computeRun(USER, "s1", WEEK, "CARNES");

  // The history trades 08:00..20:00 (checkout); shifted one slot earlier the counter trades 07:45..19:45.
  for (const f of ["06:00", "06:15", "07:30"]) assert.deepEqual([slotOf(view, WEEK, f).required, slotOf(view, WEEK, f).suggested, slotOf(view, WEEK, f).forecastDocs], [2, 2, 0], f);
  assert.equal(slotOf(view, WEEK, "07:45").required, 5);
  assert.equal(slotOf(view, WEEK, "10:00").required, 5);
  assert.equal(slotOf(view, WEEK, "19:45").required, 5);
  for (const f of ["20:00", "20:15"]) assert.equal(slotOf(view, WEEK, f).required, 2, f);
  assert.equal(slotOf(view, WEEK, "20:30"), undefined);
  // 4 butchers in the pool: the peak is a shortfall of 1, the crew slots are fine.
  assert.deepEqual([slotOf(view, WEEK, "10:00").available, slotOf(view, WEEK, "10:00").suggested, slotOf(view, WEEK, "10:00").shortfall, slotOf(view, WEEK, "10:00").status], [4, 4, 1, "shortfall"]);
  assert.equal(slotOf(view, WEEK, "06:00").status, "ok");
});

test("CARNES uses the saved meat settings: productivity, business unit and minimum staff", async () => {
  const carnes = { ...CARNES_DEFAULTS, productivity: 9, businessUnit: "007", minStaff: 3 };
  const { service, calls } = setup({ settings: { ...SETTINGS, carnes } });
  const view = await service.computeRun(USER, "s1", WEEK, "CARNES");
  assert.equal(calls.sales[0].businessUnit, "007");
  assert.equal(slotOf(view, WEEK, "10:00").required, 3); // max(3, ceil(16 / 7.65) = 3)
  assert.equal(slotOf(view, WEEK, "20:15").required, 3);
  assert.deepEqual(view.settings.carnes, carnes);
});

test("an unknown unit is a 400 before any source or repository is touched", async () => {
  const { service, calls, repo } = setup();
  await rejectsWith(service.computeRun(USER, "s1", WEEK, "OTRA"), 400, "INVALID_UNIT");
  await rejectsWith(service.getWeek(USER, "s1", WEEK, "OTRA"), 400, "INVALID_UNIT");
  await rejectsWith(service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "08:00", value: 1 }], "OTRA"), 400, "INVALID_UNIT");
  assert.deepEqual([calls.sales.length, calls.settings, repo.runs.length], [0, 0, 0]);
});

test("runs are kept per unit: each has its own versions and getWeek returns the one asked for", async () => {
  const { service, repo } = setup({ history: buildHistory({ docs: 4 }) });
  const cajas = await service.computeRun(USER, "s1", WEEK); // default unit
  const carnes = await service.computeRun(USER, "s1", WEEK, "CARNES");
  const carnes2 = await service.computeRun(USER, "s1", WEEK, "CARNES");

  assert.deepEqual(repo.runs.map((r) => [r.unit, r.version]), [["CAJAS", 1], ["CARNES", 1], ["CARNES", 2]]);
  assert.equal("unit" in cajas, false, "the cashier view keeps its original shape");
  assert.equal(carnes.unit, "CARNES");
  assert.equal(carnes2.run.version, 2);

  assert.equal((await service.getWeek(USER, "s1", WEEK)).run.version, 1);
  assert.equal((await service.getWeek(USER, "s1", WEEK, "CAJAS")).run.id, cajas.run.id);
  assert.equal((await service.getWeek(USER, "s1", WEEK, "CARNES")).run.id, carnes2.run.id);
});

test("overrides are kept per unit and neither unit sees the other's", async () => {
  const { service, repo } = setup({ history: buildHistory({ docs: 4 }) });
  await service.computeRun(USER, "s1", WEEK);
  await service.computeRun(USER, "s1", WEEK, "CARNES");

  const carnes = await service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "10:00", value: 7 }], "CARNES");
  assert.deepEqual([slotOf(carnes, WEEK, "10:00").override, slotOf(carnes, WEEK, "10:00").final], [7, 7]);
  assert.equal(repo.calls.applyOverrides.length, 1);

  const cajas = await service.getWeek(USER, "s1", WEEK);
  assert.equal(slotOf(cajas, WEEK, "10:00").override, null, "a meat override does not touch the cashier view");

  await service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "10:00", value: 1 }]);
  assert.equal(slotOf(await service.getWeek(USER, "s1", WEEK, "CARNES"), WEEK, "10:00").override, 7, "nor the other way round");
  assert.equal(slotOf(await service.getWeek(USER, "s1", WEEK), WEEK, "10:00").override, 1);

  // Removing the meat override leaves the cashier one alone.
  await service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "10:00", value: null }], "CARNES");
  assert.equal(slotOf(await service.getWeek(USER, "s1", WEEK, "CARNES"), WEEK, "10:00").override, null);
  assert.equal(slotOf(await service.getWeek(USER, "s1", WEEK), WEEK, "10:00").override, 1);
});

test("a CARNES override needs a CARNES run, and the counter has no register cap", async () => {
  const { service } = setup({ history: buildHistory({ docs: 4 }), registers: { B1: 3 } });
  await service.computeRun(USER, "s1", WEEK); // cashier run only
  await rejectsWith(service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "10:00", value: 2 }], "CARNES"), 409, "NO_RUN");

  await service.computeRun(USER, "s1", WEEK, "CARNES");
  // 3 registers cap the cashiers (422) but not the butchers.
  await rejectsWith(service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "10:00", value: 5 }]), 422, "REGISTERS_EXCEEDED");
  const view = await service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "10:00", value: 5 }], "CARNES");
  assert.equal(slotOf(view, WEEK, "10:00").final, 5);
  assert.equal("cappedByRegisters" in slotOf(view, WEEK, "10:00"), false);
});

test("reading a CARNES week never asks for the registers", async () => {
  const { service, calls } = setup();
  assert.deepEqual(await service.getWeek(USER, "s1", WEEK, "CARNES"), {
    sedeId: "s1", unit: "CARNES", weekStart: WEEK, run: null, freshness: null, flags: null, warnings: [],
    registers: { derived: null, override: null, effective: null }, days: [],
  });
  assert.equal(calls.registers.length, 0);
});

test("CARNES without sales history answers zeros, persists nothing and says which unit it is", async () => {
  const { service, repo } = setup({ history: buildHistory({ from: "2026-01-02", to: "2026-01-01", dataAsOf: null, withProductivity: false }) });
  const view = await service.computeRun(USER, "s1", WEEK, "CARNES");
  assert.equal(repo.calls.saveRun.length, 0);
  assert.equal(view.unit, "CARNES");
  assert.equal(view.run.persisted, false);
  assert.equal(view.flags.noHistory, true);
  assert.equal(view.flags.noProductivity, false, "meat productivity is a setting, not a history");
  for (const d of view.days) assert.equal(d.slots.length, 0);
});

test("a failing meat source fails the run and nothing is saved", async () => {
  const boom = new Error("directory down");
  const { service, repo } = setup({ meatPool: boom });
  await assert.rejects(service.computeRun(USER, "s1", WEEK, "CARNES"), (e) => e === boom);
  assert.equal(repo.calls.saveRun.length, 0);
});

test("accuracy and publish snapshots stay CAJAS-only: a CARNES request never touches them", async () => {
  const touched = [];
  const spy = (name) => async (...args) => { touched.push([name, args]); return null; };
  const snapshotsRepo = { findLatestByWeek: spy("findLatestByWeek"), save: spy("save"), insert: spy("insert") };
  const shiftsPort = { listPublishedCashierShifts: spy("listPublishedCashierShifts") };
  const ctx = makeDeps({ history: MEAT_HISTORY, snapshotsRepo });
  const service = createSugeridoService({ ...ctx.deps, shiftsPort });

  await service.computeRun(USER, "s1", WEEK, "CARNES");
  await service.saveOverrides(USER, "s1", WEEK, [{ fecha: WEEK, franja: "10:00", value: 3 }], "CARNES");
  await service.getWeek(USER, "s1", WEEK, "CARNES");
  assert.deepEqual(touched, []);
  assert.equal(ctx.calls.meatStaff.length, 1);
  assert.ok(MEAT_POOL.length > 0 && POOL.length > 0);
});
