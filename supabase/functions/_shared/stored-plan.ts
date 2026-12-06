import type { OptimisationPlan } from "./planner/planning-contracts.ts";

/**
 * Keys a schema 9 or 10 plan carries beside the schedule it shares with
 * `execution_plan`. Everything else at the top level is the execution plan.
 * The descriptive thermal projection can be top-level only or shared by both.
 */
const TOP_LEVEL_ONLY = ["schema_version", "operating_scope", "battery_execution", "execution_plan", "thermal_projection"] as const;

/** Storage metadata only: receipt delivery removes it before returning a plan. */
type StoredPlan<T extends OptimisationPlan> = T & { stored_execution_plan_thermal_projection?: true };

/**
 * Marks a scenario whose schedule is exactly the executed one's. The rules
 * planner's cost scenario is the selected schedule under another label, a
 * second copy of about 1.5 MB in every stored plan (6 December 2026).
 */
const SAME_SLOTS = "stored_slots_from_priority";

/** The execution plan a schema 9 plan's own top level describes. */
export function derivedExecutionPlan(plan: OptimisationPlan): OptimisationPlan {
  const { stored_execution_plan_thermal_projection: _storage, ...published } = plan as StoredPlan<OptimisationPlan>;
  const execution: Record<string, unknown> = { ...published };
  for (const key of TOP_LEVEL_ONLY) delete execution[key];
  return { ...execution, schema_version: 8 } as OptimisationPlan;
}

/**
 * The form of a plan written to `energy_optimisation_current.plan`.
 *
 * A schema 9 plan repeats its whole schedule in `execution_plan`, which
 * doubles the multi-megabyte JSONB write that must finish inside the API
 * statement timeout. Storage leaves the copy out only when it is exactly the
 * top level, so nothing is lost; any divergence is stored as generated. The
 * current planner includes its thermal projection in both copies, whereas
 * earlier stored plans omitted it from execution. A storage marker preserves
 * that distinction on receipt recovery. Home Assistant receives the complete
 * generated plan, never the stored form or its marker.
 */
export function storedPlan<T extends OptimisationPlan>(plan: T): T {
  return withSharedSlots(withoutExecutionCopy(plan));
}

function withoutExecutionCopy<T extends OptimisationPlan>(plan: T): T {
  if (plan.schema_version < 9 || !plan.execution_plan) return plan;
  const execution = derivedExecutionPlan(plan);
  const includesProjection = !sameJson(plan.execution_plan, execution);
  if (includesProjection && (!Object.prototype.hasOwnProperty.call(plan, "thermal_projection") ||
      !sameJson(plan.execution_plan, { ...execution, thermal_projection: plan.thermal_projection }))) return plan;
  const { execution_plan: _derived, ...stored } = plan;
  return { ...stored, ...(includesProjection ? { stored_execution_plan_thermal_projection: true } : {}) } as T;
}

/**
 * Leaves out a scenario's schedule that is exactly the executed one. Only the
 * top level is stored once `execution_plan` is left out, so a plan that still
 * carries its execution copy is stored as generated.
 */
function withSharedSlots<T extends OptimisationPlan>(plan: T): T {
  if (plan.schema_version < 9 || plan.execution_plan || !plan.plans?.priority) return plan;
  const priority = plan.plans.priority.slots;
  let plans: Record<string, unknown> | null = null;
  for (const [key, scenario] of Object.entries(plan.plans)) {
    if (key === "priority" || !scenario || !Array.isArray(scenario.slots) || !sameJson(scenario.slots, priority)) continue;
    const { slots: _shared, ...rest } = scenario;
    plans = { ...(plans ?? plan.plans), [key]: { ...rest, [SAME_SLOTS]: true } };
  }
  return plans ? { ...plan, plans } as T : plan;
}

/** Restores the scenario schedules `storedPlan` shared with the executed one. */
function withOwnSlots<T extends OptimisationPlan>(plan: T): T {
  const scenarios = plan.plans as unknown as Record<string, Record<string, unknown>> | undefined;
  if (!scenarios || !Object.values(scenarios).some((scenario) => scenario?.[SAME_SLOTS] === true)) return plan;
  const plans = Object.fromEntries(Object.entries(scenarios).map(([key, scenario]) => {
    if (scenario?.[SAME_SLOTS] !== true) return [key, scenario];
    const { [SAME_SLOTS]: _marker, ...rest } = scenario;
    return [key, { ...rest, slots: scenarios.priority?.slots }];
  }));
  return { ...plan, plans } as T;
}

/** Restores what `storedPlan` left out: shared scenario schedules, then the `execution_plan`. */
export function expandStoredPlan<T extends OptimisationPlan>(stored: T): T {
  const plan = withOwnSlots(stored);
  if (plan.schema_version < 9 || plan.execution_plan) return plan;
  const { stored_execution_plan_thermal_projection: includesProjection, ...published } = plan as StoredPlan<T>;
  return { ...published, execution_plan: { ...derivedExecutionPlan(plan),
    ...(includesProjection ? { thermal_projection: plan.thermal_projection } : {}) } } as T;
}

/** Equality of the JSON the two values serialize to. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a === "number" && typeof b === "number") return JSON.stringify(a) === JSON.stringify(b);
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) {
    return jsonScalar(a) === jsonScalar(b);
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((value, index) => sameJson(value ?? null, b[index] ?? null));
  }
  const left = present(a as Record<string, unknown>);
  const right = present(b as Record<string, unknown>);
  return left.length === right.length &&
    left.every((key) => Object.prototype.hasOwnProperty.call(b, key) && sameJson((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]));
}

const present = (value: Record<string, unknown>) =>
  Object.keys(value).filter((key) => value[key] !== undefined && typeof value[key] !== "function");

const jsonScalar = (value: unknown) => value === undefined ? undefined : JSON.stringify(value);
