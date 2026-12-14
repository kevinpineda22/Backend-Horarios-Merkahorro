-- 021_overtime_request_suggestion_verify.sql: manual verification. Run in the Supabase SQL editor AFTER 021. NEVER in tests.
-- One transaction that ends with ROLLBACK (it only inserts a far-future week). A final "ALL CHECKS PASSED" notice means every check held.

begin;

do $$
declare
  v_actor uuid := '00000000-0000-4000-8000-000000000001';
begin
  assert exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'overtime_requests' and column_name = 'suggestion_snapshot' and data_type = 'jsonb' and is_nullable = 'YES'), 'suggestion_snapshot must exist as nullable jsonb';

  -- A request without a suggestion still inserts (what the old clients send).
  insert into overtime_requests (sede_id, week_start, hours, motivo, requested_by) values ('verify-sede', '2031-01-06', 4, 'Sin sugerencia', v_actor);
  assert (select suggestion_snapshot from overtime_requests where sede_id = 'verify-sede') is null, 'no snapshot = null';

  -- A request with a suggestion keeps it as sent.
  insert into overtime_requests (sede_id, week_start, team_key, hours, motivo, requested_by, suggestion_snapshot)
  values ('verify-sede', '2031-01-06', 'CARGO:AUXILIAR DE CÁRNICOS', 2, 'Con sugerencia', v_actor, '{"suggested":{"cedulas":["100"],"shifts":[]}}'::jsonb);
  assert (select suggestion_snapshot #>> '{suggested,cedulas,0}' from overtime_requests where sede_id = 'verify-sede' and team_key <> 'CAJEROS') = '100', 'the snapshot is stored as sent';

  raise notice 'ALL CHECKS PASSED';
end $$;

rollback;
