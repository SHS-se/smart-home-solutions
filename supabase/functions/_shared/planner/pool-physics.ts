import type { OptimisationSnapshot } from "./planning-contracts.ts";
import { DeviceModelError, parseHeaterResponse, publishHeater, WATER_KWH_PER_M3_K, type HeatPumpResponse, type PoolSourceModel, type PublishedHeater, type ThermalStoreModel } from "./device-models.ts";
import { poolElectricalDemand, poolElectricalReservation } from "./models/pool/electrical.ts";
import { validatePoolDynamics, type PoolDynamics } from "./pool-response.ts";

type PoolFacts = Pick<OptimisationSnapshot, "pool" | "pool_model" | "device_models" | "device_physics">;
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const sum = (v: number[]) => v.reduce((a, b) => a + b, 0);
function fail(message: string): never { throw new DeviceModelError(message); }

/** The share of steady heat left at the planned draw once the source is planned beyond its learned range. */
const SOURCE_STEADY_MARGIN = 1e-6;
export interface PoolSourceRange {
  /** The heater's draw in this plan, in watts. */
  planned_w: number;
  /** The highest draw the learned source keeps delivering heat at, in watts. */
  covered_w: number;
}

/** The learned source as this plan uses it.
 *
 * The fit cannot tell recovery speeds apart on ordinary data, so it takes the
 * slowest one that still delivers heat at the highest draw it saw. A plan can
 * need a higher draw than that: a raised power setting, or the greatest
 * recorded draw standing in for a setting not yet measured. The same rule then
 * applies at the planned draw. This is the most cautious source the model
 * supports there; any slower recovery has no steady heat left to plan with.
 * A source within its learned range is published exactly as fitted.
 *
 * This used to be a rejection, which left the pool out of the plan and blanked
 * the savings estimate. Never restore it as one. */
function plannedSource(dynamics: PoolDynamics, response: HeatPumpResponse, compressorW: number): { source: PoolSourceModel | null; range: PoolSourceRange | null } {
  if (!dynamics.source) return { source: null, range: null };
  const peak = response.kind === 'bergvarme' ? Math.max(1, ...response.startup.map(p => p.electric_fraction)) : 1;
  const loss = dynamics.source.heat_loss_c_per_kwh_per_kwh / dynamics.heat_c_per_kwh;
  const fitted = dynamics.source.recovery_rate_per_h;
  const steadyLoss = loss * compressorW * peak / 1000;
  if (steadyLoss < fitted) return { source: { recovery_rate_per_h: fitted, heat_loss_per_kwh: loss }, range: null };
  return { source: { recovery_rate_per_h: steadyLoss / (1 - SOURCE_STEADY_MARGIN), heat_loss_per_kwh: loss },
    range: { planned_w: compressorW, covered_w: fitted / (loss * peak) * 1000 } };
}

/** Whether this plan draws more than the learned source covers, for the note that says so. */
export function poolSourceRange(snapshot: PoolFacts): PoolSourceRange | null {
  const measured = snapshot.pool_model;
  if (snapshot.device_physics?.pool || !measured?.heater_response || !measured.thermal_dynamics) return null;
  return plannedSource(measured.thermal_dynamics, parseHeaterResponse(measured.heater_response), poolElectricalDemand(snapshot).compressor_w).range;
}

/** One publication boundary for live, replay and browser models. No I/O or fit. */
export function poolPhysics(snapshot: PoolFacts): { store: ThermalStoreModel; heater: PublishedHeater } {
  const supplied = snapshot.device_physics?.pool;
  if (supplied) return { store: supplied.store, heater: publishHeater(supplied.heater) };
  const measured = snapshot.pool_model;
  if (!snapshot.pool || !measured?.heater_response) fail("Pool physical response model is unavailable");
  const response = parseHeaterResponse(measured.heater_response);
  // Heat follows the electricity the equipment is expected to draw; admission
  // reserves the home's bound on it, which a measured operating point never lowers.
  const { compressor_w: compressor, auxiliary_w: auxiliary } = poolElectricalDemand(snapshot);
  const bound = poolElectricalReservation(snapshot);
  const reservation = bound.compressor_w > compressor || bound.auxiliary_w > auxiliary ? { reservation: bound } : {};
  const capacity = snapshot.pool.volume_m3 * WATER_KWH_PER_M3_K;
  if (!(compressor > 0) || !(capacity > 0)) fail("Pool compressor input and water capacity must be positive");
  const dynamics = measured.thermal_dynamics;
  if (dynamics) {
    validatePoolDynamics(dynamics);
    const { source } = plannedSource(dynamics, response, compressor);
    const startup = response.kind === 'steady' ? response : { ...response,
      startup: response.startup.map(p => ({ ...p, heat_fraction: p.electric_fraction })) };
    const heater = { compressor_w: compressor, auxiliary_w: auxiliary, heat_w: dynamics.heat_c_per_kwh * capacity * compressor,
      ...reservation, response: startup, ...(source ? { source } : {}) };
    return { store: { capacity_kwh_per_c: capacity, response_time_constant_h: dynamics.response_time_constant_h,
      loss: { kind: 'measured', points: [{ at_c: dynamics.reference_c, c_per_h: dynamics.idle_c_per_h }] } }, heater };

  }
  const points = (measured.response ?? []).flatMap(b => finite(b.idle_c_per_h) ? [{ at_c: b.at_c, c_per_h: b.idle_c_per_h }] : []).sort((a, b) => a.at_c - b.at_c);
  const gains = (measured.response ?? []).filter(b => finite(b.heat_c_per_kwh) && b.heat_c_per_kwh > 0 && finite(b.heated_kwh) && b.heated_kwh > 0);
  const weight = sum(gains.map(b => b.heated_kwh!));
  const heat = weight > 0 ? sum(gains.map(b => b.heat_c_per_kwh! * b.heated_kwh!)) / weight * capacity * compressor
    : finite(measured.rated_cop) ? measured.rated_cop * compressor : null;
  const loss: ThermalStoreModel["loss"] | null = points.length ? { kind: "measured", points }
    : finite(measured.loss_kw_per_k) ? { kind: "linear", kw_per_c: measured.loss_kw_per_k, surroundings_c: null } : null;
  if (!heat || !(heat > 0) || !loss) fail("Pool model requires measured heat delivery and standing loss");
  return { store: { capacity_kwh_per_c: capacity, response_time_constant_h: 0, loss },
    heater: { compressor_w: compressor, auxiliary_w: auxiliary, heat_w: heat, ...reservation, response } };
}
