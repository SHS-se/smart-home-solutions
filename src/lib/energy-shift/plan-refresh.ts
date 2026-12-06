import { isOptimisationPlan } from './contracts.ts';
import type { HaRuntimeRow } from './ha-runtime.ts';
import { expandStoredPlan } from '../../../supabase/functions/_shared/stored-plan.ts';

/** A readable HA report must survive an unreadable plan payload. */
export function readPlanRefresh<T extends HaRuntimeRow & { plan: unknown }>(row: T | null) {
  const runtime: HaRuntimeRow | null = row ? {
    plan_id: row.plan_id,
    ha_runtime: row.ha_runtime,
    ha_runtime_received_at: row.ha_runtime_received_at,
  } : null;
  // Storage may omit the identical execution copy. All portal consumers, including
  // replay downloads, receive the exact published plan without storage metadata.
  const current = row && isOptimisationPlan(row.plan) ? { ...row, plan: expandStoredPlan(row.plan) } : null;
  return { current, runtime, unsupported: row !== null && current === null };
}

/** Supabase/PostgREST errors are plain objects, not necessarily Error instances. */
export function planRefreshError(error: unknown): string {
  if (typeof error === 'string' && error.trim()) return error;
  if (error && typeof error === 'object' && 'message' in error
    && typeof error.message === 'string' && error.message.trim()) return error.message;
  return 'The energy plan could not be refreshed. Please try again.';
}
