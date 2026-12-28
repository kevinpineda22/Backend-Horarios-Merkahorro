import { Router } from "express";
import { z } from "zod";
import { isValidCedula, normalizeCedula } from "../../shared/cedula.js";
import { asyncHandler } from "../../shared/http/asyncHandler.js";
import { createHttpError } from "../../shared/http/HttpError.js";
import { validate } from "../../shared/http/validate.js";
import { SIESA_CONCEPTS, SIESA_HEADERS, SIESA_PAYROLL_BRANCH } from "../horarios/domain/payrollRules.js";

const concepts = SIESA_CONCEPTS.map(({ code, name }) => ({ code, name }));
const pageSize = 25;
const exportBatchSize = 500;
const date = z.string().date("Indica una fecha válida").refine((value) => !value.startsWith("0000"), "Fecha inválida");
const searchBody = z.object({ q: z.string().trim().min(2).max(100) });
const reportFilters = z.object({
  reportadoPor: z.string().uuid().optional(),
  from: date.optional(),
  to: date.optional(),
});
const validateRange = (query) => query.refine(({ from, to }) => !from || !to || from <= to, {
  path: ["to"],
  message: "La fecha Hasta no puede ser anterior a Desde.",
});
const historyQuery = validateRange(reportFilters.extend({
  offset: z.coerce.number().int().min(0).max(2147483600).default(0),
}));
const exportQuery = validateRange(reportFilters);
const idParams = z.object({ id: z.string().uuid() });
const reportFields = {
  cargo: z.string().trim().min(1, "Indica el cargo a reportar").max(200),
  conceptCode: z.number().refine((code) => concepts.some((concept) => concept.code === code), "Concepto inválido"),
  hours: z.number().finite().positive().max(99999999.99).multipleOf(0.01, "Usa hasta dos decimales"),
  reportDate: date,
  notes: z.string().trim().max(1000).optional(),
};
export const reportBody = z.object({
  cedula: z.string().regex(/^\d+$/).refine(isValidCedula, "Cédula inválida"),
  ...reportFields,
}).strict();
export const editBody = z.object(reportFields).strict();
export const cierreBody = z.object({
  closesAt: z.string().datetime({ offset: true, message: "Indica una fecha y hora válidas" }).nullable(),
}).strict();

const reportChanges = ({ cargo, conceptCode, hours, reportDate, notes }) => ({
  reported_role: cargo,
  concept_code: conceptCode,
  hours,
  report_date: reportDate,
  notes: notes || null,
});

const closedError = (closesAt) => {
  const error = createHttpError(
    409,
    "El reporte de nómina está cerrado. Pide a quien administra el historial que amplíe el plazo.",
    "REPORTE_CERRADO",
  );
  error.details = [{ path: "closesAt", message: closesAt }];
  return error;
};

const forbidden = () => createHttpError(403, "No tienes acceso a esta función del reporte de nómina.", "FORBIDDEN_ROLE");
const requireReport = (req, _res, next) => next(req.nominaAccess.canReport ? undefined : forbidden());
const requireAdmin = (req, _res, next) => next(req.nominaAccess.isAdmin ? undefined : forbidden());

const scopedFilters = (req) => ({
  createdBy: req.nominaAccess.isAdmin ? req.query.reportadoPor ?? null : req.user.id,
  from: req.query.from,
  to: req.query.to,
});

export function createReporteNominaRouter({ authenticate, accessRepo, portalAccessRepo, empleadosService, repo, now = () => new Date() }) {
  const router = Router();
  router.use(authenticate, asyncHandler(async (req, _res, next) => {
    const { canReport, canViewHistory } = await portalAccessRepo.findByUserId(req.user.id);
    const horariosAccess = canViewHistory ? await accessRepo.findByUserId(req.user.id) : null;
    const isAdmin = horariosAccess?.role === "admin" && !horariosAccess.revoked_at;
    if (!canReport && !isAdmin) throw forbidden();
    req.nominaAccess = { canReport, isAdmin };
    next();
  }));

  async function readCierre() {
    const settings = await repo.getSettings();
    const closesAt = settings?.closes_at ?? null;
    return {
      closesAt,
      closed: closesAt !== null && now().getTime() >= new Date(closesAt).getTime(),
      updatedAt: settings?.updated_at ?? null,
    };
  }

  async function assertOpen() {
    const cierre = await readCierre();
    if (cierre.closed) throw closedError(cierre.closesAt);
  }

  // Keep names and cédulas out of URL access logs.
  router.post("/empleados", requireReport, validate({ body: searchBody }), asyncHandler(async (req, res) => {
    const { q } = req.body;
    const result = await empleadosService.searchForPayrollReport(q);
    const matches = [...result.data];
    const cedulaExacta = /^[\d\s.,-]+$/.test(q) ? normalizeCedula(q) : null;
    const exact = matches.findIndex((person) => person.cedula === cedulaExacta);
    if (exact > 0) matches.unshift(...matches.splice(exact, 1));
    const data = matches.slice(0, 20).map(({ cedula, nombre, cargo, sedeNombre }) => ({ cedula, nombre, cargo, sedeNombre }));
    res.json({ data, hasMore: matches.length > data.length, precontractualesDisponibles: result.precontractualesDisponibles });
  }));

  router.get("/cierre", asyncHandler(async (_req, res) => {
    res.json({ data: await readCierre() });
  }));

  router.put("/cierre", requireAdmin, validate({ body: cierreBody }), asyncHandler(async (req, res) => {
    await repo.saveSettings({ closesAt: req.body.closesAt, updatedBy: req.user.id });
    res.json({ data: await readCierre() });
  }));

  router.get("/reportadores", requireAdmin, asyncHandler(async (_req, res) => {
    const rows = await repo.listReporters();
    res.json({
      data: rows.map((row) => ({
        userId: row.created_by,
        email: row.reporter_email,
        totalReports: row.total_reports,
        lastReportAt: row.last_report_at,
      })),
    });
  }));

  router.get("/", validate({ query: historyQuery }), asyncHandler(async (req, res) => {
    const { offset } = req.query;
    const rows = await repo.list({
      ...scopedFilters(req),
      offset,
      limit: pageSize + 1,
    });
    res.json({
      data: rows.slice(0, pageSize),
      concepts,
      previousOffset: offset > 0 ? Math.max(0, offset - pageSize) : null,
      nextOffset: rows.length > pageSize ? offset + pageSize : null,
    });
  }));

  router.get("/exportar", validate({ query: exportQuery }), asyncHandler(async (req, res) => {
    const filters = scopedFilters(req);
    const rows = [];
    let afterId;
    for (;;) {
      const batch = await repo.listExportBatch({ ...filters, afterId, limit: exportBatchSize });
      for (const report of batch) {
        rows.push([
          Number(normalizeCedula(report.cedula)), SIESA_PAYROLL_BRANCH, report.concept_code,
          "", "", report.report_date.replaceAll("-", ""), Number(report.hours), 0,
          "", "", "", "", "", "", "", "", "", "", "", report.notes ?? "",
        ]);
      }
      if (batch.length < exportBatchSize) break;
      afterId = batch.at(-1).id;
    }
    res.set("Cache-Control", "no-store").json({ headers: SIESA_HEADERS, rows });
  }));

  router.post("/", requireReport, validate({ body: reportBody }), asyncHandler(async (req, res) => {
    await assertOpen();
    const employee = await empleadosService.findByCedula(req.body.cedula);
    if (!employee) {
      throw createHttpError(404, "El empleado ya no aparece en el directorio. Busca y selecciona de nuevo.", "EMPLEADO_NOT_FOUND");
    }
    const data = await repo.insert({
      cedula: employee.cedula,
      employee_name: employee.nombre,
      directory_role: employee.cargo ?? "",
      ...reportChanges(req.body),
      created_by: req.user.id,
      reporter_email: req.user.email ?? null,
    });
    res.status(201).json({ data });
  }));

  // Reporters fix their own reports while open; history admins can correct any report at any time.
  router.put("/:id", validate({ params: idParams, body: editBody }), asyncHandler(async (req, res) => {
    const { isAdmin } = req.nominaAccess;
    const current = await repo.findById(req.params.id);
    if (!current || (!isAdmin && current.created_by !== req.user.id)) {
      throw createHttpError(404, "El reporte no existe o no es tuyo.", "REPORTE_NOT_FOUND");
    }
    if (!isAdmin) await assertOpen();
    const data = await repo.update(current.id, {
      ...reportChanges(req.body),
      updated_at: now().toISOString(),
      updated_by: req.user.id,
    });
    res.json({ data });
  }));

  return router;
}