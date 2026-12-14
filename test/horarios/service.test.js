import test from "node:test";
import assert from "node:assert/strict";

const { createHorariosService } = await import("../../src/modules/horarios/horarios.service.js");
const { createHttpError } = await import("../../src/shared/http/HttpError.js");

const U = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const ADMIN = U("1"), PLANNER = U("2"), VIEWER = U("3");
const SCHED = U("a");
const W = "2031-01-06";
const DAYS = ["06", "07", "08", "09", "10", "11", "12"].map((d) => `2031-01-${d}`);
const NAMES = { [ADMIN]: "Ana Admin", [PLANNER]: "Paula Planner", [VIEWER]: "Vera Viewer" };

const access = {
  admin: { role: "admin", sedeIds: null },
  planner: { role: "planner", sedeIds: ["copacabana"] },
  plannerOther: { role: "planner", sedeIds: ["las-vegas"] },
  viewer: { role: "viewer", sedeIds: ["copacabana"] },
};
const user = (id) => ({ id });

const work = (cedula, fecha, startTime = "08:00", endTime = "12:00", extra = {}) =>
  ({ cedula, fecha, tipo: "TRABAJO", startTime, endTime, breakMinutes: 0, lunchStart: null, cargo: null, observacion: null, ...extra });
const rest = (cedula, fecha, tipo = "DESCANSO") =>
  ({ cedula, fecha, tipo, startTime: null, endTime: null, lunchStart: null, cargo: null, observacion: null });

const dbRow = (r, sede = "copacabana", schedule = SCHED) => ({
  id: `row-${r.cedula}-${r.fecha}`, schedule_id: schedule, sede_id: sede, siesa_code: "001", cedula: r.cedula, fecha: r.fecha,
  tipo: r.tipo, start_time: r.startTime ? `${r.startTime}:00` : null, end_time: r.endTime ? `${r.endTime}:00` : null,
  break_minutes: r.breakMinutes ?? 0, lunch_start: r.lunchStart ? `${r.lunchStart}:00` : null, cargo: r.cargo ?? null,
  observacion: r.observacion ?? null, updated_by: ADMIN, updated_at: "t1",
});

function fakes({ schedule = null, rows = [], neighbors = [], siblings = [], sedes = ["copacabana", "las-vegas"], paidCut = null, snapshotsRepo, logger } = {}) {
  const state = { schedule, rows: [...rows] };
  const calls = [];
  const repo = {
    calls,
    state,
    async findSede(id) { calls.push(["findSede", id]); return sedes.includes(id) ? { sede_id: id, siesa_code: "001" } : null; },
    // One stored schedule at most; it answers only for its own team (CAJEROS unless the fixture says otherwise).
    async findSchedule(sedeId, weekStart, teamKey) {
      calls.push(["findSchedule", teamKey]);
      return state.schedule && (state.schedule.team_key ?? "CAJEROS") === teamKey ? state.schedule : null;
    },
    async listTeamSchedules() { calls.push(["listTeamSchedules"]); return state.schedule ? [state.schedule, ...siblings] : [...siblings]; },
    async countPeople(ids) { calls.push(["countPeople", ids]); return Object.fromEntries(ids.map((id) => [id, 2])); },
    async findPaidCutOverlapping(from, to) { calls.push(["findPaidCutOverlapping", from, to]); return paidCut; },
    async listShifts() { calls.push(["listShifts"]); return state.rows; },
    async listShiftsByCedulas(args) {
      calls.push(["listShiftsByCedulas", args]);
      return neighbors.filter((n) => args.cedulas.includes(n.cedula));
    },
    async saveWeek(args) {
      calls.push(["saveWeek", args]);
      if (args.expectedVersion !== (state.schedule?.version ?? 0)) {
        const e = createHttpError(409, "stale", "VERSION_CONFLICT");
        e.details = { currentVersion: state.schedule?.version ?? 0 };
        throw e;
      }
      state.schedule = {
        id: SCHED, sede_id: args.sedeId, week_start: args.weekStart, team_key: args.teamKey, state: state.schedule?.state ?? "BORRADOR",
        version: (state.schedule?.version ?? 0) + 1, published_by: state.schedule?.published_by ?? null,
        published_at: state.schedule?.published_at ?? null, created_by: args.actor, created_at: "t0", updated_by: args.actor, updated_at: "t2",
      };
      state.rows = [...state.rows.filter((r) => !args.cedulas.includes(r.cedula)), ...args.shifts.map((s) => dbRow(s))];
      return { id: SCHED, version: state.schedule.version };
    },
    async saveSuggestion(scheduleId, snapshot) {
      calls.push(["saveSuggestion", scheduleId, snapshot]);
      if (state.suggestionError) throw state.suggestionError;
      state.suggestion = snapshot;
      return true;
    },
    async publishWeek(args) {
      calls.push(["publishWeek", args]);
      state.schedule = { ...state.schedule, state: "PUBLICADO", version: state.schedule.version + 1, published_by: args.actor, published_at: "t3", updated_by: args.actor };
      return { id: SCHED, noop: false };
    },
    async listHistory(args) {
      calls.push(["listHistory", args]);
      return [{ id: 2, shift_id: "s1", cedula: "11111111", fecha: W, action: "EDITAR", schedule_version: 2, actor: PLANNER, at: "t2", before: {}, after: {} }];
    },
  };
  const profilesRepo = { async findById(id) { return NAMES[id] ? { user_id: id, nombre: NAMES[id], correo: "x@x.co" } : null; } };
  return { repo, profilesRepo, service: createHorariosService({ repo, profilesRepo, snapshotsRepo, logger }) };
}
const stored = (over = {}) => ({
  id: SCHED, sede_id: "copacabana", week_start: W, state: "BORRADOR", version: 1, published_by: null, published_at: null,
  created_by: ADMIN, created_at: "t0", updated_by: PLANNER, updated_at: "t1", ...over,
});
const code = (status, c) => (e) => e.statusCode === status && e.code === c && e.expose === true;
const called = (repo, name) => repo.calls.filter((c) => c[0] === name);

// ------------------------------------------------------------------ get

test("get on a week that was never saved answers version 0, BORRADOR and no shifts", async () => {
  const { service } = fakes();
  const out = await service.get(access.planner, "copacabana", W);
  assert.deepEqual(out, {
    schedule: { sedeId: "copacabana", weekStart: W, teamKey: "CAJEROS", state: "BORRADOR", version: 0, updatedBy: null, updatedByName: null, updatedAt: null, publishedBy: null, publishedByName: null, publishedAt: null },
    shifts: [],
    teams: [],
    permissions: { canEdit: true, canPublish: true },
  });
});

test("get returns normalized shifts, names and the siesa snapshot", async () => {
  const { service } = fakes({ schedule: stored({ state: "PUBLICADO", published_by: ADMIN, published_at: "t9" }), rows: [dbRow(work("11111111", W, "08:00", "24:00", { breakMinutes: 60, lunchStart: "12:00" }))] });
  const out = await service.get(access.admin, "copacabana", W);
  assert.equal(out.schedule.updatedByName, "Paula Planner");
  assert.equal(out.schedule.publishedByName, "Ana Admin");
  assert.deepEqual(out.shifts[0], {
    id: `row-11111111-${W}`, siesaCode: "001", cedula: "11111111", fecha: W, tipo: "TRABAJO", startTime: "08:00", endTime: "24:00",
    breakMinutes: 60, lunchStart: "12:00", cargo: null, observacion: null,
  });
});

test("permissions follow the role and the sede scope", async () => {
  const perms = async (a) => (await fakes().service.get(a, "copacabana", W)).permissions;
  assert.deepEqual(await perms(access.admin), { canEdit: true, canPublish: true });
  assert.deepEqual(await perms(access.planner), { canEdit: true, canPublish: true });
  assert.deepEqual(await perms(access.viewer), { canEdit: false, canPublish: false });
});

test("every operation answers 404 SEDE_NOT_FOUND for an unknown sede", async () => {
  const { service, repo } = fakes();
  const body = { expectedVersion: 0, cedulas: ["11111111"], shifts: [] };
  await assert.rejects(service.get(access.admin, "nope", W), code(404, "SEDE_NOT_FOUND"));
  await assert.rejects(service.save(access.admin, user(ADMIN), "nope", W, body), code(404, "SEDE_NOT_FOUND"));
  await assert.rejects(service.publish(access.admin, user(ADMIN), "nope", W, { expectedVersion: 1 }), code(404, "SEDE_NOT_FOUND"));
  await assert.rejects(service.history(access.admin, "nope", W, 50), code(404, "SEDE_NOT_FOUND"));
  assert.equal(called(repo, "saveWeek").length + called(repo, "publishWeek").length, 0);
});

// ------------------------------------------------------------------ save

test("viewers and planners of another sede cannot save or publish", async () => {
  const body = { expectedVersion: 0, cedulas: ["11111111"], shifts: [] };
  for (const [a, c] of [[access.viewer, "FORBIDDEN_ROLE"], [access.plannerOther, "FORBIDDEN_SEDE"]]) {
    const { service, repo } = fakes({ schedule: stored() });
    await assert.rejects(service.save(a, user(VIEWER), "copacabana", W, body), code(403, c));
    await assert.rejects(service.publish(a, user(VIEWER), "copacabana", W, { expectedVersion: 1 }), code(403, c));
    assert.equal(called(repo, "saveWeek").length + called(repo, "publishWeek").length, 0);
  }
});

test("save normalizes the payload (default break), sends the actor and returns schedule, shifts and warnings", async () => {
  const { service, repo } = fakes();
  const out = await service.save(access.planner, user(PLANNER), "copacabana", W, {
    expectedVersion: 0, cedulas: ["11111111"], shifts: [{ ...work("11111111", W, "08:00", "17:00"), breakMinutes: undefined }],
  });
  const [, args] = called(repo, "saveWeek")[0];
  assert.equal(args.shifts[0].breakMinutes, 60);
  assert.equal(args.actor, PLANNER);
  assert.deepEqual([args.sedeId, args.weekStart, args.expectedVersion, args.cedulas], ["copacabana", W, 0, ["11111111"]]);
  assert.equal(out.schedule.version, 1);
  assert.equal(out.schedule.updatedByName, "Paula Planner");
  assert.equal(out.shifts.length, 1);
  assert.ok(Array.isArray(out.warnings));
});

const PAID = { id: 12, from: "2031-01-06", to: "2031-01-19" };
const saveBody = { expectedVersion: 2, cedulas: ["11111111"], shifts: [work("11111111", W, "08:00", "17:00")] };

test("save on a PUBLICADO week inside a PAGADO payroll cut is 409 PAYROLL_CUT_PAID and nothing is written", async () => {
  const { service, repo } = fakes({ schedule: stored({ state: "PUBLICADO", version: 2 }), paidCut: PAID });
  await assert.rejects(service.save(access.planner, user(PLANNER), "copacabana", W, saveBody), (e) =>
    code(409, "PAYROLL_CUT_PAID")(e) &&
    e.message === "No puedes editar: esta semana ya está en un corte de nómina pagado." &&
    e.details.cut.id === 12);
  assert.deepEqual(called(repo, "findPaidCutOverlapping")[0], ["findPaidCutOverlapping", W, "2031-01-12"]);
  assert.equal(called(repo, "saveWeek").length, 0);
});

test("save on a PUBLICADO week without a paid cut still works", async () => {
  const { service, repo } = fakes({ schedule: stored({ state: "PUBLICADO", version: 2 }) });
  await service.save(access.planner, user(PLANNER), "copacabana", W, saveBody);
  assert.equal(called(repo, "saveWeek").length, 1);
});

test("save on a BORRADOR week is allowed even when a paid cut overlaps (drafts are not in payroll)", async () => {
  const { service, repo } = fakes({ schedule: stored({ state: "BORRADOR", version: 2 }), paidCut: PAID });
  await service.save(access.planner, user(PLANNER), "copacabana", W, saveBody);
  assert.equal(called(repo, "saveWeek").length, 1);
  assert.equal(called(repo, "findPaidCutOverlapping").length, 0);
});

test("an invalid payload is a 400 INVALID_SHIFTS and nothing is written", async () => {
  const { service, repo } = fakes();
  await assert.rejects(
    service.save(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 0, cedulas: ["11111111"], shifts: [work("11111111", W, "08:00", "09:00", { breakMinutes: undefined })] }),
    code(400, "INVALID_SHIFTS"),
  );
  assert.equal(called(repo, "saveWeek").length, 0);
});

test("publish blockers become NON-blocking warnings on save, and the save still happens", async () => {
  const { service, repo } = fakes();
  const shifts = DAYS.map((d) => work("11111111", d)); // 7 days, no rest
  const out = await service.save(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 0, cedulas: ["11111111"], shifts });
  assert.equal(called(repo, "saveWeek").length, 1);
  assert.deepEqual(out.warnings.find((w) => w.code === "DESCANSO_SEMANAL_OBLIGATORIO"), { code: "DESCANSO_SEMANAL_OBLIGATORIO", cedula: "11111111", blocking: false });
});

test("neighbor schedules of other sedes count toward the hours check", async () => {
  const neighbors = DAYS.slice(0, 5).map((d) => dbRow(work("11111111", d, "13:00", "21:00"), "las-vegas", U("b")));
  const { service, repo } = fakes({ neighbors });
  const shifts = [...DAYS.slice(0, 5).map((d) => work("11111111", d, "08:00", "12:00")), rest("11111111", DAYS[6])];
  const out = await service.save(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 0, cedulas: ["11111111"], shifts });
  const w = out.warnings.find((x) => x.code === "LIMITE_HORAS_EXTRA_SEMANAL");
  assert.equal(w.workedMinutes, 3600);
  assert.equal(w.blocking, false);
  const [, q] = called(repo, "listShiftsByCedulas")[0];
  assert.deepEqual([q.from, q.to], ["2031-01-05", "2031-01-13"]);
});

test("a stale expectedVersion surfaces the repo's 409 with the current version", async () => {
  const { service } = fakes({ schedule: stored({ version: 3 }) });
  await assert.rejects(
    service.save(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1, cedulas: ["11111111"], shifts: [] }),
    (e) => code(409, "VERSION_CONFLICT")(e) && e.details.currentVersion === 3,
  );
});

test("an existing schedule is excluded from the neighbor query", async () => {
  const { service, repo } = fakes({ schedule: stored() });
  await service.save(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1, cedulas: ["11111111"], shifts: [work("11111111", W)] });
  assert.equal(called(repo, "listShiftsByCedulas")[0][1].excludeScheduleId, SCHED);
});

// ------------------------------------------------------------------ publish

const ready = () => [...DAYS.slice(0, 6).map((d) => work("11111111", d)), rest("11111111", DAYS[6])].map((r) => dbRow(r));

test("publish of a week that was never saved is a 404", async () => {
  const { service } = fakes();
  await assert.rejects(service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1 }), code(404, "SCHEDULE_NOT_FOUND"));
});

test("publish of an already PUBLICADO week is a 200 no-op that never computes blockers", async () => {
  const { service, repo } = fakes({ schedule: stored({ state: "PUBLICADO", version: 5, published_by: ADMIN, published_at: "t9" }), rows: ready() });
  const out = await service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1 }); // stale on purpose
  assert.equal(out.alreadyPublished, true);
  assert.deepEqual(out.warnings, []);
  assert.equal(out.schedule.state, "PUBLICADO");
  for (const name of ["listShifts", "listShiftsByCedulas", "publishWeek", "saveWeek"]) assert.equal(called(repo, name).length, 0, name);
});

test("publish with a stale version is a 409 carrying the current version", async () => {
  const { service, repo } = fakes({ schedule: stored({ version: 4 }), rows: ready() });
  await assert.rejects(
    service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 2 }),
    (e) => code(409, "VERSION_CONFLICT")(e) && e.details.currentVersion === 4,
  );
  assert.equal(called(repo, "publishWeek").length, 0);
});

test("publish with blockers is a 422 PUBLISH_BLOCKED listing every blocker and writes nothing", async () => {
  const rows = [...DAYS.map((d) => work("11111111", d)), ...DAYS.map((d) => work("22222222", d)), ...DAYS.slice(0, 6).map((d) => work("33333333", d)), rest("33333333", DAYS[6])].map((r) => dbRow(r));
  const { service, repo } = fakes({ schedule: stored(), rows });
  await assert.rejects(service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1 }), (e) => {
    assert.ok(code(422, "PUBLISH_BLOCKED")(e));
    assert.deepEqual(e.details.blockers.map((b) => [b.cedula, b.code]), [["11111111", "DESCANSO_SEMANAL_OBLIGATORIO"], ["22222222", "DESCANSO_SEMANAL_OBLIGATORIO"]]);
    return true;
  });
  assert.equal(called(repo, "publishWeek").length, 0);
});

test("hours worked in another sede block the publication", async () => {
  const neighbors = DAYS.slice(0, 6).map((d) => dbRow(work("11111111", d, "13:00", "23:00"), "las-vegas", U("b")));
  const { service } = fakes({ schedule: stored(), rows: ready(), neighbors });
  await assert.rejects(service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1 }), (e) =>
    e.code === "PUBLISH_BLOCKED" && e.details.blockers.some((b) => b.code === "LIMITE_HORAS_EXTRA_SEMANAL"));
});

test("a clean publish calls the RPC with the expected version and returns the new state", async () => {
  const { service, repo } = fakes({ schedule: stored(), rows: ready() });
  const out = await service.publish(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 1 });
  assert.deepEqual(called(repo, "publishWeek")[0][1], { sedeId: "copacabana", weekStart: W, teamKey: "CAJEROS", expectedVersion: 1, actor: PLANNER, segments: null });
  assert.equal(out.alreadyPublished, false);
  assert.equal(out.schedule.state, "PUBLICADO");
  assert.equal(out.schedule.version, 2);
  assert.equal(out.schedule.publishedByName, "Paula Planner");
});

// ------------------------------------------------------------------ teams (migration 015)

const CARNES = "CARGO:CARNICERO";
const SIBLING = { id: U("b"), sede_id: "copacabana", week_start: W, team_key: CARNES, state: "PUBLICADO", version: 4, published_by: ADMIN, published_at: "2031-01-10T15:00:00+00:00" };

test("get answers the requested team and summarizes every team of the sede-week", async () => {
  const { service, repo } = fakes({ schedule: stored({ team_key: CARNES }), siblings: [{ ...SIBLING, team_key: "CAJEROS", state: "BORRADOR", version: 2, published_by: null, published_at: null }] });
  const out = await service.get(access.admin, "copacabana", W, CARNES);
  assert.equal(out.schedule.teamKey, CARNES);
  assert.deepEqual(called(repo, "findSchedule")[0], ["findSchedule", CARNES]);
  assert.deepEqual(out.teams.map((t) => [t.teamKey, t.state, t.version, t.peopleCount]), [["CAJEROS", "BORRADOR", 2, 2], [CARNES, "BORRADOR", 1, 2]]);
});

test("get of a team that has no schedule yet is an empty draft of THAT team, even when another team exists", async () => {
  const { service } = fakes({ schedule: stored() }); // only CAJEROS exists
  const out = await service.get(access.admin, "copacabana", W, CARNES);
  assert.deepEqual([out.schedule.teamKey, out.schedule.version, out.shifts], [CARNES, 0, []]);
  assert.deepEqual(out.teams.map((t) => t.teamKey), ["CAJEROS"]);
});

test("get defaults to CAJEROS when no team is given", async () => {
  const { service, repo } = fakes({ schedule: stored() });
  const out = await service.get(access.admin, "copacabana", W);
  assert.equal(out.schedule.teamKey, "CAJEROS");
  assert.deepEqual(called(repo, "findSchedule")[0], ["findSchedule", "CAJEROS"]);
});

test("save sends the team to the repo and returns that team's schedule", async () => {
  const { service, repo } = fakes();
  const out = await service.save(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 0, cedulas: ["11111111"], shifts: [work("11111111", DAYS[0])] }, CARNES);
  assert.equal(called(repo, "saveWeek")[0][1].teamKey, CARNES);
  assert.deepEqual(called(repo, "findSchedule").map((c) => c[1]), [CARNES, CARNES]);
  assert.equal(out.schedule.teamKey, CARNES);
});

test("save without a team uses CAJEROS", async () => {
  const { service, repo } = fakes();
  await service.save(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 0, cedulas: ["11111111"], shifts: [work("11111111", DAYS[0])] });
  assert.equal(called(repo, "saveWeek")[0][1].teamKey, "CAJEROS");
});

test("save surfaces the repo's 409 SHIFT_IN_OTHER_TEAM untouched and writes nothing else", async () => {
  const { service, repo } = fakes();
  repo.saveWeek = async () => {
    const e = createHttpError(409, "dup", "SHIFT_IN_OTHER_TEAM");
    e.details = { conflicts: [{ cedula: "11111111", fecha: DAYS[0], otherTeamKey: "CAJEROS" }] };
    throw e;
  };
  await assert.rejects(
    service.save(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 0, cedulas: ["11111111"], shifts: [work("11111111", DAYS[0])] }, CARNES),
    (e) => e.statusCode === 409 && e.code === "SHIFT_IN_OTHER_TEAM" && e.details.conflicts[0].otherTeamKey === "CAJEROS",
  );
});

test("publish acts on the requested team only: another team's schedule is not found", async () => {
  const { service, repo } = fakes({ schedule: stored(), rows: ready() }); // CAJEROS exists, CARNICERO does not
  await assert.rejects(service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1 }, CARNES), code(404, "SCHEDULE_NOT_FOUND"));
  assert.equal(called(repo, "publishWeek").length, 0);
});

test("publish passes the team and evaluates blockers over that team's rows only", async () => {
  // This team is clean. Its sibling (same sede-week) is NOT part of the evaluation: only the people of this schedule count.
  const { service, repo } = fakes({ schedule: stored({ team_key: CARNES }), rows: ready() });
  const out = await service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1 }, CARNES);
  assert.equal(called(repo, "publishWeek")[0][1].teamKey, CARNES);
  assert.equal(out.schedule.teamKey, CARNES);
  assert.deepEqual(called(repo, "listShiftsByCedulas")[0][1].cedulas, ["11111111"]);
  assert.equal(called(repo, "listShiftsByCedulas")[0][1].excludeScheduleId, SCHED);
});

test("publish of an already published team is a no-op that keeps the team in the answer", async () => {
  const { service } = fakes({ schedule: stored({ team_key: CARNES, state: "PUBLICADO", published_by: ADMIN, published_at: "t9" }) });
  const out = await service.publish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 1 }, CARNES);
  assert.deepEqual([out.alreadyPublished, out.schedule.teamKey], [true, CARNES]);
});

test("unpublish and history are scoped by team", async () => {
  const { service, repo } = fakes({ schedule: stored({ team_key: CARNES, state: "PUBLICADO", version: 3, published_by: ADMIN, published_at: "t9" }) });
  repo.unpublishWeek = async (args) => { repo.calls.push(["unpublishWeek", args]); repo.state.schedule = { ...repo.state.schedule, state: "BORRADOR", version: 4, published_by: null, published_at: null }; };
  await assert.rejects(service.unpublish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 3 }), code(404, "SCHEDULE_NOT_FOUND")); // default CAJEROS
  const out = await service.unpublish(access.admin, user(ADMIN), "copacabana", W, { expectedVersion: 3 }, CARNES);
  assert.equal(called(repo, "unpublishWeek")[0][1].teamKey, CARNES);
  assert.deepEqual([out.schedule.teamKey, out.schedule.state], [CARNES, "BORRADOR"]);
  assert.deepEqual((await service.history(access.viewer, "copacabana", W, 25)), { items: [] }); // CAJEROS history: none
  await service.history(access.viewer, "copacabana", W, 25, CARNES);
  assert.deepEqual(called(repo, "listHistory")[0][1], { scheduleId: SCHED, limit: 25 });
});

// ------------------------------------------------------------------ history

test("history is newest-first, resolves actor names and is empty for an unsaved week", async () => {
  const { service, repo } = fakes({ schedule: stored() });
  const out = await service.history(access.viewer, "copacabana", W, 25);
  assert.deepEqual(called(repo, "listHistory")[0][1], { scheduleId: SCHED, limit: 25 });
  assert.deepEqual(out.items[0], {
    id: 2, action: "EDITAR", shiftId: "s1", cedula: "11111111", fecha: W, scheduleVersion: 2, actor: PLANNER, actorName: "Paula Planner", at: "t2", before: {}, after: {},
  });
  const empty = await fakes().service.history(access.viewer, "copacabana", W, 25);
  assert.deepEqual(empty, { items: [] });
});

test("get and history re-check sede access: 403 FORBIDDEN_SEDE before touching the repo", async () => {
  const { service, repo } = fakes({ schedule: stored() });
  await assert.rejects(service.get(access.plannerOther, "copacabana", W), code(403, "FORBIDDEN_SEDE"));
  await assert.rejects(service.history(access.plannerOther, "copacabana", W, 25), code(403, "FORBIDDEN_SEDE"));
  await assert.rejects(service.get(null, "copacabana", W), code(403, "FORBIDDEN_SEDE"));
  assert.equal(repo.calls.length, 0);
});

// ------------------------------------------------------------------ publish snapshot (migration 013)
// What the system recommended, what it suggested and what the leader published, frozen at publish time.

const SNAPSHOT = {
  recommendation: { runVersion: 7, dataAsOf: "2030-12-30", registers: 10, slots: [{ fecha: DAYS[0], franja: "08:00", final: 3 }] },
  suggested: { shifts: [work("11111111", DAYS[0], "07:00", "15:00")] },
};
const fakeSnapshots = ({ fail = false } = {}) => {
  const created = [];
  return { created, async create(args) { if (fail) throw new Error("db down"); created.push(args); return { id: "snap-1" }; } };
};

test("publishing stores the snapshot: recommendation and suggestion as sent, the published rows read from the database", async () => {
  const snapshotsRepo = fakeSnapshots();
  const { service } = fakes({ schedule: stored(), rows: ready(), snapshotsRepo });
  const out = await service.publish(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 1, snapshot: SNAPSHOT });
  assert.equal(out.snapshotSaved, true);
  assert.equal(snapshotsRepo.created.length, 1);
  const saved = snapshotsRepo.created[0];
  assert.deepEqual(
    { scheduleId: saved.scheduleId, sedeId: saved.sedeId, weekStart: saved.weekStart, version: saved.scheduleVersion, actor: saved.publishedBy },
    { scheduleId: SCHED, sedeId: "copacabana", weekStart: W, version: 2, actor: PLANNER },
  );
  assert.deepEqual(saved.recommendation, SNAPSHOT.recommendation);
  assert.deepEqual(saved.suggested, SNAPSHOT.suggested);
  assert.equal(saved.published.length, 7);
  assert.deepEqual(saved.published[0], { cedula: "11111111", fecha: DAYS[0], tipo: "TRABAJO", startTime: "08:00", endTime: "12:00", breakMinutes: 0, lunchStart: null });
});

test("without a snapshot in the request the published rows are still stored (recommendation and suggestion null)", async () => {
  const snapshotsRepo = fakeSnapshots();
  const { service } = fakes({ schedule: stored(), rows: ready(), snapshotsRepo });
  await service.publish(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 1 });
  assert.equal(snapshotsRepo.created[0].recommendation, null);
  assert.equal(snapshotsRepo.created[0].suggested, null);
  assert.equal(snapshotsRepo.created[0].published.length, 7);
});

test("a failing snapshot never blocks the publication: it is logged and reported as snapshotSaved false", async () => {
  const errors = [];
  const { service } = fakes({ schedule: stored(), rows: ready(), snapshotsRepo: fakeSnapshots({ fail: true }), logger: { error: (...a) => errors.push(a) } });
  const out = await service.publish(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 1, snapshot: SNAPSHOT });
  assert.equal(out.schedule.state, "PUBLICADO");
  assert.equal(out.snapshotSaved, false);
  assert.equal(errors.length, 1);
});

test("an already published week stores no new snapshot", async () => {
  const snapshotsRepo = fakeSnapshots();
  const { service } = fakes({ schedule: stored({ state: "PUBLICADO", version: 2, published_by: PLANNER, published_at: "t3" }), rows: ready(), snapshotsRepo });
  const out = await service.publish(access.planner, user(PLANNER), "copacabana", W, { expectedVersion: 2, snapshot: SNAPSHOT });
  assert.equal(out.alreadyPublished, true);
  assert.equal(snapshotsRepo.created.length, 0);
});

// ---------------------------------------------------------------- suggestion stored with the draft (migration 022)

const SUGGESTION = { suggested: { cedulas: ["11111111"], shifts: [{ cedula: "11111111", fecha: DAYS[0], tipo: "TRABAJO", startTime: "07:00", endTime: "15:00", breakMinutes: 0, lunchStart: null }] } };
const saveArgs = (extra = {}) => ({ expectedVersion: 0, cedulas: ["11111111"], shifts: [work("11111111", DAYS[0])], ...extra });

test("save with a suggestion stores it for the saved schedule, after saveWeek", async () => {
  const { service, repo } = fakes();
  const out = await service.save(access.planner, user(PLANNER), "copacabana", W, saveArgs({ suggestion: SUGGESTION }));
  assert.equal(out.schedule.version, 1);
  assert.deepEqual(called(repo, "saveSuggestion")[0].slice(1), [SCHED, SUGGESTION]);
  const order = repo.calls.map((c) => c[0]);
  assert.ok(order.indexOf("saveWeek") < order.indexOf("saveSuggestion"));
});

test("save without a suggestion never touches the stored one", async () => {
  const { service, repo } = fakes();
  await service.save(access.planner, user(PLANNER), "copacabana", W, saveArgs());
  await service.save(access.planner, user(PLANNER), "copacabana", W, saveArgs({ suggestion: null, expectedVersion: 1 }));
  assert.equal(called(repo, "saveSuggestion").length, 0);
});

test("save still succeeds (and warns) when storing the suggestion fails", async () => {
  const warnings = [];
  const { service, repo } = fakes({ logger: { warn: (...a) => warnings.push(a) } });
  repo.state.suggestionError = new Error("column does not exist");
  const out = await service.save(access.planner, user(PLANNER), "copacabana", W, saveArgs({ suggestion: SUGGESTION }));
  assert.equal(out.schedule.version, 1);
  assert.equal(out.shifts.length, 1);
  assert.equal(warnings.length, 1);
});

test("save with a stale version fails before the suggestion is stored", async () => {
  const { service, repo } = fakes({ schedule: stored() });
  await assert.rejects(service.save(access.planner, user(PLANNER), "copacabana", W, saveArgs({ suggestion: SUGGESTION, expectedVersion: 0 })), code(409, "VERSION_CONFLICT"));
  assert.equal(called(repo, "saveSuggestion").length, 0);
});

test("save works with a repo that has no saveSuggestion (older port)", async () => {
  const { service, repo } = fakes();
  delete repo.saveSuggestion;
  const out = await service.save(access.planner, user(PLANNER), "copacabana", W, saveArgs({ suggestion: SUGGESTION }));
  assert.equal(out.schedule.version, 1);
});

test("save with an empty suggestion never stores it", async () => {
  const { service, repo } = fakes();
  await service.save(access.planner, user(PLANNER), "copacabana", W, saveArgs({ suggestion: { suggested: { cedulas: [], shifts: [] } } }));
  assert.equal(called(repo, "saveSuggestion").length, 0);
});
