-- Rollback of 017_sugerido_units.sql. Deploy the backend that predates 017 first (the new one filters by unit and reads the
-- meat settings columns).
-- Copies every CARNES row (runs, their slots, overrides) into *_backup_017 tables and removes them, then restores the
-- original keys and the original two-parameter functions, and drops the meat settings columns (their values are lost).
-- If a backup table already exists the script STOPS without changing anything (a re-run must never overwrite or silently
-- skip the first snapshot): rename or drop the old backup by hand first.

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sugerido_runs' and column_name = 'unit') then
    if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name in ('sugerido_runs_backup_017', 'sugerido_slots_backup_017', 'sugerido_overrides_backup_017')) then
      raise exception 'a *_backup_017 table already exists: rename it (alter table ... rename to ...) or drop it, then run this rollback again';
    end if;

    execute 'create table sugerido_runs_backup_017 as select * from sugerido_runs where unit = ''CARNES''';
    execute 'create table sugerido_slots_backup_017 as select s.* from sugerido_slots s join sugerido_runs r on r.id = s.run_id where r.unit = ''CARNES''';
    execute 'create table sugerido_overrides_backup_017 as select * from sugerido_overrides where unit = ''CARNES''';
    execute 'alter table sugerido_runs_backup_017 enable row level security'; -- no policies: service role only
    execute 'alter table sugerido_slots_backup_017 enable row level security';
    execute 'alter table sugerido_overrides_backup_017 enable row level security';
    execute 'revoke all on table sugerido_runs_backup_017, sugerido_slots_backup_017, sugerido_overrides_backup_017 from anon, authenticated';

    -- sugerido_slots rows go with their run (on delete cascade).
    execute 'delete from sugerido_runs where unit = ''CARNES''';
    execute 'delete from sugerido_overrides where unit = ''CARNES''';
  end if;
end $$;

-- Functions first (they reference the unit column).
drop function if exists sugerido_save_run(jsonb, jsonb, text);
drop function if exists sugerido_apply_overrides(text, jsonb, uuid, text);

-- Keys: dropping the column also drops the constraints that include it; the originals are restored below.
alter table sugerido_runs drop constraint if exists sugerido_runs_sede_week_unit_version_key;
alter table sugerido_runs drop constraint if exists sugerido_runs_unit_chk;
alter table sugerido_runs drop column if exists unit;
alter table sugerido_runs drop constraint if exists sugerido_runs_sede_id_week_start_version_key;
alter table sugerido_runs add constraint sugerido_runs_sede_id_week_start_version_key unique (sede_id, week_start, version);

alter table sugerido_overrides drop constraint if exists sugerido_overrides_pkey;
alter table sugerido_overrides drop constraint if exists sugerido_overrides_unit_chk;
alter table sugerido_overrides drop column if exists unit;
alter table sugerido_overrides add constraint sugerido_overrides_pkey primary key (sede_id, fecha, franja);

-- Meat settings.
alter table sugerido_settings drop constraint if exists sugerido_settings_carnes_chk;
alter table sugerido_settings
  drop column if exists carnes_business_unit,
  drop column if exists carnes_productivity,
  drop column if exists carnes_min_staff,
  drop column if exists carnes_opening_crew,
  drop column if exists carnes_opening_start,
  drop column if exists carnes_closing_end,
  drop column if exists carnes_demand_shift_minutes;

-- Original functions (verbatim from 001_sugerido.sql).
create or replace function sugerido_save_run(p_run jsonb, p_slots jsonb)
returns jsonb
language plpgsql
security invoker
as $$
declare
  v_id uuid;
  v_ver int;
begin
  if p_slots is null or jsonb_typeof(p_slots) <> 'array' or jsonb_array_length(p_slots) = 0 then
    raise exception 'sugerido_save_run: p_slots must be a non-empty array';
  end if;

  perform pg_advisory_xact_lock(hashtext((p_run->>'sede_id') || (p_run->>'week_start')));

  select coalesce(max(version), 0) + 1 into v_ver
    from sugerido_runs
   where sede_id = p_run->>'sede_id'
     and week_start = (p_run->>'week_start')::date;

  insert into sugerido_runs
    (sede_id, week_start, version, method, settings, inputs, flags, warnings, data_as_of, created_by)
  values (
    p_run->>'sede_id',
    (p_run->>'week_start')::date,
    v_ver,
    p_run->>'method',
    p_run->'settings',
    coalesce(p_run->'inputs', '{}'::jsonb),
    coalesce(p_run->'flags', '{}'::jsonb),
    coalesce(p_run->'warnings', '[]'::jsonb),
    nullif(p_run->>'data_as_of', '')::date,
    nullif(p_run->>'created_by', '')::uuid
  )
  returning id into v_id;

  insert into sugerido_slots
    (run_id, fecha, franja, forecast_docs, forecast_venta, required, available, suggested, shortfall, status)
  select v_id, s.fecha, s.franja, s.forecast_docs, s.forecast_venta,
         s.required, s.available, s.suggested, s.shortfall, s.status
    from jsonb_to_recordset(p_slots) as s(
      fecha date, franja time, forecast_docs numeric, forecast_venta numeric,
      required int, available int, suggested int, shortfall int, status text
    );

  return jsonb_build_object('id', v_id, 'version', v_ver);
end
$$;

create or replace function sugerido_apply_overrides(p_sede text, p_items jsonb, p_user uuid)
returns jsonb
language plpgsql
security invoker
as $$
declare
  v_deleted int;
  v_upserted int;
begin
  with items as (
    select * from jsonb_to_recordset(p_items) as i(
      fecha date, franja time, headcount int, suggested_at_edit int, reason text
    )
  ), del as (
    delete from sugerido_overrides o
     using items i
     where o.sede_id = p_sede and o.fecha = i.fecha and o.franja = i.franja
       and i.headcount is null
    returning 1
  )
  select count(*) into v_deleted from del;

  with items as (
    select * from jsonb_to_recordset(p_items) as i(
      fecha date, franja time, headcount int, suggested_at_edit int, reason text
    )
  ), up as (
    insert into sugerido_overrides
      (sede_id, fecha, franja, headcount, suggested_at_edit, reason, updated_by, updated_at)
    select p_sede, i.fecha, i.franja, i.headcount, i.suggested_at_edit, i.reason, p_user, now()
      from items i
     where i.headcount is not null
    on conflict (sede_id, fecha, franja) do update
      set headcount = excluded.headcount,
          suggested_at_edit = excluded.suggested_at_edit,
          reason = excluded.reason,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
    returning 1
  )
  select count(*) into v_upserted from up;

  return jsonb_build_object('upserted', v_upserted, 'deleted', v_deleted);
end
$$;

revoke all on function sugerido_save_run(jsonb, jsonb) from public;
revoke all on function sugerido_apply_overrides(text, jsonb, uuid) from public;
revoke all on function sugerido_save_run(jsonb, jsonb) from anon, authenticated;
revoke all on function sugerido_apply_overrides(text, jsonb, uuid) from anon, authenticated;
grant execute on function sugerido_save_run(jsonb, jsonb) to service_role;
grant execute on function sugerido_apply_overrides(text, jsonb, uuid) to service_role;
