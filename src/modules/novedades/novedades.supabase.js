import { createHttpError } from "../../shared/http/HttpError.js";

const TABLE = "novedades";
const FK_VIOLATION = "23503";
const UNIQUE_VIOLATION = "23505";

/** Throws the query error; a foreign-key violation can only come from `sede_id`. */
function unwrap({ data, error }) {
  if (!error) return data;
  if (error.code === FK_VIOLATION) throw createHttpError(404, "La sede indicada no existe.", "SEDE_NOT_FOUND");
  // One storage object can belong to a single novedad (partial unique indexes from 006 and 007).
  if (error.code === UNIQUE_VIOLATION && /novedades_(adjunto|firma|historia|soporte)_path_key/.test(error.message ?? "")) {
    throw createHttpError(409, "Este archivo ya está adjunto a otra novedad.", "NOVEDAD_FILE_IN_USE");
  }
  throw error;
}

/** Supabase implementation of the novedades repository port (client injected). */
export function createNovedadesRepo(client) {
  return {
    async list(f) {
      let q = client.from(TABLE).select("*");
      if (!f.incluirAnuladas) q = q.eq("anulada", false);
      if (f.sede) q = q.eq("sede_id", f.sede);
      if (f.sedeIds) q = q.in("sede_id", f.sedeIds);
      if (f.sedeNotNull) q = q.not("sede_id", "is", null);
      if (f.cedula) q = q.eq("cedula", f.cedula);
      if (f.tipo) q = q.eq("tipo", f.tipo);
      if (f.desde) q = q.gte("fecha_fin", f.desde);
      if (f.hasta) q = q.lte("fecha_inicio", f.hasta);
      return unwrap(await q.order("fecha_inicio", { ascending: false }).limit(f.limit));
    },

    async findById(id) {
      return unwrap(await client.from(TABLE).select("*").eq("id", id).maybeSingle());
    },

    async findOverlapping({ cedula, desde, hasta, excludeId }) {
      let q = client
        .from(TABLE)
        .select("id")
        .eq("cedula", cedula)
        .eq("anulada", false)
        .lte("fecha_inicio", hasta)
        .gte("fecha_fin", desde);
      if (excludeId) q = q.neq("id", excludeId);
      return unwrap(await q);
    },

    /**
     * Service-level read for availability: every non-cancelled novedad of a blocking type
     * whose range overlaps [desde, hasta]. NO user/sede scoping (null-sede rows included).
     * Paged so a busy week is never silently truncated by the API row cap.
     */
    async listActiveOverlapping({ desde, hasta, tipos, withDetalles = false, pageSize = 1000, maxPages = 50 }) {
      if (!Array.isArray(tipos)) throw new Error("tipos must be an array");
      if (tipos.length === 0) return [];
      const rows = [];
      // Stop only on an EMPTY page: the server may cap a page below pageSize, so a short page
      // does not mean "last page". Exceeding maxPages fails loudly instead of truncating.
      for (let pageNo = 0; ; pageNo++) {
        if (pageNo >= maxPages) throw new Error(`novedades read exceeded max pages (${maxPages})`);
        const from = pageNo * pageSize;
        const page = unwrap(
          await client
            .from(TABLE)
            .select(`id, cedula, tipo, subtipo, fecha_inicio, fecha_fin, anulada${withDetalles ? ", detalles" : ""}`)
            .eq("anulada", false)
            .lte("fecha_inicio", hasta)
            .gte("fecha_fin", desde)
            .in("tipo", tipos)
            .order("id", { ascending: true })
            .range(from, from + pageSize - 1),
        );
        if (!Array.isArray(page)) throw new Error("Unexpected novedades result");
        if (page.length === 0) return rows;
        rows.push(...page);
      }
    },

    /**
     * Public lookup: non-cancelled novedades of ONE cedula overlapping [desde, hasta], only tipo and dates.
     * Never selects observacion, detalles, file paths or audit columns.
     */
    async listPublicByCedula({ cedula, desde, hasta, limit = 200 }) {
      return unwrap(
        await client
          .from(TABLE)
          .select("tipo, fecha_inicio, fecha_fin")
          .eq("cedula", cedula)
          .eq("anulada", false)
          .lte("fecha_inicio", hasta)
          .gte("fecha_fin", desde)
          .order("fecha_inicio", { ascending: true })
          .limit(limit),
      );
    },

    async insert(row) {
      return unwrap(await client.from(TABLE).insert(row).select().single());
    },

    /** Returns the updated row, or null when nothing matched (e.g. cancelled meanwhile). */
    async update(id, patch, { onlyActive = false } = {}) {
      let q = client.from(TABLE).update(patch).eq("id", id);
      if (onlyActive) q = q.eq("anulada", false);
      return unwrap(await q.select().maybeSingle());
    },
  };
}
