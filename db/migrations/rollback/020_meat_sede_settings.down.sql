-- Rollback of 020_meat_sede_settings.sql. The backend degrades to the global meat settings without the table, so it can be
-- rolled back before or after this script.
-- Copies the per-sede table into sugerido_meat_sede_settings_backup_020, then drops it and the global margin column
-- (its value is lost). If the backup table already exists the script STOPS without changing anything (a re-run must never
-- overwrite or silently skip the first snapshot): rename or drop the old backup by hand first.

do $$
begin
  if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'sugerido_meat_sede_settings') then
    if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'sugerido_meat_sede_settings_backup_020') then
      raise exception 'sugerido_meat_sede_settings_backup_020 already exists: rename it (alter table ... rename to ...) or drop it, then run this rollback again';
    end if;
    execute 'create table sugerido_meat_sede_settings_backup_020 as select * from sugerido_meat_sede_settings';
    execute 'alter table sugerido_meat_sede_settings_backup_020 enable row level security'; -- no policies: service role only
    execute 'revoke all on table sugerido_meat_sede_settings_backup_020 from anon, authenticated';
    execute 'drop table sugerido_meat_sede_settings';
  end if;
end $$;

alter table sugerido_settings drop constraint if exists sugerido_settings_carnes_margin_chk;
alter table sugerido_settings drop column if exists carnes_closing_margin_minutes;
