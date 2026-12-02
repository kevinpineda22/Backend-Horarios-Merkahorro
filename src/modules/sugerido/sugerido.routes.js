import { Router } from "express";
import { asyncHandler } from "../../shared/http/asyncHandler.js";
import { validate } from "../../shared/http/validate.js";
import { loadAccess, requireRole, requireSede } from "../../shared/http/authorize.js";
import { createServiceKeyAuth } from "../../shared/http/serviceKey.js";
import { createSugeridoServiceRouter } from "./sugerido.service.routes.js";
import { createOverridesBodySchema, registersBodySchema, sedeParamsSchema, settingsPatchSchema, weekParamsSchema, accuracyParamsSchema, accuracyQuerySchema, unitBodySchema, unitOf, unitQuerySchema } from "./sugerido.schemas.js";

/**
 * /api/sugerido. Dependencies are injected so tests run with fakes:
 *   authenticate  Express middleware setting req.user
 *   accessRepo    { findByUserId(userId) } over sugerido_access
 *   service       createSugeridoService(...)
 * Order per route: authenticate -> loadAccess -> requireRole -> validate -> requireSede, so a
 * forbidden role never learns about validation details and a bad request never reaches a source.
 */
export function createSugeridoRouter({
  authenticate,
  accessRepo,
  service,
  serviceKeyAuth = createServiceKeyAuth({ getKey: () => process.env.SUGERIDO_CRON_KEY }),
}) {
  const router = Router();
  const writers = requireRole("admin", "planner");
  const readers = requireRole("admin", "planner", "viewer");
  const sedeOf = (req) => req.params.sedeId;
  // The body schema depends on the week in the URL (override dates must fall inside it).
  const validateOverrides = (req, res, next) =>
    validate({ params: weekParamsSchema, query: unitQuerySchema, body: createOverridesBodySchema(req.params.weekStart) })(req, res, next);

  // Machine-to-machine routes (daily recalculation) come first: they use a service key, not a session.
  router.use("/service", createSugeridoServiceRouter({ serviceKeyAuth, service }));

  router.use(authenticate, loadAccess(accessRepo));

  // Settings are global (not per sede) and admin-only for both read and write.
  const adminOnly = requireRole("admin");
  router.get(
    "/settings",
    adminOnly,
    asyncHandler(async (_req, res) => res.json({ data: await service.getSettings() })),
  );
  router.put(
    "/settings",
    adminOnly,
    validate({ body: settingsPatchSchema }),
    asyncHandler(async (req, res) => res.json({ data: await service.updateSettings(req.user, req.body) })),
  );

  // Manual count of physical registers (puestos de pago) of a sede: admin-only like the settings.
  // override null clears it and the count derived from sales applies again.
  router.put(
    "/sedes/:sedeId/registers",
    adminOnly,
    validate({ params: sedeParamsSchema, body: registersBodySchema }),
    asyncHandler(async (req, res) => res.json({ data: await service.setRegistersOverride(req.params.sedeId, req.body.override) })),
  );

  // Accuracy of a closed week (suggested vs real demand): admin-only like the publish snapshots follow-up.
  router.get(
    "/sedes/:sedeId/accuracy",
    adminOnly,
    validate({ params: accuracyParamsSchema, query: accuracyQuerySchema }),
    requireSede(sedeOf),
    asyncHandler(async (req, res) => res.json({ data: await service.getAccuracy(req.params.sedeId, req.query.weekStart) })),
  );

  router.get(
    "/sedes",
    readers,
    asyncHandler(async (req, res) => res.json({ data: await service.listSedes(req.access) })),
  );

  router.get(
    "/sedes/:sedeId/weeks/:weekStart",
    readers,
    validate({ params: weekParamsSchema, query: unitQuerySchema }),
    requireSede(sedeOf),
    asyncHandler(async (req, res) => {
      const { sedeId, weekStart } = req.params;
      res.json({ data: await service.getWeek(req.user, sedeId, weekStart, unitOf(req)) });
    }),
  );

  router.post(
    "/sedes/:sedeId/weeks/:weekStart/runs",
    writers,
    validate({ params: weekParamsSchema, query: unitQuerySchema, body: unitBodySchema }),
    requireSede(sedeOf),
    asyncHandler(async (req, res) => {
      const { sedeId, weekStart } = req.params;
      const week = await service.computeRun(req.user, sedeId, weekStart, unitOf(req));
      // A week without any sales history yields zeros that are NOT saved (the save RPC rejects zero
      // slots), so it answers 200; 201 is reserved for runs that were persisted.
      res.status(week.run.persisted ? 201 : 200).json({ data: week });
    }),
  );

  router.put(
    "/sedes/:sedeId/weeks/:weekStart/overrides",
    writers,
    validateOverrides,
    requireSede(sedeOf),
    asyncHandler(async (req, res) => {
      const { sedeId, weekStart } = req.params;
      res.json({ data: await service.saveOverrides(req.user, sedeId, weekStart, req.body, unitOf(req)) });
    }),
  );

  return router;
}
