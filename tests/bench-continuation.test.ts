// Synthetic cases only: the invented causal-boundary case with generated price shapes.
import { assert, assertEquals, assertRejects } from "@std/assert";
import { EdgeBench, type BenchArtifact } from "../bench/edge-runner.ts";
import { adaptPlanner, benchInputHash } from "../bench/execution.ts";
import { loadPlanner } from "../bench/adapter.ts";
import * as candidate from "../bench/wasm-planner.ts";
import { evaluate } from "../src/lib/planner-bench/evaluate.ts";
import { BASE_LANE } from "../src/lib/planner-bench/lanes.ts";
import { HOUSEHOLD, caseHousehold } from "../src/lib/planner-bench/household.ts";
import { causalCase } from "./planner-wasm.fixture.ts";

const root = new URL("..", import.meta.url).pathname;
/** Shape 1's first search runs out of work and its continuation is better; shape 2's is not; shape 5 finishes. */
function shaped(k: number) {
  const c = causalCase();
  const price = (i: number) => +(1 + .7 * Math.cos((i + 13 * k) % 96 / 96 * 2 * Math.PI) + .25 * Math.sin(i * (.7 + k / 3))).toFixed(3);
  c.known_prices.import_sek_per_kwh = c.known_prices.import_sek_per_kwh.map((_p, i) => price(i));
  c.known_prices.export_sek_per_kwh = c.known_prices.export_sek_per_kwh.map((_p, i) => Math.max(0, price(i) - .5));
  return c;
}

Deno.test("the bench plans a cut-off search in production's two requests and publishes the same plan as one process", async () => {
  const planner = await loadPlanner(root);
  const finished = planner.first(shaped(5), HOUSEHOLD);
  assertEquals(finished.continuation, null, "a search that finished offers nothing");
  assertEquals(planner.plan(shaped(5), HOUSEHOLD).record, finished.record);

  const better = shaped(1), first = planner.first(better, HOUSEHOLD);
  assert(first.continuation, "this synthetic case must run out of work");
  const continued = planner.continued(better, HOUSEHOLD, first.continuation);
  assert(continued.record, "this continuation scores better");
  assert(JSON.stringify(continued.record.decisions) !== JSON.stringify(first.record.decisions));
  assertEquals(planner.plan(better, HOUSEHOLD).record, continued.record);
  assertEquals(continued.record.planner_rules, first.record.planner_rules);

  const same = shaped(2), kept = planner.first(same, HOUSEHOLD);
  assert(kept.continuation);
  assertEquals(planner.continued(same, HOUSEHOLD, kept.continuation).record, null, "nothing better keeps the first record");
  assertEquals(planner.plan(same, HOUSEHOLD).record, kept.record);
  // A continuation only replaces a plan for more than the offered margin.
  assertEquals(planner.continued(better, HOUSEHOLD, { ...first.continuation, first_score_sek: 1e9 }).record, null);
});

Deno.test("a planner version from before the continuation is never asked for one", async () => {
  const native = await candidate.loadWasmCandidate(root);
  const { continuePlan: _absent, ...earlier } = native;
  const planner = adaptPlanner(candidate, earlier as typeof native);
  const c = shaped(1), first = planner.first(c, HOUSEHOLD);
  assertEquals(first.continuation, null);
  assertEquals(planner.plan(c, HOUSEHOLD).record, first.record);
});

Deno.test("the Edge runner sends the offered continuation back to the same pinned worker and scores what it returns", async () => {
  const planner = await loadPlanner(root);
  const sha = "b".repeat(40), id = "00000000-0000-0000-0000-000000000001";
  const artifact = { sha, worker: `bench-${sha}`, planner_version: "pinned", generation: planner.generation,
    bundle_hash: "bundle", committed_at: "2026-12-08T00:00:00Z", subject: "synthetic" } satisfies BenchArtifact;
  for (const [k, adopted] of [[1, true], [2, false], [5, null]] as const) {
    const c = shaped(k), { recorded, ...dataset } = c;
    const input_hash = await benchInputHash(c, planner.generation, BASE_LANE, {});
    const identity = { sha, planner_version: "pinned", generation: planner.generation, input_hash };
    const requests: boolean[] = [];
    let scored: unknown, failContinuation = false;
    const fetcher = (async (url: string, init: RequestInit) => {
      const pathname = new URL(url).pathname, body = JSON.parse(String(init.body));
      if (pathname === "/functions/v1/planner-bench-score") { scored = body.record; return Response.json(evaluate(c, body.record, {})); }
      assertEquals(pathname, `/functions/v1/bench-${sha}`);
      requests.push(Boolean(body.continuation));
      await Promise.resolve();
      if (body.continuation) {
        if (failContinuation) return Response.json({ error: "synthetic worker loss" }, { status: 546 });
        const next = planner.continued(c, caseHousehold(c), body.continuation);
        return Response.json({ ...identity, record: next.record, cpu_ms: 7 });
      }
      const first = planner.first(c, caseHousehold(c));
      return Response.json({ ...identity, record: first.record, cpu_ms: 5, ...(first.continuation ? { continuation: first.continuation } : {}) });
    }) as typeof fetch;
    const runner = new EdgeBench("synthetic", "synthetic", fetcher);
    const result = await runner.solve(artifact, { id, revision: "revision", dataset, recorded }, BASE_LANE, {});
    const whole = JSON.parse(JSON.stringify(planner.plan(c, caseHousehold(c)).record));
    assertEquals(requests, adopted === null ? [false] : [false, true]);
    assertEquals(result.record, whole, "the Edge result is the plan one process publishes");
    assertEquals(scored, whole);
    assertEquals(result.cpu_ms, adopted === null ? 5 : 12);
    if (adopted !== null) {
      // A score never depends on a lost request: the task fails and is retried.
      failContinuation = true;
      await assertRejects(() => runner.solve(artifact, { id, revision: "revision", dataset, recorded }, BASE_LANE, {}), Error, "synthetic worker loss");
    }
  }
});
