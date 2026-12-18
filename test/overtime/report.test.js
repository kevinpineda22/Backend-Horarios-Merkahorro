import test from "node:test";
import assert from "node:assert/strict";

const { createOvertimeService } = await import("../../src/modules/overtime/overtime.service.js");
const { createPayrollService } = await import("../../src/modules/horarios/payroll.service.js");
const { assertReportRange, chunkWeeks } = await import("../../src/modules/overtime/domain/report.js");
const { splitHours } = await import("../../src/modules/horarios/domain/extrasAttribution.js");
const { addDays } = await import("../../src/modules/sugerido/domain/dates.js");

const U = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const ANNY = { id: U("5"), email: "analista@merkahorrosas.com" };
const KEVIN = { id: U("8"), email: "desarrollo@merkahorrosas.com" };
const OTHER = { id: U("7"), email: "otro@merkahorrosas.com" };
const MEAT = "CARGO:AUXILIAR DE CARNICOS"; // the directory also spells it without the accent: one team
const W1 = "2026-11-02"; // Monday
const W10 = addDays(W1, 63); // 10th week: forces a second payroll window
const code = (status, c) => (e) => e.statusCode === status && e.code === c;

// A shift row as the payroll repo returns it (snake_case, HH:MM:SS) plus the team of its schedule.
const sh = (cedula, sede, fecha, start, end, team = "CAJEROS") => ({ sede_id: sede, siesa_code: "003", cedula, fecha, tipo: "TRABAJO", start_time: `${start}:00`, end_time: `${end}:00`, break_minutes: 0, cargo: "Cajero", team_key: team });
// Mon..Sat of `week` at 8 h (48 h), then `sunday` hours on Sunday: overtime = 6 + sunday.
const weekOf = (cedula, sede, week, { team = "CAJEROS", saturdayEnd = "16:00", sunday = null, sundaySede = sede } = {}) => [
  ...[0, 1, 2, 3, 4].map((d) => sh(cedula, sede, addDays(week, d), "08:00", "16:00", team)),
  sh(cedula, sede, addDays(week, 5), "08:00", saturdayEnd, team),
  ...(sunday ? [sh(cedula, sundaySede, addDays(week, 6), "08:00", sunday, team)] : []),
];

const DIRECTORY = [
  { cedula: "1001", nombre: "Ana Cajera", cargo: "Cajero", sedeId: "copacabana" },
  { cedula: "1002", nombre: "Beto Cajero", cargo: "Cajero", sedeId: "copacabana" },
  { cedula: "1003", nombre: "Carla Carnes", cargo: "Auxiliar de Carnicos", sedeId: "copacabana" },
  { cedula: "1004", nombre: "Dario Cajero", cargo: "Cajero", sedeId: "bello" },
];
const SEDES = [{ sedeId: "copacabana", nombre: "Principal Copacabana" }, { sedeId: "bello", nombre: "Bello" }];

function setup({ shifts = [], requests = [] } = {}) {
  const calls = { shifts: [], listForReport: [], directory: 0, drafts: 0, loans: 0 };
  const payrollRepo = {
    async listShiftsInRange({ from, to }) { calls.shifts.push({ from, to }); return shifts.filter((s) => s.fecha >= from && s.fecha <= to); },
    async listDraftWorkShifts() { calls.drafts += 1; return []; },
    async listSchedulesInRange() { return []; },
    async listSedes() { return SEDES.map((s) => ({ sede_id: s.sedeId, siesa_code: "003", activo: true })); },
  };
  const payrollService = createPayrollService({
    repo: payrollRepo,
    empleadosService: { async list() { calls.directory += 1; return { data: DIRECTORY }; } },
    loansRepo: { async listActiveByWeek() { calls.loans += 1; return []; } },
    getHolidayFn: () => null,
    now: () => new Date("2027-03-01T12:00:00Z"),
  });
  const repo = {
    async listForReport(args) { calls.listForReport.push(args); return requests.filter((r) => r.weekStart >= args.from && r.weekStart <= args.to && (!args.sedeIds || args.sedeIds.includes(r.sedeId))); },
    async listSedes() { return SEDES; },
  };
  const accessRepo = { async findByUserId(id) { return id === KEVIN.id ? { role: "admin", sede_ids: null } : null; } };
  const service = createOvertimeService({ repo, accessRepo, payrollService, approvers: [ANNY.email], logger: null });
  return { service, payrollService, calls };
}

const req = (sedeId, weekStart, hours, status, teamKey = "CAJEROS") => ({ id: `${sedeId}${weekStart}${status}`, sedeId, weekStart, teamKey, hours, status });

// ---------------------------------------------------------------- auth and range

test("report: only approvers and scheduler admins (403 NOT_AN_APPROVER otherwise)", async () => {
  const { service } = setup();
  const query = { from: W1, to: addDays(W1, 6) };
  await assert.rejects(service.report(OTHER, query), code(403, "NOT_AN_APPROVER"));
  await assert.rejects(service.report(null, query), code(403, "NOT_AN_APPROVER"));
  assert.equal((await service.report(ANNY, query)).groups.length, 0);
  assert.equal((await service.report(KEVIN, query)).from, W1);
});

test("report: from must be a Monday, to a Sunday, whole weeks, at most 26", async () => {
  const { service } = setup();
  const bad = [
    [addDays(W1, 1), addDays(W1, 6)], // Tuesday start
    [W1, addDays(W1, 5)], // Saturday end
    [addDays(W1, 6), W1], // reversed
    [W1, addDays(W1, 27 * 7 - 1)], // 27 weeks
    ["2026-13-01", W1],
  ];
  for (const [from, to] of bad) await assert.rejects(service.report(ANNY, { from, to }), code(400, "OVERTIME_REPORT_PERIOD_INVALID"), `${from}..${to}`);
  await assert.rejects(service.report(ANNY, { from: W1, to: addDays(W1, 6), teamKey: "CARGO:OTRO" }), code(400, "OVERTIME_TEAM_INVALID"));
  assert.doesNotThrow(() => assertReportRange(W1, addDays(W1, 26 * 7 - 1)));
});

test("report: the message of an invalid range is Spanish and tells what to fix", () => {
  assert.throws(() => assertReportRange(addDays(W1, 1), addDays(W1, 6)), /lunes/);
  assert.throws(() => assertReportRange(W1, addDays(W1, 5)), /domingo/);
  assert.throws(() => assertReportRange(W1, addDays(W1, 27 * 7 - 1)), /26 semanas/);
});

test("chunkWeeks: windows of at most 8 whole weeks that cover the range exactly", () => {
  assert.deepEqual(chunkWeeks(W1, addDays(W1, 6)), [{ from: W1, to: addDays(W1, 6) }]);
  assert.deepEqual(chunkWeeks(W1, addDays(W1, 8 * 7 - 1)), [{ from: W1, to: addDays(W1, 55) }]);
  assert.deepEqual(chunkWeeks(W1, addDays(W1, 10 * 7 - 1)), [{ from: W1, to: addDays(W1, 55) }, { from: addDays(W1, 56), to: addDays(W1, 69) }]);
  assert.equal(chunkWeeks(W1, addDays(W1, 26 * 7 - 1)).length, 4);
});

test("splitHours: proportional in cents, adds up exactly, deterministic", () => {
  assert.deepEqual(splitHours(6, [120, 240]), [2, 4]);
  const parts = splitHours(0.01 * 7, [1, 1, 1]);
  assert.equal(Math.round(parts.reduce((a, b) => a + b, 0) * 100), 7);
  assert.deepEqual(splitHours(5, [0, 0]), [0, 0]);
  assert.deepEqual(splitHours(0, [3, 4]), [0, 0]);
});

// ---------------------------------------------------------------- numbers come from the payroll engine

test("report: scheduled overtime equals the payroll report's extras for the same fixture, person by person", async () => {
  const shifts = [
    ...weekOf("1001", "copacabana", W1), // 6 h
    ...weekOf("1002", "copacabana", W1, { sunday: "10:00" }), // 8 h
    ...weekOf("1004", "bello", W1, { saturdayEnd: "12:00" }), // 2 h
  ];
  const { service, payrollService } = setup({ shifts });
  const to = addDays(W1, 6);
  const payroll = await payrollService.report({ role: "admin", sedeIds: null }, { from: W1, to });
  const report = await service.report(ANNY, { from: W1, to });

  const payrollByCedula = Object.fromEntries(payroll.rows.filter((r) => r.totals.extras > 0).map((r) => [r.cedula, r.totals.extras]));
  const reportByCedula = {};
  for (const g of report.groups) for (const p of g.people) reportByCedula[p.cedula] = (reportByCedula[p.cedula] ?? 0) + p.extras;
  assert.deepEqual(reportByCedula, payrollByCedula);
  assert.equal(report.totals.scheduledExtras, payroll.totals.extras);
  assert.equal(report.totals.scheduledExtras, 16);
});

test("report: a person split across sedes has the payroll week's extras split by the shifts that produced them", async () => {
  // Mon-Fri 8 h + Sat 4 h in copacabana = 44 h (2 h are already extra), then Sunday 4 h in bello (all extra): 6 h in total.
  const shifts = [
    ...[0, 1, 2, 3, 4].map((d) => sh("1002", "copacabana", addDays(W1, d), "08:00", "16:00")),
    sh("1002", "copacabana", addDays(W1, 5), "08:00", "12:00"),
    sh("1002", "bello", addDays(W1, 6), "08:00", "12:00"),
  ];
  const { service, payrollService } = setup({ shifts });
  const to = addDays(W1, 6);
  const payroll = await payrollService.report({ role: "admin", sedeIds: null }, { from: W1, to });
  assert.equal(payroll.rows.find((r) => r.cedula === "1002").totals.extras, 6);
  const report = await service.report(ANNY, { from: W1, to });
  assert.deepEqual(Object.fromEntries(report.groups.map((g) => [g.sedeId, g.scheduledExtras])), { copacabana: 2, bello: 4 });
  assert.equal(report.totals.scheduledExtras, 6);
  const bello = report.groups.find((g) => g.sedeId === "bello");
  assert.deepEqual(bello.people, [{ cedula: "1002", nombre: "Beto Cajero", cargo: "Cajero", extras: 4, workedHours: 4 }]);
});

// ---------------------------------------------------------------- teams

test("report: overtime belongs to the team of the schedule that holds the shift; either spelling of meat is one team", async () => {
  const shifts = [
    ...weekOf("1001", "copacabana", W1), // cashiers, 6 h
    ...weekOf("1003", "copacabana", addDays(W1, 7), { team: "CARGO:AUXILIAR DE CÁRNICOS", saturdayEnd: "12:00" }), // 44 h -> 2 h extra
    ...weekOf("1004", "bello", W1, { team: "CARGO:SURTIDOR", saturdayEnd: "12:00" }), // a team without overtime control, 2 h
  ];
  const { service } = setup({ shifts });
  const to = addDays(W1, 13);
  const all = await service.report(ANNY, { from: W1, to });
  const rows = all.groups.map((g) => [g.weekStart, g.sedeId, g.teamKey, g.scheduledExtras, g.baseHours]);
  assert.deepEqual(rows, [
    [addDays(W1, 7), "copacabana", "CARGO:AUXILIAR DE CÁRNICOS", 2, 2], // the 2 h are the person's own allowance, so baseHours = 2
    [W1, "bello", null, 2, null],
    [W1, "copacabana", "CAJEROS", 6, 10],
  ]);
  const meat = await service.report(ANNY, { from: W1, to, teamKey: "CARGO:AUXILIAR DE CÁRNICOS" });
  assert.deepEqual(meat.groups.map((g) => g.teamKey), ["CARGO:AUXILIAR DE CÁRNICOS"]);
  assert.equal(meat.totals.scheduledExtras, 2);
  const cashiers = await service.report(ANNY, { from: W1, to, teamKey: "CAJEROS" });
  assert.deepEqual(cashiers.groups.map((g) => g.scheduledExtras), [6]);
});

test("report: the meat base is each person's own allowance (up to 2 h), not a team pool; overtime above it is over-scheduled", async () => {
  const shifts = [
    ...weekOf("1003", "copacabana", W1, { team: MEAT, saturdayEnd: "13:00" }), // 45 h -> 3 h extra, 2 h allowance
    ...weekOf("1005", "copacabana", W1, { team: MEAT }), // 48 h -> 6 h extra, 2 h allowance
    ...weekOf("1006", "copacabana", W1, { team: MEAT, saturdayEnd: "11:00" }), // 43 h -> 1 h extra, 1 h allowance
  ];
  const { service } = setup({ shifts });
  const report = await service.report(ANNY, { from: W1, to: addDays(W1, 6) });
  const [meat] = report.groups;
  assert.deepEqual([meat.scheduledExtras, meat.baseHours, meat.approvedHours, meat.overApprovedHours], [10, 5, 0, 5]);
  const withApproval = setup({ shifts, requests: [req("copacabana", W1, 5, "APROBADA", MEAT)] });
  const [covered] = (await withApproval.service.report(ANNY, { from: W1, to: addDays(W1, 6) })).groups;
  assert.deepEqual([covered.baseHours, covered.approvedHours, covered.overApprovedHours], [5, 5, 0]);
});

// ---------------------------------------------------------------- requests, base and over-scheduling

test("report: approved, pending and rejected hours add up per sede-week-team; over = scheduled - (base + approved)", async () => {
  const shifts = [
    ...weekOf("1001", "copacabana", W1), // 6 h
    ...weekOf("1002", "copacabana", W1, { sunday: "10:00" }), // 8 h -> 14 h scheduled by the cashiers
    ...weekOf("1003", "copacabana", W1, { team: MEAT, saturdayEnd: "12:00" }), // 44 h -> 2 h scheduled by meat, all inside the 2 h personal allowance
  ];
  const requests = [
    req("copacabana", W1, 2, "APROBADA"),
    req("copacabana", W1, 3, "PENDIENTE"),
    req("copacabana", W1, 1, "RECHAZADA"),
    req("copacabana", W1, 2, "APROBADA", "CARGO:AUXILIAR DE CÁRNICOS"),
    req("bello", addDays(W1, 7), 5, "APROBADA"), // approved but nothing scheduled that week
  ];
  const { service } = setup({ shifts, requests });
  const report = await service.report(ANNY, { from: W1, to: addDays(W1, 13) });
  const cashiers = report.groups.find((g) => g.sedeId === "copacabana" && g.teamKey === "CAJEROS");
  assert.deepEqual(
    [cashiers.scheduledExtras, cashiers.baseHours, cashiers.approvedHours, cashiers.pendingHours, cashiers.rejectedHours, cashiers.overApprovedHours],
    [14, 10, 2, 3, 1, 2],
  );
  const meat = report.groups.find((g) => g.teamKey === "CARGO:AUXILIAR DE CÁRNICOS");
  assert.deepEqual([meat.scheduledExtras, meat.baseHours, meat.approvedHours, meat.overApprovedHours], [2, 2, 2, 0]);
  const onlyRequest = report.groups.find((g) => g.sedeId === "bello");
  assert.deepEqual([onlyRequest.scheduledExtras, onlyRequest.approvedHours, onlyRequest.overApprovedHours, onlyRequest.people], [0, 5, 0, []]);
  assert.deepEqual(report.totals, { scheduledExtras: 16, baseHours: 12, approvedHours: 9, requestedHours: 13, overApprovedHours: 2 });
  // Newest week first, then sede name.
  assert.deepEqual(report.groups.map((g) => [g.weekStart, g.sedeNombre]), [[addDays(W1, 7), "Bello"], [W1, "Principal Copacabana"], [W1, "Principal Copacabana"]]);
  // People: most overtime first.
  assert.deepEqual(cashiers.people.map((p) => [p.cedula, p.extras]), [["1002", 8], ["1001", 6]]);
});

test("report: the sede filter narrows both the scheduled overtime and the requests", async () => {
  const shifts = [...weekOf("1001", "copacabana", W1), ...weekOf("1004", "bello", W1, { saturdayEnd: "12:00" })];
  const requests = [req("copacabana", W1, 2, "APROBADA"), req("bello", W1, 1, "PENDIENTE")];
  const { service, calls } = setup({ shifts, requests });
  const to = addDays(W1, 6);
  const bello = await service.report(ANNY, { from: W1, to, sedeIds: ["bello"] });
  assert.deepEqual(bello.groups.map((g) => [g.sedeId, g.scheduledExtras, g.approvedHours, g.pendingHours]), [["bello", 2, 0, 1]]);
  assert.deepEqual(bello.sedes, [{ id: "bello", nombre: "Bello" }]);
  assert.deepEqual(calls.listForReport.at(-1).sedeIds, ["bello"]);
  const both = await service.report(ANNY, { from: W1, to, sedeIds: ["bello", "copacabana"] });
  assert.equal(both.groups.length, 2);
  assert.deepEqual(both.sedes.map((s) => s.id), ["bello", "copacabana"]);
  const everyone = await service.report(ANNY, { from: W1, to });
  assert.equal(everyone.groups.length, 2);
  assert.equal(calls.listForReport.at(-1).sedeIds, null);
});

// ---------------------------------------------------------------- chunking

test("report: a range over 8 weeks is asked to the payroll engine in windows and merges to the same numbers", async () => {
  const shifts = [...weekOf("1001", "copacabana", W1), ...weekOf("1001", "copacabana", W10, { sunday: "10:00" })];
  const { service, payrollService, calls } = setup({ shifts });
  const to = addDays(W1, 10 * 7 - 1);
  const report = await service.report(ANNY, { from: W1, to });
  assert.deepEqual(calls.shifts.map((c) => c.to), [addDays(W1, 55), to], "two windows (8 + 2 weeks)");
  assert.equal(calls.shifts[0].from, addDays(W1, -1), "the day before the window covers midnight spill");
  assert.deepEqual(report.groups.map((g) => [g.weekStart, g.scheduledExtras]), [[W10, 8], [W1, 6]]);
  // The same weeks asked as ONE window of 8 weeks plus one of 2 by the payroll report agree person by person.
  const asked = [];
  for (const w of chunkWeeks(W1, to)) asked.push(await payrollService.report({ role: "admin", sedeIds: null }, w));
  const payrollTotal = asked.reduce((acc, r) => acc + r.totals.extras, 0);
  assert.equal(report.totals.scheduledExtras, payrollTotal);
});

test("report: a week that opens the second window has the same overtime as when asked alone", async () => {
  // Week 8 ends the first window; week 9 starts the second. Overtime of week 9 must not depend on the window it falls in.
  const W9 = addDays(W1, 56);
  const shifts = weekOf("1001", "copacabana", W9);
  const { service } = setup({ shifts });
  const report = await service.report(ANNY, { from: W1, to: addDays(W1, 9 * 7 - 1) });
  assert.deepEqual(report.groups.map((g) => [g.weekStart, g.scheduledExtras]), [[W9, 6]]);
  const single = await service.report(ANNY, { from: W9, to: addDays(W9, 6) });
  assert.deepEqual(single.groups.map((g) => g.scheduledExtras), [6]);
});

test("report: without the payroll port it answers 503 instead of inventing numbers", async () => {
  const service = createOvertimeService({ repo: { async listForReport() { return []; }, async listSedes() { return []; } }, approvers: [ANNY.email], logger: null });
  await assert.rejects(service.report(ANNY, { from: W1, to: addDays(W1, 6) }), code(503, "OVERTIME_REPORT_UNAVAILABLE"));
});

test("report: the directory is read once for all windows, windows keep their order, and nothing that only feeds warnings is loaded", async () => {
  const shifts = [...weekOf("1001", "copacabana", W1), ...weekOf("1001", "copacabana", addDays(W1, 56)), ...weekOf("1001", "copacabana", addDays(W1, 112)), ...weekOf("1001", "copacabana", addDays(W1, 168))];
  const { service, calls } = setup({ shifts });
  const report = await service.report(ANNY, { from: W1, to: addDays(W1, 26 * 7 - 1) });
  assert.equal(calls.directory, 1);
  assert.equal(calls.shifts.length, 4);
  assert.equal(calls.drafts + calls.loans, 0, "draft shifts and loans cannot change a person's weekly extras");
  assert.deepEqual(report.groups.map((g) => g.weekStart), [addDays(W1, 168), addDays(W1, 112), addDays(W1, 56), W1]);
});

test("report: windows run at most two at a time", async () => {
  let running = 0;
  let peak = 0;
  const payrollService = {
    async scheduledExtras() { running += 1; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running -= 1; return { items: [] }; },
  };
  const service = createOvertimeService({ repo: { async listForReport() { return []; }, async listSedes() { return []; } }, payrollService, approvers: [ANNY.email], logger: null });
  await service.report(ANNY, { from: W1, to: addDays(W1, 26 * 7 - 1) });
  assert.equal(peak, 2);
});

test("totals.baseHours only counts the base of groups with scheduled overtime", async () => {
  const { service } = setup({ shifts: weekOf("1001", "copacabana", W1), requests: [req("bello", W1, 2, "PENDIENTE")] });
  const report = await service.report(ANNY, { from: W1, to: addDays(W1, 6) });
  assert.equal(report.groups.length, 2);
  assert.equal(report.totals.baseHours, 10);
});

test("attributeWeekExtras: extras with no attributed minutes go to the last shift's sede-team, with a cedula-free warning", async () => {
  const { attributeWeekExtras } = await import("../../src/modules/horarios/domain/extrasAttribution.js");
  const week = { weekStart: W1, weekEnd: addDays(W1, 6), extras: 3 };
  const shifts = [sh("999", "bello", addDays(W1, 1), "08:00", "16:00"), sh("999", "copacabana", addDays(W1, 4), "08:00", "16:00", MEAT)];
  const none = () => ({ worked: 480, extraDay: 0, extraNight: 0 });
  const warnings = [];
  const out = attributeWeekExtras({ week, shifts, attribution: [none(), none()], onFallback: (m) => warnings.push(m) });
  assert.deepEqual(out, [{ sedeId: "copacabana", teamKey: MEAT, extras: 3, workedHours: 8 }]);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /999/);
  assert.match(warnings[0], new RegExp(W1));
  assert.deepEqual(attributeWeekExtras({ week, shifts: [], attribution: [] }), []);
  // The normal path does not warn and splits by extra minutes.
  const normal = attributeWeekExtras({ week: { ...week, extras: 6 }, shifts, attribution: [{ worked: 480, extraDay: 120, extraNight: 0 }, { worked: 480, extraDay: 240, extraNight: 0 }], onFallback: (m) => warnings.push(m) });
  assert.deepEqual(normal.map((g) => [g.sedeId, g.extras]), [["bello", 2], ["copacabana", 4]]);
  assert.equal(warnings.length, 1);
});
