import type { OptimisationPlan } from "./planner/planning-contracts.ts";

/**
 * Keys a schema 9 or 10 plan carries beside the schedule it shares with
 * `execution_plan`. Everything else at the top level is the execution plan.
 * The descriptive thermal projection can be top-level only or shared by both.
 */
const TOP_LEVEL_ONLY = ["schema_version", "operating_scope", "battery_execution", "execution_plan", "thermal_projection"] as const;

/** Storage metadata only: receipt delivery removes it before returning a plan. */
type StoredPlan<T extends OptimisationPlan> = T & { stored_execution_plan_thermal_projection?: true };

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
  if (plan.schema_version < 9 || !plan.execution_plan) return plan;
  const execution = derivedExecutionPlan(plan);
  const includesProjection = !sameJson(plan.execution_plan, execution);
  if (includesProjection && (!Object.prototype.hasOwnProperty.call(plan, "thermal_projection") ||
      !sameJson(plan.execution_plan, { ...execution, thermal_projection: plan.thermal_projection }))) return plan;
  const { execution_plan: _derived, ...stored } = plan;
  return { ...stored, ...(includesProjection ? { stored_execution_plan_thermal_projection: true } : {}) } as T;
}

/** Restores the `execution_plan` that `storedPlan` left out. */
export function expandStoredPlan<T extends OptimisationPlan>(plan: T): T {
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
