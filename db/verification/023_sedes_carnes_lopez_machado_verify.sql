-- 023_sedes_carnes_lopez_machado_verify.sql: manual verification. Run in the Supabase SQL editor AFTER 023. NEVER in tests.
-- Read-only. A final "ALL CHECKS PASSED" notice means every check held.

do $$
begin
  assert (select count(*) from sugerido_sedes where activo and sede_id in ('carnes-barbosa', 'lopez-de-mesa', 'machado')) = 3, 'the three sedes exist and are active';
  assert (select bodegas from sugerido_sedes where sede_id = 'carnes-barbosa') = array['00501'], 'carnes-barbosa bodega';
  assert (select bodegas from sugerido_sedes where sede_id = 'lopez-de-mesa') = array['01101'], 'lopez-de-mesa bodega';
  assert (select bodegas from sugerido_sedes where sede_id = 'machado') = array['01201'], 'machado bodega';
  assert (select count(*) from sugerido_sede_aliases where sede_id in ('carnes-barbosa', 'lopez-de-mesa', 'machado')) = 3, 'one alias per sede (trigger ran)';
  assert (select count(*) from sugerido_meat_sede_settings where sede_id in ('carnes-barbosa', 'lopez-de-mesa', 'machado') and min_staff = 1 and opening_crew = 0) = 3, 'meat rows: minimum 1, no opening crew';
  assert (select sunday_open::text || '-' || sunday_close::text from sugerido_meat_sede_settings where sede_id = 'lopez-de-mesa') = '08:00:00-14:00:00', 'lopez-de-mesa Sunday hours';
  assert (select holiday_open::text || '-' || holiday_close::text from sugerido_meat_sede_settings where sede_id = 'machado') = '08:00:00-17:00:00', 'machado holiday hours';
  raise notice 'ALL CHECKS PASSED';
end $$;
