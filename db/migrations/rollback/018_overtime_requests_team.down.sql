-- Rollback of 018_overtime_requests_team.sql. Redeploy the backend that predates 018 first (the new one selects team_key).
-- Copies the table into overtime_requests_backup_018 first. If that backup already exists the script STOPS without changing
-- anything: rename or drop the old backup by hand, then run it again.
-- Requests of any team other than 'CAJEROS' (the meat team) are DELETED: the previous model has no team and would count
-- their hours as cashier hours. They survive in the backup.

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'overtime_requests' and column_name = 'team_key') then
    if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'overtime_requests_backup_018') then
      raise exception 'overtime_requests_backup_018 already exists: rename it (alter table overtime_requests_backup_018 rename to ...) or drop it, then run this rollback again';
    end if;
    execute 'create table overtime_requests_backup_018 as select * from overtime_requests';
    execute 'alter table overtime_requests_backup_018 enable row level security'; -- no policies: service role only
    execute 'revoke all on table overtime_requests_backup_018 from anon, authenticated';
    execute 'delete from overtime_requests where team_key <> ''CAJEROS''';
    execute 'drop index if exists overtime_requests_pending_team_idx';
    execute 'drop index if exists overtime_requests_team_week_idx';
    execute 'alter table overtime_requests drop column team_key';
    execute 'create unique index if not exists overtime_requests_pending_idx on overtime_requests (sede_id, week_start) where status = ''PENDIENTE''';
  end if;
end $$;
