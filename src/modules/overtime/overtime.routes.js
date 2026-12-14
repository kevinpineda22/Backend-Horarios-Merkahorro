import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../shared/http/asyncHandler.js";
import { validate } from "../../shared/http/validate.js";
import { loadAccess, requireRole, requireSede } from "../../shared/http/authorize.js";
import { isoDow, toEpochDay } from "../sugerido/domain/dates.js";
import { TEAM_CAJEROS, overtimeTeamKey } from "../horarios/domain/teams.js";
import { publishSnapshotSchema } from "../horarios/horarios.schemas.js";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isMonday = (value) => {
  try {
    toEpochDay(value);
    return isoDow(value) === 1;
  } catch {
    return false;
  }
};

export const weekParamsSchema = z.object({
  sedeId: z.string().trim().min(1, "Sede inválida"),
  weekStart: z.string().regex(DATE_RE, "Fecha inválida (YYYY-MM-DD)").refine(isMonday, "weekStart debe ser un lunes válido (YYYY-MM-DD)"),
});

// The team an overtime request or read belongs to: the cashiers (default) or the meat counter (either spelling of its
// cargo); any other team has no overtime budget. The value is stored in its canonical form.
const teamKeySchema = z
  .string({ invalid_type_error: "El equipo no es válido" })
  .refine((value) => overtimeTeamKey(value) !== null, "Las horas extra solo aplican al equipo de cajas y al de carnes")
  .transform((value) => overtimeTeamKey(value));

// What the system suggested per person when the request was made (same shape as the publish snapshot). Lenient on purpose,
// like the publish body: a malformed or oversized snapshot is dropped (null) and the request still goes through.
export const MAX_SNAPSHOT_BYTES = 200 * 1024;
const suggestionSnapshot = publishSnapshotSchema
  .refine((value) => JSON.stringify(value).length <= MAX_SNAPSHOT_BYTES, "La sugerencia es demasiado grande")
  // Keep only what the comparison grid reads: the team and the per-person shifts (no recommendation, cargo or notes).
  .transform((value) => {
    const suggested = value.suggested;
    if (!suggested) return null;
    const shifts = suggested.shifts.map(({ cedula, fecha, tipo, startTime, endTime, breakMinutes, lunchStart }) => ({ cedula, fecha, tipo, startTime, endTime, breakMinutes, lunchStart }));
    return { suggested: { ...(suggested.cedulas ? { cedulas: suggested.cedulas } : {}), shifts } };
  })
  .nullish()
  .catch(null);

// Hours in half-hour steps, more than 0 and at most 100; a reason is mandatory.
export const requestBodySchema = z.object({
  hours: z
    .number({ required_error: "Indica cuántas horas extra necesitas", invalid_type_error: "Las horas deben ser un número" })
    .positive("Las horas deben ser mayores a 0")
    .max(100, "No puedes pedir más de 100 horas")
    .refine((n) => Number.isInteger(n * 2), "Las horas van en pasos de media hora"),
  motivo: z.string({ required_error: "El motivo es obligatorio" }).trim().min(1, "El motivo es obligatorio").max(500, "El motivo no puede superar 500 caracteres"),
  teamKey: teamKeySchema.optional(),
  snapshot: suggestionSnapshot,
});

export const weekQuerySchema = z.object({ teamKey: teamKeySchema.optional() });

export const decisionBodySchema = z.object({
  decision: z.enum(["APROBADA", "RECHAZADA"], { errorMap: () => ({ message: "La decisión debe ser APROBADA o RECHAZADA" }) }),
  comment: z.string().trim().max(500, "El comentario no puede superar 500 caracteres").nullish().transform((v) => v || null),
});

export const listQuerySchema = z.object({
  status: z.enum(["PENDIENTE", "APROBADA", "RECHAZADA"]).optional(),
});

export const requestIdSchema = z.object({ id: z.string().uuid("Id inválido") });

/**
 * /api/overtime. Leaders (sugerido_access admin/planner) ask for and read the requests of a sede-week. The approvers are
 * identified by their e-mail (they may have no access row in the scheduler), so their routes only authenticate.
 */
export function createOvertimeRouter({ authenticate, accessRepo, service }) {
  const router = Router();
  const withAccess = [loadAccess(accessRepo)];
  const sede = requireSede((req) => req.params.sedeId);
  const base = "/sedes/:sedeId/weeks/:weekStart";

  router.use(authenticate);

  router.get("/me", asyncHandler(async (req, res) => res.json({ data: await service.me(req.user) })));

  router.get(
    base,
    ...withAccess,
    requireRole("admin", "planner", "viewer"),
    validate({ params: weekParamsSchema, query: weekQuerySchema }),
    sede,
    asyncHandler(async (req, res) =>
      res.json({ data: await service.forWeek(req.access, req.params.sedeId, req.params.weekStart, req.query.teamKey ?? TEAM_CAJEROS) }),
    ),
  );

  router.post(
    base,
    ...withAccess,
    requireRole("admin", "planner"),
    validate({ params: weekParamsSchema, body: requestBodySchema }),
    sede,
    asyncHandler(async (req, res) =>
      res.status(201).json({ data: await service.request(req.access, req.user, req.params.sedeId, req.params.weekStart, req.body) }),
    ),
  );

  router.get(
    "/requests",
    validate({ query: listQuerySchema }),
    asyncHandler(async (req, res) => res.json({ data: await service.listForApprovers(req.user, req.query) })),
  );

  // Approvers may have no sugerido_access row: only authenticate; the service checks they may decide (403 NOT_AN_APPROVER).
  router.get(
    "/requests/:id/comparison",
    validate({ params: requestIdSchema }),
    asyncHandler(async (req, res) => res.json({ data: await service.comparison(req.user, req.params.id) })),
  );

  router.post(
    "/requests/:id/decision",
    validate({ params: requestIdSchema, body: decisionBodySchema }),
    asyncHandler(async (req, res) => res.json({ data: await service.decide(req.user, req.params.id, req.body) })),
  );

  return router;
}
