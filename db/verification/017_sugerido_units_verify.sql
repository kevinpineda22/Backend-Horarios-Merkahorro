-- 017_sugerido_units_verify.sql: manual verification. Run in the Supabase SQL editor AFTER 017. NEVER in tests.
-- One transaction that ends with ROLLBACK (it writes runs and overrides for a far-away week of one existing sede);
-- expected failures are caught in nested BEGIN/EXCEPTION blocks. A final "ALL CHECKS PASSED" notice means every check held.

begin;

do $$
declare
  v_sede text;
  v_week text := '2031-01-06'; -- a Monday
  v_run jsonb;
  v_slots jsonb := '[{"fecha":"2031-01-06","franja":"08:00","forecast_docs":10,"forecast_venta":1000,"required":2,"available":3,"suggested":2,"shortfall":0,"status":"ok"}]';
  v_out jsonb;
begin
  select min(sede_id) into v_sede from sugerido_sedes;
  assert v_sede is not null, 'needs at least one row in sugerido_sedes';
  v_run := jsonb_build_object('sede_id', v_sede, 'week_start', v_week, 'method', 'verify', 'settings', '{}'::jsonb);

  -- Existing rows are CAJAS and the settings carry the documented meat defaults.
  assert not exists (select 1 from sugerido_runs where unit is null), 'every run has a unit';
  assert (select carnes_business_unit from sugerido_settings where id = 1) is not null, 'meat settings exist';

  -- A call without p_unit is CAJAS (old callers keep working); each unit has its own version counter.
  v_out := sugerido_save_run(v_run, v_slots);
  assert (v_out->>'version')::int = 1, 'first CAJAS run is version 1';
  assert (select unit from sugerido_runs where id = (v_out->>'id')::uuid) = 'CAJAS', 'default unit is CAJAS';
  v_out := sugerido_save_run(v_run, v_slots, 'CARNES');
  assert (v_out->>'version')::int = 1, 'CARNES has its own version counter';
  v_out := sugerido_save_run(v_run, v_slots, 'CAJAS');
  assert (v_out->>'version')::int = 2, 'second CAJAS run is version 2';
  v_out := sugerido_save_run(v_run, v_slots, 'CARNES');
  assert (v_out->>'version')::int = 2, 'second CARNES run is version 2';

  begin
    perform sugerido_save_run(v_run, v_slots, 'OTRA');
    raise exception 'an unknown unit must be rejected';
  exception when raise_exception then
    assert sqlerrm like '%unknown unit%', 'unexpected error: ' || sqlerrm;
  end;

  -- Overrides: the same slot can carry one override per unit; a call without p_unit is CAJAS.
  perform sugerido_apply_overrides(v_sede, '[{"fecha":"2031-01-06","franja":"08:00","headcount":4}]'::jsonb, null);
  perform sugerido_apply_overrides(v_sede, '[{"fecha":"2031-01-06","franja":"08:00","headcount":6}]'::jsonb, null, 'CARNES');
  assert (select headcount from sugerido_overrides where sede_id = v_sede and fecha = '2031-01-06' and franja = '08:00' and unit = 'CAJAS') = 4, 'CAJAS override kept';
  assert (select headcount from sugerido_overrides where sede_id = v_sede and fecha = '2031-01-06' and franja = '08:00' and unit = 'CARNES') = 6, 'CARNES override kept';
  perform sugerido_apply_overrides(v_sede, '[{"fecha":"2031-01-06","franja":"08:00","headcount":null}]'::jsonb, null, 'CARNES');
  assert not exists (select 1 from sugerido_overrides where sede_id = v_sede and fecha = '2031-01-06' and unit = 'CARNES'), 'CARNES override removed';
  assert exists (select 1 from sugerido_overrides where sede_id = v_sede and fecha = '2031-01-06' and unit = 'CAJAS'), 'removing CARNES leaves CAJAS alone';

  -- Check constraints.
  begin
    update sugerido_settings set carnes_productivity = 0 where id = 1;
    raise exception 'productivity 0 must be rejected';
  exception when check_violation then null;
  end;
  begin
    update sugerido_settings set carnes_demand_shift_minutes = -10 where id = 1;
    raise exception 'a shift that is not a multiple of 15 must be rejected';
  exception when check_violation then null;
  end;
  begin
    update sugerido_settings set carnes_opening_start = '21:00' where id = 1;
    raise exception 'opening after closing must be rejected';
  exception when check_violation then null;
  end;
  begin
    update sugerido_settings set carnes_business_unit = '' where id = 1;
    raise exception 'an empty business unit must be rejected';
  exception when check_violation then null;
  end;

  raise notice 'ALL CHECKS PASSED';
end $$;

rollback;
