-- 018_overtime_requests_team.sql: overtime requests belong to a TEAM. Until now every request was the cashiers' (migration
-- 014); the meat counter team (team key 'CARGO:AUXILIAR DE CÁRNICOS') gets the same weekly control: 10 h of team overtime
-- per sede-week, raised only by APPROVED requests of that team. Approved hours are summed per team.
-- Apply manually in the Supabase SQL editor, then run db/verification/018_overtime_requests_team_verify.sql. Idempotent.
--
--   * team_key   'CAJEROS' (default: every existing row is a cashier request) or the meat team key. The backend validates
--                the value; the column is plain text like schedule team keys (migration 015).
--   * the partial unique index "one PENDIENTE request per sede-week" becomes "per sede-week-team", so cashiers and meat can
--     each have one pending request at the same time.
--   * overtime_requests_team_week_idx (sede_id, week_start, team_key) serves the per-team reads.
--
-- DEPLOY ORDER: apply this migration BEFORE deploying the backend that reads and writes team_key (that backend selects the
-- column: without it every overtime read fails). The old backend keeps working after the migration: its inserts take the
-- default 'CAJEROS' and its reads ignore the column.
-- ROLLBACK: db/migrations/rollback/018_overtime_requests_team.down.sql (redeploy the previous backend first; meat requests are lost).

alter table overtime_requests add column if not exists team_key text not null default 'CAJEROS';

-- The new unique index is created BEFORE the old one is dropped: the "one pending request" guarantee never lapses.
create unique index if not exists overtime_requests_pending_team_idx on overtime_requests (sede_id, week_start, team_key) where status = 'PENDIENTE';
drop index if exists overtime_requests_pending_idx;

create index if not exists overtime_requests_team_week_idx on overtime_requests (sede_id, week_start, team_key);
