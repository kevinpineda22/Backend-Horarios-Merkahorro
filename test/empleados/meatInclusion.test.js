import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.NODE_ENV = "test";

const { createApp } = await import("../../src/app.js");
const { createRoutes } = await import("../../src/routes.js");
const { createAuthenticate } = await import("../../src/shared/http/authSupabase.js");
const { createEmpleadosRouter } = await import("../../src/modules/empleados/empleados.routes.js");
const { createEmpleadosService } = await import("../../src/modules/empleados/empleados.service.js");
const { createStaffPort } = await import("../../src/modules/sugerido/repositories/staff.port.js");

// "Programar en carnes" (migration 024): a person whose SIESA cargo is not a meat one but who works the meat counter.
// Third kind of the same table: a person has at most ONE active mark.

const code = (status, c) => (e) => e.statusCode === status && e.code === c && e.expose === true;

const SOURCE = [
  { cedula: "111111", nombre: "Catalina", cargo: "CAJERO PAC", sede: "Centro", activo: true },
  { cedula: "222222", nombre: "Luis", cargo: "Cajero", sede: "Centro", activo: true },
  { cedula: "333333", nombre: "Mara", cargo: "Auxiliar de Fruver", sede: "Centro", activo: true },
  { cedula: "444444", nombre: "Pedro", cargo: "AUXILIAR DE CÁRNICOS", sede: "Centro", activo: true },
];
const PRE = [{ cedula: "555555", nombre: "Nuevo", cargo: "AUXILIAR DE CÁRNICOS", sede: "Centro", precontractual: true }];
const ALIASES = new Map([["centro", "s1"], ["norte", "s2"]]);
const ADMIN = { role: "admin", sedeIds: null };
const PLANNER_S2 = { role: "planner", sedeIds: ["s2"] };
const VIEWER = { role: "viewer", sedeIds: ["s1"] };

function fakeMarks(initial = []) {
  const state = { active: [...initial], calls: [] };
  return {
    state,
    async listActive() { state.calls.push(["listActive"]); return state.active.map((e) => ({ ...e })); },
    async create(args) {
      state.calls.push(["create", args]);
      const row = { cedula: args.cedula, sedeId: args.sedeId, motivo: args.motivo, createdBy: args.userId, createdAt: "2026-11-13T09:00:00.000Z", kind: args.kind ?? "exclude" };
      state.active.push(row);
      return row;
    },
    async revoke(args) {
      state.calls.push(["revoke", args]);
      const before = state.active.length;
      state.active = state.active.filter((e) => !(e.cedula === args.cedula && (!args.kind || e.kind === args.kind)));
      return state.active.length < before;
    },
  };
}
const MEAT3 = { cedula: "333333", sedeId: "s1", motivo: "Carnicera", createdBy: "u-admin", createdAt: "2026-11-12T10:00:00.000Z", kind: "include_meat" };
const INC3 = { ...MEAT3, kind: "include" };
const EXC2 = { cedula: "222222", sedeId: "s1", motivo: "Solo surtidor", createdBy: "u-admin", createdAt: "2026-11-12T10:00:00.000Z", kind: "exclude" };

function setup({ marks = [] } = {}) {
  const repo = fakeMarks(marks);
  const service = createEmpleadosService({
    client: {
      fetchEmpleadosActivos: async () => ({ data: SOURCE, total: SOURCE.length, actualizado: "2026-01-01T00:00:00.000Z" }),
      fetchPrecontractuales: async () => ({ data: PRE }),
    },
    aliasRepo: { loadAliasMap: async () => ALIASES },
    exclusionsRepo: repo,
    profilesRepo: { async findById(id) { return id === "u-admin" ? { nombre: "Ana Admin" } : null; } },
    logger: null,
  });
  return { service, repo };
}
const setMeat = (service, cedula, incluido, access = ADMIN) => service.setMeatInclusion(access, { id: "u-admin" }, cedula, { incluido, motivo: incluido ? "Carnicera" : null });

test("list: an include_meat mark shows as incluidoEnCarnes + inclusionCarnes, never as caja marks", async () => {
  const { service } = setup({ marks: [MEAT3, EXC2] });
  const by = Object.fromEntries((await service.list(ADMIN)).data.map((r) => [r.cedula, r]));
  assert.deepEqual(
    [by["333333"].incluidoEnCarnes, by["333333"].inclusionCarnes, by["333333"].excluidoDeCaja, by["333333"].incluidoEnCaja],
    [true, { motivo: "Carnicera", createdAt: "2026-11-12T10:00:00.000Z", createdByName: "Ana Admin" }, false, false],
  );
  assert.deepEqual([by["222222"].excluidoDeCaja, by["222222"].incluidoEnCarnes, by["222222"].inclusionCarnes], [true, false, null]);
  assert.deepEqual([by["111111"].incluidoEnCarnes, by["111111"].inclusionCarnes], [false, null]);
});

test("setMeatInclusion: marks, records the sede, is idempotent and unmarks", async () => {
  const { service, repo } = setup();
  assert.deepEqual(await setMeat(service, "333333", true), {
    cedula: "333333",
    incluidoEnCarnes: true,
    inclusionCarnes: { motivo: "Carnicera", createdAt: "2026-11-13T09:00:00.000Z", createdByName: "Ana Admin" },
  });
  assert.deepEqual(repo.state.calls.find((c) => c[0] === "create")[1], { cedula: "333333", sedeId: "s1", motivo: "Carnicera", userId: "u-admin", kind: "include_meat" });
  await setMeat(service, "333333", true);
  assert.equal(repo.state.calls.filter((c) => c[0] === "create").length, 1, "the same state again writes nothing");
  assert.deepEqual(await setMeat(service, "333333", false), { cedula: "333333", incluidoEnCarnes: false, inclusionCarnes: null });
  assert.equal(repo.state.active.length, 0);
});

test("the marks replace each other: meat lifts caja and exclusion, and the other way round", async () => {
  const { service, repo } = setup({ marks: [INC3] });
  await setMeat(service, "333333", true);
  assert.deepEqual(repo.state.active.map((m) => [m.cedula, m.kind]), [["333333", "include_meat"]]);
  await service.setInclusion(ADMIN, { id: "u-admin" }, "333333", { incluido: true, motivo: null });
  assert.deepEqual(repo.state.active.map((m) => [m.cedula, m.kind]), [["333333", "include"]]);
  await setMeat(service, "333333", true);
  await service.setExclusion(ADMIN, { id: "u-admin" }, "333333", { excluido: true, motivo: null });
  assert.deepEqual(repo.state.active.map((m) => [m.cedula, m.kind]), [["333333", "exclude"]]);
});

test("unmarking caja never lifts the meat mark", async () => {
  const { service, repo } = setup({ marks: [MEAT3] });
  await service.setInclusion(ADMIN, { id: "u-admin" }, "333333", { incluido: false, motivo: null });
  assert.deepEqual(repo.state.active.map((m) => m.kind), ["include_meat"]);
});

test("setMeatInclusion auth: admin anywhere, planner only in their sedes, viewer never; unknown cedula is 404", async () => {
  const { service } = setup();
  assert.equal((await setMeat(service, "333333", true, ADMIN)).incluidoEnCarnes, true);
  await assert.rejects(setMeat(service, "333333", true, PLANNER_S2), code(403, "FORBIDDEN_SEDE"));
  await assert.rejects(setMeat(service, "333333", true, VIEWER), code(403, "FORBIDDEN_ROLE"));
  await assert.rejects(setMeat(service, "999999", true), code(404, "EMPLEADO_NOT_FOUND"));
});

test("setMeatInclusion: a meat cargo is rejected with 409 CARGO_YA_ES_CARNES; unmarking and pre-contractual stay allowed", async () => {
  const { service, repo } = setup();
  await assert.rejects(setMeat(service, "444444", true), code(409, "CARGO_YA_ES_CARNES"));
  assert.equal(repo.state.calls.some((c) => c[0] === "create" || c[0] === "revoke"), false);
  assert.equal((await setMeat(service, "444444", false)).incluidoEnCarnes, false, "unmarking stays allowed");
  assert.equal((await setMeat(service, "555555", true)).incluidoEnCarnes, true, "a pre-contractual person enters through the mark");
});

test("migration 024 not applied: the check violation becomes 503 MARK_KIND_UNAVAILABLE and the lifted mark is put back", async () => {
  const { service, repo } = setup({ marks: [EXC2] });
  const create = repo.create;
  repo.create = async (args) => {
    if (args.kind === "include_meat") throw Object.assign(new Error("violates check constraint"), { code: "23514" });
    return create(args);
  };
  await assert.rejects(setMeat(service, "222222", true), code(503, "MARK_KIND_UNAVAILABLE"));
  assert.deepEqual(repo.state.active.map((m) => [m.cedula, m.kind]), [["222222", "exclude"]]);
});

test("staff ports: a marked person joins the meat pool, never the cashier pool, even with a cashier cargo", async () => {
  const { service } = setup({ marks: [{ ...MEAT3, cedula: "222222" }, { ...MEAT3, cedula: "555555" }, MEAT3] });
  const port = createStaffPort(service, { getSede: async () => ({}) });
  assert.deepEqual((await port.getMeatPool("s1")).map((p) => p.cedula).sort(), ["222222", "333333", "444444", "555555"]);
  assert.deepEqual((await port.getCashierPool("s1")).map((p) => p.cedula).sort(), [], "222222 has a cashier cargo but works the meat counter");
  await setMeat(service, "333333", false);
  assert.deepEqual((await port.getMeatPool("s1")).map((p) => p.cedula).sort(), ["222222", "444444", "555555"]);
});

// ---------------------------------------------------------------------------
// Route
// ---------------------------------------------------------------------------
const TOKENS = { "t-admin": "u-admin", "t-viewer": "u-viewer" };
const ACCESS = { "u-admin": { role: "admin", sede_ids: null }, "u-viewer": { role: "viewer", sede_ids: ["s1"] } };

test("route PUT /:cedula/inclusion-carnes: 200 for admin, 403 for viewer, 400 for a bad body", async () => {
  const { service, repo } = setup();
  const router = createEmpleadosRouter({
    authenticate: createAuthenticate({ verifyToken: async (t) => (TOKENS[t] ? { id: TOKENS[t], email: "x@x.co" } : null) }),
    accessRepo: { findByUserId: async (id) => ACCESS[id] ?? null },
    service,
  });
  const server = createApp({ routes: createRoutes({ modules: { "/empleados": router } }) }).listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}/api/empleados`;
  const put = async (token, body) => {
    const res = await fetch(`${base}/333333/inclusion-carnes`, { method: "PUT", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try {
    const ok = await put("t-admin", { incluido: true, motivo: "Carnicera" });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.json.data, { cedula: "333333", incluidoEnCarnes: true, inclusionCarnes: { motivo: "Carnicera", createdAt: "2026-11-13T09:00:00.000Z", createdByName: "Ana Admin" } });
    assert.equal((await put("t-viewer", { incluido: true })).status, 403);
    assert.equal((await put("t-admin", { incluido: "si" })).status, 400);
    assert.equal(repo.state.calls.filter((c) => c[0] === "create").length, 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

// ---------------------------------------------------------------------------
// Migration 024 (static)
// ---------------------------------------------------------------------------
const read = (rel) => readFileSync(new URL(`../../db/${rel}`, import.meta.url), "utf8");
const flat = (s) => s.toLowerCase().replace(/--[^\n]*/g, "").replace(/\s+/g, " ");

test("migration 024: widens the kind check to include_meat, idempotent", () => {
  const sql = flat(read("migrations/024_meat_inclusions.sql"));
  assert.ok(sql.includes("drop constraint if exists cashier_exclusions_kind_chk"));
  assert.ok(sql.includes("check (kind in ('exclude', 'include', 'include_meat'))"));
});

test("migration 024: rollback revokes the include_meat rows before restoring the old check; verify ends in ROLLBACK", () => {
  const d = flat(read("migrations/rollback/024_meat_inclusions.down.sql"));
  assert.ok(d.indexOf("kind = 'include_meat'") < d.indexOf("check (kind in ('exclude', 'include'))"));
  assert.ok(!d.includes("delete from"));
  const v = flat(read("verification/024_meat_inclusions_verify.sql")).trim();
  assert.match(v, /^begin;/);
  assert.match(v, /rollback;$/);
  assert.ok(v.includes("all checks passed"));
});
