import test from "node:test";
import assert from "node:assert/strict";
import { createPayrollService } from "../../src/modules/horarios/payroll.service.js";

const ADMIN = { role: "admin", sedeIds: null };
const PLANNER = { role: "planner", sedeIds: ["copacabana"] };
const VIEWER = { role: "viewer", sedeIds: ["copacabana"] };

// Two whole weeks: Mon 2026-10-26 .. Sun 2026-11-08. Nov 1 is a Sunday.
const FROM = "2026-10-26";
const TO = "2026-11-08";
const NOW = () => new Date("2026-11-20T12:00:00Z"); // period already finished
const HOLIDAYS = { "2026-11-02": "Todos los Santos" };

const sh = (cedula, sede, fecha, start, end, over = {}) => ({
  sede_id: sede,
  siesa_code: over.code === undefined ? "003" : over.code,
  cedula,
  fecha,
  tipo: over.tipo ?? "TRABAJO",
  start_time: `${start}:00`,
  end_time: `${end}:00`,
  break_minutes: over.brk ?? 0,
  cargo: over.cargo ?? "Cajero",
});
const emp = (cedula, sedeId, nombre = `Nombre ${cedula}`) => ({ cedula, nombre, cargo: "Cajero", sedeId });

const CAT = [
  { sede_id: "copacabana", siesa_code: "003", activo: true },
  { sede_id: "bello", siesa_code: "011", activo: true },
  { sede_id: "sinCodigo", siesa_code: null, activo: true },
];
const published = (sede, week) => ({ sede_id: sede, week_start: week, state: "PUBLICADO" });
const ALL_PUBLISHED = CAT.flatMap((s) => [published(s.sede_id, FROM), published(s.sede_id, "2026-11-02")]);

function build({
  shifts = [],
  drafts = [],
  schedules = ALL_PUBLISHED,
  sedes = CAT,
  directory = [],
  directoryError = null,
  paidCut = null,
  now = NOW,
  licencias = undefined,
  licenciasError = null,
  loans = undefined,
} = {}) {
  const calls = { shifts: [], drafts: [], schedules: [], dir: [] };
  const repo = {
    async listShiftsInRange(args) { calls.shifts.push(args); return shifts; },
    async listDraftWorkShifts(args) { calls.drafts.push(args); return drafts; },
    async listSchedulesInRange(args) { calls.schedules.push(args); return schedules; },
    async listSedes() { return sedes; },
    async findPaidCutOverlapping() { return paidCut; },
  };
  const empleadosService = {
    async list(access, opts) {
      calls.dir.push([access, opts]);
      if (directoryError) throw directoryError;
      return { data: directory, total: directory.length, actualizado: "x" };
    },
  };
  calls.licencias = [];
  const novedadesRepo = licencias === undefined && !licenciasError ? undefined : {
    async listActiveOverlapping(args) { calls.licencias.push(args); if (licenciasError) throw licenciasError; return licencias; },
  };
  calls.loans = [];
  const loansRepo = loans === undefined ? undefined : {
    async listActiveByWeek(weekStart) { calls.loans.push(weekStart); return loans.filter((l) => l.weekStart === weekStart); },
  };
  const service = createPayrollService({ repo, empleadosService, novedadesRepo, loansRepo, getHolidayFn: (f) => HOLIDAYS[f] ?? null, now });
  return { service, calls };
}
const report = (service, access = ADMIN, q = {}) => service.report(access, { from: FROM, to: TO, ...q });
const rejects = (p, status, code) =>
  assert.rejects(p, (e) => (assert.equal(e.statusCode, status), assert.equal(e.code, code), true));
const warn = (r, code) => r.warnings.find((w) => w.code === code);

test("rejects periods that are not 1 to 8 whole Monday-Sunday weeks with PAYROLL_PERIOD_INVALID", async () => {
  const { service } = build();
  for (const q of [
    { from: "2026-10-27", to: "2026-11-09" },
    { from: FROM, to: "2026-11-07" },
    { from: FROM, to: "2027-01-03" },
    { from: FROM, to: undefined },
    { from: "garbage", to: TO },
  ]) await rejects(service.report(ADMIN, q), 400, "PAYROLL_PERIOD_INVALID");
});

test("viewer gets 403; planner asking for another sede gets 403 before any read", async () => {
  const { service, calls } = build();
  await rejects(report(service, VIEWER), 403, "FORBIDDEN_ROLE");
  await rejects(report(service, null), 403, "FORBIDDEN_ROLE");
  await rejects(report(service, PLANNER, { sedeId: "bello" }), 403, "FORBIDDEN_SEDE");
  assert.equal(calls.shifts.length, 0);
});

test("without from/to the default period (14-day block containing today) is used", async () => {
  const { service } = build({ now: () => new Date("2026-11-05T15:00:00Z") });
  const r = await service.report(ADMIN, {});
  assert.deepEqual([r.period.from, r.period.to, r.period.days, r.period.isDefault], [FROM, TO, 14, true]);
  assert.equal((await report(service)).period.isDefault, false);
});

test("loads every sede from the day before the period (previous-day spill) and the schedules of its weeks", async () => {
  const { service, calls } = build();
  await report(service);
  assert.deepEqual(calls.shifts, [{ from: "2026-10-25", to: TO }]);
  assert.deepEqual(calls.schedules, [{ fromWeek: FROM, toWeek: "2026-11-02" }]);
  assert.equal(calls.dir[0][0].role, "admin", "directory is loaded with admin scope, filtered later");
});

test("computes concepts, the response shape and the SIESA tuple of a Sunday shift", async () => {
  const { service } = build({
    shifts: [sh("10010001", "copacabana", "2026-11-01", "08:00", "16:00")],
    directory: [emp("10010001", "copacabana")],
  });
  const r = await report(service);
  assert.equal(r.source, "live");
  assert.deepEqual(r.period.weeks, [
    { weekStart: FROM, weekEnd: "2026-11-01" },
    { weekStart: "2026-11-02", weekEnd: "2026-11-08" },
  ]);
  assert.deepEqual(r.calendar.sundays, ["2026-11-01", "2026-11-08"]);
  assert.deepEqual(r.calendar.holidays, [{ fecha: "2026-11-02", nombre: "Todos los Santos" }]);
  const row = r.rows.find((x) => x.cedula === "10010001");
  assert.deepEqual(
    [row.nombre, row.cargo, row.sedeId, row.siesaCode, row.branchSource, row.inDirectory],
    ["Nombre 10010001", "Cajero", "copacabana", "003", "directory", true],
  );
  assert.equal(row.totals.dominicales, 8);
  assert.equal(row.totals.workedHours, 8);
  assert.equal(row.weeks.length, 2);
  assert.deepEqual(r.totals, { employees: 1, extras: 0, nocturnas: 0, dominicales: 8, festivos: 0 });
  assert.equal(r.siesa.headers.length, 20);
  assert.deepEqual(r.siesa.rows, [[10010001, "001", 103, "", "", "", 8, 0, "", "", "", "", "", "", "", "", "", "", "", ""]]);
  assert.deepEqual(r.siesa.errors, []);
  assert.deepEqual([r.paidCut, r.cut, r.variations], [null, null, null]);
  assert.deepEqual(r.permissions, { canSaveCut: true, canVoidCut: true }, "admin without a paid cut in the way");
});

test("holidays come from the injected calendar and count in festivos", async () => {
  const { service } = build({
    shifts: [sh("10010001", "copacabana", "2026-11-02", "08:00", "12:00")],
    directory: [emp("10010001", "copacabana")],
  });
  const r = await report(service);
  assert.equal(r.rows[0].totals.festivos, 4);
});

test("branch and store = the employee's own store, as the old scheduler; a loan to another sede does not move them", async () => {
  const shifts = [
    sh("10010001", "copacabana", "2026-10-27", "08:00", "12:00", { code: "003" }),
    sh("10010001", "bello", "2026-11-03", "08:00", "12:00", { code: "011" }),
    sh("10010001", "copacabana", "2026-11-04", "08:00", "12:00", { code: "003", tipo: "DESCANSO" }),
  ];
  const own = (await report(build({ shifts, directory: [emp("10010001", "copacabana")] }).service)).rows[0];
  assert.deepEqual([own.siesaCode, own.sedeId, own.branchSource], ["003", "copacabana", "directory"]);
  // Without a directory entry the last TRABAJO shift of the period (W5) is the fallback.
  const fallback = (await report(build({ shifts }).service)).rows[0];
  assert.deepEqual([fallback.siesaCode, fallback.sedeId, fallback.branchSource], ["011", "bello", "shift"]);
});

test("a loan in the period's last week sets branch and store to the host sede; a loan in an earlier week does not", async () => {
  const loan = (cedula, weekStart, hostSedeId) => ({ cedula, weekStart, homeSedeId: "copacabana", hostSedeId });
  const { service, calls } = build({
    shifts: [
      sh("10010001", "bello", "2026-11-03", "08:00", "12:00", { code: "011" }),
      sh("10020002", "bello", "2026-10-28", "08:00", "12:00", { code: "011" }),
      sh("10020002", "copacabana", "2026-11-04", "08:00", "12:00", { code: "003" }),
    ],
    directory: [emp("10010001", "copacabana"), emp("10020002", "copacabana")],
    loans: [loan("10010001", "2026-11-02", "bello"), loan("10020002", FROM, "bello")],
  });
  const rows = Object.fromEntries((await report(service)).rows.map((r) => [r.cedula, r]));
  assert.deepEqual(calls.loans, ["2026-11-02"], "only the last week's loans are read");
  assert.deepEqual([rows["10010001"].siesaCode, rows["10010001"].sedeId], ["011", "bello"]);
  assert.deepEqual([rows["10020002"].siesaCode, rows["10020002"].sedeId], ["003", "copacabana"]);
});

test("a failing loans read fails the report instead of guessing the branch", async () => {
  const service = createPayrollService({
    repo: { listShiftsInRange: async () => [], listSchedulesInRange: async () => ALL_PUBLISHED, listSedes: async () => CAT },
    empleadosService: { list: async () => ({ data: [] }) },
    loansRepo: { listActiveByWeek: async () => { throw new Error("db down"); } },
    getHolidayFn: () => null,
    now: NOW,
  });
  await assert.rejects(report(service), /db down/);
});

test("without a directory entry, last shift ties are broken by later start time, then by sede id ascending", async () => {
  const { service } = build({
    shifts: [
      sh("10010001", "bello", "2026-11-03", "08:00", "10:00", { code: "011" }),
      sh("10010001", "copacabana", "2026-11-03", "14:00", "16:00", { code: "003" }),
      sh("10020002", "copacabana", "2026-11-03", "08:00", "10:00", { code: "003" }),
      sh("10020002", "bello", "2026-11-03", "08:00", "10:00", { code: "011" }),
    ],
  });
  const rows = Object.fromEntries((await report(service)).rows.map((r) => [r.cedula, r]));
  assert.equal(rows["10010001"].siesaCode, "003");
  assert.equal(rows["10020002"].siesaCode, "011", "bello < copacabana");
});

test("branch falls back: directory sede -> shift snapshot -> sede catalog -> missing", async () => {
  const { service } = build({
    shifts: [
      sh("10010001", "bello", "2026-11-03", "08:00", "12:00", { code: "011" }),
      sh("10020002", "copacabana", "2026-11-03", "08:00", "12:00", { code: "011" }),
      sh("10030003", "bello", "2026-11-03", "08:00", "12:00", { code: null }),
      sh("10040004", "sinCodigo", "2026-11-03", "08:00", "12:00", { code: null }),
    ],
    directory: [emp("10010001", "copacabana"), emp("10040004", "sinCodigo")],
  });
  const rows = Object.fromEntries((await report(service)).rows.map((r) => [r.cedula, r]));
  assert.deepEqual([rows["10010001"].siesaCode, rows["10010001"].branchSource], ["003", "directory"]);
  assert.deepEqual([rows["10020002"].siesaCode, rows["10020002"].branchSource], ["011", "shift"]);
  assert.deepEqual([rows["10030003"].siesaCode, rows["10030003"].branchSource], ["011", "sede"]);
  assert.deepEqual([rows["10040004"].siesaCode, rows["10040004"].branchSource], [null, null]);
});

test("A4: a person with hours and no store is still exported with branch 001; no errors, no MISSING_BRANCH warning", async () => {
  const { service } = build({
    shifts: [
      sh("10030003", "sinCodigo", "2026-11-01", "08:00", "12:00", { code: null }),
      sh("10040004", "sinCodigo", "2026-11-03", "08:00", "12:00", { code: null }),
    ],
    directory: [emp("10030003", "sinCodigo", "Ana"), emp("10040004", "sinCodigo", "Beto"), emp("10050005", "sinCodigo", "Cris")],
  });
  const r = await report(service);
  assert.deepEqual(r.siesa.errors, []);
  assert.deepEqual(r.siesa.rows.map((t) => [t[0], t[1], t[2], t[6]]), [[10030003, "001", 103, 4]]);
  assert.equal(warn(r, "MISSING_BRANCH"), undefined);
  assert.equal(r.rows.find((x) => x.cedula === "10030003").siesaCode, null, "the store reference is kept on the report row");
  assert.equal(r.rows.some((x) => x.cedula === "10050005" && x.totals.workedHours === 0), true);
  assert.equal(r.siesa.rows.some((t) => t[0] === 10050005), false, "zero-hour people are still not exported");
});

test("zero-hour directory employees are listed with 0.00 and never exported", async () => {
  const { service } = build({ directory: [emp("10090009", "copacabana", "Zoe")] });
  const r = await report(service);
  assert.equal(r.rows.length, 1);
  const row = r.rows[0];
  assert.deepEqual([row.nombre, row.sedeId, row.siesaCode, row.branchSource], ["Zoe", "copacabana", "003", "directory"]);
  assert.deepEqual(row.totals, { workedHours: 0, extras: 0, nocturnas: 0, dominicales: 0, festivos: 0, sundayFestiveHours: 0, absentHours: 0 });
  assert.equal(r.totals.employees, 1);
  assert.deepEqual(r.siesa.rows, []);
});

test("people with only rest shifts and no directory entry do not become rows", async () => {
  const { service } = build({ shifts: [sh("10080008", "copacabana", "2026-11-03", "08:00", "12:00", { tipo: "DESCANSO" })] });
  assert.deepEqual((await report(service)).rows, []);
});

test("planner sees only rows attributed to their sedes but hours still count across sedes", async () => {
  const shifts = [
    // 5 x 8.5h in copacabana + Saturday 8h in bello = 50.5h; the last shift is in copacabana (Sunday).
    ...["26", "27", "28", "29", "30"].map((d) => sh("10010001", "copacabana", `2026-10-${d}`, "06:00", "14:30")),
    sh("10010001", "bello", "2026-10-31", "08:00", "16:00", { code: "011" }),
    sh("10010001", "copacabana", "2026-11-01", "08:00", "10:00"),
    sh("10020002", "bello", "2026-10-27", "08:00", "12:00", { code: "011" }),
  ];
  const { service } = build({ shifts, directory: [emp("10010001", "copacabana"), emp("10020002", "bello")] });
  const r = await report(service, PLANNER);
  assert.deepEqual(r.rows.map((x) => x.cedula), ["10010001"]);
  assert.ok(r.rows[0].totals.extras > 0, "bello hours counted toward the weekly limit");
  assert.equal(r.totals.employees, 1);
  assert.equal((await report(service, ADMIN)).rows.length, 2);
  const filtered = await report(service, ADMIN, { sedeId: "bello" });
  assert.deepEqual(filtered.rows.map((x) => x.cedula), ["10020002"]);
});

test("warning UNPUBLISHED_WEEKS lists BORRADOR sede-weeks with work in accessible sedes; their hours are excluded", async () => {
  const schedules = [
    published("copacabana", FROM),
    { sede_id: "copacabana", week_start: "2026-11-02", state: "BORRADOR" },
    { sede_id: "bello", week_start: FROM, state: "BORRADOR" },
    published("bello", "2026-11-02"),
    { sede_id: "sinCodigo", week_start: FROM, state: "BORRADOR" }, // draft without TRABAJO shifts: not listed
    published("sinCodigo", "2026-11-02"),
  ];
  // The repo only returns published shifts; the draft ones come from listDraftWorkShifts.
  const shifts = [sh("10010001", "copacabana", "2026-10-28", "08:00", "12:00")];
  const drafts = [
    { sede_id: "copacabana", fecha: "2026-11-03" },
    { sede_id: "copacabana", fecha: "2026-11-04" },
    { sede_id: "bello", fecha: "2026-10-27" },
  ];
  const { service, calls } = build({ shifts, drafts, schedules, directory: [emp("10010001", "copacabana"), emp("10020002", "bello")] });
  const full = await report(service);
  assert.deepEqual(warn(full, "UNPUBLISHED_WEEKS").items, [
    { sedeId: "bello", weekStart: FROM, teamKey: "CAJEROS" },
    { sedeId: "copacabana", weekStart: "2026-11-02", teamKey: "CAJEROS" },
  ]);
  assert.deepEqual(calls.drafts[0], { from: FROM, to: TO });
  assert.deepEqual(warn(await report(service, PLANNER), "UNPUBLISHED_WEEKS").items, [
    { sedeId: "copacabana", weekStart: "2026-11-02", teamKey: "CAJEROS" },
  ]);
  assert.deepEqual(warn(await report(service, ADMIN, { sedeId: "bello" }), "UNPUBLISHED_WEEKS").items, [
    { sedeId: "bello", weekStart: FROM, teamKey: "CAJEROS" },
  ]);
  assert.equal(full.rows.find((r) => r.cedula === "10010001").totals.workedHours, 4, "only the published shift counts");
});

test("no UNPUBLISHED_WEEKS warning when every week with work is published", async () => {
  const { service } = build({ shifts: [sh("10010001", "copacabana", "2026-10-28", "08:00", "12:00")], directory: [emp("10010001", "copacabana")] });
  assert.equal(warn(await report(service), "UNPUBLISHED_WEEKS"), undefined);
});

test("warning SEDE_WEEK_WITHOUT_SCHEDULE flags active sede-weeks with no schedule (partial data)", async () => {
  const schedules = [published("copacabana", FROM), published("copacabana", "2026-11-02"), published("bello", FROM)];
  const sedes = [...CAT, { sede_id: "cerrada", siesa_code: "099", activo: false }];
  const { service } = build({ schedules, sedes });
  assert.deepEqual(warn(await report(service), "SEDE_WEEK_WITHOUT_SCHEDULE").items, [
    { sedeId: "bello", weekStart: "2026-11-02" },
    { sedeId: "sinCodigo", weekStart: FROM },
    { sedeId: "sinCodigo", weekStart: "2026-11-02" },
  ]);
  assert.equal(warn(await report(service, PLANNER), "SEDE_WEEK_WITHOUT_SCHEDULE"), undefined, "planner's sede is fully scheduled");
});

test("only the always-present PARTIAL_COVERAGE warning is emitted when everything is in order", async () => {
  const { service } = build({
    shifts: [sh("10010001", "copacabana", "2026-11-03", "08:00", "12:00")],
    directory: [emp("10010001", "copacabana")],
  });
  assert.deepEqual((await report(service)).warnings, [{ code: "PARTIAL_COVERAGE" }]);
});

test("PARTIAL_COVERAGE is present for every role, scope and period kind", async () => {
  const { service } = build({ now: () => new Date("2026-11-05T15:00:00Z") });
  for (const [access, q] of [[ADMIN, {}], [PLANNER, {}], [ADMIN, { from: FROM, to: TO }], [ADMIN, { from: FROM, to: TO, sedeId: "bello" }]]) {
    assert.deepEqual((await service.report(access, q)).warnings.filter((w) => w.code === "PARTIAL_COVERAGE"), [{ code: "PARTIAL_COVERAGE" }]);
  }
});

test("default period follows the Bogota calendar day at the UTC boundary", async () => {
  const at = (iso) => build({ now: () => new Date(iso) }).service;
  const before = await at("2026-11-09T04:59:00Z").report(ADMIN, {});
  assert.deepEqual([before.period.from, before.period.to], ["2026-10-26", "2026-11-08"]);
  const after = await at("2026-11-09T05:00:00Z").report(ADMIN, {});
  assert.deepEqual([after.period.from, after.period.to], ["2026-11-09", "2026-11-22"]);
});

test("planner-scoped report never leaks other sedes' cedulas into cedula warnings", async () => {
  const { service } = build({
    shifts: [
      sh("10010001", "copacabana", "2026-11-03", "08:00", "12:00"),
      // bello: not in directory, no branch code, overlapping shifts
      sh("10090009", "bello", "2026-11-03", "08:00", "12:00", { code: null }),
      sh("10090009", "sinCodigo", "2026-11-03", "10:00", "14:00", { code: null }),
    ],
    directory: [emp("10010001", "copacabana")],
  });
  const admin = await report(service, ADMIN);
  assert.ok(warn(admin, "NOT_IN_DIRECTORY").cedulas.includes("10090009"));
  assert.ok(warn(admin, "SHIFT_OVERLAP_DEDUPED").cedulas.includes("10090009"));
  const r = await report(service, PLANNER);
  for (const code of ["NOT_IN_DIRECTORY", "SHIFT_OVERLAP_DEDUPED"]) {
    assert.equal(JSON.stringify(warn(r, code) ?? {}).includes("10090009"), false, code);
  }
  assert.equal(JSON.stringify(r.siesa).includes("10090009"), false);
});

test("warning NOT_IN_DIRECTORY keeps the row (and exports it) for people who worked but are not active in SIESA", async () => {
  const { service } = build({
    shifts: [sh("10070007", "copacabana", "2026-11-01", "08:00", "12:00")],
    directory: [emp("10010001", "bello")],
  });
  const r = await report(service);
  assert.deepEqual(warn(r, "NOT_IN_DIRECTORY").cedulas, ["10070007"]);
  const row = r.rows.find((x) => x.cedula === "10070007");
  assert.deepEqual([row.nombre, row.inDirectory, row.sedeId, row.cargo], [null, false, "copacabana", "Cajero"]);
  assert.equal(r.siesa.rows.length, 1);
});

test("warning SHIFT_OVERLAP_DEDUPED lists people whose overlapping minutes were counted once", async () => {
  const { service } = build({
    shifts: [
      sh("10010001", "copacabana", "2026-11-03", "08:00", "12:00"),
      sh("10010001", "bello", "2026-11-03", "10:00", "14:00", { code: "011" }),
    ],
    directory: [emp("10010001", "copacabana")],
  });
  const r = await report(service);
  assert.deepEqual(warn(r, "SHIFT_OVERLAP_DEDUPED").cedulas, ["10010001"]);
  assert.equal(r.rows[0].totals.workedHours, 6);
});

test("warning PERIOD_OVERLAPS_PAID_CUT and paidCut come from the (slice 2) repository seam", async () => {
  const cut = { id: 7, from: FROM, to: TO };
  const { service } = build({ paidCut: cut });
  const r = await report(service);
  assert.deepEqual(r.paidCut, cut);
  assert.deepEqual(warn(r, "PERIOD_OVERLAPS_PAID_CUT").cut, cut);
});

test("a repo without findPaidCutOverlapping (slice 1b) reports no paid cut", async () => {
  const repo = { listShiftsInRange: async () => [], listSchedulesInRange: async () => ALL_PUBLISHED, listSedes: async () => CAT };
  const service = createPayrollService({ repo, empleadosService: { list: async () => ({ data: [] }) }, now: NOW });
  assert.equal((await report(service)).paidCut, null);
});

test("warning PERIOD_NOT_FINISHED while today (Bogota) is inside or before the end of the period", async () => {
  const at = (iso) => build({ now: () => new Date(iso) }).service;
  assert.ok(warn(await report(at("2026-11-08T20:00:00-05:00")), "PERIOD_NOT_FINISHED"), "last day, Bogota");
  assert.ok(warn(await report(at("2026-11-05T12:00:00Z")), "PERIOD_NOT_FINISHED"));
  assert.equal(warn(await report(at("2026-11-09T00:30:00-05:00")), "PERIOD_NOT_FINISHED"), undefined);
});

test("DIRECTORY_UNAVAILABLE degrades: report still computes, names null, no zero-hour rows, no NOT_IN_DIRECTORY", async () => {
  const boom = Object.assign(new Error("down"), { statusCode: 503, code: "STAFF_SOURCE_UNAVAILABLE" });
  const { service } = build({
    shifts: [sh("10010001", "copacabana", "2026-11-01", "08:00", "12:00")],
    directoryError: boom,
  });
  const r = await report(service);
  assert.ok(warn(r, "DIRECTORY_UNAVAILABLE"));
  assert.equal(warn(r, "NOT_IN_DIRECTORY"), undefined);
  assert.deepEqual([r.rows[0].nombre, r.rows[0].inDirectory, r.rows[0].siesaCode], [null, null, "003"]);
  assert.equal(r.rows.length, 1);
});

test("a failing directory is logged without PII and still degrades to DIRECTORY_UNAVAILABLE", async (t) => {
  const logged = [];
  t.mock.method(console, "error", (...args) => logged.push(args));
  const { service } = build({ directoryError: new TypeError("x is not a function") });
  assert.ok(warn(await report(service), "DIRECTORY_UNAVAILABLE"));
  assert.deepEqual(logged, [["[payroll] directory unavailable:", "x is not a function"]]);
});

test("fingerprint: admin without sedeId only; ignores names and zero-hour rows; changes with hours", async () => {
  const base = { shifts: [sh("10010001", "copacabana", "2026-11-01", "08:00", "12:00")] };
  const a = await report(build({ ...base, directory: [emp("10010001", "copacabana", "Ana")] }).service);
  const renamed = await report(
    build({ ...base, directory: [emp("10010001", "copacabana", "Ana M."), emp("10090009", "bello", "Zoe")] }).service,
  );
  const more = await report(
    build({ shifts: [sh("10010001", "copacabana", "2026-11-01", "08:00", "13:00")], directory: [emp("10010001", "copacabana")] }).service,
  );
  assert.match(a.fingerprint, /^[0-9a-f]{64}$/);
  assert.equal(a.fingerprint, renamed.fingerprint);
  assert.notEqual(a.fingerprint, more.fingerprint);
  const { service } = build({ ...base, directory: [emp("10010001", "copacabana")] });
  assert.equal((await report(service, PLANNER)).fingerprint, null);
  assert.equal((await report(service, ADMIN, { sedeId: "copacabana" })).fingerprint, null);
});

test("fingerprint depends on the holiday list and on the branch code", async () => {
  const shifts = [sh("10010001", "copacabana", "2026-11-01", "08:00", "12:00")];
  const directory = [emp("10010001", "copacabana")];
  const a = await report(build({ shifts, directory }).service);
  const noHoliday = createPayrollService({
    repo: { listShiftsInRange: async () => shifts, listSchedulesInRange: async () => ALL_PUBLISHED, listSedes: async () => CAT },
    empleadosService: { list: async () => ({ data: directory }) },
    getHolidayFn: () => null,
    now: NOW,
  });
  assert.notEqual(a.fingerprint, (await report(noHoliday)).fingerprint);
  const otherBranch = await report(
    build({ shifts, directory: [emp("10010001", "bello")] }).service,
  );
  assert.notEqual(a.fingerprint, otherBranch.fingerprint);
});

test("rows are ordered by name then cedula, rows without name last", async () => {
  const { service } = build({
    shifts: [sh("10070007", "copacabana", "2026-11-03", "08:00", "12:00")],
    directory: [emp("10020002", "copacabana", "Zoe"), emp("10010001", "copacabana", "Ana"), emp("10030003", "copacabana", "Ana")],
  });
  assert.deepEqual((await report(service)).rows.map((r) => r.cedula), ["10010001", "10030003", "10020002", "10070007"]);
});

// ------------------------------------------------------------------ licences (information for nómina)
const licRow = (cedula, subtipo, fecha_inicio, fecha_fin) => ({ id: cedula + fecha_inicio, cedula, tipo: "Licencias", subtipo, fecha_inicio, fecha_fin, anulada: false });

test("licences: paid hours and unpaid days per person, read once for the period, with their own totals", async () => {
  // Week 1 (Oct 26 - Nov 1): A works Wed-Sat 7 h a day (28 h) and has a paid licence Mon-Tue -> 14 h.
  const shifts = ["2026-10-28", "2026-10-29", "2026-10-30", "2026-10-31"].map((d) => sh("111", "copacabana", d, "08:00", "15:00"));
  const { service, calls } = build({
    shifts,
    directory: [emp("111", "copacabana"), emp("222", "copacabana")],
    licencias: [licRow("111", "Remunerada", "2026-10-26", "2026-10-27"), licRow("222", "No remunerada", "2026-11-02", "2026-11-04")],
  });
  const r = await report(service);
  assert.deepEqual(calls.licencias, [
    { desde: FROM, hasta: TO, tipos: ["Incapacidades", "Vacaciones", "Licencias", "Día de la Familia", "Permisos", "Permisos académicos"], withDetalles: true },
  ]);
  const by = Object.fromEntries(r.rows.map((x) => [x.cedula, x.licencias]));
  assert.deepEqual(by["111"], { licenciaRemuneradaHoras: 14, licenciaNoRemuneradaDias: 0 });
  assert.deepEqual(by["222"], { licenciaRemuneradaHoras: 0, licenciaNoRemuneradaDias: 3 });
  assert.deepEqual(r.licenciaTotals, { licenciaRemuneradaHoras: 14, licenciaNoRemuneradaDias: 3 });
});

test("licences: without the novedades port every row has zeros; a failing read degrades with LICENCIAS_UNAVAILABLE", async () => {
  const plain = await report(build({ directory: [emp("111", "copacabana")] }).service);
  assert.deepEqual(plain.rows[0].licencias, { licenciaRemuneradaHoras: 0, licenciaNoRemuneradaDias: 0 });
  assert.equal(warn(plain, "LICENCIAS_UNAVAILABLE"), undefined);
  const failing = await report(build({ directory: [emp("111", "copacabana")], licenciasError: new Error("down") }).service);
  assert.ok(warn(failing, "LICENCIAS_UNAVAILABLE"));
  assert.deepEqual(failing.licenciaTotals, { licenciaRemuneradaHoras: 0, licenciaNoRemuneradaDias: 0 });
});

// ------------------------------------------------------------------ teams (migration 015)

test("UNPUBLISHED_WEEKS is per sede-week-TEAM: a published cargo does not hide a draft one, and teams do not collide", async () => {
  const schedules = [
    { sede_id: "copacabana", week_start: FROM, team_key: "CAJEROS", state: "PUBLICADO" },
    { sede_id: "copacabana", week_start: FROM, team_key: "CARGO:CARNICERO", state: "BORRADOR" },
    { sede_id: "copacabana", week_start: FROM, team_key: "CARGO:AUXILIAR", state: "BORRADOR" },
  ];
  const drafts = [
    { sede_id: "copacabana", fecha: "2026-10-27", team_key: "CARGO:CARNICERO" },
    { sede_id: "copacabana", fecha: "2026-10-28", team_key: "CARGO:CARNICERO" }, // same team-week: ONE item
    { sede_id: "copacabana", fecha: "2026-10-27", team_key: "CARGO:AUXILIAR" },
  ];
  const { service } = build({ schedules, drafts });
  assert.deepEqual(warn(await report(service), "UNPUBLISHED_WEEKS").items, [
    { sedeId: "copacabana", weekStart: FROM, teamKey: "CARGO:AUXILIAR" },
    { sedeId: "copacabana", weekStart: FROM, teamKey: "CARGO:CARNICERO" },
  ]);
});

test("SEDE_WEEK_WITHOUT_SCHEDULE: a sede-week with ANY team schedule (draft or published) counts as scheduled", async () => {
  const schedules = [
    { sede_id: "copacabana", week_start: FROM, team_key: "CARGO:CARNICERO", state: "BORRADOR" }, // only a non-cashier team
    { sede_id: "copacabana", week_start: "2026-11-02", team_key: "CAJEROS", state: "PUBLICADO" },
    { sede_id: "copacabana", week_start: "2026-11-02", team_key: "CARGO:CARNICERO", state: "PUBLICADO" },
  ];
  const { service } = build({ schedules, sedes: [CAT[0]] });
  assert.equal(warn(await report(service), "SEDE_WEEK_WITHOUT_SCHEDULE"), undefined);
});

// ------------------------------------------------------------------ novedades discount scheduled work
const novRow = (cedula, tipo, fecha_inicio, fecha_fin, subtipo = null) => ({ id: cedula + tipo + fecha_inicio, cedula, tipo, subtipo, fecha_inicio, fecha_fin, anulada: false });

test("work left on the schedule during an incapacidad is not paid and is listed in SHIFT_ON_ABSENCE", async () => {
  const shifts = [sh("111", "copacabana", "2026-11-01", "08:00", "14:00"), sh("111", "copacabana", "2026-11-03", "08:00", "14:00")];
  const { service } = build({
    shifts,
    directory: [emp("111", "copacabana", "Ana")],
    licencias: [novRow("111", "Incapacidades", "2026-11-01", "2026-11-01", "Enfermedad general")],
  });
  const r = await report(service);
  const row = r.rows.find((x) => x.cedula === "111");
  assert.equal(row.totals.workedHours, 6);
  assert.equal(row.totals.dominicales, 0, "the Sunday she was sick is not paid as dominical");
  assert.equal(row.totals.absentHours, 6);
  assert.deepEqual(warn(r, "SHIFT_ON_ABSENCE").items, [
    { cedula: "111", nombre: "Ana", sedeId: "copacabana", fecha: "2026-11-01", hours: 6, tipo: "Incapacidades", subtipo: "Enfermedad general" },
  ]);
  assert.ok(!r.siesa.rows.some((t) => t[2] === 103), "no Sunday concept exported");
});

test("a planner only sees SHIFT_ON_ABSENCE items of their sedes", async () => {
  const { service } = build({
    shifts: [sh("111", "copacabana", "2026-11-03", "08:00", "14:00"), sh("222", "bello", "2026-11-03", "08:00", "14:00")],
    directory: [emp("111", "copacabana"), emp("222", "bello")],
    licencias: [novRow("111", "Vacaciones", "2026-11-03", "2026-11-03"), novRow("222", "Vacaciones", "2026-11-03", "2026-11-03")],
  });
  const r = await report(service, PLANNER);
  assert.deepEqual(warn(r, "SHIFT_ON_ABSENCE").items.map((i) => i.cedula), ["111"]);
});

test("CASHIERS_WITHOUT_SHIFTS lists SIESA cashiers with no published shift, saying whether they are 'Solo surtidor'", async () => {
  const cashier = (cedula, over = {}) => ({ ...emp(cedula, "copacabana", `N${cedula}`), cargo: "CAJERO (A)", activo: true, ...over });
  const { service } = build({
    shifts: [sh("111", "copacabana", "2026-11-03", "08:00", "14:00")],
    directory: [
      cashier("111"), // scheduled
      cashier("222", { excluidoDeCaja: true }), // Solo surtidor
      cashier("333"), // forgotten
      { ...emp("444", "copacabana"), cargo: "AUXILIAR DE FRUVER", activo: true, incluidoEnCaja: true }, // Programar en caja
      { ...emp("555", "copacabana"), cargo: "AUXILIAR DE FRUVER", activo: true }, // not a cashier
      cashier("666"), // on vacation the whole period
      cashier("777", { incluidoEnCarnes: true }), // Programar en carnes: works the meat counter, not a cashier
    ],
    licencias: [novRow("666", "Vacaciones", "2026-10-20", "2026-11-20")],
  });
  const r = await report(service);
  assert.deepEqual(
    warn(r, "CASHIERS_WITHOUT_SHIFTS").items.map((i) => [i.cedula, i.reason]),
    [["222", "SOLO_SURTIDOR"], ["333", "SIN_TURNOS"], ["444", "SIN_TURNOS"]],
  );
  assert.equal(r.rows[0].cashier, undefined, "internal flags never reach the response");
});

// ---- Multi-sede selection (sedeIds) ----

const multi = () =>
  build({
    shifts: [
      sh("10010001", "copacabana", "2026-10-28", "20:00", "23:30"),
      sh("10020002", "bello", "2026-10-28", "20:00", "23:30", { code: "011" }),
      sh("10030003", "sinCodigo", "2026-10-28", "20:00", "23:30", { code: "003" }),
    ],
    directory: [emp("10010001", "copacabana"), emp("10020002", "bello"), emp("10030003", "sinCodigo")],
    schedules: [published("copacabana", FROM), published("bello", FROM)],
    drafts: [{ sede_id: "copacabana", fecha: "2026-11-03" }, { sede_id: "sinCodigo", fecha: "2026-10-28" }],
  });

test("sedeIds narrows rows, totals, siesa and warnings to the selected sedes", async () => {
  const { service } = multi();
  const r = await report(service, ADMIN, { sedeIds: ["copacabana", "bello"] });
  assert.deepEqual(r.rows.map((x) => x.cedula), ["10010001", "10020002"]);
  assert.equal(r.totals.employees, 2);
  assert.deepEqual([...new Set(r.siesa.rows.map((t) => t[0]))].sort(), [10010001, 10020002]);
  assert.deepEqual(warn(r, "UNPUBLISHED_WEEKS").items.map((i) => i.sedeId), ["copacabana"]);
  assert.ok(warn(r, "SEDE_WEEK_WITHOUT_SCHEDULE").items.every((i) => ["copacabana", "bello"].includes(i.sedeId)));
  assert.equal(r.fingerprint, null);
});

test("sedeIds with one sede equals the legacy sedeId; both together are merged (union)", async () => {
  const { service } = multi();
  const a = await report(service, ADMIN, { sedeIds: ["bello"] });
  const b = await report(service, ADMIN, { sedeId: "bello" });
  assert.deepEqual(a.rows, b.rows);
  const merged = await report(service, ADMIN, { sedeId: "bello", sedeIds: ["copacabana"] });
  assert.deepEqual(merged.rows.map((x) => x.cedula), ["10010001", "10020002"]);
});

test("fingerprint stays null for any sede subset, and set for the whole company", async () => {
  const { service } = multi();
  assert.equal((await report(service, ADMIN, { sedeIds: ["copacabana", "bello", "sinCodigo"] })).fingerprint, null);
  assert.equal((await report(service, ADMIN, { sedeIds: [] })).fingerprint !== null, true);
  assert.match((await report(service, ADMIN)).fingerprint, /^[0-9a-f]{64}$/);
});

test("403 FORBIDDEN_SEDE when any requested sede is not accessible, before any read", async () => {
  const { service, calls } = multi();
  await rejects(report(service, PLANNER, { sedeIds: ["copacabana", "bello"] }), 403, "FORBIDDEN_SEDE");
  assert.equal(calls.shifts.length, 0);
  await rejects(report(service, PLANNER, { sedeId: "copacabana", sedeIds: ["bello"] }), 403, "FORBIDDEN_SEDE");
});

test("scheduledExtras: per-person totals equal the report's extras, with drafts and loans around (the lean path skips them)", async () => {
  const days = ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30"];
  const shifts = [
    ...days.map((d) => sh("1001", "copacabana", d, "08:00", "16:00")),
    sh("1001", "copacabana", "2026-10-31", "08:00", "14:00"), // 46 h: 4 h extra
    ...days.map((d) => sh("1002", "bello", d, "07:00", "17:00")), // 50 h: 8 h extra
  ];
  const { service, calls } = build({
    shifts,
    drafts: [{ sede_id: "bello", fecha: "2026-10-26", team_key: "CAJEROS" }],
    directory: [emp("1001", "copacabana"), emp("1002", "bello")],
    loans: [{ cedula: "1001", weekStart: "2026-11-02", hostSedeId: "bello" }],
    licencias: [],
  });
  const full = await report(service);
  const lean = await service.scheduledExtras(ADMIN, { from: FROM, to: TO });
  const byCedula = {};
  for (const i of lean.items) byCedula[i.cedula] = Math.round(((byCedula[i.cedula] ?? 0) + i.extras) * 100) / 100;
  const expected = Object.fromEntries(full.rows.filter((r) => r.totals.extras > 0).map((r) => [r.cedula, r.totals.extras]));
  assert.deepEqual(byCedula, expected);
  assert.deepEqual(expected, { 1001: 4, 1002: 8 });
  const draftCalls = calls.drafts.length;
  await service.scheduledExtras(ADMIN, { from: FROM, to: TO });
  assert.equal(calls.drafts.length, draftCalls, "no draft shifts read by the lean path");
  await rejects(service.scheduledExtras(PLANNER, { from: FROM, to: TO }), 403, "FORBIDDEN_ROLE");
});
