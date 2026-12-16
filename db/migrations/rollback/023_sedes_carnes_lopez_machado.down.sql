-- Rollback of 023_sedes_carnes_lopez_machado.sql. Deactivates the three sedes instead of deleting them: schedules, runs and
-- payroll rows that already reference them keep their foreign key and their history.
--   * activo = false   -> they leave the sede lists and the daily job.
--   * no aliases       -> their employees go back to unmappedSede (visible only to admins), as before 023.
--   * meat rows deleted (they only size the suggestion).

update sugerido_sedes set activo = false, trazabilidad_aliases = '{}'
 where sede_id in ('carnes-barbosa', 'lopez-de-mesa', 'machado');

delete from sugerido_meat_sede_settings where sede_id in ('carnes-barbosa', 'lopez-de-mesa', 'machado');
