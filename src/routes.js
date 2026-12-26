import { Router } from "express";
import healthRoutes from "./modules/health/health.routes.js";
import { getSupabase } from "./shared/supabase.js";
import { authenticate } from "./shared/http/authSupabase.js";
import { createAccessRepo } from "./shared/access/access.supabase.js";
import { createNovedadesRouter } from "./modules/novedades/novedades.routes.js";
import { createNovedadesService } from "./modules/novedades/novedades.service.js";
import { createNovedadesRepo } from "./modules/novedades/novedades.supabase.js";
import { createNovedadesStorage } from "./modules/novedades/novedades.storage.js";
import { createAccesosRouter } from "./modules/accesos/accesos.routes.js";
import { createAccesosService } from "./modules/accesos/accesos.service.js";
import { getEnv } from "./config/env.js";
import { createEmpleadosRouter } from "./modules/empleados/empleados.routes.js";
import { createCashierExclusionsRepo } from "./modules/empleados/cashierExclusions.supabase.js";
import { createEmpleadosService } from "./modules/empleados/empleados.service.js";
import { createEmployeeLoansRepo } from "./modules/empleados/employeeLoans.supabase.js";
import { createEmployeeLoansService } from "./modules/empleados/employeeLoans.service.js";
import { createSuggestionsRepo } from "./modules/sugerido/repositories/suggestions.supabase.js";
import { createStaffPort } from "./modules/sugerido/repositories/staff.port.js";
import { createSedeAliasRepo } from "./modules/empleados/sedeAliases.supabase.js";
import { createLazyTrazabilidadClient } from "./modules/empleados/trazabilidad.client.js";
import { createAccesosRepo, createProfilesRepo } from "./modules/accesos/accesos.supabase.js";
import { buildSugeridoService, createSugeridoModule } from "./modules/sugerido/sugerido.module.js";
import { createHorariosRouter } from "./modules/horarios/horarios.routes.js";
import { createHorariosService } from "./modules/horarios/horarios.service.js";
import { createHorariosRepo } from "./modules/horarios/horarios.supabase.js";
import { createPublishSnapshotsRepo } from "./modules/horarios/publishSnapshots.supabase.js";
import { createPayrollRouter } from "./modules/horarios/payroll.routes.js";
import { createPayrollService } from "./modules/horarios/payroll.service.js";
import { createPayrollRepo } from "./modules/horarios/payroll.supabase.js";
import { createPublicScheduleRouter } from "./modules/publicSchedule/publicSchedule.routes.js";
import { createPublicScheduleService } from "./modules/publicSchedule/publicSchedule.service.js";
import { getPool } from "./shared/db/pg.js";
import { createMailer } from "./shared/email/mailer.js";
import { createOvertimeRouter } from "./modules/overtime/overtime.routes.js";
import { createOvertimeService, parseApprovers } from "./modules/overtime/overtime.service.js";
import { createOvertimeRepo } from "./modules/overtime/overtime.supabase.js";
import { createReporteNominaRouter } from "./modules/reporteNomina/reporteNomina.routes.js";
import { createReporteNominaRepo } from "./modules/reporteNomina/reporteNomina.supabase.js";
import { createReporteNominaAccessRepo } from "./modules/reporteNomina/reporteNomina.access.js";

/**
 * Builds the API router. `modules` maps a mount path to a ready router, so
 * later phases (and tests) can inject module routers with fakes:
 *   createRoutes({ modules: { "/sugerido": createSugeridoRouter(deps) } })
 */
export function createRoutes({ modules = {} } = {}) {
  const router = Router();

  // Protected modules add `authenticate` (shared/http/authSupabase.js) on
  // their own mount; health stays public.
  router.use("/health", healthRoutes);
  for (const [path, moduleRouter] of Object.entries(modules)) router.use(path, moduleRouter);

  return router;
}

// Composition root. The Supabase client is created on the first query, never at import time.
const lazyClient = {
  from: (table) => getSupabase().from(table),
  rpc: (name, args) => getSupabase().rpc(name, args),
  // Storage API (private buckets, signed URLs); resolved lazily like `from`.
  get storage() {
    return getSupabase().storage;
  },
};
const accessRepo = createAccessRepo(lazyClient);

// EMPLEADOS_CACHE_TTL_MS: non-negative integer in ms; unset/invalid falls back to the service default.
export const parseTtl = (raw) => (/^\d+$/.test(raw ?? "") ? Number(raw) : undefined);

// One directory service for /empleados and for the sugerido staff port, so they share a single cache.
const empleadosService = createEmpleadosService({
  client: createLazyTrazabilidadClient(() => getEnv()),
  aliasRepo: createSedeAliasRepo(lazyClient),
  exclusionsRepo: createCashierExclusionsRepo(lazyClient),
  profilesRepo: createProfilesRepo(lazyClient),
  ttlMs: parseTtl(process.env.EMPLEADOS_CACHE_TTL_MS),
});

const loansRepo = createEmployeeLoansRepo(lazyClient);

// ONE sugerido service for /sugerido and for the overtime comparison, so they share its registers cache.
const sugeridoService = buildSugeridoService({ client: lazyClient, empleadosService, getPool, loansRepo });

// ONE payroll service for /horarios/payroll and for the overtime report (its engine gives the scheduled overtime).
const payrollService = createPayrollService({
  repo: createPayrollRepo(lazyClient),
  empleadosService,
  profilesRepo: createProfilesRepo(lazyClient),
  novedadesRepo: createNovedadesRepo(lazyClient),
  loansRepo,
});

export default createRoutes({
  modules: {
    // PUBLIC (no authenticate): employees look up their published shifts by cedula. Rate limited, minimal projection.
    "/public/horarios": createPublicScheduleRouter({
      service: createPublicScheduleService({
        empleadosService,
        horariosRepo: createHorariosRepo(lazyClient),
        novedadesRepo: createNovedadesRepo(lazyClient),
      }),
    }),
    "/novedades": createNovedadesRouter({
      authenticate,
      accessRepo,
      service: createNovedadesService({
        repo: createNovedadesRepo(lazyClient),
        storage: createNovedadesStorage(lazyClient),
        profilesRepo: createProfilesRepo(lazyClient),
      }),
    }),
    "/accesos": createAccesosRouter({
      authenticate,
      accessRepo,
      service: createAccesosService({
        repo: createAccesosRepo(lazyClient),
        profilesRepo: createProfilesRepo(lazyClient),
      }),
    }),
    "/empleados": createEmpleadosRouter({
      authenticate,
      accessRepo,
      service: empleadosService,
      loansService: createEmployeeLoansService({
        repo: loansRepo,
        empleadosService,
        sedeRepo: createSuggestionsRepo(lazyClient),
        shiftsRepo: createHorariosRepo(lazyClient),
        profilesRepo: createProfilesRepo(lazyClient),
      }),
    }),
    "/reporte-nomina": createReporteNominaRouter({
      authenticate,
      accessRepo,
      portalAccessRepo: createReporteNominaAccessRepo(lazyClient),
      empleadosService,
      repo: createReporteNominaRepo(lazyClient),
    }),
    // Mounted before "/horarios" so the shift router never sees payroll paths.
    // Extra overtime requests: leaders ask, the approvers (OVERTIME_APPROVERS, by e-mail) decide in Autorizaciones.
    "/overtime": createOvertimeRouter({
      authenticate,
      accessRepo,
      service: createOvertimeService({
        repo: createOvertimeRepo(lazyClient),
        accessRepo,
        sugeridoService,
        staffPort: createStaffPort(empleadosService, createSuggestionsRepo(lazyClient), loansRepo),
        schedulesRepo: createHorariosRepo(lazyClient),
        empleadosService,
        payrollService,
        profilesRepo: createProfilesRepo(lazyClient),
        mailer: createMailer(),
        approvers: parseApprovers(process.env.OVERTIME_APPROVERS),
        appUrl: process.env.APP_URL || "https://merkahorro.com",
      }),
    }),
    "/horarios/payroll": createPayrollRouter({
      authenticate,
      accessRepo,
      service: payrollService,
    }),
    "/horarios": createHorariosRouter({
      authenticate,
      accessRepo,
      service: createHorariosService({
        repo: createHorariosRepo(lazyClient),
        profilesRepo: createProfilesRepo(lazyClient),
        snapshotsRepo: createPublishSnapshotsRepo(lazyClient),
        overtimeRepo: createOvertimeRepo(lazyClient),
        loansRepo,
      }),
    }),
    // Sales pool and Supabase are created on first use (see sugerido.module.js).
    "/sugerido": createSugeridoModule({ authenticate, accessRepo, service: sugeridoService }),
  },
});
