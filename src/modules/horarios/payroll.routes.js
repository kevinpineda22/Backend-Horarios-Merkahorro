import { Router } from "express";
import { asyncHandler } from "../../shared/http/asyncHandler.js";
import { validate } from "../../shared/http/validate.js";
import { loadAccess, requireRole, requireSede } from "../../shared/http/authorize.js";
import {
  cutParamsSchema,
  cutQuerySchema,
  cutsQuerySchema,
  employeeDetailQuerySchema,
  employeeParamsSchema,
  reportQuerySchema,
  saveCutBodySchema,
  voidCutBodySchema,
} from "./payroll.schemas.js";

/**
 * /api/horarios/payroll. Dependencies are injected so tests run with fakes:
 *   authenticate  Express middleware setting req.user
 *   accessRepo    { findByUserId(userId) } over sugerido_access
 *   service       createPayrollService(...)
 * Order per route: authenticate -> loadAccess -> requireRole(admin) -> validate -> requireSede(query.sedeId).
 * Payroll data is sensitive: only scheduler admins read it; sede leaders (planner) and viewers are denied.
 */
export function createPayrollRouter({ authenticate, accessRepo, service }) {
  const router = Router();
  const readers = requireRole("admin");
  // Only checked when the caller narrows the report: EVERY requested sede (sedeId and/or sedeIds) must be accessible.
  const requested = (r) => [...(r.query.sedeId === undefined ? [] : [r.query.sedeId]), ...(r.query.sedeIds ?? [])];
  const sede = async (req, res, next) => {
    for (const id of requested(req)) {
      let failure;
      await requireSede(() => id)(req, res, (err) => { failure = err; });
      if (failure) return next(failure);
    }
    return next();
  };

  router.use(authenticate, loadAccess(accessRepo));

  router.get(
    "/report",
    readers,
    validate({ query: reportQuerySchema }),
    sede,
    asyncHandler(async (req, res) => res.json(await service.report(req.access, req.query))),
  );

  router.get(
    "/employees/:cedula",
    readers,
    validate({ params: employeeParamsSchema, query: employeeDetailQuerySchema }),
    asyncHandler(async (req, res) => res.json(await service.employeeDetail(req.access, req.params.cedula, req.query))),
  );

  const admins = readers;

  router.get(
    "/cuts",
    readers,
    validate({ query: cutsQuerySchema }),
    asyncHandler(async (req, res) => res.json(await service.listCuts(req.access, req.query))),
  );

  router.get(
    "/cuts/:id",
    readers,
    validate({ params: cutParamsSchema, query: cutQuerySchema }),
    sede,
    asyncHandler(async (req, res) => res.json(await service.getCut(req.access, req.params.id, req.query))),
  );

  router.post(
    "/cuts",
    admins,
    validate({ body: saveCutBodySchema }),
    asyncHandler(async (req, res) => res.status(201).json(await service.saveCut(req.access, req.user, req.body))),
  );

  router.post(
    "/cuts/:id/void",
    admins,
    validate({ params: cutParamsSchema, body: voidCutBodySchema }),
    asyncHandler(async (req, res) => res.json(await service.voidCut(req.access, req.user, req.params.id, req.body))),
  );

  return router;
}
