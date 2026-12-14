-- 021_overtime_request_suggestion.sql: an overtime request keeps the per-person suggestion the system had when the leader
-- asked (the same { recommendation, suggested } shape the publish snapshot of migration 013 freezes). The approver's drawer
-- uses it to show, day by day and person by person, what the leader changed against that suggestion.
-- Apply manually in the Supabase SQL editor, then run db/verification/021_overtime_request_suggestion_verify.sql. Idempotent.
--
--   * suggestion_snapshot  jsonb, nullable: requests made before this migration (or without a suggestion) have null and the
--                          drawer shows only the summary. Backend-bounded (about 200 KB), never read by clients directly.
--
-- DEPLOY ORDER: apply this migration BEFORE deploying the backend that writes the column. The backend only names the column
-- when a request carries a snapshot, and reads it apart from the request lists, so the old backend keeps working after it.
-- ROLLBACK: db/migrations/rollback/021_overtime_request_suggestion.down.sql (redeploy the previous backend first).

alter table overtime_requests add column if not exists suggestion_snapshot jsonb;
