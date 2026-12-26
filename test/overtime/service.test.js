import test from "node:test";
import assert from "node:assert/strict";

const { createOvertimeService, parseApprovers } = await import("../../src/modules/overtime/overtime.service.js");

const U = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;
const PLANNER = { id: U("2"), email: "lider@merkahorrosas.com" };
const ANNY = { id: U("5"), email: "analista@merkahorrosas.com" };
const RAMIRO = { id: U("6"), email: "OPERACIONES@merkahorrosas.com" };
const OTHER = { id: U("7"), email: "otro@merkahorrosas.com" };
const KEVIN = { id: U("8"), email: "desarrollo@merkahorrosas.com" };
const APPROVERS = ["analista@merkahorrosas.com", "operaciones@merkahorrosas.com"];
const WEEK = "2026-11-23";
const planner = { role: "planner", sedeIds: ["copacabana"] };
const viewer = { role: "viewer", sedeIds: ["copacabana"] };
const code = (status, c) => (e) => e.statusCode === status && e.code === c && e.expose === true;

function setup({ rows = [], mailFails = false } = {}) {
  const state = { rows: [...rows], mails: [] };
  let n = 0;
  const repo = {
    async findSede(id) { return id === "copacabana" ? { sedeId: id, nombre: "Principal Copacabana" } : null; },
    async findPending(sedeId, weekStart) { return state.rows.find((r) => r.sedeId === sedeId && r.weekStart === weekStart && r.status === "PENDIENTE") ?? null; },
    async create(args) {
      const row = { id: `r${(n += 1)}`, ...args, status: "PENDIENTE", requestedAt: "2026-11-16T15:00:00.000Z", decidedBy: null, decidedAt: null, decisionComment: null };
      state.rows.push(row);
      return row;
    },
    async listByWeek(sedeId, weekStart) { return state.rows.filter((r) => r.sedeId === sedeId && r.weekStart === weekStart); },
    async listByStatus({ status }) { return state.rows.filter((r) => !status || r.status === status); },
    async findById(id) { return state.rows.find((r) => r.id === id) ?? null; },
    async decide({ id, status, decidedBy, comment }) {
      const row = state.rows.find((r) => r.id === id && r.status === "PENDIENTE");
      if (!row) return null;
      Object.assign(row, { status, decidedBy, decidedAt: "2026-11-16T16:00:00.000Z", decisionComment: comment });
      return row;
    },
  };
  const profilesRepo = {
    async findById(id) {
      return { [PLANNER.id]: { nombre: "Laura Líder", correo: "lider@merkahorrosas.com" }, [ANNY.id]: { nombre: "Anny", correo: ANNY.email } }[id] ?? null;
    },
  };
  const mailer = {
    async send(message) {
      state.mails.push(message);
      if (mailFails) throw new Error("smtp down");
      return { sent: true };
    },
  };
  // Scheduler admins (sugerido_access role admin) may look at Autorizaciones; only the approvers decide.
  const accessRepo = { async findByUserId(id) { return id === KEVIN.id ? { role: "admin", sede_ids: null } : id === PLANNER.id ? { role: "planner", sede_ids: ["copacabana"] } : null; } };
  const service = createOvertimeService({ repo, profilesRepo, mailer, accessRepo, approvers: APPROVERS, appUrl: "https://merkahorro.com", logger: null });
  return { service, state };
}

// ---------------------------------------------------------------- approvers

test("parseApprovers: comma list, trimmed, lowercase, deduplicated; default when empty", () => {
  assert.deepEqual(parseApprovers(" A@x.co, b@x.co ,a@X.co"), ["a@x.co", "b@x.co"]);
  assert.deepEqual(parseApprovers(""), APPROVERS);
});

const LIMITS = {
  CAJEROS: { teamBaseHours: 10, perPersonMaxOvertimeHours: null },
  "CARGO:AUXILIAR DE CÁRNICOS": { teamBaseHours: 0, perPersonBaseHours: 2, perPersonMaxOvertimeHours: 12 },
};

test("me: whether the caller approves (by e-mail, any case)", async () => {
  const { service } = setup();
  assert.deepEqual(await service.me(RAMIRO), { isApprover: true, canView: true, canDecide: true, isAdmin: false, limits: LIMITS });
  assert.deepEqual(await service.me(OTHER), { isApprover: false, canView: false, canDecide: false, isAdmin: false, limits: LIMITS });
});

// ---------------------------------------------------------------- request

test("request: a leader asks for hours with a reason; both approvers get one e-mail with a link to Autorizaciones", async () => {
  const { service, state } = setup();
  const out = await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 6.5, motivo: "Temporada navideña" });
  assert.equal(out.emailSent, true);
  assert.deepEqual(
    { sedeId: out.request.sedeId, weekStart: out.request.weekStart, hours: out.request.hours, motivo: out.request.motivo, status: out.request.status, requestedBy: out.request.requestedBy },
    { sedeId: "copacabana", weekStart: WEEK, hours: 6.5, motivo: "Temporada navideña", status: "PENDIENTE", requestedBy: "Laura Líder" },
  );
  assert.equal(state.mails.length, 1);
  assert.deepEqual(state.mails[0].to, APPROVERS);
  assert.match(state.mails[0].subject, /6,5 h extra/);
  assert.match(state.mails[0].html, /Principal Copacabana/);
  assert.match(state.mails[0].html, /Temporada navideña/);
  assert.match(state.mails[0].html, /https:\/\/merkahorro\.com\/horarios-merkahorro\?vista=autorizaciones/);
});

test("request: the request is saved even when the e-mail fails (emailSent false)", async () => {
  const { service, state } = setup({ mailFails: true });
  const out = await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 4, motivo: "x" });
  assert.equal(out.emailSent, false);
  assert.equal(state.rows.length, 1);
});

test("request: one pending request per sede and week; viewers and other sedes cannot ask; unknown sede is 404", async () => {
  const { service } = setup();
  await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 4, motivo: "x" });
  await assert.rejects(service.request(planner, PLANNER, "copacabana", WEEK, { hours: 2, motivo: "y" }), code(409, "OVERTIME_REQUEST_PENDING"));
  await assert.rejects(service.request(viewer, PLANNER, "copacabana", WEEK, { hours: 2, motivo: "y" }), code(403, "FORBIDDEN_ROLE"));
  await assert.rejects(service.request({ role: "planner", sedeIds: ["las-vegas"] }, PLANNER, "copacabana", WEEK, { hours: 2, motivo: "y" }), code(403, "FORBIDDEN_SEDE"));
  await assert.rejects(service.request({ role: "admin", sedeIds: null }, PLANNER, "nope", WEEK, { hours: 2, motivo: "y" }), code(404, "SEDE_NOT_FOUND"));
});

test("forWeek: the requests of a week, newest first, and the approved hours added up", async () => {
  const rows = [
    { id: "a", sedeId: "copacabana", weekStart: WEEK, hours: 4, motivo: "m", status: "APROBADA", requestedBy: PLANNER.id, requestedAt: "2026-11-15T10:00:00.000Z", decidedBy: ANNY.id, decidedAt: "2026-11-15T11:00:00.000Z", decisionComment: null },
    { id: "b", sedeId: "copacabana", weekStart: WEEK, hours: 3, motivo: "m", status: "RECHAZADA", requestedBy: PLANNER.id, requestedAt: "2026-11-16T10:00:00.000Z", decidedBy: ANNY.id, decidedAt: "2026-11-16T11:00:00.000Z", decisionComment: "No hay presupuesto" },
  ];
  const { service } = setup({ rows });
  const out = await service.forWeek(viewer, "copacabana", WEEK);
  assert.equal(out.approvedHours, 4);
  assert.deepEqual(out.items.map((i) => [i.id, i.status, i.decidedBy]), [["b", "RECHAZADA", "Anny"], ["a", "APROBADA", "Anny"]]);
  assert.equal(out.items[0].decisionComment, "No hay presupuesto");
});

// ---------------------------------------------------------------- decide

test("decide: any one approver approves or rejects a pending request; the leader gets an e-mail", async () => {
  const { service, state } = setup();
  const { request } = await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 5, motivo: "x" });
  const out = await service.decide(RAMIRO, request.id, { decision: "APROBADA", comment: "Ok, solo esta semana" });
  assert.equal(out.request.status, "APROBADA");
  assert.equal(out.request.decisionComment, "Ok, solo esta semana");
  const toLeader = state.mails.at(-1);
  assert.deepEqual(toLeader.to, ["lider@merkahorrosas.com"]);
  assert.match(toLeader.subject, /aprobada/i);
  await assert.rejects(service.decide(ANNY, request.id, { decision: "RECHAZADA", comment: null }), code(409, "OVERTIME_ALREADY_DECIDED"));
});

test("decide: only approvers; an unknown id is 404", async () => {
  const { service } = setup();
  const { request } = await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 5, motivo: "x" });
  await assert.rejects(service.decide(OTHER, request.id, { decision: "APROBADA" }), code(403, "NOT_AN_APPROVER"));
  await assert.rejects(service.decide(ANNY, "nope", { decision: "APROBADA" }), code(404, "OVERTIME_REQUEST_NOT_FOUND"));
});

test("listForApprovers: approvers only, filtered by status, with the requester's name", async () => {
  const { service } = setup();
  await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 5, motivo: "x" });
  const items = await service.listForApprovers(ANNY, { status: "PENDIENTE" });
  assert.deepEqual(items.map((i) => [i.sedeId, i.sedeNombre, i.hours, i.requestedBy]), [["copacabana", "Principal Copacabana", 5, "Laura Líder"]]);
  await assert.rejects(service.listForApprovers(OTHER, { status: "PENDIENTE" }), code(403, "NOT_AN_APPROVER"));
});

test("decide: an approver never decides their own request (the other approver does)", async () => {
  const { service } = setup();
  const { request } = await service.request({ role: "admin", sedeIds: null }, ANNY, "copacabana", WEEK, { hours: 5, motivo: "x" });
  await assert.rejects(service.decide(ANNY, request.id, { decision: "APROBADA" }), code(403, "SELF_DECISION"));
  assert.equal((await service.decide(RAMIRO, request.id, { decision: "APROBADA" })).request.status, "APROBADA");
});

test("an approver's address that is not confirmed does not approve", async () => {
  const { service } = setup();
  assert.deepEqual(await service.me({ ...ANNY, emailConfirmed: false }), { isApprover: false, canView: false, canDecide: false, isAdmin: false, limits: LIMITS });
  assert.deepEqual(await service.me({ ...ANNY, emailConfirmed: true }), { isApprover: true, canView: true, canDecide: true, isAdmin: false, limits: LIMITS });
});

// ---------------------------------------------------------------- branded e-mails
const { requestEmail, decisionEmail } = await import("../../src/modules/overtime/overtimeEmail.js");

test("request e-mail: Merkahorro header, the hours, the data rows, the reason and the button to Autorizaciones; user text escaped", () => {
  const mail = requestEmail({ requester: "Laura <b>", sedeNombre: "Las Vegas", weekText: "1 de febrero al 7 de febrero de 2027", hours: 2.5, motivo: "Prueba <script>", link: "https://merkahorro.com/horarios-merkahorro?vista=autorizaciones" });
  assert.match(mail.subject, /^Solicitud de 2,5 h extra · Las Vegas · semana del 1 de febrero/);
  assert.match(mail.html, /background:#210d65/);
  assert.match(mail.html, />Merkahorro</);
  assert.match(mail.html, /Revisar en Autorizaciones/);
  assert.match(mail.html, /href="https:\/\/merkahorro\.com\/horarios-merkahorro\?vista=autorizaciones"/);
  assert.match(mail.html, /Pendiente de aprobación/);
  assert.ok(mail.html.includes("Laura &lt;b&gt;") && mail.html.includes("Prueba &lt;script&gt;"));
  assert.ok(!mail.html.includes("<script>"));
  assert.match(mail.text, /Laura <b> solicita 2,5 h extra/);
});

test("decision e-mail: approved is a violet pill, rejected grey; never green; the comment only when there is one", () => {
  const ok = decisionEmail({ approver: "Anny", approved: true, sedeNombre: "Plaza", weekText: "x", hours: 4, comment: null });
  assert.match(ok.subject, /^Horas extra aprobadas/);
  assert.match(ok.html, /Aprobada/);
  assert.ok(!ok.html.includes("Comentario"));
  const no = decisionEmail({ approver: "Anny", approved: false, sedeNombre: "Plaza", weekText: "x", hours: 4, comment: "Sin presupuesto" });
  assert.match(no.html, /Rechazada/);
  assert.match(no.html, /Sin presupuesto/);
  for (const html of [ok.html, no.html]) assert.doesNotMatch(html, /#16a34a|#22c55e|#166534|green/i);
});

test("scheduler admins (super admins) see and decide Autorizaciones; planners do neither", async () => {
  const { service } = setup();
  await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 5, motivo: "x" });
  assert.deepEqual(await service.me(KEVIN), { isApprover: false, canView: true, canDecide: true, isAdmin: true, limits: LIMITS });
  assert.deepEqual(await service.me(PLANNER), { isApprover: false, canView: false, canDecide: false, isAdmin: false, limits: LIMITS });
  assert.equal((await service.listForApprovers(KEVIN, { status: "PENDIENTE" })).length, 1);
  await assert.rejects(service.listForApprovers(PLANNER, { status: "PENDIENTE" }), code(403, "NOT_AN_APPROVER"));
  const [item] = await service.listForApprovers(ANNY, { status: "PENDIENTE" });
  await assert.rejects(service.decide(PLANNER, item.id, { decision: "APROBADA" }), code(403, "NOT_AN_APPROVER"));
  const decided = await service.decide(KEVIN, item.id, { decision: "APROBADA" });
  assert.equal(decided.status ?? decided.request?.status, "APROBADA");
});

// ---------------------------------------------------------------- comparison (sugerido vs draft)

async function withComparison({ stockers = new Set(), week = null, schedules = [], shifts = [], rows, weekError = null, snapshot = null, snapshotError = null, suggestion = undefined, suggestionError = null } = {}) {
  const base = setup({ rows: rows ?? [{ id: "r1", sedeId: "copacabana", weekStart: WEEK, teamKey: "CAJEROS", hours: 6, motivo: "m", status: "PENDIENTE", requestedBy: PLANNER.id, requestedAt: "2026-11-16T15:00:00.000Z" }] });
  const calls = [];
  const warnings = [];
  const state = base.state;
  const repo = {
    async findSede(id) { return id === "copacabana" ? { sedeId: id, nombre: "Principal Copacabana" } : null; },
    async findById(id) { return state.rows.find((r) => r.id === id) ?? null; },
    async findSnapshot() { if (snapshotError) throw snapshotError; return snapshot; },
  };
  const service = createOvertimeService({
    repo,
    accessRepo: { async findByUserId(id) { return id === KEVIN.id ? { role: "admin", sede_ids: null } : id === PLANNER.id ? { role: "planner", sede_ids: ["copacabana"] } : null; } },
    sugeridoService: { async getWeek(user, sedeId, weekStart, unit) { calls.push(["getWeek", sedeId, weekStart, unit]); if (weekError) throw weekError; return week; } },
    schedulesRepo: {
      async listTeamSchedules(sedeId, weekStart) { calls.push(["listTeamSchedules", sedeId, weekStart]); return schedules; },
      async listShifts(id) { calls.push(["listShifts", id]); return shifts; },
      ...(suggestion === undefined ? {} : { async findSuggestion(id) { calls.push(["findSuggestion", id]); if (suggestionError) throw suggestionError; return suggestion; } }),
    },
    staffPort: { async listStockerCedulas() { if (stockers instanceof Error) throw stockers; return stockers; } },
    empleadosService: { async list() { return { data: [{ cedula: "100", nombre: "Ana Pérez" }] }; } },
    approvers: APPROVERS,
    logger: { warn: (...a) => warnings.push(a) },
  });
  return { service, calls, warnings };
}

const SCHEDULE = { id: "s1", team_key: "CAJEROS", state: "BORRADOR", updated_at: "2026-11-20T10:00:00Z" };
const WEEK_VIEW = { run: { id: "run-1" }, days: [{ fecha: WEEK, slots: [{ franja: "08:00", suggested: 1, final: 1 }, { franja: "08:15", suggested: 1, final: 1 }] }] };
const SHIFTS = [{ cedula: "100", fecha: WEEK, tipo: "TRABAJO", start_time: "08:00:00", end_time: "09:00:00", break_minutes: 0 }];

test("comparison: an approver (any e-mail case) gets the sugerido vs the draft of the request's team; cashiers use unit CAJAS", async () => {
  const { service, calls } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS });
  const out = await service.comparison(RAMIRO, "r1");
  assert.deepEqual(out.request, { id: "r1", sedeId: "copacabana", sedeName: "Principal Copacabana", weekStart: WEEK, teamKey: "CAJEROS", hours: 6, status: "PENDIENTE" });
  assert.deepEqual(out.available, { sugerido: true, schedule: true });
  assert.deepEqual(out.schedule, { id: "s1", status: "BORRADOR" });
  assert.equal(out.summary.suggestedHours, 0.5);
  assert.equal(out.summary.scheduledHours, 0.5);
  assert.equal(out.summary.diffHours, 0);
  assert.deepEqual(out.days[0].overSlots, []);
  assert.equal(out.days[0].outsideHours, 0.5); // 08:30-09:00 is outside the sugerido's franjas
  assert.deepEqual(out.people, [{ cedula: "100", nombre: "Ana Pérez", hours: 1, overtimeHours: 0 }]);
  assert.deepEqual(calls[0], ["getWeek", "copacabana", WEEK, "CAJAS"]);
});

test("comparison: a scheduler admin may look at it too", async () => {
  const { service } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS });
  assert.equal((await service.comparison(KEVIN, "r1")).request.id, "r1");
});

test("comparison: a planner or a stranger is 403 NOT_AN_APPROVER and nothing is read", async () => {
  const { service, calls } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS });
  await assert.rejects(service.comparison(PLANNER, "r1"), code(403, "NOT_AN_APPROVER"));
  await assert.rejects(service.comparison(OTHER, "r1"), code(403, "NOT_AN_APPROVER"));
  assert.deepEqual(calls, []);
});

test("comparison: a missing request is 404", async () => {
  const { service } = await withComparison();
  await assert.rejects(service.comparison(ANNY, "nope"), code(404, "OVERTIME_REQUEST_NOT_FOUND"));
});

test("comparison: no sugerido run -> available.sugerido false; no schedule -> available.schedule false", async () => {
  const { service } = await withComparison({ week: { run: null, days: [] }, schedules: [] });
  const out = await service.comparison(ANNY, "r1");
  assert.deepEqual(out.available, { sugerido: false, schedule: false });
  assert.equal(out.schedule, null);
  assert.equal(out.summary.suggestedHours, null);
  assert.deepEqual(out.people, []);
});

test("comparison: a week outside the sugerido window is 'no sugerido', not an error", async () => {
  const { service } = await withComparison({ weekError: Object.assign(new Error("x"), { code: "WEEK_OUT_OF_RANGE", statusCode: 400 }), schedules: [SCHEDULE], shifts: SHIFTS });
  assert.deepEqual((await service.comparison(ANNY, "r1")).available, { sugerido: false, schedule: true });
});

test("comparison: any failure reading the sugerido degrades to available.sugerido false and is logged", async () => {
  const { service, warnings } = await withComparison({ weekError: new Error("boom"), schedules: [SCHEDULE], shifts: SHIFTS });
  const out = await service.comparison(ANNY, "r1");
  assert.deepEqual(out.available, { sugerido: false, schedule: true });
  assert.equal(warnings.length, 1);
});

test("comparison: stockers count only where a register is short; an unreadable list counts everybody and says stockersKnown false", async () => {
  const two = [...SHIFTS, { cedula: "300", fecha: WEEK, tipo: "TRABAJO", start_time: "08:00:00", end_time: "09:00:00", break_minutes: 0 }];
  const withStocker = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: two, stockers: new Set(["300"]) });
  const known = await withStocker.service.comparison(ANNY, "r1");
  assert.equal(known.stockersKnown, true);
  assert.equal(known.summary.scheduledHours, 0.5); // 100 covers the 2 listed franjas; 300 (stocker) is not needed; 08:30-09:00 is outside
  assert.equal(known.summary.outsideHours, 0.5);
  const failing = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: two, stockers: new Error("directory down") });
  const unknown = await failing.service.comparison(ANNY, "r1");
  assert.equal(unknown.stockersKnown, false);
  assert.equal(unknown.summary.scheduledHours, 1); // everybody counts: 2 people x 2 franjas
  assert.equal(failing.warnings.length, 1);
});

test("comparison: the meat team uses unit CARNES and finds its schedule under either spelling of the cargo", async () => {
  const meatRow = { id: "m1", sedeId: "copacabana", weekStart: WEEK, teamKey: "CARGO:AUXILIAR DE CÁRNICOS", hours: 2, motivo: "m", status: "PENDIENTE", requestedBy: PLANNER.id, requestedAt: "2026-11-16T15:00:00.000Z" };
  const meatSchedule = { id: "s2", team_key: "CARGO:AUXILIAR DE CARNICOS", state: "PUBLICADO", updated_at: "2026-11-20T10:00:00Z" };
  const { service, calls } = await withComparison({ rows: [meatRow], week: WEEK_VIEW, schedules: [SCHEDULE, meatSchedule], shifts: SHIFTS });
  const out = await service.comparison(ANNY, "m1");
  assert.equal(out.unit, "CARNES");
  assert.deepEqual(out.schedule, { id: "s2", status: "PUBLICADO" });
  assert.deepEqual(calls.find((c) => c[0] === "getWeek"), ["getWeek", "copacabana", WEEK, "CARNES"]);
  assert.deepEqual(calls.find((c) => c[0] === "listShifts"), ["listShifts", "s2"]);
});

// ---------------------------------------------------------------- comparison grid (per person, day by day)

const SNAPSHOT = { recommendation: null, suggested: { cedulas: ["100"], shifts: [{ cedula: "100", fecha: WEEK, tipo: "TRABAJO", startTime: "07:00", endTime: "15:00", breakMinutes: 60, lunchStart: "11:00" }] } };

test("comparison.grid: the stored suggestion against the current schedule rows, with names; existing fields stay", async () => {
  const { service } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, snapshot: SNAPSHOT });
  const out = await service.comparison(ANNY, "r1");
  assert.equal(out.grid.available, true);
  assert.deepEqual(out.grid.teamCedulas, ["100"]);
  assert.deepEqual(out.grid.suggested, SNAPSHOT.suggested.shifts);
  assert.deepEqual(out.grid.current, [{ cedula: "100", fecha: WEEK, tipo: "TRABAJO", startTime: "08:00", endTime: "09:00", breakMinutes: 0, lunchStart: null }]);
  assert.deepEqual(out.grid.names, { 100: "Ana Pérez" });
  assert.equal(out.summary.scheduledHours, 0.5);
});

test("comparison.grid: no stored suggestion, no schedule or an unreadable column -> available false, never an error", async () => {
  const none = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS });
  assert.deepEqual((await none.service.comparison(ANNY, "r1")).grid, { available: false, suggested: [], current: [] });
  const noSchedule = await withComparison({ week: WEEK_VIEW, schedules: [], snapshot: SNAPSHOT });
  assert.equal((await noSchedule.service.comparison(ANNY, "r1")).grid.available, false);
  const broken = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, snapshotError: new Error("column does not exist") });
  const out = await broken.service.comparison(ANNY, "r1");
  assert.equal(out.grid.available, false);
  assert.equal(broken.warnings.length, 1);
});

test("request: a snapshot goes to the repo only when given", async () => {
  const { service, state } = setup();
  await service.request(planner, PLANNER, "copacabana", WEEK, { hours: 2, motivo: "a" });
  assert.equal("snapshot" in state.rows[0], false);
  const snapshot = { suggested: { shifts: [] } };
  await service.request(planner, { ...PLANNER }, "copacabana", "2026-11-30", { hours: 2, motivo: "b", snapshot });
  assert.deepEqual(state.rows[1].snapshot, snapshot);
});

// ---------------------------------------------------------------- comparison grid: schedule suggestion (migration 022) vs request snapshot

const SCHEDULE_SUGGESTION = { suggested: { cedulas: ["100"], shifts: [{ cedula: "100", fecha: WEEK, tipo: "TRABAJO", startTime: "06:00", endTime: "14:00", breakMinutes: 0, lunchStart: null }] } };

test("comparison.grid: prefers the suggestion saved with the schedule over the request's, and reports source + savedAt", async () => {
  const { service, calls } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, snapshot: SNAPSHOT, suggestion: { snapshot: SCHEDULE_SUGGESTION, savedAt: "2026-12-01T10:00:00Z" } });
  const { grid } = await service.comparison(ANNY, "r1");
  assert.equal(grid.source, "schedule");
  assert.equal(grid.savedAt, "2026-12-01T10:00:00Z");
  assert.deepEqual(grid.suggested, SCHEDULE_SUGGESTION.suggested.shifts);
  assert.deepEqual(calls.find((c) => c[0] === "findSuggestion"), ["findSuggestion", "s1"]);
});

test("comparison.grid: with no schedule suggestion it falls back to the request's snapshot (source request)", async () => {
  for (const suggestion of [undefined, null]) {
    const { service } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, snapshot: SNAPSHOT, suggestion });
    const { grid } = await service.comparison(ANNY, "r1");
    assert.equal(grid.source, "request");
    assert.equal(grid.savedAt, null);
    assert.deepEqual(grid.suggested, SNAPSHOT.suggested.shifts);
  }
});

test("comparison.grid: a failing schedule suggestion read is a warning and falls back to the request's snapshot", async () => {
  const { service, warnings } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, snapshot: SNAPSHOT, suggestion: null, suggestionError: new Error("column does not exist") });
  const { grid } = await service.comparison(ANNY, "r1");
  assert.equal(grid.source, "request");
  assert.equal(warnings.length, 1);
});

test("comparison.grid: the schedule suggestion alone is enough; with neither it is unavailable", async () => {
  const only = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, suggestion: { snapshot: SCHEDULE_SUGGESTION, savedAt: null } });
  assert.equal((await only.service.comparison(ANNY, "r1")).grid.source, "schedule");
  const none = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, suggestion: null });
  assert.equal((await none.service.comparison(ANNY, "r1")).grid.available, false);
});

test("comparison.grid: an empty schedule suggestion is never preferred: the request's snapshot is used", async () => {
  const { service } = await withComparison({ week: WEEK_VIEW, schedules: [SCHEDULE], shifts: SHIFTS, snapshot: SNAPSHOT, suggestion: { snapshot: { suggested: { shifts: [] } }, savedAt: "2026-12-01T10:00:00Z" } });
  const { grid } = await service.comparison(ANNY, "r1");
  assert.equal(grid.source, "request");
  assert.deepEqual(grid.suggested, SNAPSHOT.suggested.shifts);
});
