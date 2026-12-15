import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.NODE_ENV = "test";

const { createApp } = await import("../../src/app.js");
const { createRoutes } = await import("../../src/routes.js");
const { createAuthenticate } = await import("../../src/shared/http/authSupabase.js");
const { createOvertimeRouter, requestBodySchema, decisionBodySchema } = await import("../../src/modules/overtime/overtime.routes.js");
const { createOvertimeRepo } = await import("../../src/modules/overtime/overtime.supabase.js");
const { createMailer } = await import("../../src/shared/email/mailer.js");

const U = (c) => `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;

// ---------------------------------------------------------------- schemas

test("request body: hours > 0, at most 100, in half-hour steps; a reason up to 500 characters", () => {
  assert.deepEqual(requestBodySchema.parse({ hours: 6.5, motivo: "  Temporada  " }), { hours: 6.5, motivo: "Temporada" });
  for (const body of [{ hours: 0, motivo: "m" }, { hours: 101, motivo: "m" }, { hours: 2.25, motivo: "m" }, { hours: "4", motivo: "m" }, { hours: 4, motivo: "  " }, { hours: 4, motivo: "x".repeat(501) }, { hours: 4 }]) {
    assert.equal(requestBodySchema.safeParse(body).success, false, JSON.stringify(body));
  }
});

test("decision body: APROBADA or RECHAZADA, optional comment (blank = none)", () => {
  assert.deepEqual(decisionBodySchema.parse({ decision: "APROBADA", comment: "  " }), { decision: "APROBADA", comment: null });
  assert.equal(decisionBodySchema.safeParse({ decision: "PENDIENTE" }).success, false);
});

test("request body: the suggestion snapshot is optional and lenient (malformed or oversized is dropped, never a 400)", () => {
  const snapshot = { recommendation: null, suggested: { cedulas: ["1001001"], shifts: [{ cedula: "1001001", fecha: "2026-11-23", tipo: "TRABAJO", startTime: "08:00", endTime: "16:00" }] } };
  assert.deepEqual(requestBodySchema.parse({ hours: 4, motivo: "m", snapshot }).snapshot.suggested.cedulas, ["1001001"]);
  assert.equal(requestBodySchema.parse({ hours: 4, motivo: "m", snapshot: { suggested: { shifts: "nope" } } }).snapshot, null);
  assert.equal(requestBodySchema.parse({ hours: 4, motivo: "m", snapshot: "x" }).snapshot, null);
  const big = { suggested: { shifts: Array.from({ length: 1500 }, (_, i) => ({ cedula: "1001001", fecha: "2026-11-23", tipo: "TRABAJO", startTime: "08:00", endTime: "16:00", cargo: `c${i}`.padEnd(120, "x"), observacion: "o".repeat(100) })) } };
  assert.ok(JSON.stringify(big).length > 200 * 1024);
  assert.equal(requestBodySchema.parse({ hours: 4, motivo: "m", snapshot: big }).snapshot, null);
});

// ---------------------------------------------------------------- routes

const TOKENS = { "t-planner": U("2"), "t-anny": U("5"), "t-stranger": U("7") };
const EMAILS = { [U("2")]: "lider@merkahorrosas.com", [U("5")]: "analista@merkahorrosas.com", [U("7")]: "otro@merkahorrosas.com" };
const ACCESS = { [U("2")]: { role: "planner", sede_ids: ["copacabana"] } };

async function withApp(fn) {
  const calls = [];
  const service = {
    async me(user) { calls.push(["me", user.email]); return { isApprover: user.email === "analista@merkahorrosas.com" }; },
    async forWeek(access, sedeId, weekStart) { calls.push(["forWeek", sedeId, weekStart]); return { items: [], approvedHours: 0 }; },
    async request(access, user, sedeId, weekStart, body) { calls.push(["request", sedeId, weekStart, body]); return { request: { id: "r1" }, emailSent: true }; },
    async listForApprovers(user, query) { calls.push(["list", user.email, query]); return []; },
    async decide(user, id, body) { calls.push(["decide", user.email, id, body]); return { request: { id }, emailSent: true }; },
    async comparison(user, id) { calls.push(["comparison", user.email, id]); return { request: { id } }; },
    async report(user, query) { calls.push(["report", user.email, query]); return { groups: [] }; },
  };
  const router = createOvertimeRouter({
    authenticate: createAuthenticate({ verifyToken: async (t) => (TOKENS[t] ? { id: TOKENS[t], email: EMAILS[TOKENS[t]] } : null) }),
    accessRepo: { findByUserId: async (id) => ACCESS[id] ?? null },
    service,
  });
  const server = createApp({ routes: createRoutes({ modules: { "/overtime": router } }) }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}/api/overtime`;
  const call = async (method, path, token, json) => {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json !== undefined ? { "content-type": "application/json" } : {}) },
      body: json !== undefined ? JSON.stringify(json) : undefined,
    });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    await fn({ call, calls });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

test("routes: a leader asks (201) and reads a week; Monday and body are validated; another sede is 403", () =>
  withApp(async ({ call, calls }) => {
    const ok = await call("POST", "/sedes/copacabana/weeks/2026-11-23", "t-planner", { hours: 4, motivo: "x" });
    assert.equal(ok.status, 201);
    assert.deepEqual(calls.at(-1), ["request", "copacabana", "2026-11-23", { hours: 4, motivo: "x" }]);
    assert.equal((await call("GET", "/sedes/copacabana/weeks/2026-11-23", "t-planner")).status, 200);
    assert.equal((await call("POST", "/sedes/copacabana/weeks/2026-11-24", "t-planner", { hours: 4, motivo: "x" })).status, 400);
    assert.equal((await call("POST", "/sedes/copacabana/weeks/2026-11-23", "t-planner", { hours: 0, motivo: "x" })).status, 400);
    assert.equal((await call("POST", "/sedes/las-vegas/weeks/2026-11-23", "t-planner", { hours: 4, motivo: "x" })).status, 403);
  }));

test("routes: approvers need no access row; me / list / decide only authenticate (the service checks the e-mail)", () =>
  withApp(async ({ call, calls }) => {
    assert.deepEqual((await call("GET", "/me", "t-anny")).json.data, { isApprover: true });
    assert.equal((await call("GET", "/requests?status=PENDIENTE", "t-anny")).status, 200);
    assert.deepEqual(calls.at(-1), ["list", "analista@merkahorrosas.com", { status: "PENDIENTE" }]);
    const decided = await call("POST", `/requests/${U("9")}/decision`, "t-anny", { decision: "RECHAZADA", comment: "No" });
    assert.equal(decided.status, 200);
    assert.equal((await call("POST", "/requests/x/decision", "t-anny", { decision: "APROBADA" })).status, 400);
    assert.equal((await call("GET", "/me", null)).status, 401);
    // Without an access row, the leader routes are closed.
    assert.equal((await call("GET", "/sedes/copacabana/weeks/2026-11-23", "t-anny")).status, 403);
  }));

test("routes: the comparison only authenticates (an approver without an access row reaches the service); bad id is 400, no token 401", () =>
  withApp(async ({ call, calls }) => {
    const ok = await call("GET", `/requests/${U("9")}/comparison`, "t-anny");
    assert.equal(ok.status, 200);
    assert.deepEqual(calls.at(-1), ["comparison", "analista@merkahorrosas.com", U("9")]);
    assert.equal((await call("GET", "/requests/x/comparison", "t-anny")).status, 400);
    assert.equal((await call("GET", `/requests/${U("9")}/comparison`, null)).status, 401);
  }));

test("routes: the report only authenticates; from/to are required dates, sedeIds a list, teamKey CAJEROS or CARNES", () =>
  withApp(async ({ call, calls }) => {
    const ok = await call("GET", "/report?from=2026-11-02&to=2026-11-29&sedeIds=a,%20b,a&teamKey=carnes", "t-anny");
    assert.equal(ok.status, 200);
    assert.deepEqual(calls.at(-1), ["report", "analista@merkahorrosas.com", { from: "2026-11-02", to: "2026-11-29", sedeIds: ["a", "b"], teamKey: "CARGO:AUXILIAR DE CÁRNICOS" }]);
    assert.equal((await call("GET", "/report?from=2026-11-02&to=2026-11-29&teamKey=cajeros", "t-anny")).status, 200);
    assert.deepEqual(calls.at(-1)[2], { from: "2026-11-02", to: "2026-11-29", teamKey: "CAJEROS" });
    for (const bad of ["", "?from=2026-11-02", "?from=ayer&to=2026-11-29", "?from=2026-11-02&to=2026-11-29&teamKey=CARGO:OTRO", "?from=2026-11-02&to=2026-11-29&sedeIds=a,,b"]) {
      assert.equal((await call("GET", `/report${bad}`, "t-anny")).status, 400, bad);
    }
    assert.equal((await call("GET", "/report?from=2026-11-02&to=2026-11-29", null)).status, 401);
  }));

// ---------------------------------------------------------------- repo

function fakeClient(results) {
  const log = [];
  const builder = (result) =>
    new Proxy({}, {
      get(_t, prop) {
        if (prop === "then") return (res, rej) => Promise.resolve(result).then(res, rej);
        return (...args) => (log.push([prop, ...args]), builder(result));
      },
    });
  const queue = results.slice();
  return { log, client: { from: (t) => (log.push(["from", t]), builder(queue.shift() ?? { data: null, error: null })) } };
}
const ROW = { id: U("9"), sede_id: "copacabana", week_start: "2026-11-23", hours: "6.5", motivo: "m", status: "PENDIENTE", requested_by: U("2"), requested_at: "2026-11-16T15:00:00+00:00", decided_by: null, decided_at: null, decision_comment: null };
const has = (log, ...call) => log.some((c) => JSON.stringify(c) === JSON.stringify(call));

test("repo.listForReport: week range, optional sede list, paged (no 100 cap); listSedes reads names", async () => {
  const { log, client } = fakeClient([{ data: [ROW], error: null }, { data: [{ sede_id: "a", nombre: "Sede A" }, { sede_id: "b", nombre: null }], error: null }]);
  const repo = createOvertimeRepo(client);
  const rows = await repo.listForReport({ from: "2026-11-02", to: "2026-11-29", sedeIds: ["copacabana"] });
  assert.equal(rows.length, 1);
  assert.ok(has(log, "gte", "week_start", "2026-11-02") && has(log, "lte", "week_start", "2026-11-29") && has(log, "in", "sede_id", ["copacabana"]));
  assert.ok(log.some((c) => c[0] === "range" && c[1] === 0 && c[2] === 999), "paged with fetchAll");
  assert.ok(!log.some((c) => c[0] === "limit"), "no row cap");
  assert.deepEqual(await repo.listSedes(), [{ sedeId: "a", nombre: "Sede A" }, { sedeId: "b", nombre: "b" }]);
  assert.deepEqual(await repo.listForReport({ from: "x", to: "y", sedeIds: [] }), []);
});

test("repo: rows to camelCase with numeric hours; a duplicate pending request is 409", async () => {
  const created = await createOvertimeRepo(fakeClient([{ data: ROW, error: null }]).client).create({ sedeId: "copacabana", weekStart: "2026-11-23", hours: 6.5, motivo: "m", requestedBy: U("2") });
  assert.deepEqual([created.hours, created.weekStart, created.requestedAt], [6.5, "2026-11-23", "2026-11-16T15:00:00.000Z"]);
  await assert.rejects(
    createOvertimeRepo(fakeClient([{ data: null, error: { code: "23505" } }]).client).create({ sedeId: "s", weekStart: "w", hours: 1, motivo: "m", requestedBy: "u" }),
    (e) => e.statusCode === 409 && e.code === "OVERTIME_REQUEST_PENDING",
  );
});

test("repo.create: names suggestion_snapshot only when there is a snapshot; findSnapshot reads just that column", async () => {
  const without = fakeClient([{ data: ROW, error: null }]);
  await createOvertimeRepo(without.client).create({ sedeId: "s", weekStart: "w", hours: 1, motivo: "m", requestedBy: "u" });
  assert.ok(!JSON.stringify(without.log).includes("suggestion_snapshot"));
  const snapshot = { suggested: { shifts: [] } };
  const withSnap = fakeClient([{ data: ROW, error: null }]);
  await createOvertimeRepo(withSnap.client).create({ sedeId: "s", weekStart: "w", hours: 1, motivo: "m", requestedBy: "u", snapshot });
  const insert = withSnap.log.find((c) => c[0] === "insert")[1];
  assert.deepEqual(insert.suggestion_snapshot, snapshot);
  const read = fakeClient([{ data: { suggestion_snapshot: snapshot }, error: null }]);
  assert.deepEqual(await createOvertimeRepo(read.client).findSnapshot("id"), snapshot);
  assert.ok(has(read.log, "select", "suggestion_snapshot"));
  assert.equal(await createOvertimeRepo(fakeClient([{ data: null, error: null }]).client).findSnapshot("id"), null);
});

test("repo.create: a missing suggestion_snapshot column (migration 021 not applied) retries once without it; other errors do not", async () => {
  const warnings = [];
  const snapshot = { suggested: { shifts: [] } };
  const retry = fakeClient([{ data: null, error: { code: "PGRST204", message: "Could not find the 'suggestion_snapshot' column" } }, { data: ROW, error: null }]);
  const created = await createOvertimeRepo(retry.client, { logger: { warn: (m) => warnings.push(m) } }).create({ sedeId: "s", weekStart: "w", hours: 1, motivo: "m", requestedBy: "u", snapshot });
  assert.equal(created.id, ROW.id);
  const inserts = retry.log.filter((c) => c[0] === "insert").map((c) => c[1]);
  assert.equal(inserts.length, 2);
  assert.ok("suggestion_snapshot" in inserts[0]);
  assert.ok(!("suggestion_snapshot" in inserts[1]));
  assert.equal(warnings.length, 1);
  const other = fakeClient([{ data: null, error: { code: "42501", message: "permission denied" } }]);
  await assert.rejects(createOvertimeRepo(other.client, { logger: null }).create({ sedeId: "s", weekStart: "w", hours: 1, motivo: "m", requestedBy: "u", snapshot }));
  assert.equal(other.log.filter((c) => c[0] === "insert").length, 1);
});

test("request body: the stored snapshot keeps only { suggested: { cedulas, shifts } } with the grid's fields", () => {
  const body = { hours: 4, motivo: "m", snapshot: { recommendation: { runVersion: 1, slots: [] }, suggested: { cedulas: ["1001001"], shifts: [{ cedula: "1001001", fecha: "2026-11-23", tipo: "TRABAJO", startTime: "08:00", endTime: "16:00", breakMinutes: 60, lunchStart: "12:00", cargo: "CAJERA", observacion: "x" }] } } };
  assert.deepEqual(requestBodySchema.parse(body).snapshot, { suggested: { cedulas: ["1001001"], shifts: [{ cedula: "1001001", fecha: "2026-11-23", tipo: "TRABAJO", startTime: "08:00", endTime: "16:00", breakMinutes: 60, lunchStart: "12:00" }] } });
  assert.equal(requestBodySchema.parse({ hours: 4, motivo: "m", snapshot: { recommendation: null } }).snapshot, null);
});

test("repo.decide: only a PENDIENTE row; null when another approver decided first", async () => {
  const ok = fakeClient([{ data: [{ ...ROW, status: "APROBADA", decided_by: U("5"), decided_at: "2026-11-16T16:00:00+00:00" }], error: null }]);
  const row = await createOvertimeRepo(ok.client).decide({ id: U("9"), status: "APROBADA", decidedBy: U("5"), comment: null });
  assert.equal(row.status, "APROBADA");
  assert.ok(has(ok.log, "eq", "status", "PENDIENTE"));
  assert.equal(await createOvertimeRepo(fakeClient([{ data: [], error: null }]).client).decide({ id: U("9"), status: "APROBADA", decidedBy: U("5") }), null);
});

// ---------------------------------------------------------------- mailer

test("migration 021: nullable jsonb suggestion_snapshot, idempotent, with rollback (backup first) and verification", () => {
  const sql = flat(read("migrations/021_overtime_request_suggestion.sql"));
  assert.ok(sql.includes("alter table overtime_requests add column if not exists suggestion_snapshot jsonb;"));
  assert.doesNotMatch(sql, /not null/);
  assert.match(read("migrations/021_overtime_request_suggestion.sql"), /apply this migration BEFORE deploying the backend/i);
  const d = flat(read("migrations/rollback/021_overtime_request_suggestion.down.sql"));
  assert.ok(d.indexOf("overtime_requests_backup_021") < d.indexOf("drop column suggestion_snapshot"));
  const v = flat(read("verification/021_overtime_request_suggestion_verify.sql")).trim();
  assert.match(v, /^begin;/);
  assert.match(v, /rollback;$/);
  assert.ok(v.includes("all checks passed"));
});

test("mailer: disabled without credentials; with them it sends from EMAIL_USER to every recipient", async () => {
  await assert.rejects(createMailer({}).send({ to: ["a@x.co"], subject: "s", html: "h" }), (e) => e.code === "MAIL_NOT_CONFIGURED");
  const sent = [];
  const mailer = createMailer({ EMAIL_USER: "app@merkahorrosas.com", EMAIL_PASS: "p" }, { createTransport: (opts) => ({ opts, sendMail: async (m) => sent.push(m) }) });
  assert.equal(mailer.configured, true);
  await mailer.send({ to: ["a@x.co", "b@x.co"], subject: "Hola", html: "<p>h</p>", text: "h" });
  assert.deepEqual(sent[0], { from: '"Programador de horarios" <app@merkahorrosas.com>', to: "a@x.co, b@x.co", subject: "Hola", html: "<p>h</p>", text: "h" });
});

// ---------------------------------------------------------------- migration 014 (static)

const read = (rel) => readFileSync(new URL(`../../db/${rel}`, import.meta.url), "utf8");
const flat = (s) => s.toLowerCase().replace(/--[^\n]*/g, "").replace(/\s+/g, " ");

test("migration 014: requests table with one pending per sede-week, decision columns together, closed to clients", () => {
  const sql = flat(read("migrations/014_overtime_requests.sql"));
  assert.ok(sql.includes("create table if not exists overtime_requests ("));
  assert.ok(sql.includes("check (hours > 0 and hours <= 100)"));
  assert.ok(sql.includes("check (status in ('pendiente', 'aprobada', 'rechazada'))"));
  assert.ok(sql.includes("create unique index if not exists overtime_requests_pending_idx on overtime_requests (sede_id, week_start) where status = 'pendiente'"));
  assert.ok(sql.includes("alter table overtime_requests enable row level security"));
  assert.ok(sql.includes("revoke all on table overtime_requests from anon, authenticated"));
  assert.doesNotMatch(sql, /create policy/);
  assert.match(read("migrations/014_overtime_requests.sql"), /apply this BEFORE deploying the backend/i);
  const d = flat(read("migrations/rollback/014_overtime_requests.down.sql"));
  assert.ok(d.indexOf("overtime_requests_backup_014") < d.indexOf("drop table if exists overtime_requests"));
  const v = flat(read("verification/014_overtime_requests_verify.sql")).trim();
  assert.match(v, /^begin;/);
  assert.match(v, /rollback;$/);
  assert.ok(v.includes("all checks passed"));
});

test("mailer: SMTP_HOST / SMTP_PORT / SMTP_SECURE work like EMAIL_*; EMAIL_* wins when both are set", async () => {
  const opts = [];
  const make = (env) => createMailer({ EMAIL_USER: "u@x.co", EMAIL_PASS: "p", ...env }, { createTransport: (o) => (opts.push(o), { sendMail: async () => {} }) });
  await make({ SMTP_HOST: "smtp.example.com", SMTP_PORT: "465", SMTP_SECURE: "true" }).send({ to: ["a@x.co"], subject: "s", html: "h" });
  assert.deepEqual([opts[0].host, opts[0].port, opts[0].secure], ["smtp.example.com", 465, true]);
  await make({ EMAIL_HOST: "mail.a.co", SMTP_HOST: "mail.b.co" }).send({ to: ["a@x.co"], subject: "s", html: "h" });
  assert.deepEqual([opts[1].host, opts[1].port, opts[1].secure], ["mail.a.co", 587, false]);
});
