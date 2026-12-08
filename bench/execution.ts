import { canonicalJson, sha256, type BenchCase } from "../src/lib/planner-bench/case.ts";
import { caseHousehold, type Household } from "../src/lib/planner-bench/household.ts";
import { laneParts, type LaneId } from "../src/lib/planner-bench/lanes.ts";
import { plannerCriteriaFingerprint, plannerInputsFingerprint } from "../src/lib/planner-bench/score.ts";
import type { CriteriaOverrides, PlanRecord } from "../src/lib/planner-bench/types.ts";

export const ADAPTER_VERSION = 10;
type Generation = `ready-wasm-v${2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10}`;
/** What a version's first search hands on when it ran out of work: the score its one continuation must beat. */
export interface BenchContinuation { first_score_sek: number; minimum_gain_sek: number }
export interface LoadedPlanner {
  generation: Generation;
  /** The plan the version publishes, in one process: its first search and, where
   * the version continues a cut-off search, that continuation. */
  plan(c: BenchCase, household: Household, scale?: number, criteria?: CriteriaOverrides): { record: PlanRecord; cpuMs: number };
  /** The same plan in the requests production makes it in. `first` offers a
   * continuation only when this version has one and its search ran out;
   * `continued` returns null to keep the first record. Versions from before
   * the continuation never offer one, so they plan in one request as before. */
  first(c: BenchCase, household: Household, scale?: number, criteria?: CriteriaOverrides): { record: PlanRecord; cpuMs: number; continuation: BenchContinuation | null };
  continued(c: BenchCase, household: Household, offer: BenchContinuation, scale?: number, criteria?: CriteriaOverrides): { record: PlanRecord | null; cpuMs: number };
}

/** Hold out inferred driving during the case from every version's planner process. */
export function planningCase(c: BenchCase): BenchCase {
  const actual = c.recorded.actual;
  if (!actual || actual.ev_usage_kwh === undefined) return c;
  const { ev_usage_kwh: _outcome, ...household } = actual;
  return { ...c, recorded: { ...c.recorded, actual: household } };
}

export function adaptPlanner(candidate: typeof import("./wasm-planner.ts"),
  planner: Awaited<ReturnType<typeof candidate.loadWasmCandidate>>): LoadedPlanner {
  const version = /^wasm-v(10|[2-9]):/.exec(planner.version);
  if (!version) throw new Error("Unsupported native planner generation");
  type Candidate = typeof planner & Partial<Pick<Awaited<ReturnType<typeof import("./wasm-planner.ts").loadWasmCandidate>>, "continuePlan">>;
  const native = planner as Candidate;
  const stamped = (record: PlanRecord, problem: ReturnType<typeof candidate.readyProblem>, scale: number, criteria: CriteriaOverrides): PlanRecord => ({
    ...record,
    planner_rules: plannerInputsFingerprint(problem.rules, "service_guard" in problem ? problem.service_guard : undefined),
    planner_criteria: plannerCriteriaFingerprint(criteria),
    valuation: { scale, pool: "none", ev: "none", battery: "none" },
  });
  const water = (c: BenchCase, household: Household) => candidate.hotWaterContext?.(c, household) ?? null;
  const loaded: LoadedPlanner = {
    generation: `ready-wasm-v${version[1]}` as Generation,
    first(c, household, scale = 1, criteria = {}) {
      const problem = candidate.readyProblem(c, household, criteria);
      const result = planner.plan(problem, water(c, household)) as ReturnType<typeof planner.plan> & { continuation?: BenchContinuation | null };
      return { record: stamped(result.record, problem, scale, criteria), cpuMs: result.elapsed_ms,
        continuation: native.continuePlan ? result.continuation ?? null : null };
    },
    continued(c, household, offer, scale = 1, criteria = {}) {
      if (!native.continuePlan) throw new Error("This planner version has no search continuation");
      const problem = candidate.readyProblem(c, household, criteria);
      const result = native.continuePlan(problem, water(c, household), offer);
      return { record: result.record && stamped(result.record, problem, scale, criteria), cpuMs: result.elapsed_ms };
    },
    plan(c, household, scale = 1, criteria = {}) {
      const first = loaded.first(c, household, scale, criteria);
      if (!first.continuation) return { record: first.record, cpuMs: first.cpuMs };
      const next = loaded.continued(c, household, first.continuation, scale, criteria);
      return { record: next.record ?? first.record, cpuMs: first.cpuMs + next.cpuMs };
    },
  };
  return loaded;
}

export function benchInputHash(c: BenchCase, generation: Generation, lane: LaneId, rules: CriteriaOverrides): Promise<string> {
  const { origin: _origin, recorded: { recorded_at: _at, ...recorded }, ...dataset } = c;
  return sha256(canonicalJson({ dataset, recorded, household: caseHousehold(c), adapter: ADAPTER_VERSION,
    generation, lane: laneParts(lane), planner_rules: rules }));
}
