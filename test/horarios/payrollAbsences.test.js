import test from "node:test";
import assert from "node:assert/strict";
import { absenceBlocksByCedula, novedadBlocks } from "../../src/modules/horarios/domain/payrollAbsences.js";
import { employeeNovelties } from "../../src/modules/horarios/domain/payrollRules.js";

const FROM = "2026-11-30";
const TO = "2026-12-06";
const nov = (tipo, fecha_inicio, fecha_fin, over = {}) => ({ cedula: "111", tipo, subtipo: null, fecha_inicio, fecha_fin, anulada: false, ...over });
const shift = (fecha, startTime, endTime) => ({ cedula: "111", sedeId: "barbosa", fecha, tipo: "TRABAJO", startTime, endTime, breakMinutes: 0 });
const days = (blocks) => blocks.map((b) => `${b.fecha} ${b.start}-${b.end}`);

test("whole-day novedades block every day of their range, clipped to the period", () => {
  for (const tipo of ["Incapacidades", "Vacaciones", "Licencias", "Día de la Familia"]) {
    assert.deepEqual(days(novedadBlocks(nov(tipo, "2026-11-28", "2026-12-01"), FROM, TO)), ["2026-11-30 0-1440", "2026-12-01 0-1440"], tipo);
  }
});

test("permisos: by hours only their hours; otherwise whole days", () => {
  const byHours = nov("Permisos", "2026-12-02", "2026-12-02", { detalles: { porHoras: true, horas: [{ fecha: "2026-12-02", inicio: "08:00", fin: "10:30" }] } });
  assert.deepEqual(days(novedadBlocks(byHours, FROM, TO)), ["2026-12-02 480-630"]);
  assert.deepEqual(days(novedadBlocks(nov("Permisos", "2026-12-02", "2026-12-03", { detalles: {} }), FROM, TO)), ["2026-12-02 0-1440", "2026-12-03 0-1440"]);
});

test("permisos académicos: parcial blocks its hours, libre its days, redistribuir nothing", () => {
  const dias = [{ fecha: "2026-12-01", inicio: "14:00", fin: "18:00" }, { fecha: "2026-12-03", inicio: "14:00", fin: "18:00" }];
  assert.deepEqual(days(novedadBlocks(nov("Permisos académicos", "2026-12-01", "2026-12-03", { detalles: { modo: "parcial", dias } }), FROM, TO)), ["2026-12-01 840-1080", "2026-12-03 840-1080"]);
  const libre = nov("Permisos académicos", "2026-12-01", "2026-12-03", { detalles: { modo: "libre", dias: [{ fecha: "2026-12-01" }, { fecha: "2026-12-03" }] } });
  assert.deepEqual(days(novedadBlocks(libre, FROM, TO)), ["2026-12-01 0-1440", "2026-12-03 0-1440"]);
  assert.deepEqual(novedadBlocks(nov("Permisos académicos", "2026-12-01", "2026-12-03", { detalles: { modo: "redistribuir", dias } }), FROM, TO), []);
});

test("cancelled novedades and rows with reversed dates block nothing", () => {
  const map = absenceBlocksByCedula([nov("Incapacidades", "2026-12-01", "2026-12-01", { anulada: true }), nov("Vacaciones", "2026-12-03", "2026-12-01")], FROM, TO);
  assert.equal(map.size, 0);
});

test("work scheduled during an incapacidad is not worked: hours and surcharges drop, the day is reported", () => {
  // Mon-Sat 07:00-15:00 (48 h: 6 h extra) and an incapacidad Mon-Tue.
  const rows = ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-05"].map((d) => shift(d, "07:00", "15:00"));
  const blocks = absenceBlocksByCedula([nov("Incapacidades", "2026-11-30", "2026-12-01")], FROM, TO).get("111");
  const before = employeeNovelties(rows, FROM, TO, new Set());
  const after = employeeNovelties(rows, FROM, TO, new Set(), blocks);
  assert.equal(before.totals.workedHours, 48);
  assert.equal(before.totals.extras, 6);
  assert.equal(after.totals.workedHours, 32);
  assert.equal(after.totals.extras, 0);
  assert.equal(after.totals.absentHours, 16);
  assert.deepEqual(after.absentDays, [{ fecha: "2026-11-30", hours: 8 }, { fecha: "2026-12-01", hours: 8 }]);
});

test("a permiso by hours discounts only the overlapping minutes, and a Sunday incapacidad removes the dominical", () => {
  const rows = [shift("2026-12-02", "08:00", "16:00"), shift("2026-12-06", "08:00", "14:00")];
  const blocks = absenceBlocksByCedula(
    [
      nov("Permisos", "2026-12-02", "2026-12-02", { detalles: { porHoras: true, horas: [{ fecha: "2026-12-02", inicio: "07:00", fin: "10:00" }] } }),
      nov("Incapacidades", "2026-12-06", "2026-12-06"),
    ],
    FROM,
    TO,
  ).get("111");
  const r = employeeNovelties(rows, FROM, TO, new Set(), blocks);
  assert.equal(r.totals.workedHours, 6);
  assert.equal(r.totals.dominicales, 0);
  assert.deepEqual(r.absentDays, [{ fecha: "2026-12-02", hours: 2 }, { fecha: "2026-12-06", hours: 6 }]);
});
