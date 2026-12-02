import { createHttpError } from "../../../shared/http/HttpError.js";
import { normalizeFranja } from "../domain/dates.js";
import { DEFAULT_UNIT } from "../domain/units.js";
import { parseNullableNumeric, parseNumeric } from "./numeric.js";

const FK_VIOLATION = "23503";

const notMapped = () => createHttpError(404, "La sede no está configurada para el sugerido.", "SEDE_NOT_MAPPED");

function unwrap({ data, error }) {
  if (!error) return data;
  if (error.code === FK_VIOLATION) throw notMapped();
  throw error;
}

function unexpected(what) {
  return new Error(`Unexpected ${what} result`);
}

function toSlot(s) {
  return {
    fecha: s.fecha,
    franja: normalizeFranja(s.franja),
    forecastDocs: parseNumeric(s.forecast_docs, "forecast_docs"),
    forecastVenta: parseNumeric(s.forecast_venta, "forecast_venta"),
    required: parseNullableNumeric(s.required, "required"),
    available: parseNumeric(s.available, "available"),
    suggested: parseNullableNumeric(s.suggested, "suggested"),
    shortfall: parseNullableNumeric(s.shortfall, "shortfall"),
    status: s.status,
  };
}

const SEDE_COLUMNS = "sede_id, nombre, bodegas, activo, registers_override";
const toSedeDto = (r) => ({
  sedeId: r.sede_id, nombre: r.nombre, bodegas: r.bodegas, activo: r.activo, registersOverride: r.registers_override ?? null,
});

/** Sedes, suggestion runs and overrides over Supabase (client injected; fakes in tests). */
export function createSuggestionsRepo(client) {
  async function withSlots(run) {
    if (!run) return null;
    const slots = unwrap(
      await client.from("sugerido_slots").select("*").eq("run_id", run.id).order("fecha", { ascending: true }).order("franja", { ascending: true }),
    );
    return {
      id: run.id,
      sedeId: run.sede_id,
      unit: run.unit ?? DEFAULT_UNIT,
      weekStart: run.week_start,
      version: run.version,
      method: run.method,
      settings: run.settings,
      inputs: run.inputs,
      flags: run.flags,
      warnings: run.warnings,
      dataAsOf: run.data_as_of,
      createdBy: run.created_by,
      createdAt: run.created_at,
      slots: (slots ?? []).map(toSlot),
    };
  }

  return {
    async listSedes() {
      const rows = unwrap(
        await client.from("sugerido_sedes").select(SEDE_COLUMNS).eq("activo", true).order("sede_id", { ascending: true }),
      );
      return (rows ?? []).filter((r) => r.activo === true).map(toSedeDto);
    },

    /** Unknown, inactive, or bodega-less sede cannot be forecast: 404 SEDE_NOT_MAPPED. */
    async getSede(sedeId) {
      const row = unwrap(await client.from("sugerido_sedes").select(SEDE_COLUMNS).eq("sede_id", sedeId).maybeSingle());
      if (!row || row.activo !== true || !Array.isArray(row.bodegas) || row.bodegas.length === 0) throw notMapped();
      return toSedeDto(row);
    },

    /** Sets (1..50) or clears (null) the manual register count of a mapped sede; 404 SEDE_NOT_MAPPED when it does not exist. */
    async setRegistersOverride(sedeId, override) {
      const row = unwrap(
        await client.from("sugerido_sedes").update({ registers_override: override }).eq("sede_id", sedeId).select(SEDE_COLUMNS).maybeSingle(),
      );
      if (!row) throw notMapped();
      return toSedeDto(row);
    },

    /** One transaction in the database (version = max + 1); the settings snapshot is mandatory. */
    async saveRun({ sedeId, weekStart, unit = DEFAULT_UNIT, method, settings, inputs, flags, warnings, dataAsOf, createdBy, slots }) {
      if (!settings) throw new Error("saveRun requires the settings snapshot");
      if (!Array.isArray(slots) || slots.length === 0) throw new Error("saveRun requires non-empty slots");
      const p_run = {
        sede_id: sedeId,
        week_start: weekStart,
        method,
        settings,
        inputs,
        flags,
        warnings,
        data_as_of: dataAsOf ?? null,
        created_by: createdBy ?? null,
      };
      const p_slots = slots.map((s) => ({
        fecha: s.fecha,
        franja: s.franja,
        forecast_docs: s.forecastDocs,
        forecast_venta: s.forecastVenta,
        required: s.required,
        available: s.available,
        suggested: s.suggested,
        shortfall: s.shortfall,
        status: s.status,
      }));
      const out = unwrap(await client.rpc("sugerido_save_run", { p_run, p_slots, p_unit: unit }));
      if (!out || !out.id || !Number.isInteger(out.version)) throw unexpected("sugerido_save_run");
      return { id: out.id, version: out.version };
    },

    /** Highest-version run of a sede/week/unit with its slots, or null when none exists. */
    async getLatestRun(sedeId, weekStart, unit = DEFAULT_UNIT) {
      return withSlots(
        unwrap(
          await client
            .from("sugerido_runs")
            .select("*")
            .eq("sede_id", sedeId)
            .eq("week_start", weekStart)
            .eq("unit", unit)
            .order("version", { ascending: false })
            .limit(1)
            .maybeSingle(),
        ),
      );
    },

    /** The run of a sede/week/unit with this exact version (runs are insert-only, so old versions stay readable), or null. */
    async getRunByVersion(sedeId, weekStart, version, unit = DEFAULT_UNIT) {
      return withSlots(
        unwrap(await client.from("sugerido_runs").select("*").eq("sede_id", sedeId).eq("week_start", weekStart).eq("unit", unit).eq("version", version).maybeSingle()),
      );
    },

    /** One specific run (e.g. the one saveRun just returned) with its slots, or null when it does not exist. */
    async getRunById(runId) {
      return withSlots(unwrap(await client.from("sugerido_runs").select("*").eq("id", runId).maybeSingle()));
    },

    async getOverrides(sedeId, { desde, hasta, unit = DEFAULT_UNIT }) {
      const rows = unwrap(
        await client
          .from("sugerido_overrides")
          .select("*")
          .eq("sede_id", sedeId)
          .eq("unit", unit)
          .gte("fecha", desde)
          .lte("fecha", hasta)
          .order("fecha", { ascending: true })
          .order("franja", { ascending: true }),
      );
      return (rows ?? []).map((o) => ({
        fecha: o.fecha,
        franja: normalizeFranja(o.franja),
        headcount: o.headcount,
        suggestedAtEdit: o.suggested_at_edit ?? null,
        reason: o.reason ?? null,
        updatedBy: o.updated_by ?? null,
        updatedAt: o.updated_at ?? null,
      }));
    },

    /** One transaction in the database. item.value null = remove the override. */
    async applyOverrides({ sedeId, userId, items, unit = DEFAULT_UNIT }) {
      if (items.length === 0) return { upserted: 0, deleted: 0 };
      const p_items = items.map((i) => ({
        fecha: i.fecha,
        franja: i.franja,
        headcount: i.value ?? null,
        suggested_at_edit: i.suggestedAtEdit ?? null,
        reason: i.reason ?? null,
      }));
      const out = unwrap(await client.rpc("sugerido_apply_overrides", { p_sede: sedeId, p_items, p_user: userId, p_unit: unit }));
      if (!out || !Number.isInteger(out.upserted) || !Number.isInteger(out.deleted)) throw unexpected("sugerido_apply_overrides");
      return { upserted: out.upserted, deleted: out.deleted };
    },
  };
}
