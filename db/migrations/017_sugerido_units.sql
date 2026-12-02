-- 017_sugerido_units.sql: a second demand UNIT for the suggestion (CARNES, the butcher counter) next to the original one
-- (CAJAS, the cashiers). Slice 2 of docs/design-sugerido-carnes.md.
-- Apply manually in the Supabase SQL editor, then run db/verification/017_sugerido_units_verify.sql.
-- Idempotent. Only the backend (service role) touches these objects: RLS stays on, no policies.
--
--   * sugerido_runs / sugerido_overrides get `unit text not null default 'CAJAS' check (unit in ('CAJAS','CARNES'))`.
--     Every existing row becomes CAJAS, so nothing changes for the cashier suggestion.
--   * sugerido_runs: unique (sede_id, week_start, version) becomes (sede_id, week_start, unit, version): each unit has its
--     own version counter per sede and week.
--   * sugerido_overrides: primary key (sede_id, fecha, franja) becomes (sede_id, unit, fecha, franja).
--   * sugerido_save_run and sugerido_apply_overrides take `p_unit text default 'CAJAS'` (a new LAST parameter): a caller that
--     does not send it keeps working as CAJAS. The old signatures are dropped first, otherwise a call without p_unit would be
--     ambiguous between the two overloads.
--   * sugerido_settings gets the meat counter settings (carnes_*), with defaults:
--       carnes_business_unit        '003'    SIESA business unit of meat
--       carnes_productivity         4.5      invoices per butcher-hour. An ESTIMATE: Copacabana 9-22 Nov 2026 had 3,151 meat
--                                            invoices for 835 butcher-hours (~3.8/h); to be confirmed with the meat manager
--       carnes_min_staff            2        butchers while the counter is open
--       carnes_opening_crew         2        people from carnes_opening_start until the first trading slot
--       carnes_opening_start        06:00
--       carnes_closing_end          20:30    the store closes at 20:00; the closing crew stays to clean and finish serving
--       carnes_demand_shift_minutes -15      the invoice is the checkout time: the counter served the customer a bit earlier
--
-- DEPLOY: apply this BEFORE deploying the backend that sends `unit` (the new backend filters runs and overrides by unit, so
-- it fails without the column). The OLD backend keeps working after 017 as long as nobody computes a CARNES run: it does not
-- filter by unit and would see CARNES rows as cashier rows.
-- ROLLBACK: db/migrations/rollback/017_sugerido_units.down.sql (snapshots the CARNES rows first, then removes them).

-- ---------------------------------------------------------------------------
-- Unit column on runs and overrides.
-- ---------------------------------------------------------------------------
alter table sugerido_runs add column if not exists unit text not null default 'CAJAS';
alter table sugerido_runs drop constraint if exists sugerido_runs_unit_chk;
alter table sugerido_runs add constraint sugerido_runs_unit_chk check (unit in ('CAJAS', 'CARNES'));

alter table sugerido_overrides add column if not exists unit text not null default 'CAJAS';
alter table sugerido_overrides drop constraint if exists sugerido_overrides_unit_chk;
alter table sugerido_overrides add constraint sugerido_overrides_unit_chk check (unit in ('CAJAS', 'CARNES'));

-- runs: drop whichever unique constraint covers exactly (sede_id, week_start, version) (its generated name is not guaranteed).
do $$
declare
  v_name text;
begin
  for v_name in
    select c.conname
      from pg_constraint c
     where c.conrelid = 'public.sugerido_runs'::regclass
       and c.contype = 'u'
       and (select array_agg(a.attname::text order by a.attname)
              from pg_attribute a
             where a.attrelid = c.conrelid and a.attnum = any (c.conkey)) = array['sede_id', 'version', 'week_start']
  loop
    execute format('alter table public.sugerido_runs drop constraint %I', v_name);
  end loop;
end $$;
alter table sugerido_runs drop constraint if exists sugerido_runs_sede_week_unit_version_key;
alter table sugerido_runs add constraint sugerido_runs_sede_week_unit_version_key unique (sede_id, week_start, unit, version);

-- overrides: the key includes the unit.
alter table sugerido_overrides drop constraint if exists sugerido_overrides_pkey;
alter table sugerido_overrides add constraint sugerido_overrides_pkey primary key (sede_id, unit, fecha, franja);

-- ---------------------------------------------------------------------------
-- sugerido_save_run: now per unit. p_unit defaults to 'CAJAS'. One transaction, version = max + 1 of THAT unit under an
-- advisory lock, so concurrent runs for the same sede/week/unit cannot collide.
-- ---------------------------------------------------------------------------
drop function if exists sugerido_save_run(jsonb, jsonb);

create or replace function sugerido_save_run(p_run jsonb, p_slots jsonb, p_unit text default 'CAJAS')
returns jsonb
language plpgsql
security invoker
as $$
declare
  v_id uuid;
  v_ver int;
  v_unit text := coalesce(nullif(p_unit, ''), 'CAJAS');
begin
  if v_unit not in ('CAJAS', 'CARNES') then
    raise exception 'sugerido_save_run: unknown unit %', v_unit;
  end if;
  if p_slots is null or jsonb_typeof(p_slots) <> 'array' or jsonb_array_length(p_slots) = 0 then
    raise exception 'sugerido_save_run: p_slots must be a non-empty array';
  end if;

  perform pg_advisory_xact_lock(hashtext((p_run->>'sede_id') || (p_run->>'week_start') || v_unit));

  select coalesce(max(version), 0) + 1 into v_ver
    from sugerido_runs
   where sede_id = p_run->>'sede_id'
     and week_start = (p_run->>'week_start')::date
     and unit = v_unit;

  insert into sugerido_runs
    (sede_id, week_start, unit, version, method, settings, inputs, flags, warnings, data_as_of, created_by)
  values (
    p_run->>'sede_id',
    (p_run->>'week_start')::date,
    v_unit,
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

-- ---------------------------------------------------------------------------
-- sugerido_apply_overrides: now per unit. p_unit defaults to 'CAJAS'. headcount null = delete override.
-- ---------------------------------------------------------------------------
drop function if exists sugerido_apply_overrides(text, jsonb, uuid);

create or replace function sugerido_apply_overrides(p_sede text, p_items jsonb, p_user uuid, p_unit text default 'CAJAS')
returns jsonb
language plpgsql
security invoker
as $$
declare
  v_deleted int;
  v_upserted int;
  v_unit text := coalesce(nullif(p_unit, ''), 'CAJAS');
begin
  if v_unit not in ('CAJAS', 'CARNES') then
    raise exception 'sugerido_apply_overrides: unknown unit %', v_unit;
  end if;

  with items as (
    select * from jsonb_to_recordset(p_items) as i(
      fecha date, franja time, headcount int, suggested_at_edit int, reason text
    )
  ), del as (
    delete from sugerido_overrides o
     using items i
     where o.sede_id = p_sede and o.unit = v_unit and o.fecha = i.fecha and o.franja = i.franja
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
      (sede_id, unit, fecha, franja, headcount, suggested_at_edit, reason, updated_by, updated_at)
    select p_sede, v_unit, i.fecha, i.franja, i.headcount, i.suggested_at_edit, i.reason, p_user, now()
      from items i
     where i.headcount is not null
    on conflict (sede_id, unit, fecha, franja) do update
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

revoke all on function sugerido_save_run(jsonb, jsonb, text) from public;
revoke all on function sugerido_apply_overrides(text, jsonb, uuid, text) from public;
revoke all on function sugerido_save_run(jsonb, jsonb, text) from anon, authenticated;
revoke all on function sugerido_apply_overrides(text, jsonb, uuid, text) from anon, authenticated;
grant execute on function sugerido_save_run(jsonb, jsonb, text) to service_role;
grant execute on function sugerido_apply_overrides(text, jsonb, uuid, text) to service_role;

-- ---------------------------------------------------------------------------
-- Meat counter settings (global row id = 1, same table as the cashier settings).
-- ---------------------------------------------------------------------------
alter table sugerido_settings
  add column if not exists carnes_business_unit text not null default '003',
  add column if not exists carnes_productivity numeric not null default 4.5,
  add column if not exists carnes_min_staff int not null default 2,
  add column if not exists carnes_opening_crew int not null default 2,
  add column if not exists carnes_opening_start time not null default '06:00',
  add column if not exists carnes_closing_end time not null default '20:30',
  add column if not exists carnes_demand_shift_minutes int not null default -15;

alter table sugerido_settings drop constraint if exists sugerido_settings_carnes_chk;
alter table sugerido_settings add constraint sugerido_settings_carnes_chk check (
  carnes_business_unit ~ '^[0-9A-Za-z]{1,10}$'
  and carnes_productivity between 0.5 and 100
  and carnes_min_staff between 0 and 50
  and carnes_opening_crew between 0 and 50
  and carnes_opening_start < carnes_closing_end
  and carnes_demand_shift_minutes between -60 and 60
  and carnes_demand_shift_minutes % 15 = 0
);

-- RLS stays on and anon/authenticated stay closed (no policies are created).
alter table sugerido_runs enable row level security;
alter table sugerido_overrides enable row level security;
alter table sugerido_settings enable row level security;
