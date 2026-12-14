import test from "node:test";
import assert from "node:assert/strict";
process.env.NODE_ENV = "test";
import { weekMinuteBuckets, employeeNovelties, newAttribution } from "../../src/modules/horarios/domain/payrollRules.js";
import { createPayrollService } from "../../src/modules/horarios/payroll.service.js";

const { createApp } = await import("../../src/app.js");
const { createRoutes } = await import("../../src/routes.js");
const { createAuthenticate } = await import("../../src/shared/http/authSupabase.js");
const { createPayrollRouter } = await import("../../src/modules/horarios/payroll.routes.js");

const ADMIN = { role: "admin", sedeIds: null };
const PLANNER_OTHER = { role: "planner", sedeIds: ["bello"] };
const FROM = "2026-10-26";
const TO = "2026-11-08";
const NOW = () => new Date("2026-11-20T12:00:00Z");
const HOLIDAYS = { "2026-11-02": "Todos los Santos" };
const KEYS = ["worked", "ordinaryDay", "ordinaryNight", "extraDay", "extraNight", "sunday", "holiday", "discountedByNovedad"];

const rr = (fecha, start, end, brk = 0, tipo = "TRABAJO") => ({ cedula: "1", sedeId: "a", fecha, tipo, startTime: start, endTime: end, breakMinutes: brk });

// Sums the attribution and compares it with the engine's own week buckets.
function assertAttributionMatches(rows, weekStart, holidays, blocked = []) {
  const attribution = newAttribution(rows.length);
  const b = weekMinuteBuckets(rows, weekStart, new Set(holidays), blocked, attribution);
  const plain = weekMinuteBuckets(rows, weekStart, new Set(holidays), blocked);
  assert.deepEqual(b, plain, "attribution never changes the buckets");
  const sum = Object.fromEntries(KEYS.map((k) => [k, attribution.reduce((acc, a) => acc + a[k], 0)]));
  assert.deepEqual(sum, {
    worked: b.total, ordinaryDay: b.ordinaryDay, ordinaryNight: b.ordinaryNight, extraDay: b.extraDay,
    extraNight: b.extraNight, sunday: b.sunday, holiday: b.festive, discountedByNovedad: b.absent,
  });
  return { attribution, buckets: b };
}

test("attribution: normal shift with a break", () => {
  const { attribution } = assertAttributionMatches([rr("2026-10-26", "08:00", "17:00", 60)], FROM, []);
  assert.equal(attribution[0].worked, 480);
  assert.equal(attribution[0].ordinaryDay, 480);
});

test("attribution: overnight shift splits night and Sunday by calendar day of the minute", () => {
  const { attribution } = assertAttributionMatches([rr("2026-10-31", "20:00", "04:00")], FROM, []);
  assert.equal(attribution[0].ordinaryNight, 480);
  assert.equal(attribution[0].sunday, 240); // 00:00-04:00 of Sunday Nov 1
});

test("attribution: holiday and Sunday are independent flags", () => {
  const { attribution } = assertAttributionMatches([rr("2026-11-01", "08:00", "16:00")], FROM, ["2026-11-01"]);
  assert.equal(attribution[0].sunday, 480);
  assert.equal(attribution[0].holiday, 480);
});

test("attribution: extras crossing the 42 h boundary mid-shift", () => {
  const rows = ["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30"].map((d) => rr(d, "08:00", "17:00")); // 5 x 9 h = 45 h
  const { attribution, buckets } = assertAttributionMatches(rows, FROM, []);
  assert.equal(buckets.extraDay, 180);
  assert.equal(attribution[4].extraDay, 180);
  assert.equal(attribution[4].ordinaryDay, 360);
  assert.equal(attribution[3].extraDay, 0);
});

test("attribution: novedad-blocked minutes are discounted on the shift they belong to", () => {
  const { attribution, buckets } = assertAttributionMatches([rr("2026-10-26", "08:00", "16:00")], FROM, [], [[10 * 60, 12 * 60]]);
  assert.equal(attribution[0].discountedByNovedad, 120);
  assert.equal(attribution[0].worked, 360);
  assert.equal(buckets.absent, 120);
});

test("attribution: overlapping minutes go to the first row in engine order; rest rows stay at zero", () => {
  const rows = [rr("2026-10-26", "08:00", "12:00"), rr("2026-10-26", "10:00", "14:00"), rr("2026-10-27", null, null, 0, "DESCANSO")];
  const { attribution, buckets } = assertAttributionMatches(rows, FROM, []);
  assert.equal(buckets.hasOverlap, true);
  assert.equal(attribution[0].worked, 240);
  assert.equal(attribution[1].worked, 120);
  assert.equal(attribution[2].worked, 0);
});

test("employeeNovelties with and without trace returns identical results; trace has one entry per week", () => {
  const rows = [rr("2026-10-25", "22:00", "06:00"), rr("2026-11-01", "20:00", "05:00")];
  const trace = {};
  const traced = employeeNovelties(rows, FROM, TO, new Set(["2026-11-02"]), [], trace);
  assert.deepEqual(traced, employeeNovelties(rows, FROM, TO, new Set(["2026-11-02"]), []));
  assert.deepEqual(trace.weeks.map((w) => w.weekStart), [FROM, "2026-11-02"]);
  // The Sunday shift spills into the next week: both weeks attribute minutes to row 1.
  assert.ok(trace.weeks[0].attribution[1].worked > 0 && trace.weeks[1].attribution[1].worked > 0);
});

// ---- service ----

const sh = (cedula, sede, fecha, start, end, over = {}) => ({
  sede_id: sede, siesa_code: "003", cedula, fecha, tipo: over.tipo ?? "TRABAJO",
  start_time: start ? `${start}:00` : null, end_time: end ? `${end}:00` : null, break_minutes: over.brk ?? 0, cargo: "Cajero",
});
const CAT = [{ sede_id: "copacabana", siesa_code: "003", activo: true }, { sede_id: "bello", siesa_code: "011", activo: true }];
const SHIFTS = [
  sh("10010001", "copacabana", "2026-10-25", "22:00", "06:00"), // spill into the first Monday
  sh("10010001", "copacabana", "2026-10-26", "08:00", "17:00", { brk: 60 }),
  sh("10010001", "copacabana", "2026-10-27", "08:00", "20:00"),
  sh("10010001", "copacabana", "2026-10-28", "08:00", "20:00"),
  sh("10010001", "copacabana", "2026-10-29", "08:00", "20:00"),
  sh("10010001", "copacabana", "2026-10-30", "08:00", "20:00"),
  sh("10010001", "copacabana", "2026-11-01", "20:00", "04:00"),
  sh("10010001", "copacabana", "2026-11-02", "08:00", "16:00"),
  sh("10010001", "copacabana", "2026-11-03", null, null, { tipo: "DESCANSO" }),
  sh("20020002", "bello", "2026-11-03", "08:00", "16:00"),
];
const DIRECTORY = [
  { cedula: "10010001", nombre: "Ana", cargo: "Cajero", sedeId: "copacabana" },
  { cedula: "20020002", nombre: "Beto", cargo: "Cajero", sedeId: "bello" },
];
const NOVEDADES = [{ cedula: "10010001", tipo: "Permisos", subtipo: null, fecha_inicio: "2026-11-02", fecha_fin: "2026-11-02", detalles: { porHoras: true, horas: [{ fecha: "2026-11-02", inicio: "10:00", fin: "12:00" }] } }];

function build() {
  const repo = {
    async listShiftsInRange() { return SHIFTS; },
    async listDraftWorkShifts() { return []; },
    async listSchedulesInRange() { return []; },
    async listSedes() { return CAT; },
    async findPaidCutOverlapping() { return null; },
  };
  const empleadosService = { async list() { return { data: DIRECTORY }; } };
  const novedadesRepo = { async listActiveOverlapping() { return NOVEDADES; } };
  return createPayrollService({ repo, empleadosService, novedadesRepo, getHolidayFn: (f) => HOLIDAYS[f] ?? null, now: NOW });
}
const rejects = (p, status, code) => assert.rejects(p, (e) => (assert.equal(e.statusCode, status), assert.equal(e.code, code), true));

test("detail: totals, weeks, employee and SIESA are the report row's, and shift buckets sum to the weeks", async () => {
  const service = build();
  const rep = await service.report(ADMIN, { from: FROM, to: TO });
  const row = rep.rows.find((r) => r.cedula === "10010001");
  const d = await service.employeeDetail(ADMIN, "10010001", { from: FROM, to: TO });
  assert.deepEqual(d.period, { from: FROM, to: TO });
  assert.deepEqual(d.employee, {
    cedula: row.cedula, nombre: row.nombre, cargo: row.cargo, sedeId: row.sedeId, siesaCode: row.siesaCode, branchSource: row.branchSource,
  });
  assert.deepEqual(d.totals, row.totals);
  assert.deepEqual(d.weeks, row.weeks);
  assert.deepEqual(d.siesa.rows, rep.siesa.rows.filter((t) => String(t[0]) === "10010001"));
  assert.equal(d.checks.shiftSumsMatchWeeks, true, JSON.stringify(d.checks.mismatches));
  assert.ok(row.totals.extras > 0 && row.totals.nocturnas > 0 && row.totals.dominicales > 0 && row.totals.festivos > 0);
});

test("detail: lists every date of the period, with holiday, Sunday, novedades, rest rows and the spill-in shift", async () => {
  const d = await build().employeeDetail(ADMIN, "10010001", { from: FROM, to: TO });
  assert.equal(d.days.length, 14);
  assert.equal(d.days[0].fecha, FROM);
  const sunday = d.days.find((x) => x.fecha === "2026-11-01");
  assert.equal(sunday.sunday, true);
  assert.equal(sunday.shifts[0].crossesMidnight, true);
  const holiday = d.days.find((x) => x.fecha === "2026-11-02");
  assert.deepEqual(holiday.holiday, { nombre: "Todos los Santos" });
  assert.deepEqual(holiday.novedades, [{ tipo: "Permisos", subtipo: null, start: "10:00", end: "12:00" }]);
  assert.equal(holiday.shifts[0].minutes.discountedByNovedad, 120);
  assert.equal(holiday.shifts[0].minutes.worked, 360);
  const rest = d.days.find((x) => x.fecha === "2026-11-03").shifts[0];
  assert.equal(rest.tipo, "DESCANSO");
  assert.equal(rest.minutes.worked, 0);
  assert.equal(d.days.find((x) => x.fecha === "2026-11-09"), undefined);
  assert.equal(d.spillIn.length, 1);
  assert.equal(d.spillIn[0].fecha, "2026-10-25");
  assert.ok(d.spillIn[0].minutes.worked > 0);
});

test("detail: access denied for a sede outside access, 404 for an unknown cedula, role and period validated", async () => {
  const service = build();
  await rejects(service.employeeDetail(PLANNER_OTHER, "10010001", { from: FROM, to: TO }), 403, "FORBIDDEN_SEDE");
  await rejects(service.employeeDetail(ADMIN, "99999999", { from: FROM, to: TO }), 404, "EMPLOYEE_NOT_IN_PERIOD");
  await rejects(service.employeeDetail({ role: "viewer", sedeIds: null }, "10010001", { from: FROM, to: TO }), 403, "FORBIDDEN_ROLE");
  await rejects(service.employeeDetail(ADMIN, "10010001", { from: "2026-10-27", to: TO }), 400, "PAYROLL_PERIOD_INVALID");
  await rejects(service.employeeDetail(ADMIN, "10010001", { from: FROM, to: undefined }), 400, "PAYROLL_PERIOD_INVALID");
});

// ---- routes ----

async function withApp(fn) {
  const calls = [];
  const service = { async employeeDetail(access, cedula, query) { calls.push([access, cedula, query]); return { ok: true }; } };
  const router = createPayrollRouter({
    authenticate: createAuthenticate({ verifyToken: async (t) => (t === "t-admin" ? { id: "11111111-1111-4111-8111-111111111111", email: "x@x.co" } : null) }),
    accessRepo: { async findByUserId(id) { return { user_id: id, role: "admin", sede_ids: null, revoked_at: null }; } },
    service,
  });
  const server = createApp({ routes: createRoutes({ modules: { "/horarios/payroll": router } }) }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}/api/horarios/payroll`;
  const call = async (path, token = "t-admin") => {
    const res = await fetch(base + path, { headers: token ? { authorization: `Bearer ${token}` } : {} });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try { await fn({ call, calls }); } finally { await new Promise((r) => server.close(r)); }
}

test("route: GET /employees/:cedula passes cedula and period; 401 without token; 400 on a bad cedula or empty sedeId-free query", () =>
  withApp(async ({ call, calls }) => {
    assert.equal((await call("/employees/10010001?from=2026-10-26&to=2026-11-08", null)).status, 401);
    const ok = await call("/employees/10010001?from=2026-10-26&to=2026-11-08&sedeId=ignored");
    assert.equal(ok.status, 200);
    assert.deepEqual(calls[0].slice(1), ["10010001", { from: "2026-10-26", to: "2026-11-08" }]);
    const bad = await call("/employees/a%20b?from=2026-10-26&to=2026-11-08");
    assert.deepEqual([bad.status, bad.json.code], [400, "VALIDATION_ERROR"]);
  }));
