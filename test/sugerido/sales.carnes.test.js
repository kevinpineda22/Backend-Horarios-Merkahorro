import test from "node:test";
import assert from "node:assert/strict";
import { createSalesRepo } from "../../src/modules/sugerido/repositories/sales.pg.js";

// Fake pg pool: logs every statement and answers the history query and the max(fecha) query.
function fakePool({ rows = [], asOf = null, failOn = null } = {}) {
  const log = [];
  const client = {
    async query(sql, params) {
      log.push({ sql: String(sql), params });
      if (failOn && String(sql).includes(failOn.match)) throw failOn.error;
      if (/max\(fecha\)/i.test(sql)) return { rows: [{ data_as_of: asOf }] };
      if (/GROUP BY/i.test(sql)) return { rows };
      return { rows: [] };
    },
    release(arg) {
      log.push({ release: arg });
    },
  };
  return { log, pool: { connect: async () => client } };
}
const ARGS = { bodegas: ["PV001"], desde: "2026-01-01", hasta: "2026-11-22", unit: "CARNES", businessUnit: "003" };
const row = (o = {}) => ({ fecha: "2026-11-20", franja: "08:00:00", facturas: "10", devoluciones: "2", venta: "150000.50", ...o });

test("CARNES reads the business-unit table filtered by the configured unit, in a READ ONLY transaction", async () => {
  const { pool, log } = fakePool({ asOf: "2026-11-22" });
  await createSalesRepo(pool).loadSlotHistory(ARGS);

  const q = log.find((l) => /GROUP BY/i.test(l.sql));
  assert.match(q.sql, /merkahorro_siesa\.ventas_pdv_resumen_negocio_franja/);
  assert.doesNotMatch(q.sql, /ventas_pdv_resumen_cajeras/);
  assert.deepEqual(q.params, [["PV001"], "2026-01-01", "2026-11-22", "003"]);
  assert.match(q.sql, /bodega = ANY\(\$1::text\[\]\)/);
  assert.match(q.sql, /unidad_negocio = \$4::text/);
  assert.match(q.sql, /fecha >= \$2::date/);
  assert.match(q.sql, /fecha <= \$3::date/);
  assert.match(q.sql, /GROUP BY fecha, franja/i);
  assert.ok(!q.sql.includes("003") && !q.sql.includes("2026"), "no interpolated values");

  const m = log.find((l) => /max\(fecha\)/i.test(l.sql));
  assert.match(m.sql, /ventas_pdv_resumen_negocio_franja/);
  assert.match(m.sql, /unidad_negocio = \$3::text/);
  assert.deepEqual(m.params, [["PV001"], "2026-11-22", "003"]);

  const stmts = log.filter((l) => l.sql).map((l) => l.sql);
  assert.match(stmts[0], /^BEGIN READ ONLY$/);
  assert.match(stmts.at(-1), /^COMMIT$/);
  assert.deepEqual(log.at(-1), { release: undefined });
});

test("CARNES has the cashier output shape: docs = facturas + devoluciones, no productivity rows", async () => {
  const { pool } = fakePool({
    asOf: "2026-11-22",
    rows: [row(), row({ franja: "08:15:00", facturas: "5", devoluciones: "0", venta: "20" }), row({ fecha: "2026-11-21", franja: "09:00:00", facturas: "1", devoluciones: "0", venta: "1" })],
  });
  const res = await createSalesRepo(pool).loadSlotHistory(ARGS);
  assert.deepEqual(res.slots, {
    "2026-11-20": { "08:00": { docs: 12, venta: 150000.5 }, "08:15": { docs: 5, venta: 20 } },
    "2026-11-21": { "09:00": { docs: 1, venta: 1 } },
  });
  assert.deepEqual(res.daily, { "2026-11-20": 17, "2026-11-21": 1 });
  assert.deepEqual(res.productivityRows, []);
  assert.equal(res.dataAsOf, "2026-11-22");
});

test("CARNES without data answers empty shapes and a null dataAsOf", async () => {
  const res = await createSalesRepo(fakePool().pool).loadSlotHistory(ARGS);
  assert.deepEqual(res, { dataAsOf: null, slots: {}, daily: {}, productivityRows: [] });
});

test("CAJAS stays on the cashier table, with or without an explicit unit", async () => {
  for (const extra of [{}, { unit: "CAJAS" }]) {
    const { pool, log } = fakePool();
    await createSalesRepo(pool).loadSlotHistory({ bodegas: ["PV001"], desde: "2026-01-01", hasta: "2026-11-22", ...extra });
    const q = log.find((l) => /GROUP BY/i.test(l.sql));
    assert.match(q.sql, /ventas_pdv_resumen_cajeras/);
    assert.deepEqual(q.params, [["PV001"], "2026-01-01", "2026-11-22"]);
  }
});

test("CARNES needs a business unit; an unknown unit is rejected before any connection", async () => {
  const { pool, log } = fakePool();
  const repo = createSalesRepo(pool);
  for (const businessUnit of [undefined, null, "", "  ", 3]) {
    await assert.rejects(repo.loadSlotHistory({ ...ARGS, businessUnit }), /businessUnit/);
  }
  await assert.rejects(repo.loadSlotHistory({ ...ARGS, unit: "OTRA" }), /Unknown unit/);
  assert.equal(log.length, 0);
});

test("CARNES maps database failures and invalid rows like the cashier history", async () => {
  const timeout = fakePool({ failOn: { match: "GROUP BY", error: Object.assign(new Error("canceled"), { code: "57014" }) } });
  await assert.rejects(createSalesRepo(timeout.pool).loadSlotHistory(ARGS), (e) => e.statusCode === 504 && e.code === "SALES_DB_TIMEOUT");
  assert.deepEqual(timeout.log.at(-1).release?.code, "57014", "the client is destroyed on failure");

  const down = fakePool({ failOn: { match: "GROUP BY", error: new Error("boom") } });
  await assert.rejects(createSalesRepo(down.pool).loadSlotHistory(ARGS), (e) => e.statusCode === 503 && e.code === "SALES_DB_UNAVAILABLE");

  for (const bad of [row({ facturas: null }), row({ venta: "abc" }), row({ franja: "08:07:00" })]) {
    await assert.rejects(createSalesRepo(fakePool({ rows: [bad] }).pool).loadSlotHistory(ARGS), (e) => e.statusCode === 502 && e.code === "SALES_DATA_INVALID");
  }
  await assert.rejects(createSalesRepo(fakePool({ rows: [row(), row()] }).pool).loadSlotHistory(ARGS), (e) => e.code === "SALES_DATA_INVALID", "duplicate slot");
});
