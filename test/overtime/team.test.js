import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.NODE_ENV = "test";

const { createOvertimeService } = await import("../../src/modules/overtime/overtime.service.js");
const { requestBodySchema, weekQuerySchema } = await import("../../src/modules/overtime/overtime.routes.js");
const { createOvertimeRepo } = await import("../../src/modules/overtime/overtime.supabase.js");
const { requestEmail, decisionEmail } = await import("../../src/modules/overtime/overtimeEmail.js");
const { createHorariosService } = await import("../../src/modules/horarios/horarios.service.js");
const { overtimeTeamKey, TEAM_MEAT } = await import("../../src/modules/horarios/domain/teams.js");

const MEAT = "CARGO:AUXILIAR DE CÁRNICOS";
const MEAT_NO_ACCENT = "CARGO:AUXILIAR DE CARNICOS";
const U = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const PLANNER = { id: U("2"), email: "lider@merkahorrosas.com" };
const ANNY = { id: U("5"), email: "analista@merkahorrosas.com" };
const WEEK = "2031-01-06";
const planner = { role: "planner", sedeIds: ["copacabana"] };

// ---------------------------------------------------------------- team keys and schemas

test("overtimeTeamKey: cashiers and both spellings of the meat team; any other team has no budget", () => {
  assert.equal(TEAM_MEAT, MEAT);
  assert.equal(overtimeTeamKey("CAJEROS"), "CAJEROS");
  assert.equal(overtimeTeamKey(MEAT), MEAT);
  assert.equal(overtimeTeamKey(MEAT_NO_ACCENT), MEAT);
  assert.equal(overtimeTeamKey("CARGO:CARNICERO"), null);
  assert.equal(overtimeTeamKey("SIN_CARGO"), null);
  assert.equal(overtimeTeamKey(undefined), null);
});

test("request body: teamKey is optional, canonical for both meat spellings, and rejected for other teams", () => {
  assert.deepEqual(requestBodySchema.parse({ hours: 4, motivo: "m" }), { hours: 4, motivo: "m" });
  assert.equal(requestBodySchema.parse({ hours: 4, motivo: "m", teamKey: MEAT_NO_ACCENT }).teamKey, MEAT);
  assert.equal(requestBodySchema.parse({ hours: 4, motivo: "m", teamKey: "CAJEROS" }).teamKey, "CAJEROS");
  for (const teamKey of ["CARGO:CARNICERO", "SIN_CARGO", "", 5]) {
    assert.equal(requestBodySchema.safeParse({ hours: 4, motivo: "m", teamKey }).success, false, String(teamKey));
  }
  assert.equal(weekQuerySchema.parse({ teamKey: MEAT_NO_ACCENT }).teamKey, MEAT);
  assert.deepEqual(weekQuerySchema.parse({}), {});
});

// ---------------------------------------------------------------- service

function setup(rows = []) {
  const state = { rows: [...rows], mails: [] };
  let n = 0;
  const repo = {
    async findSede(id) { return id === "copacabana" ? { sedeId: id, nombre: "Principal Copacabana" } : null; },
    async findPending(sedeId, weekStart, teamKey) {
      return state.rows.find((r) => r.sedeId === sedeId && r.weekStart === weekStart && (r.teamKey ?? "CAJEROS") === teamKey && r.status === "PENDIENTE") ?? null;
    },
    async create(args) {
      const row = { id: `r${(n += 1)}`, ...args, status: "PENDIENTE", requestedAt: "2031-01-01T15:00:00.000Z", decidedBy: null, decidedAt: null, decisionComment: null };
      state.rows.push(row);
      return row;
    },
    async listByWeek(sedeId, weekStart) { return state.rows.filter((r) => r.sedeId === sedeId && r.weekStart === weekStart); },
    async listByStatus() { return state.rows; },
    async findById(id) { return state.rows.find((r) => r.id === id) ?? null; },
    async decide({ id, status, decidedBy, comment }) {
      const row = state.rows.find((r) => r.id === id && r.status === "PENDIENTE");
      if (!row) return null;
      Object.assign(row, { status, decidedBy, decidedAt: "2031-01-01T16:00:00.000Z", decisionComment: comment });
      return row;
    },
  };
  const profilesRepo = { async findById(id) { return { [PLANNER.id]: { nombre: "Laura", correo: PLANNER.email }, [ANNY.id]: { nombre: "Anny", correo: ANNY.email } }[id] ?? null; } };
  const mailer = { async send(m) { state.mails.push(m); return { sent: true }; } };
  const service = createOvertimeService({ repo, profilesRepo, mailer, approvers: [ANNY.email], logger: null });
  return { service, state };
}

test("request: the team defaults to the cashiers; the meat team is stored canonical; the e-mail names the team", async () => {
  const { service, state } = setup();
  const cashiers = await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 4, motivo: "m" });
  assert.equal(cashiers.request.teamKey, "CAJEROS");
  assert.match(state.mails[0].html, /equipo de cajas/);
  assert.doesNotMatch(state.mails[0].html, /equipo de carnes/);
  const meat = await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 2, motivo: "m", teamKey: MEAT_NO_ACCENT });
  assert.equal(meat.request.teamKey, MEAT);
  assert.match(state.mails[1].html, /equipo de carnes/);
  assert.match(state.mails[1].text, /equipo de carnes/);
});

test("request: one pending request per TEAM and week; an invalid team is 400", async () => {
  const { service } = setup();
  await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 4, motivo: "m" });
  await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 2, motivo: "m", teamKey: MEAT });
  await assert.rejects(service.request(planner, PLANNER, "copacabana", WEEK, { hours: 1, motivo: "m", teamKey: MEAT }), (e) => e.statusCode === 409);
  await assert.rejects(service.request(planner, PLANNER, "copacabana", WEEK, { hours: 1, motivo: "m" }), (e) => e.statusCode === 409);
  await assert.rejects(service.request(planner, PLANNER, "copacabana", WEEK, { hours: 1, motivo: "m", teamKey: "CARGO:CARNICERO" }), (e) => e.statusCode === 400);
});

test("forWeek: items and approved hours are those of ONE team (cashiers by default; legacy rows without a team are cashiers')", async () => {
  const base = { sedeId: "copacabana", weekStart: WEEK, motivo: "m", requestedBy: PLANNER.id, requestedAt: "2031-01-01T15:00:00.000Z" };
  const { service } = setup([
    { ...base, id: "a", hours: 4, status: "APROBADA" }, // no teamKey: legacy cashier row
    { ...base, id: "b", teamKey: "CAJEROS", hours: 2, status: "APROBADA" },
    { ...base, id: "c", teamKey: MEAT, hours: 3, status: "APROBADA" },
    { ...base, id: "d", teamKey: MEAT, hours: 9, status: "RECHAZADA" },
  ]);
  const cashiers = await service.forWeek(planner, "copacabana", WEEK);
  assert.equal(cashiers.approvedHours, 6);
  assert.deepEqual(cashiers.items.map((i) => i.teamKey), ["CAJEROS", "CAJEROS"]);
  const meat = await service.forWeek(planner, "copacabana", WEEK, MEAT);
  assert.equal(meat.approvedHours, 3);
  assert.deepEqual(meat.items.map((i) => i.id).sort(), ["c", "d"]);
});

test("decide and list: the team travels in the DTO and the decision e-mail names it", async () => {
  const { service, state } = setup();
  const { request } = await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 2, motivo: "m", teamKey: MEAT });
  const out = await service.decide(ANNY, request.id, { decision: "APROBADA" });
  assert.equal(out.request.teamKey, MEAT);
  assert.match(state.mails.at(-1).html, /equipo de carnes/);
  assert.equal((await service.listForApprovers({ ...ANNY }))[0].teamKey, MEAT);
});

test("e-mails: cashier copy by default, meat copy for the meat team", () => {
  const args = { requester: "Laura", sedeNombre: "S", weekText: "w", hours: 2, motivo: "m", link: "https://x" };
  assert.match(requestEmail(args).html, /equipo de cajas/);
  assert.match(requestEmail({ ...args, teamKey: MEAT }).html, /equipo de carnes/);
  const d = { approver: "A", approved: true, sedeNombre: "S", weekText: "w", hours: 2, comment: null };
  assert.match(decisionEmail(d).html, /equipo de cajas/);
  assert.match(decisionEmail({ ...d, approved: false, teamKey: MEAT }).html, /equipo de carnes/);
});

// ---------------------------------------------------------------- repo

test("repo: team_key is read, defaults to CAJEROS, and is written and filtered by findPending", async () => {
  const log = [];
  const builder = (result) => new Proxy({}, { get(_t, p) { if (p === "then") return (res, rej) => Promise.resolve(result).then(res, rej); return (...a) => (log.push([p, ...a]), builder(result)); } });
  const row = { id: U("9"), sede_id: "copacabana", week_start: WEEK, hours: "2", motivo: "m", status: "PENDIENTE", requested_by: U("2"), requested_at: "2031-01-01T15:00:00+00:00" };
  const repo = createOvertimeRepo({ from: () => builder({ data: { ...row, team_key: MEAT }, error: null }) });
  const created = await repo.create({ sedeId: "copacabana", weekStart: WEEK, teamKey: MEAT, hours: 2, motivo: "m", requestedBy: U("2") });
  assert.equal(created.teamKey, MEAT);
  assert.equal(log.find((c) => c[0] === "insert")[1].team_key, MEAT);
  await repo.findPending("copacabana", WEEK, MEAT);
  assert.ok(log.some((c) => c[0] === "eq" && c[1] === "team_key" && c[2] === MEAT));
  assert.equal(await createOvertimeRepo({ from: () => builder({ data: row, error: null }) }).findById("x").then((r) => r.teamKey), "CAJEROS");
});

// ---------------------------------------------------------------- horarios budget per team

const SCHED = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ADMIN = "11111111-1111-4111-8111-111111111111";
const DAYS = ["06", "07", "08", "09", "10", "11"].map((d) => `2031-01-${d}`);
const rowsWithOvertime = (cedula, overtimeHours) => [
  ...DAYS.map((fecha, i) => ({ cedula, fecha, tipo: "TRABAJO", startTime: "06:00", endTime: i === 0 ? `${String(13 + overtimeHours).padStart(2, "0")}:00` : "13:00", breakMinutes: 0, lunchStart: null })),
  { cedula, fecha: "2031-01-12", tipo: "DESCANSO", startTime: null, endTime: null, lunchStart: null },
];
const dbRow = (r) => ({
  id: `row-${r.cedula}-${r.fecha}`, schedule_id: SCHED, sede_id: "copacabana", siesa_code: "001", cedula: r.cedula, fecha: r.fecha, tipo: r.tipo,
  start_time: r.startTime ? `${r.startTime}:00` : null, end_time: r.endTime ? `${r.endTime}:00` : null, break_minutes: 0, lunch_start: null, cargo: null, observacion: null,
});

function horarios({ teamKey, state = "BORRADOR", requests = [] }) {
  const calls = [];
  const rows = [...rowsWithOvertime("11111111", 8), ...rowsWithOvertime("22222222", 4)].map(dbRow); // 12 h of overtime
  const schedule = { id: SCHED, sede_id: "copacabana", week_start: "2031-01-06", team_key: teamKey, state, version: 1, created_by: ADMIN, created_at: "t0", updated_by: ADMIN, updated_at: "t1" };
  const repo = {
    async findSede(id) { return { sede_id: id }; },
    async findSchedule(s, w, t) { return t === teamKey ? schedule : null; },
    async findPaidCutOverlapping() { return null; },
    async listShifts() { return rows; },
    async listShiftsByCedulas() { return []; },
    async saveWeek(a) { calls.push("saveWeek"); },
    async publishWeek(a) { calls.push("publishWeek"); return { noop: false }; },
  };
  const overtimeRepo = { async listByWeek() { return requests; } };
  return { calls, service: createHorariosService({ repo, profilesRepo: { async findById() { return null; } }, overtimeRepo, logger: { warn() {}, error() {} } }) };
}
const planAccess = { role: "planner", sedeIds: ["copacabana"] };
const notApproved = (e) => e.statusCode === 422 && e.code === "OVERTIME_NOT_APPROVED";
const apr = (hours, teamKey) => ({ hours, status: "APROBADA", ...(teamKey ? { teamKey } : {}) });

test("publish: the meat team is held to 10 h + ITS OWN approved hours, not the cashiers'", async () => {
  const blocked = horarios({ teamKey: MEAT, requests: [apr(2, "CAJEROS"), apr(5)] }); // cashier hours never count for meat
  await assert.rejects(blocked.service.publish(planAccess, { id: ADMIN }, "copacabana", "2031-01-06", { expectedVersion: 1 }, MEAT), (e) => {
    assert.ok(notApproved(e));
    assert.match(e.message, /equipo de carnes/);
    assert.equal(e.details.approvedHours, 0);
    return true;
  });
  assert.deepEqual(blocked.calls, []);

  const ok = horarios({ teamKey: MEAT, requests: [apr(1, "CAJEROS"), apr(2, MEAT)] }); // 10 + 2 = 12 h
  await ok.service.publish(planAccess, { id: ADMIN }, "copacabana", "2031-01-06", { expectedVersion: 1 }, MEAT);
  assert.deepEqual(ok.calls, ["publishWeek"]);
});

test("publish: the cashier budget ignores the meat team's approvals; a pending meat request is not 'pending' for cashiers", async () => {
  const cashiers = horarios({ teamKey: "CAJEROS", requests: [apr(2, MEAT), { hours: 1, status: "PENDIENTE", teamKey: MEAT }] });
  await assert.rejects(cashiers.service.publish(planAccess, { id: ADMIN }, "copacabana", "2031-01-06", { expectedVersion: 1 }), (e) => {
    assert.ok(notApproved(e));
    assert.equal(e.details.approvedHours, 0);
    assert.equal(e.details.pending, false);
    return true;
  });
});

test("publish: both spellings of the meat team are the same team; other manual teams stay without a budget", async () => {
  const legacy = horarios({ teamKey: MEAT_NO_ACCENT, requests: [] });
  await assert.rejects(legacy.service.publish(planAccess, { id: ADMIN }, "copacabana", "2031-01-06", { expectedVersion: 1 }, MEAT_NO_ACCENT), notApproved);
  const other = horarios({ teamKey: "CARGO:CARNICERO" });
  await other.service.publish(planAccess, { id: ADMIN }, "copacabana", "2031-01-06", { expectedVersion: 1 }, "CARGO:CARNICERO");
  assert.deepEqual(other.calls, ["publishWeek"]);
});

test("save of a published meat week: raising the overtime above its budget is blocked, within the approved budget it is allowed", async () => {
  const shifts = (rows) => rows.map((r) => ({ ...r, cargo: null, observacion: null }));
  const raise = shifts(rowsWithOvertime("22222222", 5)); // stored 4 h -> 5 h: total 13 h
  const body = { expectedVersion: 1, cedulas: ["22222222"], shifts: raise };
  const blocked = horarios({ teamKey: MEAT, state: "PUBLICADO", requests: [apr(2, MEAT)] });
  await assert.rejects(blocked.service.save(planAccess, { id: ADMIN }, "copacabana", "2031-01-06", body, MEAT), notApproved);
  assert.deepEqual(blocked.calls, []);
  const ok = horarios({ teamKey: MEAT, state: "PUBLICADO", requests: [apr(3, MEAT)] });
  await ok.service.save(planAccess, { id: ADMIN }, "copacabana", "2031-01-06", body, MEAT);
  assert.deepEqual(ok.calls, ["saveWeek"]);
});

// ---------------------------------------------------------------- migration 018 (static)

const read = (rel) => readFileSync(new URL(`../../db/${rel}`, import.meta.url), "utf8");
const flat = (s) => s.toLowerCase().replace(/--[^\n]*/g, "").replace(/\s+/g, " ");

test("migration 018: team_key defaults to CAJEROS, the pending index is per team, the old index is dropped after the new one exists", () => {
  const up = flat(read("migrations/018_overtime_requests_team.sql"));
  assert.ok(up.includes("add column if not exists team_key text not null default 'cajeros'"));
  assert.ok(up.includes("create unique index if not exists overtime_requests_pending_team_idx on overtime_requests (sede_id, week_start, team_key) where status = 'pendiente'"));
  assert.ok(up.includes("create index if not exists overtime_requests_team_week_idx on overtime_requests (sede_id, week_start, team_key)"));
  assert.ok(up.indexOf("create unique index") < up.indexOf("drop index if exists overtime_requests_pending_idx"));
  assert.match(read("migrations/018_overtime_requests_team.sql"), /BEFORE deploying the backend/);
});

test("rollback 018 keeps a backup, never overwrites one, and restores the per-sede-week index; the verify script rolls back", () => {
  const down = flat(read("migrations/rollback/018_overtime_requests_team.down.sql"));
  assert.ok(down.includes("overtime_requests_backup_018"));
  assert.ok(down.includes("raise exception"));
  assert.ok(down.indexOf("create table overtime_requests_backup_018") < down.indexOf("drop column team_key"));
  assert.ok(down.includes("create unique index if not exists overtime_requests_pending_idx on overtime_requests (sede_id, week_start)"));
  const verify = flat(read("verification/018_overtime_requests_team_verify.sql"));
  assert.ok(verify.trim().startsWith("begin;") && verify.trim().endsWith("rollback;") && verify.includes("all checks passed"));
});
