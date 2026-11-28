import type { ModelDatabase } from "./device-model-store.ts";
import type { OwnedPlanningOwner } from "./owned-planning-contract.ts";
import { historicalIrradiancePoints, MAX_HISTORICAL_IRRADIANCE_DAYS } from "./solar-irradiance.ts";

/** A finite pass over received native gaps, never a wait for provider coverage. */
export interface PlanningIrradianceCursor { room: number; after: string | null; complete: boolean }
interface Window { complete: false; room: number; room_key: string; binding: string; from_at: string; to_at: string }
export interface PlanningIrradianceResult {
  cursor: PlanningIrradianceCursor;
  missing?: { room_key: string; from_at: string; reason: string; late: boolean };
}

/** Only the analysis-only archive loader may supply canonical source repair.
 * The mixed current forecast cache must never supply these observations. */
export async function advancePlanningIrradianceRepair(db: ModelDatabase, owner: OwnedPlanningOwner,
  cursor: PlanningIrradianceCursor, captureCursor: number, toAt: string,
  location: { latitude: number; longitude: number },
  slice?: { cursor: number; fence: number },
): Promise<PlanningIrradianceResult | null> {
  const scope = { p_home_id: owner.home_id, p_job_id: owner.job_id, p_fence: owner.fence,
    p_capture_cursor: captureCursor, p_runtime_cursor: slice?.cursor ?? null, p_slice_fence: slice?.fence ?? null };
  const rpc = async <T>(name: string, args: Record<string, unknown>) => {
    const { data, error } = await db.rpc(name, { ...scope, ...args });
    if (error) throw new Error(`${name}: ${error.message}`);
    return data as T;
  };
  const work = await rpc<Window | { complete: true } | null>("get_energy_planning_irradiance_work", {
    p_room: cursor.room, p_after: cursor.after, p_to: toAt,
  });
  if (!work) return null;
  if (work.complete) return { cursor: { ...cursor, complete: true } };
  const from = Date.parse(work.from_at), to = Date.parse(work.to_at);
  if (!Number.isSafeInteger(work.room) || work.room < cursor.room || !work.room_key || !work.binding ||
      !Number.isFinite(from) || !Number.isFinite(to) || to <= from || to > Date.parse(toAt) ||
      to - from > MAX_HISTORICAL_IRRADIANCE_DAYS * 86_400_000 ||
      work.room === cursor.room && cursor.after !== null && to <= Date.parse(cursor.after)) {
    throw new Error("Invalid planning irradiance source window");
  }
  const next = { room: work.room, after: work.to_at, complete: false };
  // A failed/partial provider window gets no second turn in this capture.
  // Later captures retry through the normal provider cache expiry.
  try {
    const points = await historicalIrradiancePoints({ supabase: db, ...location,
      from: work.from_at, to: work.to_at });
    if (points === null) return { cursor: next,
      missing: { room_key: work.room_key, from_at: work.from_at, reason: "Historical solar analysis is unavailable.", late: false } };
    const applied = await rpc<{ patched: number; missing_from: string | null } | null>("repair_energy_planning_irradiance", {
      p_room_key: work.room_key, p_binding: work.binding, p_from: work.from_at, p_to: work.to_at, p_points: points,
    });
    if (!applied) return null;
    // Analysis stamps end their preceding-hour means. A missing interval that
    // starts at/after the latest point is a normal unpublished tail, regardless
    // of its duration. A hole within the available prefix has different provenance.
    const lastAnalysisEnd = points.reduce((latest, point) => Math.max(latest, point.t), -Infinity);
    const late = points.length > 0 && applied.missing_from !== null && Date.parse(applied.missing_from) >= lastAnalysisEnd;
    return { cursor: next, ...(applied.missing_from ? { missing: { room_key: work.room_key,
      from_at: applied.missing_from, reason: late ? "The newest historical solar analysis hours have not arrived."
        : "Historical solar analysis has missing hours within the captured source window.", late } } : {}) };
  } catch (error) {
    return { cursor: next, missing: { room_key: work.room_key, from_at: work.from_at,
      reason: error instanceof Error ? error.message : String(error), late: false } };
  }
}
