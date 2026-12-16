-- Rollback of 024_meat_inclusions.sql. Redeploy the backend that predates 024 first (the new one writes 'include_meat').
-- Idempotent. Soft-revokes the active include_meat rows (they stay as history, with revoked_at set; the rows are NOT
-- deleted), then restores the check of 012. Those people go back to the cargo SIESA says.

do $$
begin
  update cashier_exclusions
     set revoked_at = now()
   where kind = 'include_meat' and revoked_at is null;

  alter table cashier_exclusions drop constraint if exists cashier_exclusions_kind_chk;
  alter table cashier_exclusions add constraint cashier_exclusions_kind_chk check (kind in ('exclude', 'include'));
end $$;
