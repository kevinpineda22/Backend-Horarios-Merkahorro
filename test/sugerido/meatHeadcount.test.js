import test from "node:test";
import assert from "node:assert/strict";

import { computeMeatHeadcount } from "../../src/modules/sugerido/domain/meatHeadcount.js";
import { CARNES_DEFAULTS, resolveCarnes } from "../../src/modules/sugerido/domain/units.js";
import { slotLabel } from "../../src/modules/sugerido/domain/dates.js";

const SETTINGS = { utilization: 0.85, carnes: { ...CARNES_DEFAULTS } };
const PRODUCTIVITY = 4.5; // 4.5 * 0.85 = 3.825 invoices per butcher-hour

/** Flat demand: `docs` per 15-minute slot from `from` to `to` (inclusive, 'HH:MM'). */
function flat(from, to, docs) {
  const idx = (f) => Number(f.slice(0, 2)) * 4 + Number(f.slice(3)) / 15;
  return Array.from({ length: idx(to) - idx(from) + 1 }, (_, i) => ({ franja: slotLabel(idx(from) + i), docs }));
}
const run = (slots, carnes = {}, productivity = PRODUCTIVITY) =>
  computeMeatHeadcount({ slots, productivity, settings: { ...SETTINGS, carnes: { ...SETTINGS.carnes, ...carnes } } });
const at = (out, franja) => out.find((s) => s.franja === franja);

test("defaults: the meat settings fall back to the documented values", () => {
  assert.deepEqual(resolveCarnes(undefined), {
    businessUnit: "003", productivity: 4.5, minStaff: 2, openingCrew: 2, openingStart: "06:00", closingEnd: "20:30", demandShiftMinutes: -15, closingMarginMinutes: 30,
  });
  assert.equal(resolveCarnes({ minStaff: 3, openingCrew: null }).minStaff, 3);
  assert.equal(resolveCarnes({ minStaff: 3, openingCrew: null }).openingCrew, 2, "null falls back to the default");
});

test("demand shifts one slot earlier, the opening crew covers 06:00 until the first trading slot, minStaff covers the close", () => {
  // 6 invoices per slot = 24 per hour -> ceil(24 / 3.825) = 7 butchers.
  const out = run(flat("07:00", "19:45", 6));

  assert.equal(out[0].franja, "06:00");
  assert.equal(out.at(-1).franja, "20:15");
  assert.equal(out.length, 58); // 06:00 .. 20:15

  // Opening crew until the first trading slot (06:45: the 07:00 checkout demand, one slot earlier).
  for (const f of ["06:00", "06:15", "06:30"]) assert.deepEqual([at(out, f).required, at(out, f).status, at(out, f).forecastDocs], [2, "ok", 0], f);
  assert.deepEqual([at(out, "06:45").required, at(out, "06:45").status], [7, "ok"]);

  // Last trading slot is 19:30 (the 19:45 checkout); from 19:45 to closingEnd (20:30, exclusive) minStaff stays.
  assert.equal(at(out, "19:30").required, 7);
  for (const f of ["19:45", "20:00", "20:15"]) assert.equal(at(out, f).required, 2, f);
  assert.equal(at(out, "20:30"), undefined, "nobody is scheduled from closingEnd on");
});

test("without a demand shift the trading range is the forecast range", () => {
  const out = run(flat("07:00", "19:45", 6), { demandShiftMinutes: 0 });
  assert.equal(out[0].franja, "06:00");
  for (const f of ["06:00", "06:15", "06:30", "06:45"]) assert.equal(at(out, f).required, 2, f);
  assert.equal(at(out, "07:00").required, 7);
  assert.equal(at(out, "19:45").required, 7);
  assert.deepEqual(["20:00", "20:15"].map((f) => at(out, f).required), [2, 2]);
  assert.equal(out.at(-1).franja, "20:15");
});

test("required = max(minStaff, ceil(smoothed docs per hour / (productivity * utilization)))", () => {
  // 1 invoice per slot = 4 per hour -> ceil(4 / 3.825) = 2; a higher minimum wins.
  assert.equal(at(run(flat("07:00", "19:45", 1), { demandShiftMinutes: 0 }), "10:00").required, 2);
  assert.equal(at(run(flat("07:00", "19:45", 1), { demandShiftMinutes: 0, minStaff: 3 }), "10:00").required, 3);
  // 3.825 per hour is exactly one butcher: 0.95625 per slot is below the minimum of 2 anyway.
  assert.equal(at(run(flat("07:00", "19:45", 0.95625), { demandShiftMinutes: 0, minStaff: 1 }), "10:00").required, 1);
  // A higher utilization-adjusted capacity needs fewer people.
  const slow = computeMeatHeadcount({ slots: flat("07:00", "19:45", 6), productivity: 9, settings: SETTINGS });
  assert.equal(at(slow, "10:00").required, 4); // ceil(24 / 7.65)
});

test("the peak is sized by the demand, smoothed over the neighbouring slots", () => {
  const slots = flat("07:00", "19:45", 2);
  slots.find((s) => s.franja === "10:15").docs = 8; // one spike
  const out = run(slots, { demandShiftMinutes: 0 });
  // The spike and its two neighbours average (2 + 8 + 2) / 3 = 4 per slot = 16 per hour -> ceil(16 / 3.825) = 5.
  for (const f of ["10:00", "10:15", "10:30"]) assert.equal(at(out, f).required, 5, f);
  assert.equal(at(out, "09:45").required, 3, "further away the baseline applies: 8 per hour -> ceil(2.09)");
});

test("a quiet slot inside the trading day still gets the minimum crew", () => {
  const slots = [...flat("07:00", "11:45", 6), ...flat("12:15", "19:45", 6)]; // no slot at 12:00 and no invoices
  const out = run(slots, { demandShiftMinutes: 0 });
  assert.deepEqual([at(out, "12:00").required, at(out, "12:00").status], [2, "ok"]);
  const zero = flat("07:00", "19:45", 6);
  zero.find((s) => s.franja === "13:00").docs = 0;
  assert.deepEqual([at(run(zero, { demandShiftMinutes: 0 }), "13:00").required, at(run(zero, { demandShiftMinutes: 0 }), "13:00").status], [2, "ok"]);
});

test("stray receipts after closing do not keep the counter staffed past closingEnd", () => {
  const slots = [...flat("07:00", "19:45", 6), { franja: "21:00", docs: 0.3 }, { franja: "21:15", docs: 0.3 }];
  const out = run(slots);
  assert.equal(at(out, "21:00").required, 0);
  assert.equal(at(out, "21:00").status, "closed");
  assert.equal(at(out, "20:15").required, 2);
});

test("a day without demand gets neither crew: the store does not trade", () => {
  assert.deepEqual(run([]), []);
  const zeros = run(flat("07:00", "19:45", 0));
  assert.ok(zeros.every((s) => s.required === 0 && s.status === "closed"));
});

test("without a usable productivity nothing is invented", () => {
  for (const productivity of [null, 0]) {
    const out = run(flat("07:00", "19:45", 6), {}, productivity);
    assert.ok(out.every((s) => s.required === null && s.status === "unknown"), String(productivity));
    assert.equal(out[0].franja, "06:45", "no opening crew without a trading range");
  }
});

test("openingStart later than the first trading slot adds no opening crew", () => {
  const out = run(flat("07:00", "19:45", 6), { openingStart: "09:00" });
  assert.equal(out[0].franja, "06:45");
  assert.equal(at(out, "06:45").required, 7);
});

test("openingCrew 0 disables the opening crew; a closingEnd before the last trading slot adds no closing crew", () => {
  assert.equal(run(flat("07:00", "19:45", 6), { openingCrew: 0 })[0].franja, "06:45");
  const out = run(flat("07:00", "19:45", 6), { closingEnd: "19:00" });
  assert.equal(out.at(-1).franja, "19:30");
});

test("a shift never moves demand outside the day", () => {
  const out = run([{ franja: "00:00", docs: 6 }, { franja: "23:45", docs: 6 }], { demandShiftMinutes: -15 });
  assert.ok(out.every((s) => /^\d\d:\d\d$/.test(s.franja)));
  assert.equal(out.some((s) => s.franja === "23:30"), true);
});

test("invalid configuration is rejected", () => {
  assert.throws(() => run(flat("07:00", "08:00", 1), { demandShiftMinutes: -10 }), /multiple of 15/);
  assert.throws(() => run(flat("07:00", "08:00", 1), { minStaff: -1 }), /minStaff/);
  assert.throws(() => run(flat("07:00", "08:00", 1), { openingCrew: 1.5 }), /openingCrew/);
  assert.throws(() => run(flat("07:00", "08:00", 1), { openingStart: "6" }), /Invalid slot/);
  assert.throws(() => computeMeatHeadcount({ slots: [], productivity: 4, settings: { utilization: 0.85 } }), /carnes/);
});

test("demand registered after closingEnd is not staffed: the late checkouts close at closingEnd", () => {
  const out = run(flat("07:00", "20:45", 6), { demandShiftMinutes: 0 });
  assert.deepEqual([at(out, "20:15").status, at(out, "20:15").required > 0], ["ok", true]);
  for (const franja of ["20:30", "20:45"]) assert.deepEqual([at(out, franja).required, at(out, franja).status], [0, "closed"], franja);
});
