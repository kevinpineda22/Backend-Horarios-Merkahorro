-- 022_schedule_suggestion.sql: a team week keeps the per-person suggestion the system had the LAST time a leader saved its draft
-- (the same { suggested: { cedulas?, shifts } } shape migration 021 stores per overtime request). The approver's drawer
-- uses it to show "borrador vs sugerido" person by person even when the request itself carried no suggestion.
-- Apply manually in the Supabase SQL editor, then run db/verification/022_schedule_suggestion_verify.sql. Idempotent.
--
--   * suggestion_snapshot  jsonb, nullable: weeks saved before this migration (or by clients that send no suggestion) have null.
--                          Backend-bounded (about 200 KB), never read by clients directly.
--   * suggestion_saved_at  timestamptz, nullable: when that suggestion was stored (shown in the drawer).
--
-- Writing these columns does NOT touch version / updated_at: the optimistic concurrency of shifts_save_week is unaffected.
-- DEPLOY ORDER: apply this migration BEFORE deploying the backend that writes the columns. Until then the backend logs a
-- warning and saves drafts exactly as before (the suggestion is stored best-effort, in a separate update after the save).
-- ROLLBACK: db/migrations/rollback/022_schedule_suggestion.down.sql (redeploy the previous backend first).

alter table sede_week_schedules add column if not exists suggestion_snapshot jsonb;
alter table sede_week_schedules add column if not exists suggestion_saved_at timestamptz;
