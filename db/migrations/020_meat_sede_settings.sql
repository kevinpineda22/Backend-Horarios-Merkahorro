-- 020_meat_sede_settings.sql: the meat counter suggestion (unit CARNES) gets PER-SEDE settings.
-- Rules of the meat manager (2026-12-14). Until now one global set of carnes_* values sized every sede.
-- Apply manually in the Supabase SQL editor, then run db/verification/020_meat_sede_settings_verify.sql. Idempotent.
-- Only the backend (service role) touches these objects: RLS stays on, no policies (same as sugerido_settings).
--
--   * sugerido_meat_sede_settings: one row per sede with
--       min_staff        counter minimum while the store is open
--       opening_crew     people from opening_start until the store opens (every day, Sundays and holidays included)
--       opening_start    when that crew starts; the crew only exists if opening_start is before the day's opening
--       weekday_close    optional store closing time Monday-Saturday (null = the global carnes_closing_end)
--       sunday_open/close, holiday_open/close   store hours of Sundays and holidays (a holiday on a Sunday uses the holiday hours);
--                        both null = no special hours (the day is sized like a weekday)
--       extra_cargos     cargos of the employee directory that ALSO count as butchers in this sede (normalized by the backend)
--   * sugerido_settings.carnes_closing_margin_minutes (global, default 30): staff stays this long after the store closes, so the
--     last staffed moment of a day with a store close time is close + margin. The global carnes_closing_end already includes it.
--   * The 7 sedes of the meat manager are SEEDED below (only those present in sugerido_sedes; a missing one is reported and skipped).
--     Re-running never overwrites a row that already exists.
--
-- DEPLOY: either order works. Without this migration the backend logs a warning and sizes every sede with the global carnes_*
-- values (no Sunday/holiday hours, no extra cargos); PUT /settings with `carnes.sedes` answers 503 until the table exists.
-- ROLLBACK: db/migrations/rollback/020_meat_sede_settings.down.sql (keeps a backup of the table first).

alter table sugerido_settings add column if not exists carnes_closing_margin_minutes int not null default 30;
alter table sugerido_settings drop constraint if exists sugerido_settings_carnes_margin_chk;
alter table sugerido_settings add constraint sugerido_settings_carnes_margin_chk check (carnes_closing_margin_minutes between 0 and 120);

create table if not exists sugerido_meat_sede_settings (
  sede_id text primary key references sugerido_sedes (sede_id),
  min_staff int not null check (min_staff between 0 and 50),
  opening_crew int not null check (opening_crew between 0 and 50),
  opening_start time not null,
  weekday_close time,
  sunday_open time,
  sunday_close time,
  holiday_open time,
  holiday_close time,
  extra_cargos text[] not null default '{}',
  updated_by uuid,
  updated_at timestamptz not null default now(),
  constraint sugerido_meat_sede_weekday_chk check (weekday_close is null or opening_start < weekday_close),
  constraint sugerido_meat_sede_sunday_chk check (
    (sunday_open is null and sunday_close is null) or (sunday_open is not null and sunday_close is not null and sunday_open < sunday_close)
  ),
  constraint sugerido_meat_sede_holiday_chk check (
    (holiday_open is null and holiday_close is null) or (holiday_open is not null and holiday_close is not null and holiday_open < holiday_close)
  )
);

alter table sugerido_meat_sede_settings enable row level security;
revoke all on table sugerido_meat_sede_settings from anon, authenticated;

-- Seed (one DO block: the SQL editor does not keep temp tables between statements).
do $$
declare
  r record;
begin
  for r in
    select * from (values
      ('copacabana',       4, 2, '06:00'::time, '07:00'::time, '17:00'::time, '08:00'::time, '16:00'::time, '{}'::text[]), -- oven cargo pending: no such cargo in the employee directory yet
      ('girardota-parque', 2, 2, '06:00'::time, '07:00'::time, '16:00'::time, '07:00'::time, '16:00'::time, array[]::text[]),
      ('girardota-llano',  1, 0, '06:00'::time, '07:00'::time, '16:00'::time, '07:00'::time, '16:00'::time, array[]::text[]),
      ('villahermosa',     2, 1, '07:00'::time, '08:00'::time, '16:00'::time, '08:00'::time, '16:00'::time, array[]::text[]),
      ('barbosa',          2, 1, '06:00'::time, '07:00'::time, '16:00'::time, '07:00'::time, '16:00'::time, array[]::text[]),
      ('san-juan',         1, 0, '06:00'::time, '07:30'::time, '15:00'::time, '07:30'::time, '15:00'::time, array[]::text[]),
      ('las-vegas',        1, 0, '06:00'::time, '07:30'::time, '15:00'::time, '07:30'::time, '15:00'::time, array[]::text[])
    ) as v(sede_id, min_staff, opening_crew, opening_start, sunday_open, sunday_close, holiday_open, holiday_close, extra_cargos)
  loop
    if exists (select 1 from sugerido_sedes s where s.sede_id = r.sede_id) then
      insert into sugerido_meat_sede_settings
        (sede_id, min_staff, opening_crew, opening_start, sunday_open, sunday_close, holiday_open, holiday_close, extra_cargos)
      values
        (r.sede_id, r.min_staff, r.opening_crew, r.opening_start, r.sunday_open, r.sunday_close, r.holiday_open, r.holiday_close, r.extra_cargos)
      on conflict (sede_id) do nothing;
    else
      raise notice 'sede % is not in sugerido_sedes: its meat settings were NOT seeded', r.sede_id;
    end if;
  end loop;
end $$;
