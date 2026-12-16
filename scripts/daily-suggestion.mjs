#!/usr/bin/env node
// Daily suggestion recalculation (cashiers CAJAS + meat counter CARNES), run by .github/workflows/daily-suggestion.yml.
// Lists the active sedes and POSTs a run for every sede x target week (and, for sedes with meat staff, the CARNES run too)
// through the service-key endpoints. Node 20, no dependencies. Never prints the key.
//
// Env: SUGERIDO_CRON_KEY (required), BACKEND_URL (optional), WEEKS (optional, default "current,next").
import { pathToFileURL } from "node:url";
import { targetWeeks } from "../src/modules/sugerido/domain/targetWeeks.js";
import { UNIT_CAJAS, UNIT_CARNES } from "../src/modules/sugerido/domain/units.js";

export const DEFAULT_BASE_URL = "https://backend-horarios-merkahorro.vercel.app";
export const DEFAULT_WEEKS = "current,next";
const TIMEOUT_MS = 60_000;

/** "current,next" -> ['YYYY-MM-DD', ...] (Mondays, Bogota calendar). Blank means the default. */
export function resolveWeeks(spec, now = new Date()) {
  const tokens = String(spec ?? "").split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
  const weeks = targetWeeks(now);
  const out = [];
  for (const token of tokens.length ? tokens : DEFAULT_WEEKS.split(",")) {
    if (!(token in weeks)) throw new Error(`Unknown week "${token}" (use current and/or next)`);
    if (!out.includes(weeks[token])) out.push(weeks[token]);
  }
  return out;
}

/** One request, retried once on a network error/timeout or a 5xx. Resolves { status, body }; status 0 = no response. */
export async function requestWithRetry(fetchFn, url, init = {}, { retries = 1, timeoutMs = TIMEOUT_MS } = {}) {
  let last = { status: 0, body: null };
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const res = await fetchFn(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      last = { status: res.status, body: await res.json().catch(() => null) };
      if (res.status < 500) return last;
    } catch {
      last = { status: 0, body: null };
    }
  }
  return last;
}

// Circuit breaker: this many requests in a row with no answer or a 5xx mean the backend is down. Each such request costs up to
// 60 s x 2 attempts, so carrying on would burn the whole Action for nothing.
export const MAX_CONSECUTIVE_FAILURES = 3;

export async function runDaily({ fetchFn = fetch, baseUrl = DEFAULT_BASE_URL, key, weeks, log = console.log }) {
  const root = `${String(baseUrl).replace(/\/+$/, "")}/api/sugerido/service`;
  const headers = { "x-service-key": key };

  const list = await requestWithRetry(fetchFn, `${root}/sedes`, { method: "GET", headers });
  const sedes = list.body?.data;
  if (list.status !== 200 || !Array.isArray(sedes)) {
    log(`sede list failed -> ${list.status || "no response"}${list.body?.code ? ` ${list.body.code}` : ""}`);
    return { total: 0, failed: 0, listFailed: true };
  }

  let total = 0;
  let failed = 0;

  let consecutive = 0;
  let aborted = false;
  const track = (res) => {
    consecutive = res.status === 0 || res.status >= 500 ? consecutive + 1 : 0;
    if (consecutive >= MAX_CONSECUTIVE_FAILURES) aborted = true;
  };

  // The meat counter (CARNES) is computed for the sedes that have meat staff or a per-sede meat row. If that list cannot be read
  // the cashier runs still go ahead and the failure is counted so the workflow turns red. A 404 only means the backend that
  // knows the endpoint is not deployed yet: CARNES is skipped with a notice and nothing is counted.
  const meatList = await requestWithRetry(fetchFn, `${root}/meat-sedes`, { method: "GET", headers });
  track(meatList);
  const meatOk = meatList.status === 200 && Array.isArray(meatList.body?.data);
  const meatSedes = new Set(meatOk ? meatList.body.data.map((s) => s.sedeId) : []);
  if (meatList.status === 404) {
    log("meat sede list -> 404: this backend has no CARNES support yet (CARNES runs skipped)");
  } else if (!meatOk) {
    failed += 1;
    total += 1;
    log(`meat sede list failed -> ${meatList.status || "no response"}${meatList.body?.code ? ` ${meatList.body.code}` : ""} (CARNES runs skipped)`);
  }

  // One request per (sede, week, unit), one after the other: every run is its own serverless invocation (30 s each), so the
  // units never add up inside one request, and the sales database has a single connection per instance (no fan-out).
  // A failure never stops the rest: it is logged and counted (only the circuit breaker above stops the run).
  const post = async (sedeId, week, unit) => {
    total += 1;
    const label = `${sedeId} ${week}${unit === UNIT_CAJAS ? "" : ` ${unit}`}`;
    const url = `${root}/sedes/${encodeURIComponent(sedeId)}/weeks/${week}/runs`;
    // CAJAS sends no body, byte for byte as before.
    const init = unit === UNIT_CAJAS ? { method: "POST", headers } : { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify({ unit }) };
    const res = await requestWithRetry(fetchFn, url, init);
    track(res);
    if (res.status === 200 || res.status === 201) {
      const { version, dataAsOf } = res.body?.data ?? {};
      log(`${label} -> ${res.status} ${version == null ? "not persisted" : `v${version}`} dataAsOf=${dataAsOf ?? "none"}`);
    } else {
      failed += 1;
      log(`${label} -> ${res.status || "no response"}${res.body?.code ? ` ${res.body.code}` : ""} FAILED`);
    }
  };

  outer: for (const { sedeId } of sedes) {
    for (const week of weeks) {
      if (aborted) break outer;
      await post(sedeId, week, UNIT_CAJAS);
      if (!aborted && meatSedes.has(sedeId)) await post(sedeId, week, UNIT_CARNES);
    }
  }
  if (aborted) log(`ABORTED: ${MAX_CONSECUTIVE_FAILURES} consecutive requests got no answer or a 5xx; the backend looks down, remaining runs skipped`);
  return { total, failed, listFailed: false, aborted };
}

async function main() {
  const key = process.env.SUGERIDO_CRON_KEY;
  if (!key) {
    console.error("SUGERIDO_CRON_KEY is not set");
    process.exit(1);
  }
  const weeks = resolveWeeks(process.env.WEEKS);
  const baseUrl = process.env.BACKEND_URL?.trim() || DEFAULT_BASE_URL;
  console.log(`weeks: ${weeks.join(", ")}`);
  const { total, failed, listFailed, aborted } = await runDaily({ baseUrl, key, weeks });
  console.log(`done: ${total - failed}/${total} runs ok`);
  if (listFailed || aborted || failed > 0) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`daily run crashed: ${err.message}`);
    process.exit(1);
  });
}
