-- 024_meat_inclusions.sql: "Programar en carnes" - employees whose SIESA cargo is not a meat one (AUXILIAR DE CARNICOS)
-- but who DO work the meat counter. Leaders set and revert it in the app; SIESA is never touched.
-- Apply manually in the Supabase SQL editor, then run db/verification/024_meat_inclusions_verify.sql.
-- Idempotent.
--
-- It reuses cashier_exclusions (011/012): only the `kind` check grows.
--   * 'exclude'       "Solo surtidor / no programar en caja".
--   * 'include'       "Programar en caja" with another cargo.
--   * 'include_meat'  "Programar en carnes" with another cargo.
-- The partial unique index of 011 stays: a person has at most ONE active mark, of any kind. Reverting is the same soft
-- revoke, so the rows keep being the history.
--
-- DEPLOY: apply this BEFORE (or right after) deploying the backend. The backend only READS `kind`, which already exists, so
-- the directory keeps working either way; without 024 only the write of "Programar en carnes" fails (the API answers 503
-- MARK_KIND_UNAVAILABLE and nothing is stored).
-- ROLLBACK: db/migrations/rollback/024_meat_inclusions.down.sql (soft-revokes the include_meat rows, restores the old check).

do $$
begin
  alter table cashier_exclusions drop constraint if exists cashier_exclusions_kind_chk;
  alter table cashier_exclusions add constraint cashier_exclusions_kind_chk check (kind in ('exclude', 'include', 'include_meat'));
end $$;
