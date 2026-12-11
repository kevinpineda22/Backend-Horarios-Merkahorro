-- Verification of 019_payroll_cut_length.sql. Read-only: every row must say ok = true.
select 'pc_len_chk allows 1 to 8 weeks' as check_name,
       pg_get_constraintdef(oid) like '%55%' as ok
  from pg_constraint where conname = 'pc_len_chk'
union all
select 'payroll_cut_save has the new length rule',
       pg_get_functiondef('payroll_cut_save(date, date, jsonb, uuid)'::regprocedure) like '%> 55%'
union all
select 'payroll_cut_save is not executable by anon',
       not has_function_privilege('anon', 'payroll_cut_save(date, date, jsonb, uuid)', 'execute');
