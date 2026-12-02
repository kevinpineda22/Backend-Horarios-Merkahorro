import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Static checks only: the migration is applied manually and never run by tests.
const read = (rel) => readFileSync(new URL(`../../db/${rel}`, import.meta.url), "utf8");
const sql = read("migrations/017_sugerido_units.sql");
const down = read("migrations/rollback/017_sugerido_units.down.sql");
const verify = read("verification/017_sugerido_units_verify.sql");
const flat = (s) => s.toLowerCase().replace(/--[^\n]*/g, "").replace(/\s+/g, " ");
const norm = flat(sql);

test("no file contains a NUL byte", () => {
  for (const s of [sql, down, verify]) assert.equal(s.includes("\u0000"), false);
});

test("runs and overrides get a unit column that defaults to CAJAS and only accepts the two units", () => {
  for (const table of ["sugerido_runs", "sugerido_overrides"]) {
    assert.ok(norm.includes(`alter table ${table} add column if not exists unit text not null default 'cajas';`), table);
    assert.ok(norm.includes(`alter table ${table} add constraint ${table}_unit_chk check (unit in ('cajas', 'carnes'));`), table);
  }
});

test("the keys include the unit: runs unique and overrides primary key", () => {
  assert.ok(norm.includes("unique (sede_id, week_start, unit, version)"));
  assert.ok(norm.includes("primary key (sede_id, unit, fecha, franja)"));
  assert.ok(norm.includes("on conflict (sede_id, unit, fecha, franja)"));
});

test("both rpcs take p_unit as a LAST parameter with a default, and the old overloads are dropped first", () => {
  assert.ok(norm.includes("drop function if exists sugerido_save_run(jsonb, jsonb);"));
  assert.ok(norm.includes("drop function if exists sugerido_apply_overrides(text, jsonb, uuid);"));
  assert.ok(norm.includes("function sugerido_save_run(p_run jsonb, p_slots jsonb, p_unit text default 'cajas')"));
  assert.ok(norm.includes("function sugerido_apply_overrides(p_sede text, p_items jsonb, p_user uuid, p_unit text default 'cajas')"));
  assert.ok(norm.indexOf("drop function if exists sugerido_save_run") < norm.indexOf("create or replace function sugerido_save_run"));
  assert.ok(norm.includes("and unit = v_unit"), "the version counter is per unit");
});

test("functions stay executable by service_role only", () => {
  assert.ok(norm.includes("revoke all on function sugerido_save_run(jsonb, jsonb, text) from anon, authenticated"));
  assert.ok(norm.includes("revoke all on function sugerido_apply_overrides(text, jsonb, uuid, text) from anon, authenticated"));
  assert.ok(norm.includes("grant execute on function sugerido_save_run(jsonb, jsonb, text) to service_role"));
  assert.ok(norm.includes("grant execute on function sugerido_apply_overrides(text, jsonb, uuid, text) to service_role"));
  assert.doesNotMatch(norm, /create policy/);
});

test("meat settings are added with the documented defaults", () => {
  for (const frag of [
    "carnes_business_unit text not null default '003'",
    "carnes_productivity numeric not null default 4.5",
    "carnes_min_staff int not null default 2",
    "carnes_opening_crew int not null default 2",
    "carnes_opening_start time not null default '06:00'",
    "carnes_closing_end time not null default '20:30'",
    "carnes_demand_shift_minutes int not null default -15",
  ]) assert.ok(norm.includes(frag), frag);
  assert.ok(norm.includes("carnes_productivity between 0.5 and 100"));
  assert.ok(norm.includes("carnes_opening_start < carnes_closing_end"));
  assert.ok(norm.includes("carnes_demand_shift_minutes % 15 = 0"));
});

test("the header tells the operator to apply 017 before deploying and where the rollback is", () => {
  assert.match(sql, /apply this BEFORE deploying the backend/i);
  assert.match(sql, /rollback\/017_sugerido_units\.down\.sql/);
});

test("rollback snapshots the CARNES rows first, refuses to overwrite a backup, then restores the original shape", () => {
  const d = flat(down);
  assert.ok(d.includes("sugerido_runs_backup_017") && d.includes("sugerido_slots_backup_017") && d.includes("sugerido_overrides_backup_017"));
  assert.ok(d.indexOf("create table sugerido_runs_backup_017") < d.indexOf("delete from sugerido_runs where unit"));
  assert.ok(d.indexOf("delete from sugerido_runs where unit") < d.indexOf("drop column if exists unit"));
  assert.match(down, /raise exception 'a \*_backup_017 table already exists/);
  assert.ok(d.includes("unique (sede_id, week_start, version)"));
  assert.ok(d.includes("primary key (sede_id, fecha, franja)"));
  assert.ok(d.includes("create or replace function sugerido_save_run(p_run jsonb, p_slots jsonb)"));
  assert.ok(d.includes("create or replace function sugerido_apply_overrides(p_sede text, p_items jsonb, p_user uuid)"));
  assert.ok(d.includes("drop column if exists carnes_business_unit"));
});

test("verify runs in one transaction that ends in ROLLBACK and checks per-unit versions and overrides", () => {
  const v = flat(verify).trim();
  assert.match(v, /^begin;/);
  assert.match(v, /rollback;$/);
  assert.ok(!/\bcommit\b/.test(v));
  assert.ok(v.includes("all checks passed"));
  assert.ok(v.includes("'carnes'") && v.includes("own version counter"));
});

test("information_schema lookups are scoped to the public schema", () => {
  const lookups = flat(down).match(/from information_schema\.\w+ where [^)]*\)/g) ?? [];
  assert.ok(lookups.length > 0);
  for (const l of lookups) assert.ok(l.includes("table_schema = 'public'"), l);
});
