-- 023_sedes_carnes_lopez_machado.sql: three more sedes for the scheduler and the meat counter suggestion (unit CARNES).
-- Rules of the meat manager (2026-12-14 answers): minimum 1 butcher at the counter, no opening crew, own Sunday/holiday hours.
-- Apply manually in the Supabase SQL editor, then run db/verification/023_sedes_carnes_lopez_machado_verify.sql. Idempotent:
-- re-running never overwrites a row that already exists.
--
--   * sugerido_sedes: Carnes Barbosa (bodega 00501), Lopez de Mesa (01101), Machado (01201, sales since 2026-11-11).
--       Bodegas verified against merkahorro_siesa.ventas_pdv_resumen_negocio_franja (business unit 003) on 2026-12-16.
--       trazabilidad_aliases = the sede text of the employee directory, so their staff stops being unmappedSede.
--       siesa_code stays null: the SIESA payroll export always uses branch 001, and no shift needs it.
--   * sugerido_meat_sede_settings: one row per new sede (opening_start is required by the table but unused with crew 0).
--
-- Effects once applied: leaders with access to these sedes can schedule them; the daily job also computes their cashier
-- (CAJAS) and meat (CARNES) suggestions. Machado has no sales from last year, so its forecast uses only the recent weeks.
-- ROLLBACK: db/migrations/rollback/023_sedes_carnes_lopez_machado.down.sql (deactivates, never deletes: schedules keep their FK).

insert into sugerido_sedes (sede_id, nombre, bodegas, trazabilidad_aliases, siesa_code, activo) values
  ('carnes-barbosa', 'Carnes Barbosa', array['00501'], array['SEDE CARNES BARBOSA'], null, true),
  ('lopez-de-mesa',  'López de Mesa',  array['01101'], array['SEDE LOPEZ DE MESA'],  null, true),
  ('machado',        'Machado',        array['01201'], array['SEDE MACHADO'],        null, true)
on conflict (sede_id) do nothing;

insert into sugerido_meat_sede_settings
  (sede_id, min_staff, opening_crew, opening_start, sunday_open, sunday_close, holiday_open, holiday_close, extra_cargos)
values
  ('carnes-barbosa', 1, 0, '06:00', '07:00', '16:00', '07:00', '16:00', '{}'),
  ('lopez-de-mesa',  1, 0, '06:00', '08:00', '14:00', '08:00', '14:00', '{}'),
  ('machado',        1, 0, '06:00', '08:00', '17:00', '08:00', '17:00', '{}')
on conflict (sede_id) do nothing;

-- Check: the three sedes, their aliases and their meat rows.
select s.sede_id, s.nombre, s.bodegas, s.activo, m.min_staff, m.opening_crew, m.sunday_open, m.sunday_close, m.holiday_open, m.holiday_close
  from sugerido_sedes s left join sugerido_meat_sede_settings m using (sede_id)
 where s.sede_id in ('carnes-barbosa', 'lopez-de-mesa', 'machado') order by s.sede_id;
select alias, sede_id from sugerido_sede_aliases where sede_id in ('carnes-barbosa', 'lopez-de-mesa', 'machado') order by sede_id;
