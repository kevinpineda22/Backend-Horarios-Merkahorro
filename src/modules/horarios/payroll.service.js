import { createHash } from "node:crypto";
import { teamLabel } from "./domain/teams.js";
import { licenciaSummary } from "./domain/payrollLicencias.js";
import { PAYROLL_ABSENCE_TYPES, absenceBlocksByCedula } from "./domain/payrollAbsences.js";
import { isCashierCargo } from "../sugerido/repositories/staff.port.js";
import { createHttpError } from "../../shared/http/HttpError.js";
import { canAccessSede } from "../../shared/http/authorize.js";
import { getHoliday } from "../sugerido/domain/calendar.js";
import { addDays, bogotaToday, diffDays, isoDow, mondayOf } from "../sugerido/domain/dates.js";
import { MAX_PERIOD_WEEKS, defaultPeriod, periodError, periodWeeks } from "./domain/payrollPeriod.js";
import { attributeWeekExtras } from "./domain/extrasAttribution.js";
import {
  PAYROLL_ENGINE_VERSION,
  SIESA_HEADERS,
  employeeNovelties,
  roundHours,
  siesaTuples,
} from "./domain/payrollRules.js";

const READER_ROLES = ["admin", "planner"];
const DEFAULT_CUT_LIMIT = 40;
// payroll_cut_lines.cedula check. Shift cedulas always conform, so a line that does not is a zero-hour
// directory row: it cannot be stored and carries no hours, so it is left out of the snapshot.
const CEDULA_FORMAT = /^[0-9]{5,15}$/;
const ADMIN_SCOPE = Object.freeze({ role: "admin", sedeIds: null });
const CONCEPTS = ["extras", "nocturnas", "dominicales", "festivos"];

const MINUTE_KEYS = ["worked", "ordinaryDay", "ordinaryNight", "extraDay", "extraNight", "sunday", "holiday", "discountedByNovedad"];
const EMPTY_MINUTES = Object.fromEntries(MINUTE_KEYS.map((k) => [k, 0]));
const clock = (minute) => `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;

const hhmm = (t) => (t == null ? null : String(t).slice(0, 5));
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The shape payrollRules works with: a shift row of any sede.
const toRuleRow = (r) => ({
  cedula: r.cedula,
  sedeId: r.sede_id,
  fecha: r.fecha,
  tipo: r.tipo,
  startTime: hhmm(r.start_time),
  endTime: hhmm(r.end_time),
  breakMinutes: r.break_minutes ?? 0,
  lunchStart: hhmm(r.lunch_start),
});

/** Holidays of [from, to] from the injected calendar: { set, list: [{ fecha, nombre }] }. */
export function buildHolidaySet(from, to, getHolidayFn = getHoliday) {
  const list = [];
  for (let d = from; diffDays(to, d) >= 0; d = addDays(d, 1)) {
    const nombre = getHolidayFn(d);
    if (nombre) list.push({ fecha: d, nombre });
  }
  return { set: new Set(list.map((h) => h.fecha)), list };
}

// Latest TRABAJO shift of the period: fecha desc, start desc, sede asc (W5).
const compareLast = (a, b) =>
  byText(b.fecha, a.fecha) || byText(String(b.start_time), String(a.start_time)) || byText(a.sede_id, b.sede_id);
const ovenRole = (shift) => shift?.sede_id === "copacabana" && shift.cargo === "HORNO" ? "Horno" : null;

const hasConcepts = (totals) => CONCEPTS.some((k) => totals[k] > 0);

// W3: hashes only hour-bearing data, so renames and zero-hour directory rows do not change it.
function fingerprintOf(allRows, holidayList) {
  const lines = allRows
    .filter((r) => r.totals.workedHours > 0)
    .sort((a, b) => byText(a.cedula, b.cedula))
    .map((r) => [
      r.cedula,
      r.siesaCode,
      r.weeks.map((w) => [w.weekStart, w.workedHours, w.extras, w.nocturnas, w.dominicales, w.festivos, w.sundayFestiveHours]),
    ]);
  const canonical = JSON.stringify({ v: PAYROLL_ENGINE_VERSION, holidays: holidayList.map((h) => h.fecha), lines });
  return createHash("sha256").update(canonical).digest("hex");
}

const zeroTotals = () => ({ extras: 0, nocturnas: 0, dominicales: 0, festivos: 0 });

// SIESA block of a report: rows with hours and a branch become tuples; rows with hours and no branch block the export (A4).
function siesaOf(rows) {
  const exportable = rows.filter((r) => hasConcepts(r.totals));
  return {
    exportable,
    siesa: {
      headers: [...SIESA_HEADERS],
      // Every line goes to the payroll branch (SIESA_PAYROLL_BRANCH): a person without a store is still exportable.
      rows: siesaTuples(exportable),
      errors: [],
    },
  };
}

function totalsOf(rows) {
  const totals = { employees: rows.length };
  for (const k of CONCEPTS) totals[k] = roundHours(rows.reduce((acc, r) => acc + r.totals[k], 0));
  return totals;
}

// A stored payroll_cuts row (snake_case) as the API shape. `totals`/`employees` are overridden when scoped.
const cutView = (row, nameOf) => ({
  id: Number(row.id),
  from: row.period_start,
  to: row.period_end,
  state: row.state,
  employees: row.employees,
  totals: Object.fromEntries(CONCEPTS.map((k) => [k, Number(row[k])])),
  engineVersion: row.engine_version,
  createdBy: row.created_by,
  createdByName: nameOf(row.created_by),
  createdAt: row.created_at,
  voidedBy: row.voided_by ?? null,
  voidedByName: row.voided_by ? nameOf(row.voided_by) : null,
  voidedAt: row.voided_at ?? null,
  voidReason: row.void_reason ?? null,
});

// Snapshot sent to payroll_cut_save (snake_case keys, read by jsonb_to_recordset). Zero-hour lines included (W6).
function toSnapshot(rows, calendar) {
  return {
    sundays: calendar.sundays,
    holidays: calendar.holidays,
    engineVersion: PAYROLL_ENGINE_VERSION,
    lines: rows
      .filter((r) => CEDULA_FORMAT.test(r.cedula))
      .map((r) => ({
        cedula: r.cedula,
        nombre: r.nombre,
        cargo: r.cargo,
        sede_id: r.sedeId,
        siesa_code: r.siesaCode,
        branch_source: r.branchSource,
        in_directory: Boolean(r.inDirectory),
        worked_hours: r.totals.workedHours,
        extras: r.totals.extras,
        nocturnas: r.totals.nocturnas,
        dominicales: r.totals.dominicales,
        festivos: r.totals.festivos,
        sunday_festive_hours: r.totals.sundayFestiveHours,
        weeks: r.weeks.map((w) => ({
          week_start: w.weekStart,
          worked_hours: w.workedHours,
          extras: w.extras,
          nocturnas: w.nocturnas,
          dominicales: w.dominicales,
          festivos: w.festivos,
          sunday_festive_hours: w.sundayFestiveHours,
          has_overlap: w.hasOverlap,
        })),
      })),
  };
}

/**
 * Payroll report and cut use cases. Ports:
 *   repo              listShiftsInRange / listSchedulesInRange / listSedes
 *                     and the cuts: findPaidCutOverlapping / findLastPaidCut / saveCut / voidCut /
 *                     listCuts / getCut / sumCutLines (the two finders are optional for report-only wiring)
 *   profilesRepo      findById(userId) -> { nombre } (names of who saved/voided; optional)
 *   empleadosService  list(access) -> { data: [{ cedula, nombre, cargo, sedeId }] }
 *   getHolidayFn      (fecha) -> holiday name | null
 *   now               () -> Date (clock, injected for tests)
 * Every employee is computed company-wide (hours count across sedes); rows are filtered by access afterwards.
 */
export function createPayrollService({
  repo,
  empleadosService,
  profilesRepo,
  novedadesRepo = null, // optional: novedades discount work scheduled during an absence; licences are shown to nómina
  loansRepo = null, // optional: a loan in the period's last week sets the SIESA branch to the host sede (old scheduler)
  getHolidayFn = getHoliday,
  now = () => new Date(),
}) {
  function assertAdmin(access) {
    if (access?.role !== "admin") {
      throw createHttpError(403, "No tienes permisos para realizar esta acción.", "FORBIDDEN_ROLE");
    }
  }

  const invalidPeriod = () =>
    createHttpError(
      400,
      `El periodo debe ser de 1 a ${MAX_PERIOD_WEEKS} semanas completas, de lunes a domingo.`,
      "PAYROLL_PERIOD_INVALID",
    );

  // Stored cuts as API objects. Names are cosmetic: a failing profile lookup leaves the name null.
  async function presentCuts(rows) {
    const names = new Map();
    for (const row of rows) {
      for (const id of [row.created_by, row.voided_by]) {
        if (!id || names.has(id) || !profilesRepo) continue;
        try {
          names.set(id, (await profilesRepo.findById(id))?.nombre ?? null);
        } catch (err) {
          console.error("[payroll] profile lookup failed:", err?.message);
          names.set(id, null);
        }
      }
    }
    const nameOf = (id) => names.get(id) ?? null;
    return rows.map((row) => cutView(row, nameOf));
  }

  // The sede filter of a request: the union of the legacy single `sedeId` and the `sedeIds` list, as a Set
  // (null = no filter, the whole company).
  function selectionOf({ sedeId, sedeIds } = {}) {
    const ids = [...(sedeId === undefined ? [] : [sedeId]), ...(sedeIds ?? [])];
    return ids.length ? new Set(ids) : null;
  }

  function assertCanRead(access, selection) {
    if (!access || !READER_ROLES.includes(access.role)) {
      throw createHttpError(403, "No tienes permisos para realizar esta acción.", "FORBIDDEN_ROLE");
    }
    if (selection && [...selection].some((id) => !canAccessSede(access, id))) {
      throw createHttpError(403, "No tienes acceso a esta sede.", "FORBIDDEN_SEDE");
    }
  }

  async function resolvePeriod({ from, to }, today) {
    if (from === undefined && to === undefined) {
      // W2: the cut grid continues the day after the newest PAGADO cut, else the block containing today.
      const lastPaid = repo.findLastPaidCut ? await repo.findLastPaidCut() : null;
      return { ...defaultPeriod({ today, lastPaidEnd: lastPaid?.to ?? null }), isDefault: true };
    }
    if (periodError(from, to)) throw invalidPeriod();
    return { from, to, isDefault: false };
  }

  async function loadDirectory() {
    try {
      const { data } = await empleadosService.list(ADMIN_SCOPE);
      return { byCedula: new Map(data.map((e) => [e.cedula, e])), available: true };
    } catch (err) {
      // Degrade on any failure (not only the outage), but leave a trace; message only, no PII.
      console.error("[payroll] directory unavailable:", err?.message);
      return { byCedula: new Map(), available: false };
    }
  }

  // Novedades of the period: licences by cedula (shown to nómina) and the absence blocks that discount scheduled work.
  // A failure never breaks the report: nothing is discounted, licences are zero, and a warning says so.
  async function loadNovedades(from, to) {
    const empty = { licencias: new Map(), blocks: new Map() };
    if (!novedadesRepo) return { ...empty, available: true };
    try {
      const rows = await novedadesRepo.listActiveOverlapping({ desde: from, hasta: to, tipos: [...PAYROLL_ABSENCE_TYPES], withDetalles: true });
      const licencias = new Map();
      for (const r of rows.filter((x) => x.tipo === "Licencias")) {
        if (!licencias.has(r.cedula)) licencias.set(r.cedula, []);
        licencias.get(r.cedula).push({ subtipo: r.subtipo ?? null, fechaInicio: r.fecha_inicio, fechaFin: r.fecha_fin });
      }
      return { licencias, blocks: absenceBlocksByCedula(rows, from, to), available: true };
    } catch (err) {
      console.error("[payroll] novedades unavailable:", err?.message);
      return { ...empty, available: false };
    }
  }

  // One employee's report row from already loaded data. The single place where the row is computed: the report and
  // the employee detail both call it. `trace` (optional) receives the engine's per-week/per-shift attribution.
  // Returns null when there is nothing to report (only rest rows and not in the directory).
  function buildEmployee(cedula, shifts, { from, to, holidays, catalog, loanHost, directory, novedades }, trace = null) {
    const person = directory.byCedula.get(cedula) ?? null;
    const blocks = novedades.blocks.get(cedula) ?? [];
    const { weeks: weekData, totals, absentDays } = employeeNovelties(shifts.map(toRuleRow), from, to, holidays.set, blocks, trace);
    if (!person && totals.workedHours === 0 && absentDays.length === 0) return null; // only rest rows and unknown: nothing to report
    // A day off for a whole-day novedad is not a worked day, even if a shift was left on it.
    const wholeDayOff = new Set(blocks.filter((b) => b.start === 0 && b.end === 1440).map((b) => b.fecha));
    const workedDates = new Set(
      shifts.filter((s) => s.tipo === "TRABAJO" && s.fecha >= from && s.fecha <= to && !wholeDayOff.has(s.fecha)).map((s) => s.fecha),
    );
    const licencias = licenciaSummary({ licencias: novedades.licencias.get(cedula) ?? [], weeks: weekData, workedDates, from, to });

    const last = shifts
      .filter((s) => s.tipo === "TRABAJO" && s.fecha >= from && s.fecha <= to)
      .sort(compareLast)[0];

    // Branch and store as the old scheduler (employee.almacen_codigo of the period's last week): the host sede of a
    // loan active in the last week, else the employee's own store (directory). The last shift is only the fallback.
    // W5: shift snapshot -> sede catalog of that shift -> catalog of the directory sede.
    const storeSede = loanHost.get(cedula) ?? person?.sedeId ?? null;
    let siesaCode = null;
    let branchSource = null;
    if (storeSede && catalog.get(storeSede)) [siesaCode, branchSource] = [catalog.get(storeSede), "directory"];
    else if (last?.siesa_code) [siesaCode, branchSource] = [last.siesa_code, "shift"];
    else if (last && catalog.get(last.sede_id)) [siesaCode, branchSource] = [catalog.get(last.sede_id), "sede"];

    const row = {
      cedula,
      nombre: person?.nombre || null,
      cargo: ovenRole(last) || person?.cargo || last?.cargo || shifts.find((s) => s.cargo)?.cargo || null,
      sedeId: storeSede ?? last?.sede_id ?? null,
      siesaCode,
      branchSource,
      inDirectory: directory.available ? Boolean(person) : null,
      hasShifts: shifts.some((s) => s.fecha >= from && s.fecha <= to),
      cashier: Boolean(person) && person.activo !== false && person.incluidoEnCarnes !== true && (person.incluidoEnCaja === true || isCashierCargo(person.cargo)),
      soloSurtidor: person?.excluidoDeCaja === true && person?.incluidoEnCaja !== true,
      fullyAbsent: diffDays(to, from) + 1 === new Set(blocks.filter((b) => b.start === 0 && b.end === 1440).map((b) => b.fecha)).size,
      weeks: weekData,
      totals,
      licencias,
    };
    return { row, absentDays, blocks, shifts, last, person };
  }

  // Live computation shared by the report and the cut save (which needs the unfiltered rows).
  // `withTrace` (overtime report): also returns, per employee, the engine's own per-shift attribution of every minute.
  // `lean` (overtime report only) skips what cannot change a person's weekly extras: the draft shifts, the schedule states and
  // the paid cut only feed warnings, the loans only pick the SIESA branch, the sede catalog only the SIESA code. The
  // shifts, the directory (name, cargo) and the novedades (they discount work) are always loaded. `directory` may be
  // preloaded so several windows share one directory read.
  async function compute(access, query, { withTrace = false, lean = false, directory: preloadedDirectory = null } = {}) {
  const selection = selectionOf(query);
  assertCanRead(access, selection);
  const today = bogotaToday(now());
  const { from, to, isDefault } = await resolvePeriod(query, today);
  const weeks = periodWeeks(from, to);

  const [shiftRows, draftShifts, schedules, sedes, directory, paidCut, novedades, lastWeekLoans] = await Promise.all([
    // Published schedules only (the repo filters in the database); the day before `from` covers midnight spill.
    repo.listShiftsInRange({ from: addDays(from, -1), to }),
    !lean && repo.listDraftWorkShifts ? repo.listDraftWorkShifts({ from, to }) : [],
    lean ? [] : repo.listSchedulesInRange({ fromWeek: from, toWeek: weeks[weeks.length - 1].weekStart }),
    lean ? [] : repo.listSedes(),
    preloadedDirectory ?? loadDirectory(),
    !lean && repo.findPaidCutOverlapping ? repo.findPaidCutOverlapping(from, to) : null,
    loadNovedades(from, to),
    // Errors propagate on purpose: a silent fallback would send a loaned person with the wrong branch.
    !lean && loansRepo ? loansRepo.listActiveByWeek(weeks[weeks.length - 1].weekStart) : [],
  ]);
  // Active loans of the period's LAST week (one per cedula and week; the latest wins, like the old scheduler).
  const loanHost = new Map(lastWeekLoans.map((l) => [l.cedula, l.hostSedeId]));

  const holidays = buildHolidaySet(from, to, getHolidayFn);
  const sundays = [];
  for (let d = from; diffDays(to, d) >= 0; d = addDays(d, 1)) if (isoDow(d) === 7) sundays.push(d);

  const catalog = new Map(sedes.map((s) => [s.sede_id, s.siesa_code ?? null]));
  const shiftsByCedula = new Map();
  for (const r of shiftRows) {
    if (!shiftsByCedula.has(r.cedula)) shiftsByCedula.set(r.cedula, []);
    shiftsByCedula.get(r.cedula).push(r);
  }

  const ctx = { from, to, holidays, catalog, loanHost, directory, novedades };
  const all = [];
  const absences = []; // SHIFT_ON_ABSENCE items (every sede; scoped below)
  const traced = []; // { row, shifts, trace } per employee, only with `withTrace`
  const universe = new Set([...shiftsByCedula.keys(), ...directory.byCedula.keys()]);
  for (const cedula of universe) {
    const trace = withTrace ? {} : null;
    const built = buildEmployee(cedula, shiftsByCedula.get(cedula) ?? [], ctx, trace);
    if (!built) continue;
    const { row, absentDays, blocks, shifts, last, person } = built;
    if (withTrace) traced.push({ row, shifts, trace });
    for (const day of absentDays) {
      const block = blocks.find((b) => b.fecha === day.fecha);
      // The sede of that day's shift; a night shift from the day before; else the person's last sede of the period.
      const work = (fecha) => shifts.find((s) => s.fecha === fecha && s.tipo === "TRABAJO")?.sede_id;
      const sedeOfDay = work(day.fecha) ?? work(addDays(day.fecha, -1)) ?? last?.sede_id ?? person?.sedeId ?? null;
      absences.push({ cedula, nombre: person?.nombre || null, sedeId: sedeOfDay, fecha: day.fecha, hours: day.hours, tipo: block?.tipo ?? null, subtipo: block?.subtipo ?? null });
    }
    all.push(row);
  }
  all.sort((a, b) => byText(a.nombre ?? "￿", b.nombre ?? "￿") || byText(a.cedula, b.cedula));

  const rows = all.filter((r) => canAccessSede(access, r.sedeId) && (!selection || selection.has(r.sedeId)));

  const { exportable, siesa } = siesaOf(rows);
  const totals = totalsOf(rows);

  const inScope = (id) => canAccessSede(access, id) && (!selection || selection.has(id));
  const warnings = [];
  const push = (code, extra) => warnings.push({ code, ...extra });
  // Always present: scheduling only covers what was programmed in this system (today, cashiers only),
  // so a zero-hour row can also mean "not scheduled here".
  push("PARTIAL_COVERAGE");

  // Sede-week-TEAMS in BORRADOR that have work in the period (migration 015: one schedule per team). Their shifts
  // are EXCLUDED from the report. Accepted (S1): a spill shift of a BORRADOR previous week is not counted either,
  // and that week is not listed here because it lies outside the period's weeks.
  const draftKeys = new Map();
  for (const s of draftShifts.filter((d) => inScope(d.sede_id))) {
    const item = { sedeId: s.sede_id, weekStart: mondayOf(s.fecha), teamKey: s.team_key ?? "CAJEROS" };
    draftKeys.set(`${item.sedeId}|${item.weekStart}|${item.teamKey}`, item);
  }
  const unpublished = [...draftKeys.values()].sort(
    (a, b) => byText(a.sedeId, b.sedeId) || byText(a.weekStart, b.weekStart) || byText(a.teamKey, b.teamKey),
  );
  if (unpublished.length) push("UNPUBLISHED_WEEKS", { items: unpublished });

  // A sede-week has a schedule when ANY team has one (whatever its state).
  const scheduledSedeWeeks = new Set(schedules.map((s) => `${s.sede_id}|${s.week_start}`));
  const unscheduled = [];
  for (const s of sedes.filter((x) => x.activo !== false && inScope(x.sede_id))) {
    for (const w of weeks) {
      if (!scheduledSedeWeeks.has(`${s.sede_id}|${w.weekStart}`)) unscheduled.push({ sedeId: s.sede_id, weekStart: w.weekStart });
    }
  }
  unscheduled.sort((a, b) => byText(a.sedeId, b.sedeId) || byText(a.weekStart, b.weekStart));
  if (unscheduled.length) push("SEDE_WEEK_WITHOUT_SCHEDULE", { items: unscheduled });

  const notInDirectory = rows.filter((r) => r.inDirectory === false && r.totals.workedHours > 0).map((r) => r.cedula);
  if (notInDirectory.length) push("NOT_IN_DIRECTORY", { cedulas: notInDirectory });
  // Work left on the schedule during a novedad: not paid as worked time. The leader should fix the schedule.
  const onAbsence = absences
    .filter((a) => canAccessSede(access, a.sedeId) && (!selection || selection.has(a.sedeId)))
    .sort((a, b) => byText(a.fecha, b.fecha) || byText(a.cedula, b.cedula));
  if (onAbsence.length) push("SHIFT_ON_ABSENCE", { items: onAbsence });
  // Cashiers in SIESA (or marked "Programar en caja") without any published shift in the period: whatever they worked
  // is NOT in this report, so nómina must take their surcharges from another source.
  const scheduledSedes = new Set(schedules.map((s) => s.sede_id));
  const unscheduledCashiers = rows
    .filter((r) => r.cashier && !r.hasShifts && !r.fullyAbsent && scheduledSedes.has(r.sedeId))
    .map((r) => ({ cedula: r.cedula, nombre: r.nombre, cargo: r.cargo, sedeId: r.sedeId, reason: r.soloSurtidor ? "SOLO_SURTIDOR" : "SIN_TURNOS" }));
  if (unscheduledCashiers.length) push("CASHIERS_WITHOUT_SHIFTS", { items: unscheduledCashiers });
  const overlaps = rows.filter((r) => r.weeks.some((w) => w.hasOverlap)).map((r) => r.cedula);
  if (overlaps.length) push("SHIFT_OVERLAP_DEDUPED", { cedulas: overlaps });
  if (paidCut) push("PERIOD_OVERLAPS_PAID_CUT", { cut: paidCut });
  if (to >= today) push("PERIOD_NOT_FINISHED");
  if (!directory.available) push("DIRECTORY_UNAVAILABLE");
  if (!novedades.available) push("LICENCIAS_UNAVAILABLE");
  const licenciaTotals = {
    licenciaRemuneradaHoras: roundHours(rows.reduce((acc, r) => acc + r.licencias.licenciaRemuneradaHoras, 0)),
    licenciaNoRemuneradaDias: rows.reduce((acc, r) => acc + r.licencias.licenciaNoRemuneradaDias, 0),
  };

  const isAdmin = access.role === "admin";
  const dto = {
    source: "live",
    period: { from, to, days: diffDays(to, from) + 1, isDefault, weeks },
    calendar: { sundays, holidays: holidays.list },
    rows: rows.map(({ hasShifts: _s, cashier: _c, soloSurtidor: _o, fullyAbsent: _f, ...row }) => row),
    totals,
    licenciaTotals,
    siesa,
    warnings,
    paidCut: paidCut ?? null,
    cut: null,
    variations: null, // slice 3
    fingerprint: isAdmin && !selection ? fingerprintOf(all, holidays.list) : null,
    permissions: { canSaveCut: isAdmin && !paidCut, canVoidCut: isAdmin },
  };
  return { dto, all, directoryAvailable: directory.available, unpublished, traced };
  }

  return {
    async report(access, query = {}) {
      return (await compute(access, query)).dto;
    },

    /** The directory, read once, to share it among the windows of one report (see scheduledExtras). */
    prepareScheduledExtras(access) {
      assertAdmin(access);
      return loadDirectory();
    },

    /**
     * Admin scope only (the overtime report calls it with ADMIN_SCOPE; the approvers have no payroll access themselves).
     * The overtime of PUBLISHED schedules in [from, to] exactly as the payroll report computes it (same compute, same
     * employeeNovelties, so `extras` are the report's weekly hours above 42 h), but split by where it was scheduled.
     * Returns { period, items } with one item per person, week, sede and team that produced overtime:
     *   { cedula, nombre, cargo, weekStart, sedeId, teamKey, extras, workedHours }
     * Attribution: in a week the engine walks the worked minutes in chronological order and the minutes beyond 42 h are
     * the extras; the engine records which shift owns every minute (the `trace` of employeeNovelties). A person's weekly
     * extras are split among the (sede, team of the schedule) of the shifts that own those minutes, in proportion to the
     * minutes, in whole cents so the parts add up to the payroll week's `extras` exactly. `workedHours` are the hours the
     * person worked in that sede-team that week. Weeks are independent in the engine, so a period can be asked in
     * several windows of whole weeks and merged. Item sede is where the shift was scheduled, NOT the person's home store.
     * NOTE: the attribution is cross-schedule and chronological (the minutes past 42 h in the week, whatever schedule holds
     * them), so a person split across sedes or teams can show a different "over" figure than the per-schedule check the
     * leader saw when publishing (that one only counts the rows of its own schedule).
     */
    async scheduledExtras(access, { from, to } = {}, { directory = null } = {}) {
      assertAdmin(access);
      if (periodError(from, to)) throw invalidPeriod();
      const { traced } = await compute(access, { from, to }, { withTrace: true, lean: true, directory });
      const items = [];
      for (const { row, shifts, trace } of traced) {
        row.weeks.forEach((week, w) => {
          if (!(week.extras > 0)) return;
          const parts = attributeWeekExtras({ week, shifts, attribution: trace.weeks[w].attribution, onFallback: (message) => console.warn(`[payroll] ${message}`) });
          for (const g of parts) items.push({ cedula: row.cedula, nombre: row.nombre, cargo: row.cargo, weekStart: week.weekStart, ...g });
        });
      }
      return { period: { from, to }, items };
    },

    /**
     * Audit view of ONE employee: every shift of the period with the minutes it contributed to each payroll bucket.
     * The row, totals and SIESA lines come from the same buildEmployee/siesaOf the report uses; the per-shift split
     * comes from the engine's own attribution (employeeNovelties `trace`), never from a second implementation.
     */
    async employeeDetail(access, cedula, query = {}) {
      assertCanRead(access);
      const today = bogotaToday(now());
      const { from, to } = await resolvePeriod(query, today);
      const weeks = periodWeeks(from, to);
      const lastWeek = weeks[weeks.length - 1].weekStart;

      const [shiftRows, sedes, directory, novedades, lastWeekLoans] = await Promise.all([
        // Same window as the report (the day before `from` covers midnight spill); `cedula` narrows the query.
        repo.listShiftsInRange({ from: addDays(from, -1), to, cedula }),
        repo.listSedes(),
        loadDirectory(),
        loadNovedades(from, to),
        loansRepo ? loansRepo.listActiveByWeek(lastWeek) : [],
      ]);
      const loanHost = new Map(lastWeekLoans.map((l) => [l.cedula, l.hostSedeId]));
      const holidays = buildHolidaySet(from, to, getHolidayFn);
      const catalog = new Map(sedes.map((s) => [s.sede_id, s.siesa_code ?? null]));
      const shifts = shiftRows.filter((r) => r.cedula === cedula);

      const trace = {};
      const built = buildEmployee(cedula, shifts, { from, to, holidays, catalog, loanHost, directory, novedades }, trace);
      if (!built) throw createHttpError(404, "No encontramos al empleado en este periodo.", "EMPLOYEE_NOT_IN_PERIOD");
      const { row, blocks } = built;
      if (!canAccessSede(access, row.sedeId)) {
        throw createHttpError(403, "No tienes acceso a esta sede.", "FORBIDDEN_SEDE");
      }

      // Minutes per source row, summed over the weeks it touches (a shift crossing Sunday midnight spans two).
      const perShift = shifts.map(() => ({ ...EMPTY_MINUTES }));
      const mismatches = [];
      for (const w of trace.weeks) {
        const sum = { ...EMPTY_MINUTES };
        w.attribution.forEach((a, i) => {
          for (const k of MINUTE_KEYS) {
            perShift[i][k] += a[k];
            sum[k] += a[k];
          }
        });
        const b = w.buckets;
        const expected = {
          worked: b.total,
          ordinaryDay: b.ordinaryDay,
          ordinaryNight: b.ordinaryNight,
          extraDay: b.extraDay,
          extraNight: b.extraNight,
          sunday: b.sunday,
          holiday: b.festive,
          discountedByNovedad: b.absent,
        };
        for (const k of MINUTE_KEYS) {
          if (sum[k] !== expected[k]) mismatches.push({ weekStart: w.weekStart, bucket: k, shifts: sum[k], week: expected[k] });
        }
      }

      const view = (r, i) => ({
        sedeId: r.sede_id,
        tipo: r.tipo,
        startTime: hhmm(r.start_time),
        endTime: hhmm(r.end_time),
        breakMinutes: r.break_minutes ?? 0,
        ...(ovenRole(r) ? { cargo: ovenRole(r) } : {}),
        crossesMidnight: Boolean(r.tipo === "TRABAJO" && r.start_time && r.end_time && hhmm(r.end_time) <= hhmm(r.start_time)),
        status: r.schedule_state ?? "PUBLICADO", // the report only reads published schedules
        minutes: perShift[i],
      });
      const order = (a, b) => byText(a.startTime ?? "", b.startTime ?? "") || byText(a.sedeId, b.sedeId);
      const shiftsOn = (fecha) => shifts.flatMap((r, i) => (r.fecha === fecha ? [view(r, i)] : [])).sort(order);

      const holidayName = new Map(holidays.list.map((h) => [h.fecha, h.nombre]));
      const days = [];
      for (let d = from; diffDays(to, d) >= 0; d = addDays(d, 1)) {
        days.push({
          fecha: d,
          weekStart: mondayOf(d),
          holiday: holidayName.has(d) ? { nombre: holidayName.get(d) } : null,
          sunday: isoDow(d) === 7,
          shifts: shiftsOn(d),
          novedades: blocks
            .filter((b) => b.fecha === d)
            .map((b) => ({ tipo: b.tipo, subtipo: b.subtipo ?? null, start: clock(b.start), end: clock(b.end) })),
        });
      }
      // Shifts of the day before the period whose minutes spill into it are counted by the engine, so they are listed.
      const spillIn = shifts
        .flatMap((r, i) => (r.fecha < from && perShift[i].worked + perShift[i].discountedByNovedad > 0 ? [{ fecha: r.fecha, ...view(r, i) }] : []))
        .sort((a, b) => byText(a.fecha, b.fecha) || order(a, b));

      const { hasShifts: _s, cashier: _c, soloSurtidor: _o, fullyAbsent: _f, ...reportRow } = row;
      return {
        period: { from, to },
        employee: {
          cedula: reportRow.cedula,
          nombre: reportRow.nombre,
          cargo: reportRow.cargo,
          sedeId: reportRow.sedeId,
          siesaCode: reportRow.siesaCode,
          branchSource: reportRow.branchSource,
        },
        days,
        spillIn,
        weeks: reportRow.weeks,
        totals: reportRow.totals,
        siesa: siesaOf([row]).siesa,
        checks: { shiftSumsMatchWeeks: mismatches.length === 0, mismatches },
      };
    },

    /**
     * Admin only. The server recomputes the report and never reads numbers from the client: the body
     * carries just the period and the `fingerprint` of the report the admin reviewed. Order: directory
     * (503), paid cut in the way (409), stale fingerprint (409), then the RPC (advisory lock + EXCLUDE).
     *
     * Accepted race (S2): shifts can still change between this recompute and the RPC. The fingerprint
     * proves the admin saw the same data we recomputed; the stored snapshot is exactly what was
     * recomputed here, and the window is a few milliseconds.
     */
    async saveCut(access, user, body = {}) {
      assertAdmin(access);
      const { from, to, fingerprint } = body;
      if (periodError(from, to)) throw invalidPeriod();

      const { dto, all, directoryAvailable, unpublished } = await compute(access, { from, to });
      if (!directoryAvailable) {
        throw createHttpError(
          503,
          "No pudimos consultar el directorio de empleados. Inténtalo de nuevo en unos minutos.",
          "DIRECTORY_UNAVAILABLE",
        );
      }
      if (dto.paidCut) {
        const err = createHttpError(409, "Ya existe un corte pagado que se cruza con este periodo.", "PAYROLL_CUT_OVERLAP");
        err.details = { cut: dto.paidCut };
        throw err;
      }
      if (unpublished.length) {
        const list = unpublished.map((u) => `${u.sedeId} (semana del ${u.weekStart}, ${teamLabel(u.teamKey)})`).join(", ");
        const err = createHttpError(
          409,
          `No se puede guardar el corte: hay semanas en borrador en el periodo (${list}). Publícalas antes de guardar.`,
          "UNPUBLISHED_WEEKS_IN_PERIOD",
        );
        err.details = { items: unpublished };
        throw err;
      }
      if (!fingerprint || fingerprint !== dto.fingerprint) {
        throw createHttpError(
          409,
          "Los turnos cambiaron desde que cargaste el reporte. Vuélvelo a cargar antes de guardar el corte.",
          "PAYROLL_REPORT_CHANGED",
        );
      }

      const snapshot = toSnapshot(all, dto.calendar);
      if (!snapshot.lines || snapshot.lines.length === 0) {
        throw createHttpError(422, "No hay empleados para guardar en este corte.", "PAYROLL_CUT_EMPTY");
      }

      const row = await repo.saveCut({ from, to, snapshot, actor: user.id });
      const [cut] = await presentCuts([row]);
      return { cut };
    },

    /** Admin only: PAGADO -> ANULADO. The reason is optional. */
    async voidCut(access, user, id, body = {}) {
      assertAdmin(access);
      const row = await repo.voidCut({ id, reason: body.reason ?? null, actor: user.id });
      const [cut] = await presentCuts([row]);
      return { cut };
    },

    /** History (ANULADO included, newest first). A scoped planner gets totals of their own sedes only. */
    async listCuts(access, { limit = DEFAULT_CUT_LIMIT } = {}) {
      assertCanRead(access);
      const today = bogotaToday(now());
      const [rows, lastPaid] = await Promise.all([repo.listCuts({ limit }), repo.findLastPaidCut()]);
      const items = await presentCuts(rows);
      if (access.role !== "admin" && access.sedeIds != null) {
        const sums = await repo.sumCutLines({ cutIds: rows.map((r) => Number(r.id)), sedeIds: access.sedeIds });
        for (const item of items) {
          const own = sums.get(item.id);
          item.employees = own?.employees ?? 0;
          item.totals = own ? Object.fromEntries(CONCEPTS.map((k) => [k, own[k]])) : zeroTotals();
        }
      }
      const nextDefaultFrom = lastPaid ? addDays(lastPaid.to, 1) : defaultPeriod({ today }).from;
      return { items, lastPaid: lastPaid ?? null, nextDefaultFrom };
    },

    /** The frozen snapshot of one cut as a report. Nothing is recomputed from shifts. */
    async getCut(access, id, query = {}) {
      const selection = selectionOf(query);
      assertCanRead(access, selection);
      const found = await repo.getCut(id);
      if (!found) throw createHttpError(404, "Corte no encontrado.", "PAYROLL_CUT_NOT_FOUND");
      const { cut: cutRow, lines, weeks } = found;
      const from = cutRow.period_start;
      const to = cutRow.period_end;

      const weeksByCedula = new Map();
      for (const w of weeks) {
        if (!weeksByCedula.has(w.cedula)) weeksByCedula.set(w.cedula, []);
        weeksByCedula.get(w.cedula).push({
          weekStart: w.week_start,
          weekEnd: addDays(w.week_start, 6),
          workedHours: Number(w.worked_hours),
          extras: Number(w.extras),
          nocturnas: Number(w.nocturnas),
          dominicales: Number(w.dominicales),
          festivos: Number(w.festivos),
          sundayFestiveHours: Number(w.sunday_festive_hours),
          hasOverlap: Boolean(w.has_overlap),
        });
      }
      const rows = lines
        .map((l) => ({
          cedula: l.cedula,
          nombre: l.nombre ?? null,
          cargo: l.cargo ?? null,
          sedeId: l.sede_id ?? null,
          siesaCode: l.siesa_code ?? null,
          branchSource: l.branch_source ?? null,
          inDirectory: l.in_directory,
          weeks: weeksByCedula.get(l.cedula) ?? [],
          totals: {
            workedHours: Number(l.worked_hours),
            extras: Number(l.extras),
            nocturnas: Number(l.nocturnas),
            dominicales: Number(l.dominicales),
            festivos: Number(l.festivos),
            sundayFestiveHours: Number(l.sunday_festive_hours),
          },
        }))
        .sort((a, b) => byText(a.nombre ?? "￿", b.nombre ?? "￿") || byText(a.cedula, b.cedula))
        .filter((r) => canAccessSede(access, r.sedeId) && (!selection || selection.has(r.sedeId)));

      const { exportable, siesa } = siesaOf(rows);
      const totals = totalsOf(rows);
      const [cut] = await presentCuts([cutRow]);
      cut.employees = totals.employees;
      cut.totals = Object.fromEntries(CONCEPTS.map((k) => [k, totals[k]]));

      const warnings = [{ code: "PARTIAL_COVERAGE" }];

      return {
        source: "cut",
        period: { from, to, days: diffDays(to, from) + 1, isDefault: false, weeks: periodWeeks(from, to) },
        calendar: { sundays: cutRow.sundays, holidays: cutRow.holidays },
        rows,
        totals,
        siesa,
        warnings,
        paidCut: null,
        cut,
        variations: null, // slice 3
        fingerprint: null,
        permissions: { canSaveCut: false, canVoidCut: access.role === "admin" && cutRow.state === "PAGADO" },
      };
    },
  };
}
