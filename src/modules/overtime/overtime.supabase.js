import { createHttpError } from "../../shared/http/HttpError.js";
import { fetchAll } from "../horarios/horarios.supabase.js";

const TABLE = "overtime_requests";
const COLUMNS = "id, sede_id, week_start, team_key, hours, motivo, status, requested_by, requested_at, decided_by, decided_at, decision_comment";
const UNIQUE_VIOLATION = "23505";

const iso = (value) => (value ? new Date(value).toISOString() : null);
const toRow = (r) => ({
  id: r.id,
  sedeId: r.sede_id,
  weekStart: r.week_start,
  teamKey: r.team_key ?? "CAJEROS",
  hours: Number(r.hours),
  motivo: r.motivo,
  status: r.status,
  requestedBy: r.requested_by,
  requestedAt: iso(r.requested_at),
  decidedBy: r.decided_by ?? null,
  decidedAt: iso(r.decided_at),
  decisionComment: r.decision_comment ?? null,
});

/** Overtime requests over `overtime_requests` (migrations 014 and 018: one team per request), plus the sede name for the e-mails. */
export function createOvertimeRepo(client, { logger = console } = {}) {
  const many = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return (data ?? []).map(toRow);
  };
  const one = async (query) => {
    const { data, error } = await query;
    if (error) throw error;
    return data ? toRow(data) : null;
  };

  return {
    async findSede(sedeId) {
      const { data, error } = await client.from("sugerido_sedes").select("sede_id, nombre").eq("sede_id", sedeId).maybeSingle();
      if (error) throw error;
      return data ? { sedeId: data.sede_id, nombre: data.nombre ?? data.sede_id } : null;
    },

    findPending: (sedeId, weekStart, teamKey = "CAJEROS") =>
      one(
        client.from(TABLE).select(COLUMNS).eq("sede_id", sedeId).eq("week_start", weekStart).eq("team_key", teamKey).eq("status", "PENDIENTE").maybeSingle(),
      ),

    /** A concurrent second pending request of the same team and week loses on the unique index: 409, never a duplicate. */
    async create({ sedeId, weekStart, teamKey = "CAJEROS", hours, motivo, requestedBy, snapshot = null }) {
      // The column (migration 021) is only named when there is a snapshot, so a request without one works before 021.
      const insert = { sede_id: sedeId, week_start: weekStart, team_key: teamKey, hours, motivo, requested_by: requestedBy };
      if (snapshot) insert.suggestion_snapshot = snapshot;
      const attempt = (row) => client.from(TABLE).insert(row).select(COLUMNS).single();
      let { data, error } = await attempt(insert);
      // Backend deployed before migration 021: the column is missing. Ask without the suggestion rather than lose the request.
      if (error && snapshot && (error.code === "PGRST204" || /suggestion_snapshot|column/i.test(String(error.message ?? "")))) {
        logger?.warn?.("[overtime] suggestion_snapshot column missing (migration 021 not applied); request saved without it");
        const { suggestion_snapshot: _dropped, ...withoutSnapshot } = insert;
        ({ data, error } = await attempt(withoutSnapshot));
      }
      if (error?.code === UNIQUE_VIOLATION) {
        throw createHttpError(409, "Ya hay una solicitud de horas extra pendiente para este equipo en esta semana.", "OVERTIME_REQUEST_PENDING");
      }
      if (error) throw error;
      return toRow(data);
    },

    listByWeek: (sedeId, weekStart) => many(client.from(TABLE).select(COLUMNS).eq("sede_id", sedeId).eq("week_start", weekStart).order("requested_at", { ascending: false })),

    listByStatus({ status, limit = 100 }) {
      let query = client.from(TABLE).select(COLUMNS);
      if (status) query = query.eq("status", status);
      return many(query.order("requested_at", { ascending: false }).limit(limit));
    },

    /** The suggestion frozen with the request (migration 021), or null. Read apart from COLUMNS so lists stay light and work before 021. */
    async findSnapshot(id) {
      const { data, error } = await client.from(TABLE).select("suggestion_snapshot").eq("id", id).maybeSingle();
      if (error) throw error;
      return data?.suggestion_snapshot ?? null;
    },

    /**
     * Every request with week_start in [from, to] (any status), optionally of some sedes. Paged (no 100 cap): the
     * report of 26 weeks and many sedes exceeds PostgREST's 1000-row page.
     */
    async listForReport({ from, to, sedeIds = null }) {
      if (sedeIds && sedeIds.length === 0) return [];
      const rows = await fetchAll(() => {
        let query = client.from(TABLE).select(COLUMNS).gte("week_start", from).lte("week_start", to);
        if (sedeIds) query = query.in("sede_id", sedeIds);
        return query.order("week_start", { ascending: true }).order("requested_at", { ascending: true }).order("id", { ascending: true });
      });
      return rows.map(toRow);
    },

    /** The sede catalog with names (the report labels its groups). */
    async listSedes() {
      const { data, error } = await client.from("sugerido_sedes").select("sede_id, nombre").order("sede_id", { ascending: true });
      if (error) throw error;
      return (data ?? []).map((s) => ({ sedeId: s.sede_id, nombre: s.nombre ?? s.sede_id }));
    },

    findById: (id) => one(client.from(TABLE).select(COLUMNS).eq("id", id).maybeSingle()),

    /** Decides only a PENDIENTE row; null when another approver got there first. */
    async decide({ id, status, decidedBy, comment }) {
      const { data, error } = await client
        .from(TABLE)
        .update({ status, decided_by: decidedBy, decided_at: new Date().toISOString(), decision_comment: comment ?? null })
        .eq("id", id)
        .eq("status", "PENDIENTE")
        .select(COLUMNS);
      if (error) throw error;
      return data?.[0] ? toRow(data[0]) : null;
    },
  };
}
