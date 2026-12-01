import { assert, assertAlmostEquals, assertEquals } from "@std/assert";
import { syntheticHome, withPool } from "../../../tests/planner-contracts/synthetic.ts";
import { runRulesPlanner } from "./run-rules-planner.ts";
import { actionablePlanningWarnings } from "./planner/planning-warnings.ts";
import { poolPhysics, poolSourceRange } from "./planner/pool-physics.ts";
import { validateHeaterSource, WATER_KWH_PER_M3_K } from "./planner/device-models.ts";
import type { PoolDynamics } from "./planner/pool-response.ts";

// User requirement, 1 December 2026: planning must not fail because of an
// arbitrary logical error. A household's learned pool source reached zero steady
// heat at the highest draw its fit had seen; the plan then used a slightly higher
// draw, the model failed a consistency check, and the pool was left out of every
// quarter of the plan and the savings estimate went blank.
//
// Everything below is synthetic. The source is placed where a fit that cannot
// tell recovery speeds apart places it: no steady heat left at 3,000 W.
const LOSS_PER_KWH = 0.0025, COVERED_KW = 3;
function home(heaterW: number) {
  const s = withPool(syntheticHome(16));
  const heat = 4 / (s.pool!.volume_m3 * WATER_KWH_PER_M3_K);
  const state = { at: s.captured_at, pending_heat_kwh: 0, source_depletion_kwh: 20 };
  const dynamics: PoolDynamics = {
    version: 2, response_time_constant_h: 0.5, heat_c_per_kwh: heat,
    source: { recovery_rate_per_h: LOSS_PER_KWH * COVERED_KW, heat_loss_c_per_kwh_per_kwh: LOSS_PER_KWH * heat },
    idle_c_per_h: -0.02, reference_c: 28, sample_count: 400, rmse_c: 0.03, instantaneous_rmse_c: 0.04, constant_gain_rmse_c: 0.03,
    recovery_evidence: { restarts: 4, shortest_off_h: 1, longest_off_h: 30, profile: [], minimum_at_search_boundary: false,
      steady_heat_fraction_at_observed_peak: 0 },
    initial_state: state, state,
  };
  s.pool_model = { ...s.pool_model!, thermal_dynamics: dynamics, pending_heat_kwh: 0, source_depletion_kwh: 20 };
  s.device_models.find(m => m.key === "synthetic_pool")!.active_power_w = heaterW;
  return s;
}
const poolNotes = (s: ReturnType<typeof home>) => {
  const plan = runRulesPlanner({ snapshot: s, now: s.captured_at, price_archive: [] }).plan;
  return { plan, notes: actionablePlanningWarnings(plan.planning_warnings ?? []).filter(w => w.scope === "pool") };
};

Deno.test("a learned pool source within the draw it covers is published exactly as fitted", () => {
  const s = home(2900);
  assertEquals(poolPhysics(s).heater.source, { recovery_rate_per_h: LOSS_PER_KWH * COVERED_KW, heat_loss_per_kwh: LOSS_PER_KWH });
  assertEquals(poolSourceRange(s), null);
  const { plan, notes } = poolNotes(s);
  assertEquals(plan.pool!.planning_basis, "thermal");
  assertEquals(notes, []);
});

Deno.test("a pool planned above the draw its learned source covers is still planned, at the slowest recovery that draw allows", () => {
  const s = home(3600);
  const { heater } = poolPhysics(s);
  // The loss per kWh is the measured one; only the recovery speed, which the fit could not tell apart, moves.
  assertEquals(heater.source!.heat_loss_per_kwh, LOSS_PER_KWH);
  assertAlmostEquals(heater.source!.recovery_rate_per_h, LOSS_PER_KWH * 3.6, 1e-7);
  assert(heater.source!.recovery_rate_per_h > LOSS_PER_KWH * 3.6, "steady heat stays positive at the planned draw");
  validateHeaterSource(heater);
  const range = poolSourceRange(s)!;
  assertEquals(range.planned_w, 3600);
  assertAlmostEquals(range.covered_w, 3000, 1e-9);

  const { plan, notes } = poolNotes(s);
  assertEquals(plan.status, "ready");
  assertEquals(plan.pool!.planning_basis, "thermal", "the pool keeps its own schedule and temperature forecast");
  const slots = plan.plans.priority.slots;
  assert(slots.every(q => typeof q.pool_permitted === "boolean"), "every quarter carries a pool instruction");
  assert(slots.every(q => q.device_commands!.synthetic_pool.type !== "unavailable"));
  assert(slots.some(q => q.pool_permitted), "a pool four degrees under its target is heated");
  assertEquals(notes.map(w => w.code), ["pool_source_range"]);
  assertEquals(notes[0].message, "Pool heater: planned at 3,600 W, above the 3,000 W its learned ground-source model covers.");
  assertEquals(notes[0].evidence, { planned_w: 3600, covered_w: 3000 });
});

Deno.test("a draw exactly at the edge of the learned source is planned too", () => {
  // At the edge the fitted source has no steady heat at all; the former check rejected it.
  const s = home(3000);
  validateHeaterSource(poolPhysics(s).heater);
  assertEquals(poolNotes(s).plan.pool!.planning_basis, "thermal");
});
