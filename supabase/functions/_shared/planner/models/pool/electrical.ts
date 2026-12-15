/** Pool ON electricity, independent of fitted thermal response and recovered heat.
 *
 * Two quantities, never one figure doing both jobs:
 *
 * - the **expected draw**, what the equipment is measured to draw while it
 *   runs at its present power settings. It is the electricity a plan forecasts
 *   and the electricity its temperature projection turns into heat;
 * - the **reservation**, the most an ON command may draw, which electrical
 *   admission must fit under the import limit. The home supplies it as each
 *   device's `active_power_w`: the greatest draw it has recorded, the same
 *   retained bound its own executor admits against.
 *
 * The expected draw is a measured operating point chosen by
 * `resolvePoolOperatingDraw` (operating-draw.ts): the point for the settings
 * the home reports, else the point that ran most recently, never above the
 * bound. Only with no usable point does the reservation stand in for it, and
 * the plan says so.
 */
import type { OptimisationSnapshot } from "../../planning-contracts.ts";
import { operatingPoint } from "../../device-models.ts";
import { deviceMembers, allocateDevicePower } from "../../device-power-allocation.ts";
import { poolHeaters } from "../../pool-devices.ts";
import type { PoolOperatingDraw } from "./operating-draw.ts";
export { resolvePoolOperatingDraw, type PoolOperatingDraw } from "./operating-draw.ts";
// Thermal dynamics, water state and comfort intent are deliberately absent.
type PoolElectricalInput = Pick<OptimisationSnapshot, "device_models" | "device_physics"> & {
  pool_model?: { operating_draw?: PoolOperatingDraw | null } | null;
};
const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
const positive = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

interface PoolElectricalDraw { compressor_w: number; auxiliary_w: number; member_w: Record<string, number> }

function pool(snapshot: PoolElectricalInput) {
  const members = snapshot.device_models.filter(m => m.planning_service === "pool");
  const keys = new Set(poolHeaters(members).map(m => m.key));
  return { heaters: members.filter(m => keys.has(m.key)), others: members.filter(m => !keys.has(m.key)) };
}

/** Expected ON electricity: a measured operating point, else the supported ON
 * draw. An assumed point is capped at each device's bound. A device fact,
 * never a historical duty average or a thermal fit. */
export function poolElectricalDemand(snapshot: PoolElectricalInput): PoolElectricalDraw {
  const { heaters, others } = pool(snapshot);
  const supplied = snapshot.device_physics?.pool?.heater;
  const draw = supplied ? undefined : snapshot.pool_model?.operating_draw;
  const measured = draw?.member_w;
  // The point for the reported settings is used as measured. A point standing
  // in for unmeasured settings is an assumption, and never exceeds the bound.
  const assumed = draw !== undefined && draw !== null && draw.basis !== "reported_settings";
  const figure = (m: { key: string; active_power_w: number | null }) =>
    assumed && positive(m.active_power_w) ? Math.min(measured![m.key], m.active_power_w) : measured![m.key];
  // A device without a measured draw is expected at its own bound.
  const expected = (m: { key: string; active_power_w: number | null }) =>
    positive(measured?.[m.key]) ? figure(m) : m.active_power_w ?? 0;
  const compressor = supplied ? operatingPoint(supplied, supplied.selected_setting).electric_w : sum(heaters.map(expected));
  const auxiliary = supplied?.auxiliary_w ?? sum(others.map(expected));
  const member_w: Record<string, number> = {};
  const allocate = (group: typeof heaters, total: number) => {
    if (measured && group.every(m => positive(measured[m.key]))) for (const m of group) member_w[m.key] = expected(m);
    else allocateDevicePower(deviceMembers(group, total), total, member_w);
  };
  allocate(heaters, compressor);
  allocate(others, auxiliary);
  return { compressor_w: compressor, auxiliary_w: auxiliary, member_w };
}

/** The most an ON command may draw, which electrical admission reserves.
 * Supplied equipment physics state their own operating point; otherwise the
 * home's retained bound per device. Never below the expected draw. */
export function poolElectricalReservation(snapshot: PoolElectricalInput): { compressor_w: number; auxiliary_w: number } {
  const expected = poolElectricalDemand(snapshot);
  if (snapshot.device_physics?.pool?.heater) return { compressor_w: expected.compressor_w, auxiliary_w: expected.auxiliary_w };
  const { heaters, others } = pool(snapshot);
  return { compressor_w: Math.max(expected.compressor_w, sum(heaters.map(m => m.active_power_w ?? 0))),
    auxiliary_w: Math.max(expected.auxiliary_w, sum(others.map(m => m.active_power_w ?? 0))) };
}

/** The most a pool heater can draw on average at any supported setting, the
 * upper bound on electricity during time it was not metered. Not the selected
 * setting: the unmetered time may have run at another one. */
export function poolElectricalCeilingW(snapshot: PoolElectricalInput): number {
  const supplied = snapshot.device_physics?.pool?.heater;
  if (supplied) return Math.max(...supplied.operating_points.map(point => point.electric_w));
  return poolElectricalReservation(snapshot).compressor_w;
}
