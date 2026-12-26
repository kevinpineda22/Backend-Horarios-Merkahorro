const REPORT_PATH = "/reporte-nomina";
const HISTORY_PATH = "/historial-reporte-nomina";

export function createReporteNominaAccessRepo(client) {
  const readRole = async (role) => {
    const { data, error } = await client.from("role_permissions")
      .select("permissions, redirect").eq("role", role).maybeSingle();
    if (error) throw error;
    return data;
  };

  return {
    async findByUserId(userId) {
      const { data: profile, error } = await client.from("profiles")
        .select("role, personal_routes").eq("user_id", userId).maybeSingle();
      if (error) throw error;
      if (!profile) return { canReport: false, canViewHistory: false };

      let role = profile.role ? await readRole(profile.role) : null;
      if (profile.role === "admin_clientes" && !role?.permissions) {
        role = (await readRole("admin_proveedores")) ?? role;
      }
      const personal = profile.personal_routes ?? [];
      const routes = personal.length ? personal : role?.permissions ?? [];
      if (!Array.isArray(personal) || !Array.isArray(routes)) {
        throw new Error("Invalid portal route permissions");
      }
      const redirect = ["admin_proveedor", "admin_proveedores", "admin_cliente", "admin_clientes"]
        .includes(profile.role) ? "/acceso" : role?.redirect;
      const hasRoute = (path) => redirect === path || routes.some((route) =>
        (typeof route === "string" ? route : route?.path) === path);
      return { canReport: hasRoute(REPORT_PATH), canViewHistory: hasRoute(HISTORY_PATH) };
    },
  };
}
