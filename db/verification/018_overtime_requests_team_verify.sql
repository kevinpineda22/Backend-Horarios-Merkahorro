-- 018_overtime_requests_team_verify.sql: manual verification. Run in the Supabase SQL editor AFTER 018. NEVER in tests.
-- One transaction that ends with ROLLBACK (it only inserts far-future weeks); expected failures are caught in nested
-- BEGIN/EXCEPTION blocks. A final "ALL CHECKS PASSED" notice means every check held.

begin;

do $$
declare
  v_actor uuid := '00000000-0000-4000-8000-000000000001';
  v_meat text := 'CARGO:AUXILIAR DE CÁRNICOS';
begin
  assert exists (select 1 from information_schema.columns where table_name = 'overtime_requests' and column_name = 'team_key' and is_nullable = 'NO'), 'team_key must exist and be NOT NULL';
  assert not exists (select 1 from pg_indexes where indexname = 'overtime_requests_pending_idx'), 'the old per-sede-week unique index must be gone';
  assert exists (select 1 from pg_indexes where indexname = 'overtime_requests_pending_team_idx'), 'the per-team unique index must exist';
  assert not exists (select 1 from overtime_requests where team_key is null or team_key = ''), 'every row carries a team';

  -- No team given = the cashiers (what the old backend inserts).
  insert into overtime_requests (sede_id, week_start, hours, motivo, requested_by) values ('verify-sede', '2031-01-06', 4, 'Cajas', v_actor);
  assert (select team_key from overtime_requests where sede_id = 'verify-sede') = 'CAJEROS', 'default team is CAJEROS';

  -- The meat team can have its own pending request in the same sede-week.
  insert into overtime_requests (sede_id, week_start, team_key, hours, motivo, requested_by) values ('verify-sede', '2031-01-06', v_meat, 2, 'Carnes', v_actor);

  -- A second pending request of the SAME team is rejected.
  begin
    insert into overtime_requests (sede_id, week_start, team_key, hours, motivo, requested_by) values ('verify-sede', '2031-01-06', v_meat, 1, 'Otra', v_actor);
    raise exception 'a second pending request of the same team must be rejected';
  exception when unique_violation then null;
  end;
  begin
    insert into overtime_requests (sede_id, week_start, hours, motivo, requested_by) values ('verify-sede', '2031-01-06', 1, 'Otra', v_actor);
    raise exception 'a second pending cashier request must be rejected';
  exception when unique_violation then null;
  end;

  raise notice 'ALL CHECKS PASSED';
end $$;

rollback;
