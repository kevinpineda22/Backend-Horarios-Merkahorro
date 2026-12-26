import { filterForAccess, mapEmpleados } from "./domain/empleados.js";
import { mapPrecontractuales } from "./domain/precontractuales.js";
import { canAccessSede } from "../../shared/http/authorize.js";
import { HttpError, createHttpError } from "../../shared/http/HttpError.js";
import { normalizeCedula } from "../../shared/cedula.js";
import { normalizeSedeAlias as fold } from "../../shared/sedeAlias.js";
import { isCashierCargo, isMeatCargo } from "../sugerido/repositories/staff.port.js";

const CHECK_VIOLATION = "23514";
const DEFAULT_TTL_MS = 300000;
// With the pre-contractual source down the directory is asked again sooner, so a blip does not last the whole TTL.
const RETRY_TTL_MS = 60000;

const unavailable = () =>
  createHttpError(503, "Employee directory is temporarily unavailable", "STAFF_SOURCE_UNAVAILABLE");

function matchQuery(rows, q) {
  const needle = fold(q);
  const digits = /^[\d\s.,-]+$/.test(q) ? normalizeCedula(q) : "";
  return rows.filter((row) => fold(row.nombre).includes(needle) || (digits !== "" && row.cedula.includes(digits)));
}

/**
 * Employee directory. The MAPPED result (not a per-user view) is cached in memory for
 * `ttlMs`; each caller is filtered afterwards. Concurrent cold requests share one load
 * (single-flight). Failures are never cached and never turn into an empty list: an
 * expired entry is not served stale, the caller gets 503 STAFF_SOURCE_UNAVAILABLE.
 * Mapping counters are logged (counts only, no PII).
 *
 * Pre-contractual people (no SIESA contract yet) are a separate list, only returned when asked for (`precontractuales`). They
 * never count as cashiers by their cargo: a leader has to mark "Programar en caja". Their source is optional: when it fails
 * the directory still answers, with `precontractualesDisponibles: false`.
 *
 * Cashier marks are NOT part of the cached directory: they change on a click, so every list() reads the active ones
 * (one query) and decorates the rows it returns with `excluidoDeCaja` + `exclusion` ("Solo surtidor", migration 011)
 * and `incluidoEnCaja` + `inclusion` ("Programar en caja" with another cargo, migration 012). A person has at most one
 * active mark. `incluidoEnCarnes` + `inclusionCarnes` ("Programar en carnes", migration 024) is a third kind of the same
 * table. Without an exclusionsRepo nobody is marked.
 */
export function createEmpleadosService({
  client,
  aliasRepo,
  exclusionsRepo = null,
  profilesRepo = null,
  ttlMs = DEFAULT_TTL_MS,
  now = Date.now,
  logger = console,
}) {
  let cache = null; // { value: { rows, actualizado }, expiresAt }
  let inflight = null;
  let lastPre = null; // last pre-contractual source rows that could be read

  /** Source rows, or null when they cannot be read (an older trazabilidad, an outage): never fails the directory. */
  async function loadPrecontractuales() {
    if (typeof client.fetchPrecontractuales !== "function") return null;
    try {
      lastPre = (await client.fetchPrecontractuales()).data;
      return lastPre;
    } catch {
      logger?.warn?.("[empleados] pre-contractual people unavailable");
      return null;
    }
  }

  async function load() {
    try {
      const [source, aliasMap, pre] = await Promise.all([client.fetchEmpleadosActivos(), aliasRepo.loadAliasMap(), loadPrecontractuales()]);
      const { rows, dropped, duplicates, conflicts, inactive } = mapEmpleados(source.data, aliasMap);
      logger?.info?.("[empleados] directory loaded", { rows: rows.length, dropped, duplicates, conflicts, inactive });
      const actualizado = source.actualizado ?? new Date(now()).toISOString();
      // Frozen: the cached directory is shared by every caller and must not be mutated by one of them.
      // On a failure the last known people stay, so a marked cashier does not drop out of the recommendation.
      const preRows = mapPrecontractuales(pre ?? lastPre ?? [], aliasMap, new Set(rows.map((row) => row.cedula)));
      const value = Object.freeze({
        rows: Object.freeze(rows.map((row) => Object.freeze(row))),
        preRows: Object.freeze(preRows.map((row) => Object.freeze(row))),
        preAvailable: pre !== null,
        actualizado,
      });
      if (ttlMs > 0) cache = { value, expiresAt: now() + (pre === null && lastPre ? Math.min(ttlMs, RETRY_TTL_MS) : ttlMs) };
      return value;
    } catch (err) {
      throw err instanceof HttpError ? err : unavailable();
    }
  }

  async function getDirectory() {
    if (cache && now() < cache.expiresAt) return cache.value;
    inflight ??= load().finally(() => {
      inflight = null;
    });
    return inflight;
  }

  const toExclusionDto = async (e, nameOf) =>
    e ? { motivo: e.motivo ?? null, createdAt: e.createdAt ?? null, createdByName: await nameOf(e.createdBy) } : null;

  function nameResolver() {
    const cache = new Map();
    return (userId) => {
      if (!userId || !profilesRepo) return Promise.resolve(null);
      if (!cache.has(userId)) cache.set(userId, profilesRepo.findById(userId).then((p) => p?.nombre ?? null));
      return cache.get(userId);
    };
  }

  async function list(access, { sede, cargo, q, precontractuales = false, alcance } = {}) {
    // alcance=todas is a read-only widening for store leaders (planner) and admins: they see every sede. Viewers keep their
    // own scope. Write paths do not go through here.
    const wide = alcance === "todas" && (access?.role === "planner" || access?.role === "admin");
    if (!wide && sede !== undefined && !canAccessSede(access, sede)) {
      throw createHttpError(403, "No tienes acceso a esta sede.", "FORBIDDEN_SEDE");
    }
    const { rows, preRows, preAvailable, actualizado } = await getDirectory();
    const scoped = precontractuales ? [...rows, ...preRows] : rows;
    let data = wide ? [...scoped] : filterForAccess(scoped, access);
    if (sede !== undefined) data = data.filter((row) => row.sedeId === sede);
    if (cargo) {
      const needle = fold(cargo);
      data = data.filter((row) => fold(row.cargo).includes(needle));
    }
    if (q) data = matchQuery(data, q);
    const active = exclusionsRepo ? await exclusionsRepo.listActive() : [];
    const byCedula = new Map(active.map((e) => [e.cedula, e]));
    const nameOf = nameResolver();
    // Frozen like the cached rows: callers share these objects and must not be able to change them.
    data = Object.freeze(
      await Promise.all(
        data.map(async (row) => {
          const mark = byCedula.get(row.cedula) ?? null;
          const exclusion = mark && (mark.kind ?? "exclude") === "exclude" ? mark : null;
          const inclusion = mark?.kind === "include" ? mark : null;
          const meatInclusion = mark?.kind === "include_meat" ? mark : null;
          // The widened view shows other sedes' people, never their operative (health) restriction nor the free-text
          // reason another leader wrote for a caja mark: only that the mark exists, by whom and when.
          const foreign = wide && !canAccessSede(access, row.sedeId);
          const markDto = async (m) => {
            const dto = await toExclusionDto(m, nameOf);
            return dto && foreign ? { ...dto, motivo: null } : dto;
          };
          return Object.freeze({
            ...row,
            ...(foreign ? { restriccionOperativa: null } : {}),
            excluidoDeCaja: exclusion !== null,
            exclusion: Object.freeze(await markDto(exclusion)),
            incluidoEnCaja: inclusion !== null,
            inclusion: Object.freeze(await markDto(inclusion)),
            incluidoEnCarnes: meatInclusion !== null,
            inclusionCarnes: Object.freeze(await markDto(meatInclusion)),
          });
        }),
      ),
    );
    return { data, total: data.length, actualizado, ...(precontractuales ? { precontractualesDisponibles: preAvailable } : {}) };
  }

  /**
   * Marks / unmarks an active employee as "solo surtidor" (not scheduled at the register). Admin anywhere; a planner
   * only for employees of their sedes. Idempotent: the same state again is a no-op that keeps the existing row.
   */
  async function setMark(access, user, cedulaInput, kind, on, motivo) {
    if (!access || !["admin", "planner"].includes(access.role)) {
      throw createHttpError(403, "No tienes permisos para realizar esta acción.", "FORBIDDEN_ROLE");
    }
    const cedula = normalizeCedula(cedulaInput);
    const { rows, preRows } = await getDirectory();
    const employee = rows.find((r) => r.cedula === cedula) ?? preRows.find((r) => r.cedula === cedula);
    if (!employee) throw createHttpError(404, "Empleado no encontrado.", "EMPLEADO_NOT_FOUND");
    if (!canAccessSede(access, employee.sedeId)) {
      throw createHttpError(403, "No tienes acceso a esta sede.", "FORBIDDEN_SEDE");
    }

    // "Programar en caja" is for other cargos: a cashier cargo is already scheduled (or marked Solo surtidor). Somebody
    // pre-contractual is never scheduled by cargo, so the mark is how she enters the team.
    if (on && kind === "include" && isCashierCargo(employee.cargo) && employee.precontractual !== true) {
      throw createHttpError(409, "Esta persona ya tiene cargo de caja.", "CARGO_YA_ES_CAJA");
    }
    // Same for the meat counter: a meat cargo already counts in the meat team (unless she is pre-contractual).
    if (on && kind === "include_meat" && isMeatCargo(employee.cargo) && employee.precontractual !== true) {
      throw createHttpError(409, "Esta persona ya tiene cargo de carnes.", "CARGO_YA_ES_CARNES");
    }
    if (on && kind === "exclude" && employee.precontractual === true) {
      throw createHttpError(409, "Esta persona aún no tiene contrato: solo se programa si la marcas para caja.", "PRECONTRACTUAL");
    }
    if (!on) {
      // Only this kind: unmarking "Programar en caja" never lifts a "Solo surtidor", and the other way round.
      await exclusionsRepo.revoke({ cedula, userId: user.id, kind });
      return null;
    }
    const existing = (await exclusionsRepo.listActive()).find((e) => e.cedula === cedula) ?? null;
    const existingKind = existing ? existing.kind ?? "exclude" : null;
    if (existingKind === kind) return existing;
    if (existing) {
      // The two marks replace each other (one active row per cedula): lift the other one first.
      await exclusionsRepo.revoke({ cedula, userId: user.id, kind: existingKind });
    }
    let row;
    try {
      row = await exclusionsRepo.create({ cedula, sedeId: employee.sedeId ?? null, motivo: motivo ?? null, userId: user.id, kind });
    } catch (err) {
      // Never leave the person with NO mark because the second step failed: put the lifted one back (best effort).
      if (existing) {
        await exclusionsRepo
          .create({ cedula, sedeId: existing.sedeId ?? null, motivo: existing.motivo ?? null, userId: existing.createdBy ?? user.id, kind: existingKind })
          .catch(() => {});
      }
      // Migration 024 not applied yet: the kind check of the table rejects 'include_meat'. Nothing was stored.
      if (kind === "include_meat" && err?.code === CHECK_VIOLATION) {
        throw createHttpError(503, "Programar en carnes aún no está disponible. Intenta de nuevo más tarde.", "MARK_KIND_UNAVAILABLE");
      }
      throw err;
    }
    // A concurrent change won the race (create returns the active row): say so instead of reporting the wrong mark.
    if ((row?.kind ?? "exclude") !== kind) {
      throw createHttpError(409, "Otra persona cambió esta marca al mismo tiempo. Actualiza la lista.", "MARK_CONFLICT");
    }
    return row;
  }

  /** "Solo surtidor": not scheduled at the register although SIESA says cashier. Replaces a "Programar en caja". */
  async function setExclusion(access, user, cedulaInput, { excluido, motivo }) {
    const row = await setMark(access, user, cedulaInput, "exclude", excluido, motivo);
    const cedula = normalizeCedula(cedulaInput);
    return row ? { cedula, excluidoDeCaja: true, exclusion: await toExclusionDto(row, nameResolver()) } : { cedula, excluidoDeCaja: false, exclusion: null };
  }

  /** "Programar en caja": scheduled at the register although the SIESA cargo is not a cashier one. Replaces a "Solo surtidor". */
  async function setInclusion(access, user, cedulaInput, { incluido, motivo }) {
    const row = await setMark(access, user, cedulaInput, "include", incluido, motivo);
    const cedula = normalizeCedula(cedulaInput);
    return row ? { cedula, incluidoEnCaja: true, inclusion: await toExclusionDto(row, nameResolver()) } : { cedula, incluidoEnCaja: false, inclusion: null };
  }

  /** "Programar en carnes": counted in the meat team although the SIESA cargo is not a meat one. Replaces any other mark. */
  async function setMeatInclusion(access, user, cedulaInput, { incluido, motivo }) {
    const row = await setMark(access, user, cedulaInput, "include_meat", incluido, motivo);
    const cedula = normalizeCedula(cedulaInput);
    return row ? { cedula, incluidoEnCarnes: true, inclusionCarnes: await toExclusionDto(row, nameResolver()) } : { cedula, incluidoEnCarnes: false, inclusionCarnes: null };
  }

  /**
   * The ACTIVE directory row of a cedula, or null (unknown and inactive are indistinguishable: the directory only
   * holds active rows). No access scoping: only for the public schedule lookup, which exposes a minimal projection.
   */
  async function findActiveByCedula(cedulaInput) {
    const cedula = normalizeCedula(cedulaInput);
    const { rows } = await getDirectory();
    return rows.find((r) => r.cedula === cedula) ?? null;
  }

  /**
   * The directory row of a cedula, active or pre-contractual, or null. No access scoping and no cashier marks: for
   * internal use cases (employee loans) that do their own authorization.
   */
  async function findByCedula(cedulaInput) {
    const cedula = normalizeCedula(cedulaInput);
    const { rows, preRows } = await getDirectory();
    return rows.find((r) => r.cedula === cedula) ?? preRows.find((r) => r.cedula === cedula) ?? null;
  }

  async function searchForPayrollReport(q) {
    const { rows, preRows, preAvailable } = await getDirectory();
    return { data: matchQuery([...rows, ...preRows], q), precontractualesDisponibles: preAvailable };
  }

  return { list, searchForPayrollReport, setExclusion, setInclusion, setMeatInclusion, findActiveByCedula, findByCedula };
}
