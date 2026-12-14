-- 022_schedule_suggestion_verify.sql: manual verification. Run in the Supabase SQL editor AFTER 022. NEVER in tests.
-- One transaction that ends with ROLLBACK (it only inserts a far-future week). A final "ALL CHECKS PASSED" notice means every check held.

begin;

do $$
declare
  v_actor uuid := '00000000-0000-4000-8000-000000000001';
  v_sede text;
  v_id uuid;
  v_version int;
  v_updated timestamptz;
begin
  assert exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sede_week_schedules' and column_name = 'suggestion_snapshot' and data_type = 'jsonb' and is_nullable = 'YES'), 'suggestion_snapshot must exist as nullable jsonb';
  assert exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sede_week_schedules' and column_name = 'suggestion_saved_at' and data_type = 'timestamp with time zone' and is_nullable = 'YES'), 'suggestion_saved_at must exist as nullable timestamptz';

  select sede_id into v_sede from sugerido_sedes limit 1;
  assert v_sede is not null, 'needs at least one sede in sugerido_sedes';

  -- Saving a week through the RPC leaves the suggestion null (what the old clients send).
  perform shifts_save_week(v_sede, '2031-01-06', 'CAJEROS', 0, array['100'], '[]'::jsonb, v_actor);
  select id, version, updated_at into v_id, v_version, v_updated from sede_week_schedules where sede_id = v_sede and week_start = '2031-01-06' and team_key = 'CAJEROS';
  assert (select suggestion_snapshot from sede_week_schedules where id = v_id) is null, 'no suggestion = null';

  -- Storing the suggestion is a plain update: it keeps the version and updated_at (no optimistic-concurrency impact).
  update sede_week_schedules set suggestion_snapshot = '{"suggested":{"cedulas":["100"],"shifts":[]}}'::jsonb, suggestion_saved_at = now() where id = v_id;
  assert (select suggestion_snapshot #>> '{suggested,cedulas,0}' from sede_week_schedules where id = v_id) = '100', 'the suggestion is stored as sent';
  assert (select version from sede_week_schedules where id = v_id) = v_version, 'version must not change';
  assert (select updated_at from sede_week_schedules where id = v_id) = v_updated, 'updated_at must not change';

  -- A later save through the RPC keeps the stored suggestion.
  perform shifts_save_week(v_sede, '2031-01-06', 'CAJEROS', v_version, array['100'], '[]'::jsonb, v_actor);
  assert (select suggestion_snapshot is not null from sede_week_schedules where id = v_id), 'saving the week must keep the suggestion';

  raise notice 'ALL CHECKS PASSED';
end $$;

rollback;
