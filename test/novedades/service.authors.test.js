import test from "node:test";
import assert from "node:assert/strict";
import { createFakeRepo, ID_A, ID_B } from "./helpers.js";

const { createNovedadesService } = await import("../../src/modules/novedades/novedades.service.js");

const NOW = new Date("2026-10-28T15:00:00.000Z");
const admin = Object.freeze({ role: "admin", sedeIds: null });
const PROFILES = { "u-creator": { nombre: "Líder Plaza" }, "u-editor": { nombre: "Analista" }, "u-noname": {} };
const row = (o) => ({ cedula: "1020304050", tipo: "Permisos", fecha_inicio: "2026-11-10", fecha_fin: "2026-11-15", sede_id: "s1", ...o });

function make(seed, { withProfiles = true } = {}) {
  const repo = createFakeRepo(seed);
  const lookups = [];
  const profilesRepo = withProfiles
    ? { findById: async (id) => (lookups.push(id), PROFILES[id] ?? null) }
    : undefined;
  return { repo, lookups, svc: createNovedadesService({ repo, profilesRepo, now: () => NOW }) };
}

test("list: each novedad carries the names of who created, edited and cancelled it", async () => {
  const { svc } = make([
    row({ id: ID_A, created_by: "u-creator", updated_by: "u-editor", anulada: true, anulada_por: "u-editor" }),
    row({ id: ID_B, created_by: "u-creator", updated_by: "u-creator", fecha_inicio: "2026-11-01" }),
  ]);
  const { data } = await svc.list(admin, { incluirAnuladas: true });
  const a = data.find((d) => d.id === ID_A);
  const b = data.find((d) => d.id === ID_B);
  assert.deepEqual([a.createdByName, a.updatedByName, a.anuladaPorName], ["Líder Plaza", "Analista", "Analista"]);
  assert.deepEqual([b.createdByName, b.updatedByName, b.anuladaPorName], ["Líder Plaza", "Líder Plaza", null]);
  assert.equal(a.createdBy, "u-creator", "ids stay in the DTO");
});

test("names are null for a null id, a profile without name or an unknown profile; or without a profiles port", async () => {
  const { svc } = make([row({ id: ID_A, created_by: "u-noname", updated_by: null, anulada_por: null })]);
  const { data } = await svc.get(admin, ID_A);
  assert.deepEqual([data.createdByName, data.updatedByName, data.anuladaPorName], [null, null, null]);
  const gone = make([row({ id: ID_A, created_by: "u-gone", updated_by: "u-gone" })]);
  assert.equal((await gone.svc.get(admin, ID_A)).data.createdByName, null);
  const bare = make([row({ id: ID_A, created_by: "u-creator" })], { withProfiles: false });
  assert.equal((await bare.svc.get(admin, ID_A)).data.createdByName, null);
});

test("the resolver is cached per request: one lookup per distinct id", async () => {
  const { svc, lookups } = make([
    row({ id: ID_A, created_by: "u-creator", updated_by: "u-creator" }),
    row({ id: ID_B, created_by: "u-creator", updated_by: "u-creator", fecha_inicio: "2026-11-01" }),
  ]);
  await svc.list(admin, {});
  assert.deepEqual(lookups, ["u-creator"]);
});

test("create, update and anular responses include the names", async () => {
  const { svc } = make([row({ id: ID_A, created_by: "u-creator", updated_by: "u-creator" })]);
  const editor = { id: "u-editor" };
  const upd = await svc.update(admin, editor, ID_A, { observacion: "x" });
  assert.equal(upd.data.createdByName, "Líder Plaza");
  assert.equal(upd.data.updatedByName, "Analista");
  const anu = await svc.anular(admin, editor, ID_A, { motivo: "m" });
  assert.equal(anu.data.anuladaPorName, "Analista");
  const created = await svc.create(admin, editor, { cedula: "1020304050", tipo: "Vacaciones", fechaInicio: "2026-11-03", fechaFin: "2026-11-14", observacion: null, sedeId: "s1", detalles: { periodo: "2026", fechaRegreso: "2026-11-16" } });
  assert.equal(created.data.createdByName, "Analista");
  assert.equal(created.data.anuladaPorName, null);
});
