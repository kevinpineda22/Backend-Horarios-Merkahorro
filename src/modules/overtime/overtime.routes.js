import { Router } from "express";
import { z } from "zod";
import { asyncHandler } from "../../shared/http/asyncHandler.js";
import { validate } from "../../shared/http/validate.js";
import { loadAccess, requireRole, requireSede } from "../../shared/http/authorize.js";
import { isoDow, toEpochDay } from "../sugerido/domain/dates.js";
import { TEAM_CAJEROS, TEAM_MEAT, overtimeTeamKey } from "../horarios/domain/teams.js";
import { MAX_SNAPSHOT_BYTES, suggestionSnapshotSchema } from "../horarios/horarios.schemas.js";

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

// What the system suggested per person when the request was made: the shared lenient schema (a malformed or oversized
// snapshot is dropped, never a 400). Re-exported for the existing imports.
export { MAX_SNAPSHOT_BYTES };
const suggestionSnapshot = suggestionSnapshotSchema;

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

// Report of scheduled overtime. Only the shape is checked here; the service decides whether [from, to] are whole weeks
// (400 OVERTIME_REPORT_PERIOD_INVALID). `teamKey` is CAJEROS or CARNES (also the canonical key of the meat team).
const reportTeamSchema = z
  .string()
  .transform((value) => {
    const upper = value.trim().toUpperCase();
    return upper === "CARNES" ? TEAM_MEAT : overtimeTeamKey(upper);
  })
  .refine((team) => team !== null, "El equipo debe ser CAJEROS o CARNES");

export const reportQuerySchema = z.object({
  from: z.string({ required_error: "La fecha inicial es obligatoria" }).regex(DATE_RE, "Fecha inicial inválida (YYYY-MM-DD)"),
  to: z.string({ required_error: "La fecha final es obligatoria" }).regex(DATE_RE, "Fecha final inválida (YYYY-MM-DD)"),
  sedeIds: z
    .string()
    .transform((raw, ctx) => {
      const items = raw.split(",").map((s) => s.trim());
      if (items.some((s) => s === "")) {
        ctx.addIssue({ code: "custom", message: "Lista de sedes inválida" });
        return z.NEVER;
      }
      const unique = [...new Set(items)];
      if (unique.length > 50) {
        ctx.addIssue({ code: "custom", message: "Máximo 50 sedes" });
        return z.NEVER;
      }
      return unique;
    })
    .optional(),
  teamKey: reportTeamSchema.optional(),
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

  // Scheduled overtime vs authorized, by sede-week-team. Same audience as the list above (the service answers 403).
  router.get(
    "/report",
    validate({ query: reportQuerySchema }),
    asyncHandler(async (req, res) => res.json({ data: await service.report(req.user, req.query) })),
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
