import test from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { createRoutes } from "../src/routes.js";
import { createAuthenticate } from "../src/shared/http/authSupabase.js";
import { createReporteNominaAccessRepo } from "../src/modules/reporteNomina/reporteNomina.access.js";
import { createReporteNominaRouter } from "../src/modules/reporteNomina/reporteNomina.routes.js";

const REPORT = "/reporte-nomina";
const HISTORY = "/historial-reporte-nomina";
const reporter = "11111111-1111-4111-8111-111111111111";
const someoneElse = "22222222-2222-4222-8222-222222222222";
const reportId = "33333333-3333-4333-8333-333333333333";

test("portal permissions: personal routes override role routes; strings and route objects are accepted", async () => {
  const profiles = {
    personal: { role: "employee", personal_routes: [{ path: REPORT }] },
    inherited: { role: "employee", personal_routes: [] },
    denied: { role: "employee", personal_routes: ["/reporte-nomina-extra"] },
    landing: { role: "landing", personal_routes: ["/acceso"] },
  };
  const roles = { employee: { permissions: [REPORT, HISTORY] }, landing: { permissions: [], redirect: REPORT } };
  const tables = { profiles, role_permissions: roles };
  const access = createReporteNominaAccessRepo({
    from: (table) => ({
      select: () => ({
        eq: (_column, key) => ({ maybeSingle: async () => ({ data: tables[table][key] ?? null }) }),
      }),
    }),
  });
  for (const [user, canReport, canViewHistory] of [
    ["personal", true, false], ["inherited", true, true],
    ["denied", false, false], ["landing", true, false], ["missing", false, false],
  ]) {
    assert.deepEqual(await access.findByUserId(user), { canReport, canViewHistory });
  }
});

test("payroll API: a user with only the module can search, submit and see their own reports", async (t) => {
  const users = {
    reporter: { id: reporter, canReport: true },
    planner: { id: someoneElse, horariosRole: "planner" },
    admin: { id: "history", canViewHistory: true, horariosRole: "admin" },
    historyOnly: { id: "history-only", canViewHistory: true, horariosRole: "viewer" },
    revoked: { id: "revoked", canViewHistory: true, horariosRole: "admin", revoked_at: "2026-12-01" },
  };
  const userById = (id) => Object.values(users).find((user) => user.id === id);
  const employee = { cedula: "1234567", nombre: "Persona de prueba", cargo: "Auxiliar", sedeNombre: "Otra sede", restriccionOperativa: "privado" };
  const row = { id: reportId, created_by: someoneElse };
  let listFilter;
  const router = createReporteNominaRouter({
    authenticate: createAuthenticate({ verifyToken: async (token) => users[token] ?? null }),
    portalAccessRepo: { findByUserId: async (id) => userById(id) },
    accessRepo: {
      findByUserId: async (id) => {
        assert.notEqual(id, reporter, "report-only access must not consult Horarios");
        const user = userById(id);
        return { role: user.horariosRole, revoked_at: user.revoked_at };
      },
    },
    empleadosService: {
      searchForPayrollReport: async () => ({ data: [employee], precontractualesDisponibles: true }),
      findByCedula: async () => employee,
    },
    repo: {
      getSettings: async () => null,
      saveSettings: async () => {},
      list: async ({ createdBy }) => { listFilter = createdBy; return []; },
      insert: async (data) => ({ ...data, id: reportId }),
      findById: async () => row,
      listReporters: async () => [],
    },
  });
  const server = createApp({ routes: createRoutes({ modules: { [REPORT]: router } }) }).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = (token, path = "", method = "GET", body) => fetch(`http://127.0.0.1:${server.address().port}/api${REPORT}${path}`, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const fields = { cargo: "Auxiliar", conceptCode: 108, hours: 2.5, reportDate: "2026-12-26" };

  assert.equal((await call("reporter", "/cierre")).status, 200);
  const search = await call("reporter", "/empleados", "POST", { q: "persona" });
  assert.equal(search.status, 200);
  const { restriccionOperativa: _private, ...publicEmployee } = employee;
  assert.deepEqual((await search.json()).data, [publicEmployee]);
  const created = await call("reporter", "", "POST", { ...fields, cedula: employee.cedula });
  assert.equal(created.status, 201);
  assert.equal((await created.json()).data.created_by, reporter);
  const history = await call("reporter", `?reportadoPor=${someoneElse}`);
  assert.equal(history.status, 200);
  assert.ok((await history.json()).concepts.some(({ code }) => code === 108));
  assert.equal(listFilter, reporter);
  assert.equal((await call("reporter", `/${reportId}`, "PUT", fields)).status, 404);
  assert.equal((await call("reporter", "/cierre", "PUT", { closesAt: null })).status, 403);
  assert.equal((await call("reporter", "/reportadores")).status, 403);

  assert.equal((await call("admin", "/reportadores")).status, 200);
  assert.equal((await call("admin", "/cierre", "PUT", { closesAt: null })).status, 200);
  assert.equal((await call("admin", `?reportadoPor=${someoneElse}`)).status, 200);
  assert.equal(listFilter, someoneElse);
  assert.equal((await call("admin", "", "POST", { ...fields, cedula: employee.cedula })).status, 403);

  for (const token of ["planner", "historyOnly", "revoked"]) {
    assert.equal((await call(token, "/cierre")).status, 403);
  }
  assert.equal((await call(null, "/cierre")).status, 401);
});
