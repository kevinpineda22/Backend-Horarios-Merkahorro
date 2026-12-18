import { createHttpError } from "../../shared/http/HttpError.js";
import { canAccessSede } from "../../shared/http/authorize.js";
import { TEAM_CAJEROS, TEAM_MEAT, overtimeTeamKey } from "../horarios/domain/teams.js";
import { overtimeLimitsFor } from "../horarios/domain/teamOvertime.js";
import { decisionEmail, requestEmail } from "./overtimeEmail.js";
import { buildComparison } from "./domain/comparison.js";
import { normalizeCedula } from "../../shared/cedula.js";
import { UNIT_CAJAS, UNIT_CARNES } from "../sugerido/domain/units.js";
import { assertReportRange, buildGroups, chunkWeeks, totalsOf } from "./domain/report.js";

// Extra overtime requests (migrations 014 and 018). The cashier team of a sede has 10 h of free overtime a week; the meat counter
// team has none (0 h, see overtimeLimitsFor: every overtime hour needs an approved request, at most 2 h per person). A request
// carries its team and approved hours only raise the budget of THAT team; when a leader needs more,
// they ask for a number of hours with a reason. The approvers (Anny, Ramiro) get an e-mail, open Autorizaciones in the
// app and approve or reject; ONE decision is enough. Approved hours raise that sede-week's overtime budget.

export const DEFAULT_APPROVERS = Object.freeze(["analista@merkahorrosas.com", "operaciones@merkahorrosas.com"]);
const WRITER_ROLES = ["admin", "planner"];

/** "a@x.co, B@x.co" -> ["a@x.co", "b@x.co"] (trimmed, lowercase, unique); the default list when empty. */
export function parseApprovers(value) {
  const list = [...new Set(String(value ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean))];
  return list.length ? list : [...DEFAULT_APPROVERS];
}

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const weekText = (weekStart) => {
  const [y, m, d] = weekStart.split("-").map(Number);
  const end = new Date(Date.UTC(y, m - 1, d + 6));
  return `${d} de ${MONTHS[m - 1]} al ${end.getUTCDate()} de ${MONTHS[end.getUTCMonth()]} de ${end.getUTCFullYear()}`;
};

/**
 * Ports:
 *   repo         findSede / findPending(sedeId, weekStart, teamKey) / create / listByWeek / listByStatus / findById / decide (conditional on PENDIENTE)
 *   profilesRepo findById -> { nombre, correo }
 *   mailer       send({ to, subject, html, text }); a failure never undoes a request or a decision
 * Optional ports of the "sugerido vs borrador" comparison (all read-only; without them the matching side is "not available"):
 *   sugeridoService     getWeek(user, sedeId, weekStart, unit) -> the sugerido week view (run + overrides)
 *   staffPort           listStockerCedulas() -> Set of cedulas (cajero-surtidor); a failure degrades to "everybody counts"
 *   schedulesRepo       listTeamSchedules(sedeId, weekStart) / listShifts(scheduleId) / findSuggestion(scheduleId) (the horarios repo)
 *   empleadosService    list(access) -> { data: [{ cedula, nombre }] }, only to put names on the people (cosmetic)
 * Port of the report of scheduled overtime (the approvers have no payroll access; the service asks with the admin scope):
 *   payrollService      scheduledExtras(access, { from, to }) -> { items } (the payroll engine, see payroll.service.js)
 *   repo                listForReport({ from, to, sedeIds }) / listSedes()
 */
// "08:00:00" (Postgres time) -> "08:00".
const hhmm = (t) => (t == null ? null : String(t).slice(0, 5));

// One current shift as the publish snapshot keeps it (cedula, fecha, tipo, times, break, lunch).
const toSnapshotRow = (r) => ({ cedula: r.cedula, fecha: r.fecha, tipo: r.tipo, startTime: hhmm(r.start_time ?? r.startTime), endTime: hhmm(r.end_time ?? r.endTime), breakMinutes: r.break_minutes ?? r.breakMinutes ?? 0, lunchStart: hhmm(r.lunch_start ?? r.lunchStart) });

/**
 * The per-person day-by-day grid: the suggestion stored with the request (`suggested`, plus the cashier team's `cedulas`)
 * against the current schedule rows (`current`). available is false without a stored suggestion or without a schedule.
 */
export function buildGrid(snapshot, shifts, { source = null, savedAt = null } = {}) {
  const suggested = snapshot?.suggested?.shifts;
  if (!Array.isArray(suggested) || !Array.isArray(shifts)) return { available: false, suggested: [], current: [] };
  return {
    available: true,
    source,
    savedAt,
    teamCedulas: Array.isArray(snapshot.suggested.cedulas) ? snapshot.suggested.cedulas : null,
    suggested: suggested.map(toSnapshotRow),
    current: shifts.map(toSnapshotRow),
  };
}
const gridCedulas = (grid) => new Set([...grid.suggested, ...grid.current].map((r) => String(r.cedula)));

const REPORT_CONCURRENCY = 2;
const ADMIN_SCOPE = Object.freeze({ role: "admin", sedeIds: null });

export function createOvertimeService({ repo, profilesRepo, mailer, accessRepo = null, sugeridoService = null, staffPort = null, schedulesRepo = null, empleadosService = null, payrollService = null, approvers = DEFAULT_APPROVERS, appUrl = "https://merkahorro.com", logger = console }) {
  const approverSet = new Set(approvers.map((e) => e.toLowerCase()));
  // Only a confirmed e-mail counts: someone who signs up with an approver's address without confirming it is not one.
  const isApprover = (user) => Boolean(user?.email) && user.emailConfirmed !== false && approverSet.has(String(user.email).toLowerCase());
  const link = `${appUrl.replace(/\/+$/, "")}/horarios-merkahorro?vista=autorizaciones`;

  function profileResolver() {
    const cache = new Map();
    return (id) => {
      if (!id || !profilesRepo) return Promise.resolve(null);
      if (!cache.has(id)) cache.set(id, profilesRepo.findById(id).catch(() => null));
      return cache.get(id);
    };
  }

  // Rows without a team (a repo that predates migration 018) are the cashiers'.
  const teamOf = (row) => overtimeTeamKey(row.teamKey ?? TEAM_CAJEROS) ?? row.teamKey;

  async function toDto(row, profileOf, sedeNombre) {
    return {
      id: row.id,
      sedeId: row.sedeId,
      sedeNombre: sedeNombre ?? null,
      weekStart: row.weekStart,
      teamKey: teamOf(row),
      hours: Number(row.hours),
      motivo: row.motivo,
      status: row.status,
      requestedBy: (await profileOf(row.requestedBy))?.nombre ?? null,
      requestedAt: row.requestedAt,
      decidedBy: (await profileOf(row.decidedBy))?.nombre ?? null,
      decidedAt: row.decidedAt,
      decisionComment: row.decisionComment ?? null,
    };
  }

  async function sendSafely(message) {
    try {
      await mailer.send(message);
      return true;
    } catch (err) {
      logger?.error?.("[overtime] e-mail not sent:", err?.message);
      return false;
    }
  }

  const assertApprover = async (user) => {
    if (!(await canDecide(user))) throw createHttpError(403, "Solo los aprobadores de horas extra pueden hacer esto.", "NOT_AN_APPROVER");
  };

  // Who may look at AND decide in Autorizaciones: the approvers (OVERTIME_APPROVERS, who also get the e-mails) and the
  // scheduler admins (sugerido_access role admin, which super admins get). Decided Dec 2026: super admins approve too.
  async function isSchedulerAdmin(user) {
    if (!accessRepo || !user?.id) return false;
    try {
      const row = await accessRepo.findByUserId(user.id);
      return row?.role === "admin" && !row.revoked_at;
    } catch {
      return false;
    }
  }

  async function canView(user) {
    return isApprover(user) || (await isSchedulerAdmin(user));
  }
  const canDecide = canView;

  // The sugerido unit that sizes a team: the meat counter has its own run, every other overtime team is the cashiers'.
  const unitOfTeam = (team) => (team === TEAM_MEAT ? UNIT_CARNES : UNIT_CAJAS);

  async function sugeridoWeek(user, sedeId, weekStart, unit) {
    if (!sugeridoService) return null;
    try {
      return await sugeridoService.getWeek(user, sedeId, weekStart, unit);
    } catch (err) {
      // The comparison must still answer with the draft when the sugerido cannot be read (outside the window, unmapped
      // sede, sales or directory down): available.sugerido is false and the cause is logged.
      logger?.warn?.("[overtime] sugerido not available for the comparison:", err?.code ?? err?.message);
      return null;
    }
  }

  /** Cedulas of the cajero-surtidor (they count at the register only while one is short), or null when they cannot be loaded. */
  async function stockerCedulas() {
    if (!staffPort?.listStockerCedulas) return null;
    try {
      return await staffPort.listStockerCedulas();
    } catch (err) {
      logger?.warn?.("[overtime] stockers not available for the comparison:", err?.message);
      return null;
    }
  }

  /** The schedule (draft or published) of the request's team: either spelling of the meat team is the same team. */
  async function scheduleOf(sedeId, weekStart, team) {
    if (!schedulesRepo) return null;
    const rows = (await schedulesRepo.listTeamSchedules(sedeId, weekStart)).filter((r) => (overtimeTeamKey(r.team_key) ?? r.team_key) === team);
    rows.sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")));
    return rows[0] ?? null;
  }

  // The suggestion saved with the request; null for older requests or when the column is not there yet (never fatal).
  async function storedSnapshot(id) {
    if (!repo.findSnapshot) return null;
    try {
      return await repo.findSnapshot(id);
    } catch (err) {
      logger?.warn?.("[overtime] stored suggestion not available for the comparison:", err?.message);
      return null;
    }
  }

  // The suggestion saved with the schedule row (migration 022): { snapshot, savedAt } or null; never fatal.
  async function scheduleSuggestion(schedule) {
    if (!schedule || !schedulesRepo?.findSuggestion) return null;
    try {
      return await schedulesRepo.findSuggestion(schedule.id);
    } catch (err) {
      logger?.warn?.("[overtime] schedule suggestion not available for the comparison:", err?.message);
      return null;
    }
  }

  async function namesByCedula() {
    if (!empleadosService) return new Map();
    try {
      const { data } = await empleadosService.list(ADMIN_SCOPE);
      return new Map((data ?? []).map((e) => [normalizeCedula(e.cedula), e.nombre ?? null]));
    } catch (err) {
      logger?.warn?.("[overtime] names not available for the comparison:", err?.message);
      return new Map();
    }
  }

  return {
    /** isAdmin also gates "Reporte a nómina" in the menu (the payroll API only serves admins). */
    async me(user) {
      const isAdmin = await isSchedulerAdmin(user);
      // limits: the overtime rules per team, so the client can mirror them (see overtimeLimitsFor).
      return {
        isApprover: isApprover(user),
        canView: isApprover(user) || isAdmin,
        canDecide: isApprover(user) || isAdmin,
        isAdmin,
        limits: { [TEAM_CAJEROS]: overtimeLimitsFor(TEAM_CAJEROS), [TEAM_MEAT]: overtimeLimitsFor(TEAM_MEAT) },
      };
    },

    /** A leader (admin / planner of the sede) asks for extra overtime hours for one sede-week. */
    async request(access, user, sedeId, weekStart, { hours, motivo, teamKey: rawTeamKey = TEAM_CAJEROS, snapshot = null }) {
      const teamKey = overtimeTeamKey(rawTeamKey);
      if (!teamKey) throw createHttpError(400, "Las horas extra solo aplican al equipo de cajas y al de carnes.", "OVERTIME_TEAM_INVALID");
      if (!access || !WRITER_ROLES.includes(access.role)) throw createHttpError(403, "No tienes permisos para realizar esta acción.", "FORBIDDEN_ROLE");
      if (!canAccessSede(access, sedeId)) throw createHttpError(403, "No tienes acceso a esta sede.", "FORBIDDEN_SEDE");
      const sede = await repo.findSede(sedeId);
      if (!sede) throw createHttpError(404, "Sede no encontrada.", "SEDE_NOT_FOUND");
      if (await repo.findPending(sedeId, weekStart, teamKey)) {
        throw createHttpError(409, "Ya hay una solicitud de horas extra pendiente para este equipo en esta semana.", "OVERTIME_REQUEST_PENDING");
      }
      const row = await repo.create({ sedeId, weekStart, teamKey, hours, motivo, requestedBy: user.id, ...(snapshot ? { snapshot } : {}) });
      const profileOf = profileResolver();
      const request = await toDto(row, profileOf, sede.nombre);
      const who = request.requestedBy ?? user.email ?? "Un líder";
      const emailSent = await sendSafely({
        to: [...approverSet],
        ...requestEmail({ requester: who, sedeNombre: sede.nombre, weekText: weekText(weekStart), hours, motivo, link, teamKey }),
      });
      return { request, emailSent };
    },

    /**
     * The requests of ONE team in a sede-week (newest first; the cashiers by default) and the hours approved for that team.
     * Also the team's limits: teamBaseHours (overtime allowed without approved requests: cashiers 10, meat 0) and
     * perPersonMaxOvertimeHours (hard cap) and, for carnes, perPersonBaseHours (personal allowance before requesting).
     */
    async forWeek(access, sedeId, weekStart, teamKey = TEAM_CAJEROS) {
      if (!canAccessSede(access, sedeId)) throw createHttpError(403, "No tienes acceso a esta sede.", "FORBIDDEN_SEDE");
      const team = overtimeTeamKey(teamKey) ?? teamKey;
      const rows = (await repo.listByWeek(sedeId, weekStart)).filter((r) => teamOf(r) === team);
      const profileOf = profileResolver();
      const items = await Promise.all(
        [...rows].sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt))).map((r) => toDto(r, profileOf)),
      );
      const approvedHours = rows.filter((r) => r.status === "APROBADA").reduce((sum, r) => sum + Number(r.hours), 0);
      const limits = overtimeLimitsFor(team);
      return { items, approvedHours, teamBaseHours: limits?.teamBaseHours ?? null, perPersonMaxOvertimeHours: limits?.perPersonMaxOvertimeHours ?? null, ...(limits?.perPersonBaseHours !== undefined ? { perPersonBaseHours: limits.perPersonBaseHours } : {}) };
    },

    async listForApprovers(user, { status } = {}) {
      if (!(await canView(user))) throw createHttpError(403, "Solo los aprobadores de horas extra pueden hacer esto.", "NOT_AN_APPROVER");
      const rows = await repo.listByStatus({ status });
      const profileOf = profileResolver();
      const sedes = new Map();
      const sedeName = async (id) => {
        if (!sedes.has(id)) sedes.set(id, (await repo.findSede(id))?.nombre ?? id);
        return sedes.get(id);
      };
      return Promise.all(rows.map(async (r) => toDto(r, profileOf, await sedeName(r.sedeId))));
    },

    /**
     * What an approver needs to judge a request: the sugerido of the request's sede-week-team against the leader's schedule
     * (draft or published) and the overtime of the people in it. Read-only; same audience as deciding (403 NOT_AN_APPROVER).
     * The sugerido unit follows the team (meat counter -> CARNES, otherwise CAJAS). See domain/comparison.js for the numbers.
     */
    async comparison(user, id) {
      await assertApprover(user);
      const row = await repo.findById(id);
      if (!row) throw createHttpError(404, "No encontramos esa solicitud.", "OVERTIME_REQUEST_NOT_FOUND");
      const team = teamOf(row);
      const [sede, week, schedule, requestSnapshot] = await Promise.all([
        repo.findSede(row.sedeId),
        sugeridoWeek(user, row.sedeId, row.weekStart, unitOfTeam(team)),
        scheduleOf(row.sedeId, row.weekStart, team),
        storedSnapshot(row.id),
      ]);
      // Preference: the suggestion saved with the schedule (the leader's last draft save), then the one frozen with the request.
      const fromSchedule = await scheduleSuggestion(schedule);
      const useSchedule = fromSchedule?.snapshot?.suggested?.shifts?.length > 0;
      const snapshot = useSchedule ? fromSchedule.snapshot : requestSnapshot;
      const origin = useSchedule ? { source: "schedule", savedAt: fromSchedule.savedAt ?? null } : { source: "request", savedAt: null };
      const shifts = schedule ? await schedulesRepo.listShifts(schedule.id) : null;
      // Stockers only matter for the cashiers; the meat counter has no registers (undefined = not applicable).
      const stockers = unitOfTeam(team) === UNIT_CAJAS && shifts ? await stockerCedulas() : undefined;
      const result = buildComparison({ weekStart: row.weekStart, week, shifts, requestedHours: row.hours, stockers });
      const grid = buildGrid(snapshot, shifts, origin);
      const names = result.people.length || grid.available ? await namesByCedula() : new Map();
      if (grid.available) grid.names = Object.fromEntries([...gridCedulas(grid)].map((c) => [c, names.get(normalizeCedula(c)) ?? null]));
      return {
        request: { id: row.id, sedeId: row.sedeId, sedeName: sede?.nombre ?? row.sedeId, weekStart: row.weekStart, teamKey: team, hours: Number(row.hours), status: row.status },
        unit: unitOfTeam(team),
        available: result.available,
        stockersKnown: result.stockersKnown,
        schedule: schedule ? { id: schedule.id, status: schedule.state } : null,
        summary: result.summary,
        days: result.days,
        grid,
        people: result.people.map((p) => ({ cedula: p.cedula, nombre: names.get(normalizeCedula(p.cedula)) ?? null, hours: p.hours, overtimeHours: p.overtimeHours })),
      };
    },

    /**
     * Report of the overtime the leaders SCHEDULED in PUBLISHED schedules against what was authorized. Same audience as
     * listForApprovers (403 NOT_AN_APPROVER). The scheduled numbers come from the payroll engine
     * (payrollService.scheduledExtras), so they equal the payroll report's; the approvers never get payroll access, only
     * this aggregate. Range: whole weeks Monday-Sunday, at most 26; asked to the engine in windows of at most 8 weeks
     * (its limit per call; the weekly overtime is computed week by week, so the windows merge without error).
     * Team filter (CAJEROS or the meat counter): an overtime hour belongs to the team of the schedule of the shift that
     * produced it (see payroll.service scheduledExtras), the same team the requests carry.
     */
    async report(user, { from, to, sedeIds = null, teamKey = null } = {}) {
      await assertApprover(user);
      assertReportRange(from, to);
      if (!payrollService?.scheduledExtras) throw createHttpError(503, "El reporte no está disponible en este momento.", "OVERTIME_REPORT_UNAVAILABLE");
      const team = teamKey ? overtimeTeamKey(teamKey) : null;
      if (teamKey && !team) throw createHttpError(400, "Las horas extra solo aplican al equipo de cajas y al de carnes.", "OVERTIME_TEAM_INVALID");
      const sedeSet = sedeIds?.length ? new Set(sedeIds) : null;

      // One directory read for the whole report; the windows (at most 4) run two at a time and merge in window order.
      const directory = (await payrollService.prepareScheduledExtras?.(ADMIN_SCOPE)) ?? null;
      const windows = chunkWeeks(from, to);
      const answers = new Array(windows.length);
      let next = 0;
      const worker = async () => {
        while (next < windows.length) {
          const i = next++;
          answers[i] = await payrollService.scheduledExtras(ADMIN_SCOPE, windows[i], { directory });
        }
      };
      await Promise.all(Array.from({ length: Math.min(REPORT_CONCURRENCY, windows.length) }, worker));
      const items = answers.flatMap((a) => a.items);
      const [requests, catalog] = await Promise.all([repo.listForReport({ from, to, sedeIds: sedeSet ? [...sedeSet] : null }), repo.listSedes()]);

      const sedeNames = new Map(catalog.map((s) => [s.sedeId, s.nombre]));
      const groups = buildGroups({ items, requests, sedeIds: sedeSet, team, sedeNames });
      const shownSedes = sedeSet ? [...sedeSet] : [...new Set(groups.map((g) => g.sedeId))];
      const sedes = shownSedes.map((id) => ({ id, nombre: sedeNames.get(id) ?? id })).sort((a, b) => (a.nombre < b.nombre ? -1 : a.nombre > b.nombre ? 1 : 0));
      return { from, to, sedes, totals: totalsOf(groups), groups };
    },

    /** One approver's decision. Only a PENDIENTE request can be decided (a race resolves to 409 for the second one). */
    async decide(user, id, { decision, comment = null }) {
      await assertApprover(user);
      const current = await repo.findById(id);
      if (!current) throw createHttpError(404, "No encontramos esa solicitud.", "OVERTIME_REQUEST_NOT_FOUND");
      if (current.requestedBy === user.id) {
        throw createHttpError(403, "No puedes decidir tu propia solicitud: la decide el otro aprobador.", "SELF_DECISION");
      }
      const decided = current.status === "PENDIENTE" ? await repo.decide({ id, status: decision, decidedBy: user.id, comment }) : null;
      if (!decided) throw createHttpError(409, "Esta solicitud ya fue decidida por otro aprobador.", "OVERTIME_ALREADY_DECIDED");
      const profileOf = profileResolver();
      const sede = await repo.findSede(decided.sedeId);
      const request = await toDto(decided, profileOf, sede?.nombre ?? decided.sedeId);
      const leader = await profileOf(decided.requestedBy);
      let emailSent = false;
      if (leader?.correo) {
        const approved = decision === "APROBADA";
        emailSent = await sendSafely({
          to: [leader.correo],
          ...decisionEmail({ approver: request.decidedBy ?? "Un aprobador", approved, sedeNombre: request.sedeNombre, weekText: weekText(decided.weekStart), hours: decided.hours, comment, teamKey: request.teamKey }),
        });
      }
      return { request, emailSent };
    },
  };
}
