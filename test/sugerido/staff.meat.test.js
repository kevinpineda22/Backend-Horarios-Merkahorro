import test from "node:test";
import assert from "node:assert/strict";

import { createStaffPort, isMeatCargo, MEAT_CARGOS } from "../../src/modules/sugerido/repositories/staff.port.js";
import { createHttpError } from "../../src/shared/http/HttpError.js";

const row = (cedula, cargo, sedeId = "s1", extra = {}) => ({
  cedula, nombre: "N", cargo, sedeId, activo: true, unmappedSede: sedeId === null, restriccionOperativa: null, ...extra,
});

function setup({ rows = [], loans = null, listError } = {}) {
  const calls = [];
  const empleados = {
    async list(access, filters) {
      calls.push({ access, filters });
      if (listError) throw listError;
      const data = filters?.sede ? rows.filter((r) => r.sedeId === filters.sede) : rows;
      return { data, total: data.length, actualizado: "2026-11-30T10:00:00Z" };
    },
  };
  const sedeRepo = {
    async getSede(id) {
      if (id === "nope") throw createHttpError(404, "La sede no está configurada para el sugerido.", "SEDE_NOT_MAPPED");
      return { sedeId: id, nombre: "Sede", bodegas: ["B1"], activo: true };
    },
  };
  const loansRepo = loans ? { async listActiveByWeek() { return loans; } } : null;
  return { port: createStaffPort(empleados, sedeRepo, loansRepo), calls };
}

test("the meat cargo is an exact allowlist, accent, case and spacing insensitive", () => {
  assert.deepEqual([...MEAT_CARGOS], ["auxiliar de carnicos", "auxiliar carnicos"]);
  for (const cargo of ["AUXILIAR DE CÁRNICOS", "AUXILIAR DE CARNICOS", "Auxiliar de Cárnicos", "  auxiliar   de carnicos ", "AUXILIAR CARNICOS", "Auxiliar Cárnicos"]) assert.equal(isMeatCargo(cargo), true, cargo);
  for (const cargo of ["AUXILIAR DE CARNES", "JEFE DE CARNES", "AUXILIAR DE CÁRNICOS 2", "CARNICERO", "CAJERA", "", null, undefined]) assert.equal(isMeatCargo(cargo), false, String(cargo));
});

test("getMeatPool returns the active butchers of the sede as normalized, unique cedulas", async () => {
  const { port } = setup({
    rows: [
      row("0012345", "AUXILIAR DE CÁRNICOS"),
      row("12345", "AUXILIAR DE CARNICOS"), // same person after normalization
      row("1.234.567-8", "Auxiliar de cárnicos"),
      row("55555", "CAJERA"),
      row("66666", "JEFE DE CARNES"),
      row("77777", "AUXILIAR DE CARNICOS", "s2"),
      row("11111", "AUXILIAR DE CARNICOS", "s1", { activo: false }),
      row("22222", "AUXILIAR DE CARNICOS", "s1", { precontractual: true }),
      row("", "AUXILIAR DE CARNICOS"),
    ],
  });
  assert.deepEqual(await port.getMeatPool("s1"), [{ cedula: "12345" }, { cedula: "12345678" }]);
});

test("a butcher marked \"Programar en caja\" works the register: she counts in the cashier pool only, never in both", async () => {
  const rows = [
    row("100001", "AUXILIAR DE CARNICOS", "s1", { incluidoEnCaja: true }),
    row("100002", "AUXILIAR DE CARNICOS"),
    row("100003", "AUXILIAR DE HORNOS", "s1", { incluidoEnCaja: true }),
    row("100004", "AUXILIAR DE HORNOS"),
  ];
  const { port } = setup({ rows });
  assert.deepEqual(await port.getMeatPool("s1", null, ["AUXILIAR DE HORNOS"]), [{ cedula: "100002" }, { cedula: "100004" }]);
  assert.deepEqual(await port.getCashierPool("s1"), [{ cedula: "100001" }, { cedula: "100003" }]);
});

test("the cashier pool is unaffected by butchers and the meat pool by cashiers", async () => {
  const rows = [row("111111", "CAJERA"), row("222222", "AUXILIAR DE CARNICOS")];
  const { port } = setup({ rows });
  assert.deepEqual(await port.getCashierPool("s1"), [{ cedula: "111111" }]);
  assert.deepEqual(await port.getMeatPool("s1"), [{ cedula: "222222" }]);
});

test("getMeatPool is loan-aware exactly like the cashier pool", async () => {
  const rows = [
    row("100001", "AUXILIAR DE CARNICOS", "s1"), // lent out of s1
    row("100002", "AUXILIAR DE CARNICOS", "s1"),
    row("200001", "AUXILIAR DE CÁRNICOS", "s2"), // lent in to s1
    row("200002", "CAJERA", "s2"), // a cashier lent in is not a butcher
  ];
  const loans = [
    { cedula: "100001", homeSedeId: "s1", hostSedeId: "s2" },
    { cedula: "200001", homeSedeId: "s2", hostSedeId: "s1" },
    { cedula: "200002", homeSedeId: "s2", hostSedeId: "s1" },
  ];
  const { port } = setup({ rows, loans });
  assert.deepEqual((await port.getMeatPool("s1", "2026-11-23")).map((p) => p.cedula).sort(), ["100002", "200001"]);
  // Without a week the loans are ignored.
  assert.deepEqual((await port.getMeatPool("s1")).map((p) => p.cedula).sort(), ["100001", "100002"]);
});

test("getMeatPool reads with the internal access and never turns a failure into an empty pool", async () => {
  const { port, calls } = setup({ rows: [row("100001", "AUXILIAR DE CARNICOS")] });
  await port.getMeatPool("s1");
  assert.deepEqual(calls[0].access, { role: "admin", sedeIds: null });
  assert.deepEqual(calls[0].filters, { sede: "s1", precontractuales: true });

  const boom = new Error("directory down");
  await assert.rejects(setup({ listError: boom }).port.getMeatPool("s1"), (e) => e === boom);
  await assert.rejects(setup().port.getMeatPool("nope"), (e) => e.code === "SEDE_NOT_MAPPED");
  await assert.rejects(setup().port.getMeatPool("  "), (e) => e.code === "SEDE_NOT_MAPPED");
});
