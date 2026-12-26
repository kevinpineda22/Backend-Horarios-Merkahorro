const TABLE = "manual_payroll_reports";
const COLUMNS = "id, cedula, employee_name, directory_role, reported_role, concept_code, hours, report_date, notes, created_at";

export function createReporteNominaRepo(client) {
  return {
    async list({ createdBy, offset, limit }) {
      let query = client.from(TABLE).select(COLUMNS);
      if (createdBy !== null) query = query.eq("created_by", createdBy);
      const { data, error } = await query
        .order("created_at", { ascending: false })
        .order("id", { ascending: false })
        .range(offset, offset + limit - 1);
      if (error) throw error;
      return data;
    },
    async insert(row) {
      const { data, error } = await client.from(TABLE).insert(row).select(COLUMNS).single();
      if (error) throw error;
      return data;
    },
  };
}
