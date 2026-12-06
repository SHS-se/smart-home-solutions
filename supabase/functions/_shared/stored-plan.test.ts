import { assert, assertEquals, assertStrictEquals } from "jsr:@std/assert@1";
import { isOptimisationPlan } from "../../../src/lib/energy-shift/contracts.ts";
import type { OptimisationPlan } from "./planner/planning-contracts.ts";
import { derivedExecutionPlan, expandStoredPlan, storedPlan } from "./stored-plan.ts";

const fixture = JSON.parse(await Deno.readTextFile(
  new URL("../../../contracts/ha-api/fixtures/schema-9-mixed-mode-plan.json", import.meta.url),
)).plan as OptimisationPlan;

const thermalProjection: NonNullable<OptimisationPlan["thermal_projection"]> = {
  source: "synthetic_season_fixture", season: "winter", slot_minutes: 15,
  starts: [], outdoor_temperature_c: [], planned_total_power_w: [], unplanned_total_power_w: [], zones: [],
};

Deno.test("stored schema 9 plans leave out the execution copy and restore it exactly", () => {
  const generated = { ...fixture, thermal_projection: thermalProjection };
  assertEquals(derivedExecutionPlan(generated), fixture.execution_plan);
  const stored = storedPlan(generated);
  assert(!("execution_plan" in stored));
  assert(JSON.stringify(stored).length < JSON.stringify(generated).length * 0.6);
  assertEquals(expandStoredPlan(stored), generated);
  // Portal readers accept the stored form and still reject a broken copy.
  assert(isOptimisationPlan(stored));
  assert(isOptimisationPlan(generated));
  assert(!isOptimisationPlan({ ...stored, execution_plan: { schema_version: 9 } }));
});

Deno.test("stored plans compact the thermal projection shared by the planner and execution copy losslessly", () => {
  // Synthetic projection: the rules planner includes this in both copies before publication.
  const generated = { ...fixture, thermal_projection: thermalProjection,
    execution_plan: { ...fixture.execution_plan!, thermal_projection: thermalProjection } };
  const stored = storedPlan(generated);
  assert(!("execution_plan" in stored));
  assert(JSON.stringify(stored).length < JSON.stringify(generated).length * 0.6);
  const persisted = JSON.parse(JSON.stringify(stored)) as OptimisationPlan;
  assertEquals(expandStoredPlan(persisted), generated, "Receipt recovery restores the exact generated plan");
  assert(isOptimisationPlan(persisted), "The portal accepts the compact stored form");
  assertEquals(storedPlan(expandStoredPlan(persisted)), persisted);
});

Deno.test("a different execution thermal projection is retained exactly", () => {
  const generated = { ...fixture, thermal_projection: thermalProjection,
    execution_plan: { ...fixture.execution_plan!, thermal_projection: { ...thermalProjection, season: "summer" as const } } };
  assertStrictEquals(storedPlan(generated), generated);
  assertStrictEquals(expandStoredPlan(generated), generated);
});

Deno.test("a divergent execution plan is stored unchanged", () => {
  const priority = fixture.execution_plan!.plans.priority;
  const diverged = { ...fixture, execution_plan: { ...fixture.execution_plan!,
    plans: { ...fixture.execution_plan!.plans, priority: { ...priority, status: "incomplete" as const } } } };
  assertStrictEquals(storedPlan(diverged), diverged);
  // Keys only the execution copy carries are divergence too.
  const extra = { ...fixture, execution_plan: { ...fixture.execution_plan!, battery_execution: fixture.battery_execution ?? {} } } as OptimisationPlan;
  assertStrictEquals(storedPlan(extra), extra);
});

Deno.test("comparison follows serialized JSON, and older schemas are untouched", () => {
  const withUndefined = { ...fixture, execution_plan: { ...fixture.execution_plan!, fixed_plan: undefined } };
  assert(!("execution_plan" in storedPlan(withUndefined)));
  const v8 = fixture.execution_plan!;
  assertStrictEquals(storedPlan(v8), v8);
  assertStrictEquals(expandStoredPlan(v8), v8);
  assertStrictEquals(expandStoredPlan(fixture), fixture);
});

Deno.test("a scenario with exactly the executed schedule is stored once and restored exactly", () => {
  // The rules planner's cost scenario is the selected schedule under another label.
  const plans = fixture.execution_plan!.plans;
  const generated = { ...fixture, thermal_projection: thermalProjection,
    plans: { ...fixture.plans, cost: { ...plans.cost, slots: plans.priority.slots } } } as OptimisationPlan;
  generated.execution_plan = derivedExecutionPlan(generated);
  const stored = storedPlan(generated);
  const persisted = JSON.parse(JSON.stringify(stored)) as OptimisationPlan;
  assert(!("slots" in persisted.plans.cost), "the copy is left out");
  assert(Array.isArray(persisted.plans.baseline.slots), "a schedule of its own is kept");
  assert(JSON.stringify(persisted).length < JSON.stringify(storedPlan({ ...generated,
    plans: { ...generated.plans, cost: { ...generated.plans.cost, slots: [] } } } as OptimisationPlan)).length + 200);
  assertEquals(expandStoredPlan(persisted), generated, "receipt recovery and the portal get the exact generated plan");
  assert(isOptimisationPlan(persisted), "the portal accepts the stored form before restoring it");
  assertEquals(storedPlan(expandStoredPlan(persisted)), persisted);
  // A scenario whose schedule differs is stored as generated.
  const differs = { ...generated, plans: { ...generated.plans,
    cost: { ...generated.plans.cost, slots: generated.plans.cost.slots.slice(1) } } } as OptimisationPlan;
  differs.execution_plan = derivedExecutionPlan(differs);
  assertEquals(storedPlan(differs).plans.cost.slots, differs.plans.cost.slots);
});
