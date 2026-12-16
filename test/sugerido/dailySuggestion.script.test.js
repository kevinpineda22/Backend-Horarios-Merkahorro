import test from "node:test";
import assert from "node:assert/strict";

import { resolveWeeks, requestWithRetry, runDaily, DEFAULT_BASE_URL, MAX_CONSECUTIVE_FAILURES } from "../../scripts/daily-suggestion.mjs";

const NOW = new Date("2026-11-04T11:00:00Z"); // Wednesday
const json = (status, body) => ({ status, ok: status < 400, json: async () => body });

test("resolveWeeks maps current/next, dedupes, and rejects unknown tokens", () => {
  assert.deepEqual(resolveWeeks("current,next", NOW), ["2026-11-02", "2026-11-09"]);
  assert.deepEqual(resolveWeeks(" next , next ", NOW), ["2026-11-09"]);
  assert.deepEqual(resolveWeeks("", NOW), ["2026-11-02", "2026-11-09"], "blank falls back to the default");
  assert.deepEqual(resolveWeeks(undefined, NOW), ["2026-11-02", "2026-11-09"]);
  assert.throws(() => resolveWeeks("current,last", NOW), /last/);
});

test("requestWithRetry retries once on 5xx and on a network error, never on 4xx", async () => {
  let n = 0;
  const flaky = async () => (++n === 1 ? json(502, {}) : json(201, { ok: true }));
  assert.equal((await requestWithRetry(flaky, "u", {})).status, 201);
  assert.equal(n, 2);

  n = 0;
  const throwing = async () => { if (++n === 1) throw new Error("timeout"); return json(200, {}); };
  assert.equal((await requestWithRetry(throwing, "u", {})).status, 200);

  n = 0;
  const bad = async () => (++n, json(404, {}));
  assert.equal((await requestWithRetry(bad, "u", {})).status, 404);
  assert.equal(n, 1);

  n = 0;
  const down = async () => (++n, json(500, {}));
  assert.equal((await requestWithRetry(down, "u", {})).status, 500);
  assert.equal(n, 2, "exactly one retry");

  n = 0;
  const dead = async () => { ++n; throw new Error("boom"); };
  const r = await requestWithRetry(dead, "u", {});
  assert.deepEqual([r.status, n], [0, 2]);
});

test("runDaily runs every sede x week, sends the key header, continues after a failure and reports it", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, method: init.method, key: init.headers["x-service-key"], body: init.body });
    if (url.endsWith("/service/sedes")) return json(200, { data: [{ sedeId: "s1" }, { sedeId: "s2" }] });
    if (url.endsWith("/service/meat-sedes")) return json(200, { data: [] });
    if (url.includes("/sedes/s1/weeks/2026-11-02/")) return json(422, { code: "X" });
    return json(201, { data: { version: 3, dataAsOf: "2026-11-03" } });
  };
  const lines = [];
  const out = await runDaily({ fetchFn, baseUrl: "https://x.test/", key: "k", weeks: ["2026-11-02", "2026-11-09"], log: (l) => lines.push(l) });

  assert.equal(calls.length, 6); // 2 lists + 4 runs, none skipped after the failure
  assert.ok(calls.every((c) => c.key === "k"));
  assert.ok(calls[2].url.startsWith("https://x.test/api/sugerido/service/sedes/s1/weeks/"), "trailing slash normalized");
  assert.deepEqual([out.total, out.failed], [4, 1]);
  assert.ok(calls.filter((c) => c.method === "POST").every((c) => c.body === undefined), "CAJAS runs keep sending no body");
  assert.match(lines.join("\n"), /s1 2026-11-02 -> 422/);
  assert.match(lines.join("\n"), /s2 2026-11-09 -> 201 v3 dataAsOf=2026-11-03/);
  assert.doesNotMatch(lines.join("\n"), /\bk\b.*key|x-service-key/i);
});

test("runDaily fails (without running anything) when the sede list cannot be read", async () => {
  const out = await runDaily({ fetchFn: async () => json(401, {}), baseUrl: DEFAULT_BASE_URL, key: "k", weeks: ["2026-11-02"], log: () => {} });
  assert.deepEqual([out.total, out.failed, out.listFailed], [0, 0, true]);
});

test("runDaily also computes CARNES, after CAJAS, for the sedes with meat staff only", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    if (url.endsWith("/service/sedes")) return json(200, { data: [{ sedeId: "s1" }, { sedeId: "s2" }] });
    if (url.endsWith("/service/meat-sedes")) return json(200, { data: [{ sedeId: "s2" }] });
    return json(201, { data: { version: 1, dataAsOf: "2026-11-03" } });
  };
  const lines = [];
  const out = await runDaily({ fetchFn, baseUrl: "https://x.test", key: "k", weeks: ["2026-11-02", "2026-11-09"], log: (l) => lines.push(l) });

  const runs = calls.filter((c) => c.method === "POST").map((c) => `${c.url.split("/sedes/")[1]}${c.body ? ` ${c.body}` : ""}`);
  assert.deepEqual(runs, [
    "s1/weeks/2026-11-02/runs",
    "s1/weeks/2026-11-09/runs",
    "s2/weeks/2026-11-02/runs",
    's2/weeks/2026-11-02/runs {"unit":"CARNES"}',
    "s2/weeks/2026-11-09/runs",
    's2/weeks/2026-11-09/runs {"unit":"CARNES"}',
  ]);
  assert.deepEqual([out.total, out.failed], [6, 0]);
  assert.match(lines.join("\n"), /s2 2026-11-09 CARNES -> 201 v1/);
});

test("a failing CARNES run does not stop CAJAS, the other weeks or the other sedes, and is logged and counted", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: init.body });
    if (url.endsWith("/service/sedes")) return json(200, { data: [{ sedeId: "s1" }, { sedeId: "s2" }] });
    if (url.endsWith("/service/meat-sedes")) return json(200, { data: [{ sedeId: "s1" }, { sedeId: "s2" }] });
    if (url.includes("/sedes/s1/") && init.body) return json(503, { code: "STAFF_SOURCE_UNAVAILABLE" });
    return json(201, { data: { version: 1, dataAsOf: "2026-11-03" } });
  };
  const lines = [];
  const out = await runDaily({ fetchFn, baseUrl: "https://x.test", key: "k", weeks: ["2026-11-02", "2026-11-09"], log: (l) => lines.push(l) });

  assert.deepEqual([out.total, out.failed], [8, 2]);
  assert.match(lines.join("\n"), /s1 2026-11-02 CARNES -> 503 STAFF_SOURCE_UNAVAILABLE FAILED/);
  assert.match(lines.join("\n"), /s1 2026-11-09 -> 201/);
  assert.match(lines.join("\n"), /s2 2026-11-09 CARNES -> 201/);
});

test("when the meat sede list errors (not 404), CAJAS still runs, CARNES is skipped and the failure is counted", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: init.body });
    if (url.endsWith("/service/sedes")) return json(200, { data: [{ sedeId: "s1" }] });
    if (url.endsWith("/service/meat-sedes")) return json(500, {});
    return json(201, { data: { version: 1, dataAsOf: "2026-11-03" } });
  };
  const out = await runDaily({ fetchFn, baseUrl: "https://x.test", key: "k", weeks: ["2026-11-02"], log: () => {} });
  assert.deepEqual([out.total, out.failed], [2, 1]);
  assert.equal(calls.filter((c) => c.body).length, 0);
  assert.equal(calls.filter((c) => c.url.endsWith("/runs")).length, 1);
});

test("a 404 from /meat-sedes (backend not deployed yet) skips CARNES with a notice and counts no failure", async () => {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, body: init.body });
    if (url.endsWith("/service/sedes")) return json(200, { data: [{ sedeId: "s1" }] });
    if (url.endsWith("/service/meat-sedes")) return json(404, {});
    return json(201, { data: { version: 1, dataAsOf: "2026-11-03" } });
  };
  const lines = [];
  const out = await runDaily({ fetchFn, baseUrl: "https://x.test", key: "k", weeks: ["2026-11-02"], log: (l) => lines.push(l) });
  assert.deepEqual([out.total, out.failed, out.aborted], [1, 0, false]);
  assert.match(lines.join("\n"), /meat sede list -> 404.*CARNES runs skipped/);
  assert.equal(calls.filter((c) => c.body).length, 0);
});

test("circuit breaker: stops the whole run after consecutive dead requests, logs it and reports aborted", async () => {
  let posts = 0;
  const fetchFn = async (url) => {
    if (url.endsWith("/service/sedes")) return json(200, { data: ["a", "b", "c", "d", "e"].map((sedeId) => ({ sedeId })) });
    if (url.endsWith("/service/meat-sedes")) return json(200, { data: [] });
    posts += 1;
    return json(503, {});
  };
  const lines = [];
  const out = await runDaily({ fetchFn, baseUrl: "https://x.test", key: "k", weeks: ["2026-11-02", "2026-11-09"], log: (l) => lines.push(l) });
  assert.equal(MAX_CONSECUTIVE_FAILURES, 3);
  assert.equal(posts, 6, "3 runs x (1 attempt + 1 retry), then nothing else");
  assert.equal(out.aborted, true);
  assert.equal(out.failed, 3);
  assert.match(lines.join("\n"), /ABORTED/);
});

test("circuit breaker: a success resets the count, and a per-sede 4xx never trips it", async () => {
  let n = 0;
  const fetchFn = async (url) => {
    if (url.endsWith("/service/sedes")) return json(200, { data: ["a", "b", "c", "d", "e", "f"].map((sedeId) => ({ sedeId })) });
    if (url.endsWith("/service/meat-sedes")) return json(200, { data: [] });
    n += 1;
    return n % 3 === 0 ? json(201, { data: { version: 1 } }) : n % 3 === 1 ? json(503, {}) : json(422, {});
  };
  const out = await runDaily({ fetchFn, baseUrl: "https://x.test", key: "k", weeks: ["2026-11-02"], log: () => {} });
  assert.equal(out.aborted, false);
  assert.equal(out.total, 6);
});
