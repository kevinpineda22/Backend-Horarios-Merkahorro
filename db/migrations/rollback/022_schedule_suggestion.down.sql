-- Rollback of 022_schedule_suggestion.sql. Redeploy the backend that predates 022 first (the new one writes the columns).
-- Copies the stored suggestions into sede_week_schedules_backup_022 first. If that backup already exists the script STOPS without
-- changing anything: rename or drop the old backup by hand, then run it again.

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sede_week_schedules' and column_name in ('suggestion_snapshot', 'suggestion_saved_at')) then
    if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'sede_week_schedules_backup_022') then
      raise exception 'sede_week_schedules_backup_022 already exists: rename it (alter table sede_week_schedules_backup_022 rename to ...) or drop it, then run this rollback again';
    end if;
    if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sede_week_schedules' and column_name = 'suggestion_snapshot') then
      execute 'create table sede_week_schedules_backup_022 as select id, suggestion_snapshot, suggestion_saved_at from sede_week_schedules where suggestion_snapshot is not null';
      execute 'alter table sede_week_schedules_backup_022 enable row level security'; -- no policies: service role only
      execute 'revoke all on table sede_week_schedules_backup_022 from anon, authenticated';
    end if;
    execute 'alter table sede_week_schedules drop column if exists suggestion_snapshot';
    execute 'alter table sede_week_schedules drop column if exists suggestion_saved_at';
  end if;
end $$;
