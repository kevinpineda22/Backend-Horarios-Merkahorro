-- Rollback of 021_overtime_request_suggestion.sql. Redeploy the backend that predates 021 first (the new one writes the column).
-- Copies the stored suggestions into overtime_requests_backup_021 first. If that backup already exists the script STOPS without
-- changing anything: rename or drop the old backup by hand, then run it again.

do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'overtime_requests' and column_name = 'suggestion_snapshot') then
    if exists (select 1 from information_schema.tables where table_schema = 'public' and table_name = 'overtime_requests_backup_021') then
      raise exception 'overtime_requests_backup_021 already exists: rename it (alter table overtime_requests_backup_021 rename to ...) or drop it, then run this rollback again';
    end if;
    execute 'create table overtime_requests_backup_021 as select id, suggestion_snapshot from overtime_requests where suggestion_snapshot is not null';
    execute 'alter table overtime_requests_backup_021 enable row level security'; -- no policies: service role only
    execute 'revoke all on table overtime_requests_backup_021 from anon, authenticated';
    execute 'alter table overtime_requests drop column suggestion_snapshot';
  end if;
end $$;
