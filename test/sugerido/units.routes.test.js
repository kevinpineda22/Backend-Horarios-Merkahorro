import test from "node:test";
import assert from "node:assert/strict";

import { CARNES_DEFAULTS } from "../../src/modules/sugerido/domain/units.js";
import { carnesPatchSchema, settingsPatchSchema, unitBodySchema, unitQuerySchema } from "../../src/modules/sugerido/sugerido.schemas.js";
import { SETTINGS, WEEK, buildHistory, withSugeridoApp } from "./api.helpers.js";

const weekPath = `/sedes/s1/weeks/${WEEK}`;
const HISTORY = { history: buildHistory({ docs: 4, withProductivity: false }) };
const badRequest = (r) => [r.status, r.json?.code];

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------
test("unit schemas: optional, case-insensitive, only CAJAS or CARNES", () => {
  assert.deepEqual(unitQuerySchema.parse({}), {});
  assert.equal(unitQuerySchema.parse({ unit: "CARNES" }).unit, "CARNES");
  assert.equal(unitQuerySchema.parse({ unit: " carnes " }).unit, "CARNES");
  assert.equal(unitQuerySchema.parse({ unit: "cajas" }).unit, "CAJAS");
  for (const unit of ["", "OTRA", "CARNE", 3, null, ["CARNES"]]) assert.equal(unitQuerySchema.safeParse({ unit }).success, false, JSON.stringify(unit));
  assert.deepEqual(unitBodySchema.parse(undefined), {});
  assert.equal(unitBodySchema.parse({ unit: "carnes", other: 1 }).unit, "CARNES");
  assert.equal(unitBodySchema.safeParse({ unit: "x" }).success, false);
});

test("carnes settings: ranges, types and the opening-before-closing rule", () => {
  const ok = [
    { productivity: 0.5 }, { productivity: 100 }, { productivity: 4.5 }, { minStaff: 0 }, { minStaff: 50 }, { openingCrew: 0 },
    { businessUnit: "003" }, { businessUnit: "A1" }, { openingStart: "05:45" }, { closingEnd: "21:00" }, { demandShiftMinutes: 0 }, { demandShiftMinutes: -60 }, { demandShiftMinutes: 15 },
    { openingStart: "06:00", closingEnd: "20:30" },
  ];
  for (const c of ok) assert.equal(carnesPatchSchema.safeParse(c).success, true, JSON.stringify(c));
  const bad = [
    { productivity: 0 }, { productivity: 0.4 }, { productivity: 101 }, { productivity: "4.5" }, { productivity: null },
    { minStaff: -1 }, { minStaff: 51 }, { minStaff: 1.5 }, { openingCrew: -1 }, { openingCrew: 51 },
    { businessUnit: "" }, { businessUnit: "0 03" }, { businessUnit: "12345678901" }, { businessUnit: 3 },
    { openingStart: "6:00" }, { openingStart: "06:10" }, { openingStart: "24:00" }, { closingEnd: "20:20" },
    { demandShiftMinutes: -10 }, { demandShiftMinutes: 75 }, { demandShiftMinutes: -75 }, { demandShiftMinutes: 7.5 },
    { openingStart: "21:00", closingEnd: "20:30" }, { openingStart: "20:30", closingEnd: "20:30" },
    {},
  ];
  for (const c of bad) assert.equal(carnesPatchSchema.safeParse(c).success, false, JSON.stringify(c));
  assert.deepEqual(carnesPatchSchema.parse({ minStaff: 3, bogus: 1 }), { minStaff: 3 }, "unknown keys are stripped");
});

test("settings patch accepts `carnes` alone or with cashier keys, and still needs at least one parameter", () => {
  assert.equal(settingsPatchSchema.safeParse({ carnes: { productivity: 5 } }).success, true);
  assert.equal(settingsPatchSchema.safeParse({ utilization: 0.8, carnes: { minStaff: 3 } }).success, true);
  assert.equal(settingsPatchSchema.safeParse({ carnes: {} }).success, false);
  assert.equal(settingsPatchSchema.safeParse({ carnes: null }).success, false);
  assert.equal(settingsPatchSchema.safeParse({ carnes: { productivity: 0 }, utilization: 0.8 }).success, false);
});

// ---------------------------------------------------------------------------
// Settings routes
// ---------------------------------------------------------------------------
test("settings: admin PUT updates the meat parameters and GET returns them", () =>
  withSugeridoApp({ settings: { ...SETTINGS, carnes: { ...CARNES_DEFAULTS } } }, async ({ call, calls }) => {
    assert.deepEqual((await call("GET", "/settings", "t-admin")).json.data.carnes, CARNES_DEFAULTS);

    const r = await call("PUT", "/settings", "t-admin", { carnes: { productivity: 5, openingStart: "05:45", bogus: 1 }, utilization: 0.8 });
    assert.equal(r.status, 200);
    assert.deepEqual(calls.updateSettings, [{ patch: { carnes: { productivity: 5, openingStart: "05:45" }, utilization: 0.8 }, userId: "u-admin" }]);
    assert.equal(r.json.data.carnes.productivity, 5);
  }));

test("settings: invalid meat parameters are 400 and nothing reaches the repository; non-admins get 403 first", () =>
  withSugeridoApp({}, async ({ call, calls }) => {
    for (const carnes of [{ productivity: 0 }, { minStaff: -1 }, { demandShiftMinutes: -10 }, { openingStart: "21:00", closingEnd: "20:30" }, { businessUnit: "" }, {}, null, "x"]) {
      assert.deepEqual(badRequest(await call("PUT", "/settings", "t-admin", { carnes })), [400, "VALIDATION_ERROR"], JSON.stringify(carnes));
    }
    assert.deepEqual(badRequest(await call("PUT", "/settings", "t-planner", { carnes: { productivity: 0 } })), [403, "FORBIDDEN_ROLE"]);
    assert.equal(calls.updateSettings.length, 0);
  }));

// ---------------------------------------------------------------------------
// Week routes
// ---------------------------------------------------------------------------
test("routes: a request without a unit is CAJAS and answers the original shape", () =>
  withSugeridoApp(HISTORY, async ({ call, calls, repo }) => {
    const run = await call("POST", `${weekPath}/runs`, "t-planner");
    assert.equal(run.status, 201);
    assert.equal("unit" in run.json.data, false);
    assert.equal(repo.runs[0].unit, "CAJAS");
    assert.deepEqual(calls.sales[0], { bodegas: ["B1", "B2"], desde: calls.sales[0].desde, hasta: calls.sales[0].hasta });
    assert.equal((await call("GET", weekPath, "t-viewer")).json.data.run.id, run.json.data.run.id);
    assert.equal((await call("GET", `${weekPath}?unit=CAJAS`, "t-viewer")).json.data.run.id, run.json.data.run.id);
  }));

test("routes: ?unit=CARNES computes, reads and overrides the meat week, apart from the cashiers' week", () =>
  withSugeridoApp(HISTORY, async ({ call, calls, repo }) => {
    const cajas = await call("POST", `${weekPath}/runs`, "t-planner");
    const carnes = await call("POST", `${weekPath}/runs?unit=CARNES`, "t-planner");
    assert.equal(carnes.status, 201);
    assert.equal(carnes.json.data.unit, "CARNES");
    assert.equal(calls.sales[1].unit, "CARNES");
    assert.deepEqual(repo.runs.map((r) => [r.unit, r.version]), [["CAJAS", 1], ["CARNES", 1]]);

    assert.equal((await call("GET", `${weekPath}?unit=carnes`, "t-viewer")).json.data.run.id, carnes.json.data.run.id);
    assert.equal((await call("GET", weekPath, "t-viewer")).json.data.run.id, cajas.json.data.run.id);

    const put = await call("PUT", `${weekPath}/overrides?unit=CARNES`, "t-planner", [{ fecha: WEEK, franja: "10:00", value: 6 }]);
    assert.equal(put.status, 200);
    const at = (res) => res.json.data.days.find((d) => d.fecha === WEEK).slots.find((s) => s.franja === "10:00");
    assert.equal(at(put).override, 6);
    assert.equal(at(await call("GET", weekPath, "t-viewer")).override, null);
  }));

test("routes: the unit can also travel in the body of POST runs; the query wins when both are given", () =>
  withSugeridoApp(HISTORY, async ({ call, repo }) => {
    assert.equal((await call("POST", `${weekPath}/runs`, "t-planner", { unit: "CARNES" })).json.data.unit, "CARNES");
    assert.equal(repo.runs.at(-1).unit, "CARNES");
    assert.equal((await call("POST", `${weekPath}/runs?unit=CAJAS`, "t-planner", { unit: "CARNES" })).status, 201);
    assert.equal(repo.runs.at(-1).unit, "CAJAS");
  }));

test("routes: an invalid unit is 400 VALIDATION_ERROR before any source is touched", () =>
  withSugeridoApp(HISTORY, async ({ call, calls, repo }) => {
    for (const [method, path, body] of [
      ["GET", `${weekPath}?unit=OTRA`], ["GET", `${weekPath}?unit=`],
      ["POST", `${weekPath}/runs?unit=OTRA`], ["POST", `${weekPath}/runs`, { unit: "x" }],
      ["PUT", `${weekPath}/overrides?unit=OTRA`, [{ fecha: WEEK, franja: "10:00", value: 1 }]],
    ]) {
      const r = await call(method, path, "t-planner", body);
      assert.deepEqual(badRequest(r), [400, "VALIDATION_ERROR"], `${method} ${path}`);
      assert.ok(r.json.details.some((d) => /Unidad inválida/.test(d.message)), `${method} ${path}`);
    }
    assert.deepEqual([calls.sales.length, calls.meatStaff.length, repo.runs.length, calls.settings], [0, 0, 0, 0]);
  }));

test("routes: the unit does not bypass roles or sede scope", () =>
  withSugeridoApp(HISTORY, async ({ call }) => {
    assert.equal((await call("POST", `${weekPath}/runs?unit=CARNES`, "t-viewer")).status, 403);
    assert.equal((await call("GET", `${weekPath}?unit=CARNES`)).status, 401);
    assert.equal((await call("GET", `/sedes/s2/weeks/${WEEK}?unit=CARNES`, "t-planner")).status, 403);
  }));
