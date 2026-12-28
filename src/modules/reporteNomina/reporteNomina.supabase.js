const TABLE = "manual_payroll_reports";
const COLUMNS =
  "id, cedula, employee_name, directory_role, reported_role, concept_code, hours, report_date, notes, " +
  "created_by, reporter_email, created_at, updated_at";

function filterReports(query, { createdBy, from, to }) {
  if (createdBy !== null) query = query.eq("created_by", createdBy);
  if (from) query = query.gte("report_date", from);
  if (to) query = query.lte("report_date", to);
  return query;
}

export function createReporteNominaRepo(client) {
  return {
    async list({ offset, limit, ...filters }) {
      const query = filterReports(client.from(TABLE).select(COLUMNS), filters);
      const { data, error } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(offset, offset + limit - 1);
      if (error) throw error;
      return data;
    },
    async listExportBatch({ afterId, limit, ...filters }) {
      let query = filterReports(
        client.from(TABLE).select("id, cedula, concept_code, hours, report_date, notes"),
        filters,
      );
      if (afterId) query = query.gt("id", afterId);
      const { data, error } = await query.order("id", { ascending: true }).limit(limit);
      if (error) throw error;
      return data;
    },
    async findById(id) {
      const { data, error } = await client.from(TABLE).select(COLUMNS).eq("id", id).maybeSingle();
      if (error) throw error;
      return data;
    },
    async insert(row) {
      const { data, error } = await client.from(TABLE).insert(row).select(COLUMNS).single();
      if (error) throw error;
      return data;
    },
    async update(id, changes) {
      const { data, error } = await client.from(TABLE).update(changes).eq("id", id).select(COLUMNS).single();
      if (error) throw error;
      return data;
    },
    async listReporters() {
      const { data, error } = await client
        .from("manual_payroll_reporters")
        .select("created_by, reporter_email, total_reports, last_report_at")
        .order("last_report_at", { ascending: false });
      if (error) throw error;
      return data;
    },
    async getSettings() {
      const { data, error } = await client
        .from("manual_payroll_settings")
        .select("closes_at, updated_at")
        .eq("id", true)
        .maybeSingle();
      if (error) throw error;
      return data;
    },
    async saveSettings({ closesAt, updatedBy }) {
      const { data, error } = await client
        .from("manual_payroll_settings")
        .upsert({ id: true, closes_at: closesAt, updated_by: updatedBy, updated_at: new Date().toISOString() })
        .select("closes_at, updated_at")
        .single();
      if (error) throw error;
      return data;
    },
  };
}
