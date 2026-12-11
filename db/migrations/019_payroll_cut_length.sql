-- 019_payroll_cut_length.sql: payroll cuts of 1 to 8 whole Monday-Sunday weeks (until now only 1 or 2).
-- The report lets nómina pick any period of whole weeks; weeks stay whole so the 42 h weekly overtime is exact.
-- Apply manually in the Supabase SQL editor, then run db/verification/019_payroll_cut_length_verify.sql. Idempotent.
-- Only the length rule changes: payroll_cut_save is the 005 function with the new length check, nothing else.
--
-- DEPLOY ORDER: either order works. Before this migration, saving a cut longer than 2 weeks answers 400 INVALID_SNAPSHOT;
-- 1 and 2 week cuts keep working the same before and after.
-- ROLLBACK: db/migrations/rollback/019_payroll_cut_length.down.sql (fails while a cut longer than 2 weeks exists).

alter table payroll_cuts drop constraint if exists pc_len_chk;
alter table payroll_cuts add constraint pc_len_chk
  check ((period_end - period_start) % 7 = 6 and (period_end - period_start) between 6 and 55);

create or replace function payroll_cut_save(p_from date, p_to date, p_snapshot jsonb, p_actor uuid)
returns jsonb
language plpgsql
security invoker
as $$
declare
  v_cut payroll_cuts;
  v_conflict payroll_cuts;
  v_expected date[];
begin
  perform pg_advisory_xact_lock(hashtext('payroll:cuts'));

  -- Defensive: the API validates this already. Also protects daterange() from reversed bounds.
  if p_from is null or p_to is null or p_actor is null
     or extract(isodow from p_from) <> 1 or extract(isodow from p_to) <> 7
     or (p_to - p_from) % 7 <> 6 or (p_to - p_from) > 55 then
    raise exception 'INVALID_SNAPSHOT';
  end if;

  select * into v_conflict from payroll_cuts
   where state = 'PAGADO' and daterange(period_start, period_end, '[]') && daterange(p_from, p_to, '[]')
   order by id limit 1;
  if found then
    raise exception 'PAYROLL_CUT_OVERLAP'
      using detail = jsonb_build_object('id', v_conflict.id, 'from', v_conflict.period_start, 'to', v_conflict.period_end)::text;
  end if;

  select array_agg(d::date order by d) into v_expected from generate_series(p_from, p_to, interval '7 days') d;

  if coalesce(jsonb_typeof(p_snapshot), '') <> 'object'
     or coalesce(jsonb_typeof(p_snapshot -> 'lines'), '') <> 'array'
     or coalesce(jsonb_typeof(p_snapshot -> 'sundays'), '') <> 'array'
     or coalesce(jsonb_typeof(p_snapshot -> 'holidays'), '') <> 'array'
     or coalesce(p_snapshot ->> 'engineVersion', '') = '' then
    raise exception 'INVALID_SNAPSHOT';
  end if;

  -- Every line needs its identity and numbers, and EXACTLY the weeks of the period.
  if exists (
       select 1
         from jsonb_to_recordset(p_snapshot -> 'lines') as l(
           cedula text, in_directory boolean, worked_hours numeric, extras numeric,
           nocturnas numeric, dominicales numeric, festivos numeric, weeks jsonb)
        where l.cedula is null or l.in_directory is null
           or l.worked_hours is null or l.extras is null or l.nocturnas is null
           or l.dominicales is null or l.festivos is null
           or case when jsonb_typeof(l.weeks) = 'array' then
                (select array_agg(w.week_start order by w.week_start)
                   from jsonb_to_recordset(l.weeks) as w(week_start date)) end
              is distinct from v_expected
           or case when jsonb_typeof(l.weeks) = 'array' then exists (
                select 1 from jsonb_to_recordset(l.weeks) as w(
                  worked_hours numeric, extras numeric, nocturnas numeric, dominicales numeric, festivos numeric)
                 where w.worked_hours is null or w.extras is null or w.nocturnas is null
                    or w.dominicales is null or w.festivos is null) else true end)
     or exists (
       select 1 from jsonb_to_recordset(p_snapshot -> 'lines') as l(cedula text)
        group by l.cedula having count(*) > 1) then
    raise exception 'INVALID_SNAPSHOT';
  end if;

  begin
    insert into payroll_cuts (period_start, period_end, employees, extras, nocturnas, dominicales, festivos,
                              sundays, holidays, engine_version, created_by)
    select p_from, p_to, count(*), coalesce(sum(l.extras), 0), coalesce(sum(l.nocturnas), 0),
           coalesce(sum(l.dominicales), 0), coalesce(sum(l.festivos), 0),
           p_snapshot -> 'sundays', p_snapshot -> 'holidays', p_snapshot ->> 'engineVersion', p_actor
      from jsonb_to_recordset(p_snapshot -> 'lines') as l(extras numeric, nocturnas numeric, dominicales numeric, festivos numeric)
    returning * into v_cut;

    insert into payroll_cut_lines (cut_id, cedula, nombre, cargo, sede_id, siesa_code, branch_source, in_directory,
                                   worked_hours, extras, nocturnas, dominicales, festivos, sunday_festive_hours)
    select v_cut.id, l.cedula, l.nombre, l.cargo, l.sede_id, l.siesa_code, l.branch_source, l.in_directory,
           l.worked_hours, l.extras, l.nocturnas, l.dominicales, l.festivos, coalesce(l.sunday_festive_hours, 0)
      from jsonb_to_recordset(p_snapshot -> 'lines') as l(
        cedula text, nombre text, cargo text, sede_id text, siesa_code text, branch_source text, in_directory boolean,
        worked_hours numeric, extras numeric, nocturnas numeric, dominicales numeric, festivos numeric,
        sunday_festive_hours numeric);

    insert into payroll_cut_weeks (cut_id, cedula, week_start, worked_hours, extras, nocturnas, dominicales, festivos,
                                   sunday_festive_hours, has_overlap)
    select v_cut.id, l.cedula, w.week_start, w.worked_hours, w.extras, w.nocturnas, w.dominicales, w.festivos,
           coalesce(w.sunday_festive_hours, 0), coalesce(w.has_overlap, false)
      from jsonb_to_recordset(p_snapshot -> 'lines') as l(cedula text, weeks jsonb),
           jsonb_to_recordset(l.weeks) as w(
             week_start date, worked_hours numeric, extras numeric, nocturnas numeric, dominicales numeric,
             festivos numeric, sunday_festive_hours numeric, has_overlap boolean);

    insert into payroll_cut_history (cut_id, action, actor, detail)
    values (v_cut.id, 'CREAR', p_actor,
            jsonb_build_object('from', p_from, 'to', p_to, 'employees', v_cut.employees,
                               'engineVersion', v_cut.engine_version));
  exception when exclusion_violation then
    -- Backstop of the advisory lock: the constraint is the real guarantee.
    select * into v_conflict from payroll_cuts
     where state = 'PAGADO' and daterange(period_start, period_end, '[]') && daterange(p_from, p_to, '[]')
     order by id limit 1;
    raise exception 'PAYROLL_CUT_OVERLAP'
      using detail = case
        when v_conflict.id is null then 'null'  -- no PAGADO row found: details.cut is null
        else jsonb_build_object('id', v_conflict.id, 'from', v_conflict.period_start, 'to', v_conflict.period_end)::text
      end;
  end;

  return to_jsonb(v_cut);
end
$$;

revoke all on function payroll_cut_save(date, date, jsonb, uuid) from public;
revoke all on function payroll_cut_save(date, date, jsonb, uuid) from anon, authenticated;
grant execute on function payroll_cut_save(date, date, jsonb, uuid) to service_role;
