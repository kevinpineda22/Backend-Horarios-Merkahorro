-- 020_meat_sede_settings_verify.sql: manual verification. Run in the Supabase SQL editor AFTER 020. NEVER in tests.
-- One transaction that ends with ROLLBACK; expected failures are caught in nested BEGIN/EXCEPTION blocks.
-- A final "ALL CHECKS PASSED" notice means every check held. Read-only for your data (the checks that write are rolled back).

begin;

do $$
declare
  v_sede text;
begin
  -- Structure.
  assert exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'sugerido_meat_sede_settings'), 'the table exists';
  assert (select carnes_closing_margin_minutes from sugerido_settings where id = 1) between 0 and 120, 'the global margin exists';
  assert (select relrowsecurity from pg_class where oid = 'public.sugerido_meat_sede_settings'::regclass), 'RLS is on';
  assert not has_table_privilege('anon', 'public.sugerido_meat_sede_settings', 'select'), 'anon cannot read the table';
  assert not has_table_privilege('authenticated', 'public.sugerido_meat_sede_settings', 'select'), 'authenticated cannot read the table';
  assert not exists (select 1 from pg_policies where tablename = 'sugerido_meat_sede_settings'), 'no policies';

  -- Seed: the sedes that exist in sugerido_sedes got their row (the notices of the migration name the ones that did not).
  assert not exists (select 1 from sugerido_meat_sede_settings m where not exists (select 1 from sugerido_sedes s where s.sede_id = m.sede_id)), 'every row has its sede';
  if exists (select 1 from sugerido_sedes where sede_id = 'copacabana') then
    assert (select min_staff from sugerido_meat_sede_settings where sede_id = 'copacabana') is not null, 'copacabana seeded';
  end if;

  -- Checks (run on the first sede that has a row; skipped when the table is empty).
  select sede_id into v_sede from sugerido_meat_sede_settings order by sede_id limit 1;
  if v_sede is not null then
    begin
      update sugerido_meat_sede_settings set min_staff = 51 where sede_id = v_sede;
      raise exception 'min_staff 51 must be rejected';
    exception when check_violation then null;
    end;
    begin
      update sugerido_meat_sede_settings set opening_crew = -1 where sede_id = v_sede;
      raise exception 'a negative opening crew must be rejected';
    exception when check_violation then null;
    end;
    begin
      update sugerido_meat_sede_settings set sunday_open = '17:00', sunday_close = '07:00' where sede_id = v_sede;
      raise exception 'sunday open after close must be rejected';
    exception when check_violation then null;
    end;
    begin
      update sugerido_meat_sede_settings set holiday_open = '08:00', holiday_close = null where sede_id = v_sede;
      raise exception 'holiday hours with only one end must be rejected';
    exception when check_violation then null;
    end;
    begin
      update sugerido_meat_sede_settings set weekday_close = '05:00' where sede_id = v_sede;
      raise exception 'a weekday close before the opening start must be rejected';
    exception when check_violation then null;
    end;
  end if;

  begin
    update sugerido_settings set carnes_closing_margin_minutes = 121 where id = 1;
    raise exception 'a margin of 121 minutes must be rejected';
  exception when check_violation then null;
  end;
  begin
    insert into sugerido_meat_sede_settings (sede_id, min_staff, opening_crew, opening_start) values ('__no_such_sede__', 1, 0, '06:00');
    raise exception 'a sede that is not in sugerido_sedes must be rejected';
  exception when foreign_key_violation then null;
  end;

  raise notice 'ALL CHECKS PASSED';
end $$;

rollback;
