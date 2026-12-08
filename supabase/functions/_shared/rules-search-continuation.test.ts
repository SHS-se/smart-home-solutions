// Synthetic households only: the invented CPU-gate and Home Assistant contract fixtures.
import { assert, assertEquals } from "@std/assert";
import { cpuPlanningInput, cpuPlanningSource } from "../../../tests/planner-handler-cpu.fixture.ts";
import { dispatchedEvSnapshot, rulesFixtureInput } from "../../../scripts/generate-ha-plan-fixture.ts";
import { assembleRulesPlan, continueRulesSearch, generateRulesPlan, searchContinuationDue, solveRulesPlan, type SolvedRulesInput } from "./rules-planner.ts";
import { captureRulesPlanningInput } from "./rules-planning-capture.ts";
import { executeRulesPlanning } from "./rules-planning-execution.ts";
import { resolveRulePolicy } from "./planner-wasm/rule-policy.ts";
import { generateRemoteRulesPlan } from "./rules-planning-client.ts";
import { handleEnergyPlanningStep } from "./energy-planning-worker.ts";
import { advanceOwnedPlanningWorker } from "./owned-planning-worker.ts";
import { packOwnedPlanningValue, unpackOwnedPlanningValue } from "./owned-planning-codec.ts";
import type { ModelDatabase } from "./device-model-store.ts";

const small = () => { const snapshot = dispatchedEvSnapshot(); snapshot.slots = snapshot.slots.slice(0, 8); return rulesFixtureInput(snapshot); };
/** The same selection, recorded as though its search had run out of work. */
const cutOff = (solved: SolvedRulesInput): SolvedRulesInput =>
  ({ ...solved, search: { first: { ...solved.search!.first, termination: "grant_exhausted" }, continuation: null } });

Deno.test("every search is recorded, and a finished search is not continued", () => {
  const solved = solveRulesPlan(small());
  const { first, continuation } = solved.search!;
  assertEquals(continuation, null);
  assertEquals(first.termination, solved.selection.termination);
  assertEquals(first.work_used, solved.selection.work_used);
  assertEquals(first.work_grant, solved.input.problem.work_grant);
  assertEquals(first.evaluations, solved.selection.evaluations);
  assertEquals(first.score_sek, solved.selection.account.score_sek);
  if (first.termination === "bounded_complete") {
    assertEquals(searchContinuationDue(solved), false);
    assertEquals(continueRulesSearch(solved), solved);
  }
  assertEquals(assembleRulesPlan(solved).search, solved.search, "the result carries the record for the run summary");
});

Deno.test("a cut-off search continues once, deterministically, and never publishes a worse plan", () => {
  const first = cutOff(solveRulesPlan(small()));
  assert(searchContinuationDue(first));
  const continued = continueRulesSearch(first);
  const record = continued.search!.continuation!;
  assert(record.outcome === "adopted" || record.outcome === "kept_first");
  assert("score_sek" in record);
  assertEquals(record.work_grant, first.input.problem.work_grant, "the continuation has the same fresh grant");
  assert(continued.selection.account.score_sek >= first.selection.account.score_sek);
  if (record.outcome === "kept_first") assertEquals(continued.selection, first.selection);
  else assert(record.score_sek - first.search!.first.score_sek > first.selection.minimum_gain_sek);
  assertEquals(continued.input, first.input, "the frozen problem and its recipe identity are unchanged");
  assertEquals(searchContinuationDue(continued), false, "one continuation at most");
  assertEquals(continueRulesSearch(continued), continued);
  assertEquals(continueRulesSearch(first), continued, "same input, same result");
});

Deno.test("a continuation that cannot run keeps the first selection instead of failing the plan", () => {
  const first = cutOff(solveRulesPlan(small()));
  const broken = { ...first, input: { ...first.input, problem: { ...first.input.problem, abi: 0 as never } } };
  const kept = continueRulesSearch(broken);
  assertEquals(kept.selection, first.selection);
  assertEquals(kept.search!.first, first.search!.first);
  assertEquals(kept.search!.continuation?.outcome, "failed");
  const unreadable = continueRulesSearch({ ...first, input: { ...first.input, problem: null as never } });
  assertEquals(unreadable.selection, first.selection);
  assertEquals(unreadable.search!.continuation?.outcome, "failed");
});

const connection = { url: "https://planner.test", planningSecret: "private", requestId: "continuation" };

Deno.test("the stage path continues a really cut-off search in its own request and matches local execution", async () => {
  const capture = captureRulesPlanningInput(cpuPlanningSource(), null, resolveRulePolicy());
  const expected = JSON.parse(JSON.stringify(executeRulesPlanning(capture)));
  assertEquals(expected.search.first.termination, "grant_exhausted", "this synthetic household must run out of work");
  assert(expected.search.continuation.termination);
  const stages: string[] = [];
  const through: typeof fetch = (url, init) => {
    stages.push(JSON.parse(String(init?.body)).stage);
    return handleEnergyPlanningStep(new Request(url, init), connection.planningSecret);
  };
  assertEquals(await generateRemoteRulesPlan(capture, connection, through), expected);
  assertEquals(stages, ["prepare", "solve", "continue", "assemble"]);

  // A lost, failed or malformed continuation reply publishes the first selection.
  for (const failure of ["status", "throw", "malformed"] as const) {
    const failing: typeof fetch = async (url, init) => {
      if (JSON.parse(String(init?.body)).stage !== "continue") return await handleEnergyPlanningStep(new Request(url, init), connection.planningSecret);
      if (failure === "throw") throw new TypeError("connection reset");
      if (failure === "status") return new Response("worker killed", { status: 546 });
      return Response.json({ protocol: 10, stage: "continue", request_id: connection.requestId, solved: { input: {}, selection: {} } });
    };
    const result = await generateRemoteRulesPlan(capture, connection, failing);
    assertEquals(result.search?.first, expected.search.first);
    assertEquals(result.search?.continuation?.outcome, "failed");
    assertEquals(result.plan.status, "ready");
    assertEquals(result.plan.plans.priority.slots.length, 288);
  }
});

/** The durable job's stage row, reduced to what the solve phase reads and writes. */
function ownedSolveStage(payload: string, fence: number, refuseSolve = false) {
  const updates: Array<{ phase: string; payload: string }> = [];
  const db = { rpc: (name: string, args: Record<string, unknown>) => {
    if (name === "load_energy_owned_planning_stage") return Promise.resolve({ data: { dispatch: { phase: "solve", cursor: 7, target: 0, round: 0, replicas: [] },
      slice_fence: fence, customer_id: "synthetic", identity: null, catalog_next: 0, node_count: 0, payload, context: null, header: null }, error: null });
    if (name === "checkpoint_energy_owned_planning_stage") {
      const update = args.p_update as { phase: string; payload: string };
      if (refuseSolve && update.phase === "solve") return Promise.resolve({ data: null, error: { message: "Invalid owned planning transition" } });
      updates.push(update);
      return Promise.resolve({ data: { phase: update.phase, cursor: 8, target: 0, round: 0, replicas: [] }, error: null });
    }
    throw new Error(`unexpected ${name}`);
  } } as unknown as ModelDatabase;
  const advance = () => advanceOwnedPlanningWorker(db, { home_id: "home", job_id: "job", fence: 1 }, { kind: "advance" });
  return { advance, updates };
}

Deno.test("the durable job checkpoints a cut-off selection, continues it once and never retries an unfinished continuation", async () => {
  const prepared = cpuPlanningInput();
  const local = JSON.parse(JSON.stringify(generateRulesPlan(prepared)));
  const first = ownedSolveStage(await packOwnedPlanningValue(prepared), 4);
  assertEquals((await first.advance()).dispatch?.phase, "solve", "the first request ends with the selection saved, not assembled");
  const packet = first.updates[0].payload;
  const saved = await unpackOwnedPlanningValue<{ search_continuation: { solved: SolvedRulesInput; claimed_fence: number } }>(packet);
  assertEquals(saved.search_continuation.claimed_fence, 4);
  assertEquals(saved.search_continuation.solved.search?.continuation, null);

  const second = ownedSolveStage(packet, 5);
  assertEquals((await second.advance()).dispatch?.phase, "assemble");
  const continued = await unpackOwnedPlanningValue<SolvedRulesInput>(second.updates[0].payload);
  assert(continued.search?.continuation && "termination" in continued.search.continuation);
  assertEquals(JSON.parse(JSON.stringify(assembleRulesPlan(continued))), local, "hosted stages and local execution publish the same plan");

  // The fence moved twice: an earlier continuation request was killed or lost.
  const late = ownedSolveStage(packet, 6);
  assertEquals((await late.advance()).dispatch?.phase, "assemble");
  const abandoned = await unpackOwnedPlanningValue<SolvedRulesInput>(late.updates[0].payload);
  assertEquals(abandoned.search?.continuation?.outcome, "abandoned");
  assertEquals(abandoned.selection, saved.search_continuation.solved.selection);

  // Storage that cannot hold the continuation sends the first selection on to assembly.
  const refused = ownedSolveStage(await packOwnedPlanningValue(prepared), 4, true);
  assertEquals((await refused.advance()).dispatch?.phase, "assemble");
  const kept = await unpackOwnedPlanningValue<SolvedRulesInput>(refused.updates[0].payload);
  assertEquals(kept.search?.continuation?.outcome, "failed");
  assertEquals(kept.selection, saved.search_continuation.solved.selection);
});
