import { Router } from "express";
import { asyncHandler } from "../../shared/http/asyncHandler.js";
import { validate } from "../../shared/http/validate.js";
import { unitBodySchema, unitOf, unitQuerySchema, weekParamsSchema } from "./sugerido.schemas.js";
import { DEFAULT_UNIT } from "./domain/units.js";

// No human behind these calls: created_by is nullable in sugerido_runs (001_sugerido.sql), so the
// system actor is stored as NULL. Access is "every sede" because the service key is all-or-nothing.
const SYSTEM_ACTOR = Object.freeze({ id: null });
const SYSTEM_ACCESS = Object.freeze({ role: "admin", sedeIds: null });

/**
 * /api/sugerido/service. Machine-to-machine endpoints for the scheduled daily recalculation.
 * Guarded only by the service key (no Supabase session) and mounted before the user routes.
 * Calls the same service methods as the user endpoints, so the calculation and the preservation
 * of overrides are identical.
 */
export function createSugeridoServiceRouter({ serviceKeyAuth, service }) {
  const router = Router();
  router.use(serviceKeyAuth);

  router.get(
    "/sedes",
    asyncHandler(async (_req, res) => res.json({ data: await service.listSedes(SYSTEM_ACCESS) })),
  );

  // Sedes that also get a meat counter (CARNES) run: a per-sede meat row or at least one butcher.
  router.get(
    "/meat-sedes",
    asyncHandler(async (_req, res) => res.json({ data: await service.listMeatSedes(SYSTEM_ACCESS) })),
  );

  // One invocation = one (sede, week, unit): each run is its own serverless request, so units never add up against maxDuration.
  // Without a unit the run is CAJAS, exactly as before.
  router.post(
    "/sedes/:sedeId/weeks/:weekStart/runs",
    validate({ params: weekParamsSchema, query: unitQuerySchema, body: unitBodySchema }),
    asyncHandler(async (req, res) => {
      const { sedeId, weekStart } = req.params;
      const unit = unitOf(req);
      const week = await service.computeRun(SYSTEM_ACTOR, sedeId, weekStart, unit);
      res.status(week.run.persisted ? 201 : 200).json({
        data: {
          sedeId: week.sedeId,
          ...(unit === DEFAULT_UNIT ? {} : { unit }),
          weekStart: week.weekStart,
          version: week.run.version,
          persisted: week.run.persisted,
          dataAsOf: week.freshness?.dataAsOf ?? null,
        },
      });
    }),
  );

  return router;
}
