-- 024_meat_inclusions_verify.sql: manual verification. Run in the Supabase SQL editor AFTER 024. NEVER in tests.
-- One transaction that ends with ROLLBACK (it only touches far-fetched cedulas); expected failures are caught in nested
-- BEGIN/EXCEPTION blocks. A final "ALL CHECKS PASSED" notice means every check held.

begin;

do $$
declare
  v_actor uuid := '00000000-0000-4000-8000-000000000001';
begin
  insert into cashier_exclusions (cedula, sede_id, motivo, created_by, kind) values ('99999991', 'copacabana', 'Carnicero', v_actor, 'include_meat');

  -- The three kinds are accepted, nothing else.
  insert into cashier_exclusions (cedula, created_by, kind) values ('99999992', v_actor, 'include');
  insert into cashier_exclusions (cedula, created_by, kind) values ('99999993', v_actor, 'exclude');
  begin
    insert into cashier_exclusions (cedula, created_by, kind) values ('99999994', v_actor, 'otro');
    raise exception 'an unknown kind must be rejected';
  exception when check_violation then null;
  end;

  -- Still one ACTIVE mark per cedula, whatever its kind.
  begin
    insert into cashier_exclusions (cedula, created_by, kind) values ('99999991', v_actor, 'include');
    raise exception 'a second active mark must be rejected';
  exception when unique_violation then null;
  end;

  -- Switching marks = revoke one, insert the other; history keeps both.
  update cashier_exclusions set revoked_at = now(), revoked_by = v_actor where cedula = '99999991' and revoked_at is null;
  insert into cashier_exclusions (cedula, created_by, kind) values ('99999991', v_actor, 'include');
  assert (select count(*) from cashier_exclusions where cedula = '99999991') = 2, 'history keeps both rows';

  raise notice 'ALL CHECKS PASSED';
end $$;

rollback;
